using System.Text;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Platform;

namespace SeyaliCore.Tests;

public sealed class EngineControllerTests
{
    private sealed class FakeChild(int id) : IChildProcess
    {
        public int Id { get; } = id;
        public bool HasExited { get; private set; }
        public bool InputClosed { get; private set; }
        public event Action<string>? OutputLine;
        public event Action<string>? ErrorText;
        public event Action<int>? Exited;

        public void Say(string line) => OutputLine?.Invoke(line);

        public void Exit(int status)
        {
            HasExited = true;
            ErrorText?.Invoke("bye\n");
            Exited?.Invoke(status);
        }

        public void CloseInput() => InputClosed = true;
        public void Kill() => HasExited = true;
    }

    private sealed class FakeLauncher : IProcessLauncher
    {
        public List<(ProcessSpec Spec, FakeChild Child)> Started { get; } = [];
        private int nextId = 100;

        public IChildProcess Start(ProcessSpec spec)
        {
            var child = new FakeChild(nextId++);
            Started.Add((spec, child));
            return child;
        }
    }

    private static HttpReply Info(int pid) => new(200, Encoding.UTF8.GetBytes($"{{\"version\":\"0.1.0\",\"pid\":{pid}}}"), new Dictionary<string, string>());

    private static EngineProcessConfiguration Configuration(string root) => new()
    {
        Executable = Path.Combine(root, "seyali"), Console = new Uri("https://seyali-admin.internal.paraframes.org"), ApiKey = "sey_key", Password = "pw",
        SupportDirectory = Path.Combine(root, "engine"), HomeDirectory = root, TemporaryDirectory = root, WorkingDirectory = root,
    };

    [Fact]
    public void StartsWaitsForTheAddressChecksTheProcessAndRestartsAfterACrash() => AsyncPump.Run(async pump =>
    {
        var root = TestEnvironment.TemporaryRoot();
        File.WriteAllText(Path.Combine(root, "seyali"), "");
        var launcher = new FakeLauncher();
        var engine = new RoutedTransport();
        var answering = 100;
        engine.On("GET", "/api/info", _ => Info(answering));
        var controller = new EngineController(launcher, new ContextDispatcher(pump), Path.Combine(root, "logs", "engine.log"), (_, _) => engine);
        var changes = 0;
        controller.Changed += () => changes++;

        controller.Start(Configuration(root));
        Assert.IsType<EngineState.Starting>(controller.State);
        var first = launcher.Started.Single();
        Assert.Equal(["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], first.Spec.Arguments);
        Assert.Equal("pw", first.Spec.Environment["OPENCODE_SERVER_PASSWORD"]);
        Assert.True(Directory.Exists(Path.Combine(root, "engine", "state")));
        first.Child.Say("warming up");
        first.Child.Say("{\"url\":\"http://127.0.0.1:41000\"}");
        await AsyncPump.Until("the engine to answer", () => controller.IsRunning);
        Assert.Equal(1, controller.Generation);
        Assert.Equal("http://127.0.0.1:41000/", controller.Client?.BaseUrl.ToString());

        first.Child.Exit(1);
        await AsyncPump.Until("the crash", () => controller.State is EngineState.Starting);
        Assert.Null(controller.Client);
        await AsyncPump.Until("the restart", () => launcher.Started.Count == 2, 5);
        answering = 101;
        launcher.Started[1].Child.Say("{\"url\":\"http://127.0.0.1:41001\"}");
        await AsyncPump.Until("the restarted engine", () => controller.IsRunning);
        Assert.Equal(2, controller.Generation);

        controller.Stop();
        Assert.True(launcher.Started[1].Child.InputClosed);
        Assert.IsType<EngineState.Stopped>(controller.State);
        Assert.True(changes >= 5);
        Assert.Contains("Engine exited with status 1", File.ReadAllText(Path.Combine(root, "logs", "engine.log")), StringComparison.Ordinal);
        Directory.Delete(root, recursive: true);
    });

    [Fact]
    public void RefusesAnotherProgramOnTheEnginesAddress() => AsyncPump.Run(async pump =>
    {
        var root = TestEnvironment.TemporaryRoot();
        File.WriteAllText(Path.Combine(root, "seyali"), "");
        var launcher = new FakeLauncher();
        var engine = new RoutedTransport();
        engine.On("GET", "/api/info", _ => Info(4242));
        var controller = new EngineController(launcher, new ContextDispatcher(pump), null, (_, _) => engine);
        controller.Start(Configuration(root));
        launcher.Started[0].Child.Say("server listening on http://127.0.0.1:41000");
        await AsyncPump.Until("the refusal", () => controller.State is EngineState.Failed);
        Assert.Equal("Another program answered on the engine's address.", ((EngineState.Failed)controller.State).Message);
        Assert.True(launcher.Started[0].Child.InputClosed);
        Directory.Delete(root, recursive: true);
    });

    [Fact]
    public void SaysWhenTheEngineIsMissing()
    {
        var controller = new EngineController(new FakeLauncher(), new ImmediateDispatcher());
        controller.Start(Configuration(Path.Combine(Path.GetTempPath(), "no-such-folder")));
        Assert.StartsWith("Seyali Agent is missing its engine.", Assert.IsType<EngineState.Failed>(controller.State).Message, StringComparison.Ordinal);
    }
}
