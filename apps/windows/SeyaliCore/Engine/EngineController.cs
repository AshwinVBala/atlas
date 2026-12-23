using System.Text;
using SeyaliCore.Http;
using SeyaliCore.Platform;

namespace SeyaliCore.Engine;

public abstract record EngineState
{
    public sealed record Stopped : EngineState;
    public sealed record Starting : EngineState;
    public sealed record Running(string Version) : EngineState;
    public sealed record Failed(string Message) : EngineState;
}

/// <summary>
/// Starts the bundled <c>seyali</c> engine, waits until it answers, restarts it when it crashes and stops it on quit.
/// The engine runs in stdio mode: it exits as soon as its standard input closes, so it stops with the app even when
/// the app is ended from Task Manager. Its output goes to <c>engine.log</c> in the log folder.
/// State changes are raised through <see cref="IUiDispatcher"/>.
/// </summary>
public sealed class EngineController
{
    private readonly IProcessLauncher launcher;
    private readonly IUiDispatcher dispatcher;
    private readonly string? logFile;
    private readonly Func<string, Uri, IHttpTransport?> transportFactory;
    private readonly TimeSpan startTimeout;
    private readonly Lock logGate = new();
    private IChildProcess? process;
    private EngineProcessConfiguration? configuration;
    private bool stopping;
    private readonly List<DateTimeOffset> crashTimes = [];
    private int launchCount;

    public EngineState State { get; private set; } = new EngineState.Stopped();
    public EngineClient? Client { get; private set; }
    /// <summary>Goes up each time a new engine is ready, so views reload sessions and reconnect the event stream.</summary>
    public int Generation { get; private set; }

    public event Action? Changed;

    public EngineController(IProcessLauncher launcher, IUiDispatcher dispatcher, string? logFile = null,
        Func<string, Uri, IHttpTransport?>? transportFactory = null, TimeSpan? startTimeout = null)
    {
        this.launcher = launcher;
        this.dispatcher = dispatcher;
        this.logFile = logFile;
        this.transportFactory = transportFactory ?? ((_, _) => null);
        this.startTimeout = startTimeout ?? TimeSpan.FromSeconds(60);
    }

    public bool IsRunning => State is EngineState.Running;

    public void Start(EngineProcessConfiguration configuration)
    {
        if (!File.Exists(configuration.Executable))
        {
            Set(new EngineState.Failed("Seyali Agent is missing its engine. Reinstall the app, or for a development build run the engine script in apps/windows and build again."));
            return;
        }
        this.configuration = configuration;
        crashTimes.Clear();
        Launch();
    }

    /// <summary>Uses an engine that is already running, such as one a developer started and named with <c>SEYALI_ENGINE_URL</c>.</summary>
    public void Connect(EngineClient client, string version)
    {
        Terminate();
        configuration = null;
        Client = client;
        Generation++;
        Set(new EngineState.Running(version));
    }

    public void Restart()
    {
        if (configuration is null) return;
        Terminate();
        crashTimes.Clear();
        Launch();
    }

    public void Stop()
    {
        configuration = null;
        Terminate();
        Client = null;
        Set(new EngineState.Stopped());
    }

    /// <summary>Called when the app quits.</summary>
    public void Shutdown()
    {
        configuration = null;
        var running = process;
        if (running is null) return;
        stopping = true;
        process = null;
        running.CloseInput();
        if (!running.HasExited) running.Kill();
    }

