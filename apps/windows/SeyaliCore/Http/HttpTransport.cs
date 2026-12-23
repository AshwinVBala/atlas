using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace SeyaliCore.Http;

/// <summary>One HTTP request as the clients build it. Kept as plain data so a test transport can read it back.</summary>
public sealed record HttpRequest(string Method, Uri Url, IReadOnlyDictionary<string, string> Headers, byte[]? Body)
{
    public string? Header(string name) =>
        Headers.FirstOrDefault(pair => string.Equals(pair.Key, name, StringComparison.OrdinalIgnoreCase)).Value;

    public JsonNode? BodyJson => Body is null || Body.Length == 0 ? null : JsonNode.Parse(Body);
}

public sealed record HttpReply(int Status, byte[] Body, IReadOnlyDictionary<string, string> Headers)
{
    public string? Header(string name) =>
        Headers.FirstOrDefault(pair => string.Equals(pair.Key, name, StringComparison.OrdinalIgnoreCase)).Value;

    public bool IsSuccess => Status is >= 200 and < 300;
}

/// <summary>Sends one request and returns the whole body. Tests inject a fake; the app uses <see cref="HttpClientTransport"/>.</summary>
public interface IHttpTransport
{
    Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default);
}

/// <summary>A transport that can send a request body straight from a file, so a 100 MB upload is not held in memory.</summary>
public interface IFileUploadTransport
{
    Task<HttpReply> SendFileAsync(HttpRequest request, string file, CancellationToken cancellationToken = default);
}

public sealed class HttpClientTransport : IHttpTransport, IFileUploadTransport, IDisposable
{
    private readonly HttpClient client;

    public HttpClientTransport(HttpClient client) => this.client = client;

    public static HttpClientTransport Loopback() => new(new HttpClient(LoopbackHandler()) { Timeout = TimeSpan.FromSeconds(60) });

    public static HttpClientTransport Console() => new(new HttpClient(new SocketsHttpHandler { UseCookies = false, AutomaticDecompression = DecompressionMethods.All })
    {
        Timeout = TimeSpan.FromSeconds(30),
    });

    /// <summary>No proxy and no cookies: the engine is on this computer.</summary>
    public static SocketsHttpHandler LoopbackHandler() => new() { UseProxy = false, UseCookies = false };

    public async Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default)
    {
        using var message = ToMessage(request);
        using var response = await client.SendAsync(message, cancellationToken).ConfigureAwait(false);
        var body = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        return new HttpReply((int)response.StatusCode, body, Headers(response));
    }

    public async Task<HttpReply> SendFileAsync(HttpRequest request, string file, CancellationToken cancellationToken = default)
    {
        using var message = ToMessage(request);
        await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20, useAsync: true);
        var content = new StreamContent(stream, 1 << 20);
        foreach (var header in message.Content?.Headers ?? Enumerable.Empty<KeyValuePair<string, IEnumerable<string>>>())
            content.Headers.TryAddWithoutValidation(header.Key, header.Value);
        content.Headers.ContentLength = stream.Length;
        message.Content = content;
        using var response = await client.SendAsync(message, cancellationToken).ConfigureAwait(false);
        var body = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        return new HttpReply((int)response.StatusCode, body, Headers(response));
    }

    public static HttpRequestMessage ToMessage(HttpRequest request)
    {
        var message = new HttpRequestMessage(new HttpMethod(request.Method), request.Url);
        if (request.Body is not null) message.Content = new ByteArrayContent(request.Body);
        foreach (var (name, value) in request.Headers)
        {
            if (string.Equals(name, "Content-Type", StringComparison.OrdinalIgnoreCase))
            {
                message.Content ??= new ByteArrayContent([]);
                message.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(value);
            }
            else
            {
                message.Headers.TryAddWithoutValidation(name, value);
            }
        }
        return message;
    }

    public static Dictionary<string, string> Headers(HttpResponseMessage response)
    {
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, values) in response.Headers) headers[name] = string.Join(", ", values);
        foreach (var (name, values) in response.Content.Headers) headers[name] = string.Join(", ", values);
        return headers;
    }

    public void Dispose() => client.Dispose();
}

public static class HttpTransportExtensions
{
    /// <summary>Sends a request and returns its body when the status is 2xx, else throws <see cref="SeyaliException"/>.</summary>
    public static async Task<byte[]> CheckedAsync(this IHttpTransport transport, HttpRequest request, CancellationToken cancellationToken = default)
    {
        var reply = await transport.SendAsync(request, cancellationToken).ConfigureAwait(false);
        if (!reply.IsSuccess) throw SeyaliException.FromResponse(reply.Status, reply.Body);
        return reply.Body;
    }

    public static async Task<T> JsonAsync<T>(this IHttpTransport transport, HttpRequest request, CancellationToken cancellationToken = default)
    {
        var body = await transport.CheckedAsync(request, cancellationToken).ConfigureAwait(false);
        try
        {
            return JsonSerializer.Deserialize<T>(body, Json.Options) ?? throw new JsonException("empty body");
        }
        catch (JsonException error)
        {
            throw SeyaliException.InvalidResponse($"{typeof(T).Name}: {error.Message}");
        }
    }

    public static async Task<JsonNode> JsonNodeAsync(this IHttpTransport transport, HttpRequest request, CancellationToken cancellationToken = default)
    {
        var body = await transport.CheckedAsync(request, cancellationToken).ConfigureAwait(false);
        try
        {
            return JsonNode.Parse(body) ?? throw new JsonException("empty body");
        }
        catch (JsonException error)
        {
            throw SeyaliException.InvalidResponse(error.Message);
        }
    }
}

/// <summary>Builds requests with a base address, path, query and JSON body.</summary>
public static class RequestBuilder
{
    /// <summary>Encodes everything but unreserved characters, so <c>location[directory]</c> and paths with <c>&amp;</c> or <c>+</c> survive.</summary>
    public static string EncodeQuery(string value)
    {
        var builder = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            var c = (char)b;
            if (c is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') or (>= '0' and <= '9') or '-' or '.' or '_' or '~') builder.Append(c);
            else builder.Append('%').Append(b.ToString("X2"));
        }
        return builder.ToString();
    }

    /// <summary>A path segment: everything but letters, digits, <c>-</c>, <c>_</c> and <c>.</c> is escaped.</summary>
    public static string Segment(string value)
    {
        var builder = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            var c = (char)b;
            if (c is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') or (>= '0' and <= '9') or '-' or '.' or '_') builder.Append(c);
            else builder.Append('%').Append(b.ToString("X2"));
        }
        return builder.ToString();
    }

    public static Uri Url(Uri baseUrl, string path, IEnumerable<KeyValuePair<string, string>>? query = null)
    {
        var origin = baseUrl.GetLeftPart(UriPartial.Authority);
        var text = origin + path;
        var items = query?.ToList() ?? [];
        if (items.Count > 0) text += "?" + string.Join("&", items.Select(item => $"{EncodeQuery(item.Key)}={EncodeQuery(item.Value)}"));
        return new Uri(text);
    }

    public static byte[] JsonBody<T>(T value) => JsonSerializer.SerializeToUtf8Bytes(value, Json.Options);
}
