using System.Net.Http;
using System.Net.Sockets;
using System.Text;

namespace SeyaliCore.Http;

public enum SeyaliErrorKind
{
    Http,
    InvalidResponse,
    InvalidSignInLink,
    InvalidConsoleAddress,
    SignedOut,
    EngineUnavailable,
    Mcp,
}

/// <summary>Every failure the clients report. <see cref="Exception.Message"/> is written for the person using the app.</summary>
public sealed class SeyaliException : Exception
{
    public SeyaliErrorKind Kind { get; }
    /// <summary>The HTTP status for <see cref="SeyaliErrorKind.Http"/>, the JSON-RPC code for <see cref="SeyaliErrorKind.Mcp"/>.</summary>
    public int Status { get; }
    /// <summary>The console's or engine's error code when it sent one.</summary>
    public string? Code { get; }

    private SeyaliException(SeyaliErrorKind kind, string message, int status = 0, string? code = null) : base(message)
    {
        Kind = kind;
        Status = status;
        Code = code;
    }

    public static SeyaliException Http(int status, string? code, string message) =>
        new(SeyaliErrorKind.Http, string.IsNullOrEmpty(message) ? $"The server answered with status {status}." : message, status, code);

    public static SeyaliException InvalidResponse(string message) => new(SeyaliErrorKind.InvalidResponse, $"Unexpected answer: {message}");
    public static SeyaliException InvalidSignInLink(string message) => new(SeyaliErrorKind.InvalidSignInLink, message);
    public static SeyaliException InvalidConsoleAddress(string message) => new(SeyaliErrorKind.InvalidConsoleAddress, message);
    public static SeyaliException SignedOut() => new(SeyaliErrorKind.SignedOut, "Your session has ended. Sign in again.");
    public static SeyaliException EngineUnavailable(string message) => new(SeyaliErrorKind.EngineUnavailable, message);
    public static SeyaliException Mcp(int code, string message) => new(SeyaliErrorKind.Mcp, message, code);

    /// <summary>Builds an error from an error response body: <c>{error, message}</c> (console) or <c>{_tag, message}</c> (engine).</summary>
    public static SeyaliException FromResponse(int status, byte[] body)
    {
        var value = Json.Parse(body);
        var code = value.Str("error") ?? value.Str("_tag");
        var message = value.Str("message") ?? value.Get("error").Str("message")
            ?? Encoding.UTF8.GetString(body, 0, Math.Min(body.Length, 500));
        if (status == 401 && code == "invalid_token") return SignedOut();
        if (Console.OrganizationUnavailable.Matches(status, value)) return Http(status, Console.OrganizationUnavailable.Code, Console.OrganizationUnavailable.Message);
        if (ConsoleTransient.IsTransient(status) && value.Str("message") is null) return Http(status, code, ConsoleTransient.Message);
        return Http(status, code, message);
    }

    public bool Is(SeyaliErrorKind kind) => Kind == kind;
}

/// <summary>
/// Answers that mean the console is restarting or briefly unreachable, not that the request was wrong: the reverse
/// proxy's 502, 503 and 504, and a refused or dropped connection.
/// </summary>
public static class ConsoleTransient
{
    public static readonly IReadOnlySet<int> Statuses = new HashSet<int> { 502, 503, 504 };
    public const string Message = "The console is restarting. Try again in a moment.";
    public const string Reconnecting = "The console is restarting. Seyali Agent reconnects on its own.";

    public static bool IsTransient(int status) => Statuses.Contains(status);

    public static bool IsTransient(Exception error) => error switch
    {
        SeyaliException { Kind: SeyaliErrorKind.Http } seyali => IsTransient(seyali.Status),
        ITransientAware aware => aware.IsTransient,
        HttpRequestException { InnerException: SocketException socket } => socket.SocketErrorCode is SocketError.ConnectionRefused or SocketError.ConnectionReset or SocketError.ConnectionAborted,
        HttpRequestException { HttpRequestError: HttpRequestError.ConnectionError or HttpRequestError.ResponseEnded } => true,
        IOException { InnerException: SocketException } => true,
        _ => false,
    };
}

