using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Platform;
using SeyaliCore.ViewModels;

namespace SeyaliCore.Tests;

public static class Fixture
{
    public static byte[] Data(string name)
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Fixtures", name);
        if (!File.Exists(path)) throw new FileNotFoundException($"Missing fixture {name}", path);
        return File.ReadAllBytes(path);
    }

    public static string Text(string name) => Encoding.UTF8.GetString(Data(name));

    public static JsonNode Json(string name) => JsonNode.Parse(Data(name)) ?? throw new InvalidOperationException(name);
}

/// <summary>Records requests and answers each from a queue of canned responses.</summary>
public sealed class FakeTransport : IHttpTransport
{
    private readonly Lock gate = new();
    private readonly Queue<Func<HttpRequest, HttpReply>> replies = new();
    private readonly List<HttpRequest> requests = [];

    public void Enqueue(string json, int status = 200, Dictionary<string, string>? headers = null) =>
        Enqueue(Encoding.UTF8.GetBytes(json), status, headers);

    public void Enqueue(byte[] data, int status = 200, Dictionary<string, string>? headers = null)
    {
        lock (gate) replies.Enqueue(_ => new HttpReply(status, data, headers ?? new Dictionary<string, string> { ["Content-Type"] = "application/json" }));
    }

    public void Enqueue(Func<HttpRequest, HttpReply> reply)
    {
        lock (gate) replies.Enqueue(reply);
    }

    public IReadOnlyList<HttpRequest> Recorded
    {
        get
        {
            lock (gate) return requests.ToList();
        }
    }

    public IReadOnlyList<string> Calls => Recorded.Select(request => $"{request.Method} {request.Url.AbsolutePath}").ToList();

    public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            requests.Add(request);
            if (replies.Count == 0)
                return Task.FromResult(new HttpReply(500, Encoding.UTF8.GetBytes("{\"error\":\"no_reply\",\"message\":\"no canned reply\"}"), new Dictionary<string, string>()));
            return Task.FromResult(replies.Dequeue()(request));
        }
    }
}

/// <summary>Answers by path, for view model tests where the order of calls is not the point.</summary>
public sealed class RoutedTransport : IHttpTransport
{
    private readonly Lock gate = new();
    private readonly List<(string Method, string Path, Func<HttpRequest, HttpReply> Reply)> routes = [];
    public List<HttpRequest> Requests { get; } = [];

    public void On(string method, string path, string json, int status = 200) =>
        On(method, path, _ => new HttpReply(status, Encoding.UTF8.GetBytes(json), new Dictionary<string, string> { ["Content-Type"] = "application/json" }));

    public void On(string method, string path, Func<HttpRequest, HttpReply> reply)
    {
        lock (gate) routes.Insert(0, (method, path, reply));
    }

    public IReadOnlyList<string> Calls
    {
        get
        {
            lock (gate) return Requests.Select(request => $"{request.Method} {request.Url.AbsolutePath}").ToList();
        }
    }

    public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            Requests.Add(request);
            foreach (var (method, path, reply) in routes)
                if (method == request.Method && path == request.Url.AbsolutePath) return Task.FromResult(reply(request));
        }
        return Task.FromResult(new HttpReply(404, Encoding.UTF8.GetBytes("{\"_tag\":\"NotFound\",\"message\":\"not routed\"}"), new Dictionary<string, string>()));
    }
}

/// <summary>Scripted pickers and shell.</summary>
public sealed class FakeDialogs : IDialogs
{
    public Queue<string?> Folders { get; } = new();
    public Queue<IReadOnlyList<string>> Images { get; } = new();
    public List<Uri> Opened { get; } = [];
    public List<string> Copied { get; } = [];
    public List<string> Shown { get; } = [];

    public Task<string?> PickFolderAsync(string title, string? startIn) => Task.FromResult(Folders.Count > 0 ? Folders.Dequeue() : null);
    public Task<IReadOnlyList<string>> PickImagesAsync() => Task.FromResult(Images.Count > 0 ? Images.Dequeue() : (IReadOnlyList<string>)[]);
    public void ShowInExplorer(string path) => Shown.Add(path);
    public void OpenUrl(Uri url) => Opened.Add(url);
    public void CopyText(string text) => Copied.Add(text);
}

/// <summary>An image library that knows a few made-up pictures by their first byte and shrinks by a fixed ratio.</summary>
public sealed class FakeImageCodec : IImageCodec
{
    public Dictionary<byte, ImageProbe> Probes { get; } = [];
    public List<ImageAttachments.EncodingStep> Steps { get; } = [];
    public Func<ImageAttachments.EncodingStep, int> EncodedSize { get; set; } = _ => 1000;

    public Task<ImageProbe?> ProbeAsync(byte[] data) => Task.FromResult(data.Length > 0 && Probes.TryGetValue(data[^1], out var probe) ? probe : null);

    public Task<(byte[] Data, int Width, int Height)?> EncodeAsync(byte[] data, ImageAttachments.EncodingStep step)
    {
        Steps.Add(step);
        var probe = Probes[data[^1]];
        var (width, height) = ImageAttachments.Fitted(probe.Width, probe.Height, step.MaxSide);
        return Task.FromResult<(byte[], int, int)?>((new byte[EncodedSize(step)], width, height));
    }
}

public static class TestEnvironment
{
    public static AppEnvironment Make(string root, FakeDialogs? dialogs = null, Func<IHttpTransport>? console = null, Func<string?>? engine = null,
        IImageCodec? codec = null, Func<string, bool>? directoryExists = null, string? modelBaseUrl = null)
    {
        foreach (var name in new[] { "home", "tmp" }) Directory.CreateDirectory(Path.Combine(root, name));
        return new AppEnvironment
        {
            Settings = new AppSettings(new MemorySettingsStore()),
            Secrets = new MemorySecretStore(),
            Paths = new FixedAppPaths(Path.Combine(root, "support"), Path.Combine(root, "logs"), Path.Combine(root, "home"), Path.Combine(root, "tmp")),
            Launcher = new SystemProcessLauncher(),
            Dispatcher = new ImmediateDispatcher(),
            Dialogs = dialogs ?? new FakeDialogs(),
            Notifier = new SilentNotifier(),
            ImageCodec = codec ?? new FakeImageCodec(),
            EngineExecutable = engine ?? (() => null),
            ConsoleTransport = console,
            DirectoryExists = directoryExists ?? Directory.Exists,
            ModelBaseUrlOverride = modelBaseUrl,
            Platform = EnginePlatform.Unix,
        };
    }

    public static string TemporaryRoot()
    {
        var root = Path.Combine(Path.GetTempPath(), "seyali-tests-" + Guid.NewGuid().ToString("N")[..12]);
        Directory.CreateDirectory(root);
        return root;
    }
}

public static class JsonAssert
{
    public static void Same(string expected, JsonNode? actual) =>
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(expected), actual), $"expected {expected}\nactual   {actual?.ToJsonString()}");
}
