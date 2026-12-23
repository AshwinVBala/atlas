using System.Diagnostics;
using System.Text;

namespace SeyaliCore.Platform;

/// <summary>Keeps one secret per account: Windows Credential Manager in the app, memory in tests.</summary>
public interface ISecretStore
{
    string? Read(string account);
    void Save(string account, string secret);
    void Delete(string account);
}

public sealed class MemorySecretStore : ISecretStore
{
    private readonly Dictionary<string, string> secrets = [];
    public string? Read(string account) => secrets.GetValueOrDefault(account);
    public void Save(string account, string secret) => secrets[account] = secret;
    public void Delete(string account) => secrets.Remove(account);
}

/// <summary>Where the app keeps its files. On Windows these are under <c>%LOCALAPPDATA%\Seyali Agent</c>.</summary>
public interface IAppPaths
{
    string SupportDirectory { get; }
    string LogDirectory { get; }
    string HomeDirectory { get; }
    string TemporaryDirectory { get; }
    string EngineSupportDirectory => Path.Combine(SupportDirectory, "engine");
    string RemoteSessionsDirectory => Path.Combine(SupportDirectory, "remote");
    string HandoffDirectory => Path.Combine(SupportDirectory, "handoff");
}

public sealed record FixedAppPaths(string SupportDirectory, string LogDirectory, string HomeDirectory, string TemporaryDirectory) : IAppPaths;

/// <summary>Asks for the person's attention, e.g. a taskbar flash and a notification when a background session needs approval.</summary>
public interface INotifier
{
    void RequestAttention(string title, string message);
}

public sealed class SilentNotifier : INotifier
{
    public List<(string Title, string Message)> Sent { get; } = [];
    public void RequestAttention(string title, string message) => Sent.Add((title, message));
}

/// <summary>Runs work on the UI thread. Tests run it at once.</summary>
public interface IUiDispatcher
{
    void Post(Action action);
}

public sealed class ImmediateDispatcher : IUiDispatcher
{
    public void Post(Action action) => action();
}

/// <summary>Posts to a synchronization context: WinUI's dispatcher queue in the app, a pump in tests.</summary>
public sealed class ContextDispatcher(SynchronizationContext context) : IUiDispatcher
{
    public void Post(Action action) => context.Post(_ => action(), null);
}

public sealed record ProcessSpec(string Executable, IReadOnlyList<string> Arguments, IReadOnlyDictionary<string, string> Environment, string WorkingDirectory);

/// <summary>A started child process. Events arrive on a background thread.</summary>
public interface IChildProcess
{
    int Id { get; }
    bool HasExited { get; }
    event Action<string>? OutputLine;
    event Action<string>? ErrorText;
    event Action<int>? Exited;
    /// <summary>Closes standard input. The engine exits when it sees that.</summary>
    void CloseInput();
    void Kill();
}

public interface IProcessLauncher
{
    IChildProcess Start(ProcessSpec spec);
}

/// <summary>Starts processes with <see cref="Process"/>, on Windows and Linux alike, with exactly the given environment.</summary>
public sealed class SystemProcessLauncher : IProcessLauncher
{
    public IChildProcess Start(ProcessSpec spec)
    {
        var info = new ProcessStartInfo(spec.Executable)
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = spec.WorkingDirectory,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var argument in spec.Arguments) info.ArgumentList.Add(argument);
        info.Environment.Clear();
        foreach (var (name, value) in spec.Environment) info.Environment[name] = value;
        var process = new Process { StartInfo = info, EnableRaisingEvents = true };
        var child = new SystemChildProcess(process);
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        return child;
    }

    private sealed class SystemChildProcess : IChildProcess
    {
        private readonly Process process;

        public SystemChildProcess(Process process)
        {
            this.process = process;
            process.OutputDataReceived += (_, e) => { if (e.Data is not null) OutputLine?.Invoke(e.Data); };
            process.ErrorDataReceived += (_, e) => { if (e.Data is not null) ErrorText?.Invoke(e.Data + "\n"); };
            process.Exited += (_, _) => Exited?.Invoke(SafeExitCode());
        }

        public int Id => process.Id;
        public bool HasExited => process.HasExited;
        public event Action<string>? OutputLine;
        public event Action<string>? ErrorText;
        public event Action<int>? Exited;

        public void CloseInput()
        {
            try
            {
                process.StandardInput.Close();
            }
            catch (Exception error) when (error is IOException or InvalidOperationException)
            {
            }
        }

        public void Kill()
        {
            try
            {
                if (!process.HasExited) process.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
            }
        }

        private int SafeExitCode()
        {
            try
            {
                return process.ExitCode;
            }
            catch (InvalidOperationException)
            {
                return -1;
            }
        }
    }
}