    private void Launch()
    {
        if (configuration is not { } config) return;
        stopping = false;
        Client = null;
        Set(new EngineState.Starting());
        try
        {
            foreach (var directory in config.Directories) PrivateDirectory.Create(directory);
            var launch = ++launchCount;
            WriteLog($"Starting {config.Executable} {string.Join(' ', config.Arguments)}\n");
            var child = launcher.Start(new ProcessSpec(config.Executable, config.Arguments, config.Environment, config.WorkingDirectory));
            process = child;
            child.OutputLine += line =>
            {
                WriteRaw(line + "\n");
                if (EngineProcessConfiguration.ListeningUrl(line) is { } url) dispatcher.Post(() => _ = AnnouncedAsync(url, config.Password, child));
            };
            child.ErrorText += WriteRaw;
            child.Exited += status => dispatcher.Post(() => ExitedProcess(child, status));
            _ = Task.Delay(startTimeout).ContinueWith(_ => dispatcher.Post(() =>
            {
                if (process != child || launch != launchCount || State is not EngineState.Starting) return;
                WriteLog($"The engine did not start within {startTimeout.TotalSeconds:0} seconds.\n");
                Set(new EngineState.Failed("The engine did not start. See the engine log."));
                Terminate();
            }), TaskScheduler.Default);
        }
        catch (Exception error)
        {
            Set(new EngineState.Failed($"The engine could not start: {error.Message}"));
        }
    }

    private async Task AnnouncedAsync(Uri url, string password, IChildProcess child)
    {
        if (process != child || State is not EngineState.Starting) return;
        var client = new EngineClient(url, password, transportFactory(password, url));
        for (var attempt = 0; attempt < 40; attempt++)
        {
            if (process != child) return;
            try
            {
                var info = await client.InfoAsync();
                if (process != child) return;
                if (info.Pid != child.Id)
                {
                    Set(new EngineState.Failed("Another program answered on the engine's address."));
                    Terminate();
                    return;
                }
                Client = client;
                Generation++;
                WriteLog($"Engine {info.Version} is ready at {url}\n");
                Set(new EngineState.Running(info.Version));
                return;
            }
            catch (Exception error)
            {
                if (attempt == 39)
                {
                    Set(new EngineState.Failed($"The engine did not answer: {error.Message}"));
                    return;
                }
                await Task.Delay(250);
            }
        }
    }

    private void ExitedProcess(IChildProcess finished, int status)
    {
        if (finished != process) return;
        process = null;
        Client = null;
        WriteLog($"Engine exited with status {status}\n");
        if (stopping || configuration is null) return;
        var now = DateTimeOffset.UtcNow;
        crashTimes.RemoveAll(time => now - time >= TimeSpan.FromMinutes(5));
        crashTimes.Add(now);
        if (crashTimes.Count > 5)
        {
            Set(new EngineState.Failed($"The engine keeps stopping (status {status}). See the engine log, then restart it from the Account page."));
            return;
        }
        Set(new EngineState.Starting());
        var delay = TimeSpan.FromSeconds(Math.Min(16, 1 << (crashTimes.Count - 1)));
        _ = Task.Delay(delay).ContinueWith(_ => dispatcher.Post(() =>
        {
            if (!stopping && process is null && configuration is not null) Launch();
        }), TaskScheduler.Default);
    }

    /// <summary>Closes the engine's input, which makes it exit; ends it if it is still running a few seconds later.</summary>
    private void Terminate()
    {
        stopping = true;
        var running = process;
        if (running is null) return;
        process = null;
        running.CloseInput();
        _ = Task.Delay(TimeSpan.FromSeconds(3)).ContinueWith(_ =>
        {
            if (!running.HasExited) running.Kill();
        }, TaskScheduler.Default);
    }

    private void Set(EngineState state)
    {
        State = state;
        Changed?.Invoke();
    }

    private void WriteLog(string text) => WriteRaw($"[{DateTimeOffset.UtcNow:O}] {text}");

    private void WriteRaw(string text)
    {
        if (logFile is null) return;
        lock (logGate)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(logFile) ?? ".");
                var info = new FileInfo(logFile);
                if (info.Exists && info.Length > 10_000_000) File.Move(logFile, Path.ChangeExtension(logFile, ".previous.log"), overwrite: true);
                File.AppendAllText(logFile, text, Encoding.UTF8);
            }
            catch (IOException)
            {
            }
        }
    }
}

/// <summary>Folders only the signed-in user can open.</summary>
public static class PrivateDirectory
{
    public static void Create(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
        }
        else
        {
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }
}