/// <summary>An error type that knows whether it means the console is restarting (the remote-session wire errors).</summary>
public interface ITransientAware
{
    bool IsTransient { get; }
}

/// <summary>Sends a request again while the console answers as if it were restarting, for up to <see cref="Budget"/>. Only for requests that are safe to repeat.</summary>
public sealed class ConsoleRetry
{
    public TimeSpan Budget { get; init; } = TimeSpan.FromSeconds(30);
    public IReadOnlyList<double> Delays { get; init; } = [0.5, 1, 2, 3, 5];
    public Func<TimeSpan, CancellationToken, Task> Sleep { get; init; } = Task.Delay;
    public Func<DateTimeOffset> Now { get; init; } = () => DateTimeOffset.UtcNow;

    public static ConsoleRetry Standard { get; } = new();
    public static ConsoleRetry None { get; } = new() { Budget = TimeSpan.Zero };

    /// <summary>The last answer, transient or not, once the budget is spent. <paramref name="waiting"/> is told when a retry starts and when it ends.</summary>
    public async Task<HttpReply> SendAsync(HttpRequest request, IHttpTransport transport, Func<bool, Task>? waiting = null, CancellationToken cancellationToken = default)
    {
        var started = Now();
        var attempt = 0;
        var retrying = false;
        while (true)
        {
            var delay = Delays.Count == 0 ? 1 : Delays[Math.Min(attempt, Delays.Count - 1)];
            var spent = (Now() - started).TotalSeconds;
            try
            {
                var answer = await transport.SendAsync(request, cancellationToken).ConfigureAwait(false);
                if (!ConsoleTransient.IsTransient(answer.Status) || spent + delay > Budget.TotalSeconds)
                {
                    if (retrying && waiting is not null) await waiting(false).ConfigureAwait(false);
                    return answer;
                }
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                if (!ConsoleTransient.IsTransient(error) || cancellationToken.IsCancellationRequested || spent + delay > Budget.TotalSeconds)
                {
                    if (retrying && waiting is not null) await waiting(false).ConfigureAwait(false);
                    throw;
                }
            }
            if (!retrying)
            {
                retrying = true;
                if (waiting is not null) await waiting(true).ConfigureAwait(false);
            }
            try
            {
                await Sleep(TimeSpan.FromSeconds(delay), cancellationToken).ConfigureAwait(false);
            }
            catch
            {
                if (waiting is not null) await waiting(false).ConfigureAwait(false);
                throw;
            }
            attempt++;
        }
    }

    /// <summary>GET, HEAD, PUT and DELETE repeat safely; a POST only when the caller says so.</summary>
    public static bool Repeatable(HttpRequest request) => request.Method.ToUpperInvariant() is "GET" or "HEAD" or "PUT" or "DELETE";
}

/// <summary>A transport that waits out a restarting console for requests that repeat safely and sends the rest once.</summary>
public sealed class ConsoleRetryingTransport(IHttpTransport inner, ConsoleRetry? retry = null) : IHttpTransport, IFileUploadTransport
{
    public IHttpTransport Inner { get; } = inner;
    public ConsoleRetry Retry { get; } = retry ?? ConsoleRetry.Standard;

    public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default) =>
        ConsoleRetry.Repeatable(request) ? Retry.SendAsync(request, Inner, null, cancellationToken) : Inner.SendAsync(request, cancellationToken);

    /// <summary>Sends a file body; a restarting console is waited out the same way, opening the file again each time.</summary>
    public Task<HttpReply> SendFileAsync(HttpRequest request, string file, CancellationToken cancellationToken = default) =>
        Inner is IFileUploadTransport uploads
            ? Retry.SendAsync(request, new FileSender(uploads, file), null, cancellationToken)
            : Retry.SendAsync(request with { Body = File.ReadAllBytes(file) }, Inner, null, cancellationToken);

    private sealed class FileSender(IFileUploadTransport uploads, string file) : IHttpTransport
    {
        public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default) => uploads.SendFileAsync(request, file, cancellationToken);
    }
}
