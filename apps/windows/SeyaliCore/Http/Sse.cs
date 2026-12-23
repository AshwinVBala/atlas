using System.Runtime.CompilerServices;
using System.Text;

namespace SeyaliCore.Http;

/// <summary>One server-sent event.</summary>
public sealed record SseMessage(string Data, string? Event = null, string? Id = null);

/// <summary>
/// Incremental parser for <c>text/event-stream</c> (WHATWG rules): feed it bytes as they arrive and it returns each
/// complete event. Handles <c>\n</c>, <c>\r\n</c> and <c>\r</c> line ends, comment lines, multi-line <c>data</c>, and
/// chunks that split a line or a multi-byte character.
/// </summary>
public sealed class SseParser
{
    private readonly List<byte> buffer = [];
    private readonly List<string> dataLines = [];
    private string? eventName;
    private string? id;
    private bool sawCarriageReturn;

    public List<SseMessage> Feed(ReadOnlySpan<byte> chunk)
    {
        var messages = new List<SseMessage>();
        foreach (var b in chunk)
        {
            if (sawCarriageReturn)
            {
                sawCarriageReturn = false;
                if (b == 0x0A) continue;
            }
            if (b is 0x0A or 0x0D)
            {
                if (b == 0x0D) sawCarriageReturn = true;
                var line = Encoding.UTF8.GetString(buffer.ToArray());
                buffer.Clear();
                if (Process(line) is { } message) messages.Add(message);
            }
            else
            {
                buffer.Add(b);
            }
        }
        return messages;
    }

    public List<SseMessage> Feed(string text) => Feed(Encoding.UTF8.GetBytes(text));

    /// <summary>Ends the stream. A trailing event without its blank line is dropped, as the spec says.</summary>
    public void Finish()
    {
        buffer.Clear();
        dataLines.Clear();
        eventName = null;
        id = null;
    }

    private SseMessage? Process(string line)
    {
        if (line.Length == 0)
        {
            try
            {
                return dataLines.Count == 0 ? null : new SseMessage(string.Join("\n", dataLines), eventName, id);
            }
            finally
            {
                dataLines.Clear();
                eventName = null;
            }
        }
        if (line.StartsWith(':')) return null;
        string field;
        string value;
        var colon = line.IndexOf(':');
        if (colon >= 0)
        {
            field = line[..colon];
            value = line[(colon + 1)..];
            if (value.StartsWith(' ')) value = value[1..];
        }
        else
        {
            field = line;
            value = "";
        }
        switch (field)
        {
            case "data": dataLines.Add(value); break;
            case "event": eventName = value; break;
            case "id": id = value; break;
        }
        return null;
    }
}

/// <summary>Streams a <c>text/event-stream</c> response.</summary>
public static class SseConnection
{
    /// <summary>Opens the stream. It ends when the server closes it, the request fails, or <paramref name="cancellationToken"/> fires.</summary>
    public static async IAsyncEnumerable<SseMessage> Messages(HttpClient client, HttpRequest request, [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        using var message = HttpClientTransport.ToMessage(request);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        var status = (int)response.StatusCode;
        if (status is < 200 or >= 300)
            throw SeyaliException.Http(status, null, $"The event stream answered with status {status}.");
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        var parser = new SseParser();
        var chunk = new byte[16 * 1024];
        while (true)
        {
            var read = await stream.ReadAsync(chunk, cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            foreach (var item in parser.Feed(chunk.AsSpan(0, read))) yield return item;
        }
        parser.Finish();
    }

    /// <summary>A client for long-lived streams: no overall timeout.</summary>
    public static HttpClient StreamingClient(HttpMessageHandler handler) => new(handler) { Timeout = Timeout.InfiniteTimeSpan };
}
