using System.Text;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Remote;
using SeyaliCore.ViewModels;

namespace SeyaliCore.Tests;

/// <summary>
/// The app as a remote-session computer and its imported setup, against the real console of <c>live-world.mts</c> and a
/// real engine: a simulated iPhone (the console's phone API, with the member's key) starts a task on this PC, answers the
/// agent's approval, reads transcript pages and opens a session started on the PC. Skipped like <see cref="LiveTests"/>.
/// </summary>
public sealed class LiveRemoteTests
{
    private static string? MemberKey => Environment.GetEnvironmentVariable("SEYALI_TEST_CONSOLE_KEY");

    private static void Write(string root, string relative, string text)
    {
        var file = Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, text);
    }

    private static async Task<T> Eventually<T>(string what, Func<Task<T?>> probe, int seconds = 60) where T : class
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < deadline)
        {
            if (await probe() is { } value) return value;
            await Task.Delay(300);
        }
        Assert.Fail($"Timed out waiting for {what}");
        throw new InvalidOperationException();
    }

    [Fact]
    public void APhoneStartsATaskHereAnswersItsApprovalReadsItAndOpensASessionStartedHere() => AsyncPump.Run(async pump =>
    {
        LiveTests.SkipUnlessWorld();
        Assert.SkipWhen(string.IsNullOrEmpty(MemberKey), "Set SEYALI_TEST_CONSOLE_KEY from live-world.mts");
        var root = TestEnvironment.TemporaryRoot();
        var work = Directory.CreateDirectory(Path.Combine(root, "Launch docs")).FullName;
        // A folder set up for Claude Code and Cursor, as the importer reads it.
        Write(work, "CLAUDE.md", "Use short sentences.\n");
        Write(work, ".cursor/rules/style.mdc", "---\ndescription: House style\nalwaysApply: true\n---\nPrefer plain words.\n");
        Write(work, ".claude/commands/fix-issue.md", "Fix issue $ARGUMENTS.\n");
        Write(work, ".mcp.json", """{"mcpServers":{"echo":{"command":"node","args":["echo.cjs"],"env":{"ECHO_TOKEN":"${ECHO_TOKEN:-local}"}}}}""");
        var dialogs = new FakeDialogs();
        var env = LiveTests.LiveEnvironment(root, dialogs, pump) with { ComputerName = "Test PC" };
        env.Settings.Console.Remember(new Uri(LiveTests.ConsoleUrl!));
        var app = new AppViewModel(env);
        var console = new Uri(LiveTests.ConsoleUrl!);
        var phone = new ControllerClient(console, MemberKey!, new HttpClientTransport(new HttpClient()));
        try
        {
            await app.LaunchAsync();
            app.SignIn();
            await app.HandleCallbackAsync(await LiveTests.BrowserSignInLink());
            Assert.Equal(AppPhase.Ready, app.Phase);
            await AsyncPump.Until("the engine to start", () => app.Engine.IsRunning || app.EngineProblem is not null, 90);
            Assert.Null(app.EngineProblem);
            await AsyncPump.Until("the console's models", () => app.ModelOptions.Count > 0);
            dialogs.Folders.Enqueue(work);
            await app.Chat.AddWorkspaceAsync();
            var folder = app.Chat.Folder!;
            var workspaceId = RunnerWorkspaceId.Make(folder);

            // Imported setup: what the folder brings, and the question about its tool.
            await AsyncPump.Until("the imported setup", () => app.Imports.Summary?.Directory == folder, 30, () => app.Imports.Problem ?? "");
            var summary = app.Imports.Summary!;
            Assert.Contains(summary.Instructions, item => item.Tool == ImportedTool.ClaudeCode && item.Path.EndsWith("CLAUDE.md", StringComparison.Ordinal));
            Assert.Contains(summary.Instructions, item => item.Tool == ImportedTool.Cursor);
            Assert.Contains(summary.Commands, command => command.Name == "fix-issue");
            Assert.True(summary.NewServers.Select(server => server.Name).SequenceEqual(["echo"]),
                string.Join("; ", summary.Servers.Select(server => $"{server.Name} {server.Status} {server.Decided} {server.Reason}")));
            Assert.Equal("Found 1 tool from Claude Code: Echo. Turn it on?", app.Imports.Prompt(folder));
            Assert.Equal(["ECHO_TOKEN"], summary.Servers[0].Variables);
            await app.Imports.AnswerPromptAsync(turnOn: false);
            Assert.Null(app.Imports.Prompt(folder));
            Assert.True(app.Imports.Summary!.Servers[0].Decided);
            Assert.Equal(ImportedServerStatus.Off, app.Imports.Summary!.Servers[0].Status);
            await app.Imports.SetAsync(app.Imports.Summary!.Servers[0], true);
            Assert.NotEqual(ImportedServerStatus.Off, app.Imports.Summary!.Servers[0].Status);
            await AsyncPump.Until("the imported command", () => app.Chat.CommandNames.Contains("fix-issue"), 30);

            // A session started on this PC, for the phone to open later.
            app.Chat.ChooseModel("paraframes/qwen-coder");
            app.Chat.Draft = "Say hello";
            await app.Chat.SubmitAsync();
            await AsyncPump.Until("the local reply", () => !app.Chat.IsRunning && app.Chat.Turns.Any(turn => turn.ReplyText.Length > 0), 60);
            var localSession = app.Chat.SelectedSessionID!;
            app.Remote.Choose(RunnerAccess.All);

            // The phone sees this PC with its folder and the session started here.
            await AsyncPump.Until("the PC connected", () => app.Remote.Status.Connection == RunnerConnection.Connected, 60, () => app.Remote.ConnectionText);
            var runnerId = env.Settings.RunnerId;
            Assert.StartsWith("win-", runnerId);
            var listed = await Eventually("the PC on the phone", async () =>
            {
                var list = await phone.SessionsAsync();
                var computer = list.Computers.FirstOrDefault(item => item.ComputerId == runnerId);
                return computer is { Online: true } && computer.Workspaces.Any(item => item.WorkspaceId == workspaceId)
                    && list.Sessions.Any(session => session.SessionId == localSession && session.Reach == "attachable") ? list : null;
            });
            var pc = listed.Computers.First(item => item.ComputerId == runnerId);
            Assert.Equal(ControllerPlatform.Windows, pc.PlatformKind);
            Assert.Equal("Test PC", pc.Label);
            Assert.Equal("Launch docs", pc.Workspaces.First(item => item.WorkspaceId == workspaceId).Name);
            var detail = await phone.ComputerAsync(runnerId);
            Assert.Contains(detail.Workspaces.First(item => item.WorkspaceId == workspaceId).Models, model => model.ModelId == "qwen-coder");

            // The phone starts a task here; the agent asks before running a command; the phone allows it once.
            var created = await phone.CreateAsync(new ControllerNewTask(runnerId, workspaceId, "please use a tool", Model: new ControllerModelRef("lpr_seyali", "qwen-coder")), 20_000);
            var command = created.IsDelivered ? created : await Eventually("the task to start", async () =>
            {
                var current = await phone.CommandAsync(created.CommandId, 20_000);
                Assert.False(current.IsFailed, current.Error?.Message);
                return current.IsDelivered ? current : null;
            });
            var sessionRef = command.SessionRef!;
            await AsyncPump.Until("the phone's session in the sidebar", () => app.Chat.SidebarItems.Any(item => item is SidebarSession { Value.Id: var id } && id == command.SessionId), 30);
            var waiting = await Eventually("the approval on the phone", async () =>
            {
                var list = await phone.SessionsAsync();
                return list.Sessions.FirstOrDefault(session => session.SessionRef == sessionRef && session.Status == ControllerSessionStatus.NeedsApproval);
            });
            var permission = waiting.Permission!;
            Assert.Equal("Run a command", permission.Title);
            Assert.Equal("echo hello-from-windows", permission.Command);
            var answered = await phone.SettledAsync(() => phone.AnswerAsync(new ControllerTarget.SessionRef(sessionRef), new ControllerAnswer.Permission(permission.RequestId, ControllerDecision.Once), 15_000));
            Assert.Equal("answered", answered.State);

            // The agent finishes; the phone reads the transcript in pages.
            await Eventually("the session idle with its answer", async () =>
            {
                var list = await phone.SessionsAsync();
                return list.Sessions.FirstOrDefault(session => session.SessionRef == sessionRef && session.Status == ControllerSessionStatus.Idle && session.Preview == "All done.");
            });
            var newest = await phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(sessionRef), limit: 1));
            Assert.Equal("done", newest.State);
            Assert.Equal("All done.", newest.Page!.Messages.Single().Text);
            Assert.NotNull(newest.Page.NextCursor);
            var older = await phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(sessionRef), newest.Page.NextCursor, 10));
            Assert.Equal("please use a tool", older.Page!.Messages.First().Text);
            var tool = older.Page.Messages.SelectMany(message => message.ToolCalls).First();
            Assert.Contains("hello-from-windows", tool.Output);
            var tail = await phone.TailAsync(sessionRef);
            Assert.NotNull(tail.Tail);

            // A follow-up from the phone reaches the session once, even when the phone sends it twice.
            var messageId = ControllerClient.NewMessageId();
            for (var attempt = 0; attempt < 2; attempt++)
                Assert.Equal("sent", (await phone.SettledAsync(() => phone.SendAsync(new ControllerTarget.SessionRef(sessionRef), "Say hello", messageId, 15_000))).State);
            await Eventually("the follow-up's answer", async () =>
            {
                var read = await phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(sessionRef), limit: 20));
                return read.Page?.Messages.Count(message => message.Text == "Say hello") == 1 && read.Page.Messages[^1].Text == "Hello **from** the mock model." ? read : null;
            });

            // The phone opens the session started on this PC and reads it.
            var local = (await phone.SessionsAsync()).Sessions.First(session => session.SessionId == localSession);
            var opened = await phone.OpenAsync(local);
            var openedRef = Assert.IsType<ControllerAttachState.Opened>(opened).SessionRef!;
            var read = await phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(openedRef)));
            Assert.Equal(["Say hello", "Hello **from** the mock model."], read.Page!.Messages.Select(message => message.Text));

            // Narrowing access closes the attached session at once; the journal on disk holds no key.
            app.Remote.Choose(RunnerAccess.Created);
            await Eventually("the narrower access on the phone", async () =>
                (await phone.SessionsAsync()).Computers.FirstOrDefault(item => item.ComputerId == runnerId)?.EffectiveAccess == "created" ? "" : null);
            var refused = await Assert.ThrowsAsync<ControllerError>(() => phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(openedRef), waitMs: 5_000)));
            Assert.Equal("session_access_denied", refused.Code);
            var journal = Directory.GetFiles(env.Paths.RemoteSessionsDirectory, "journal.json", SearchOption.AllDirectories).Single();
            var text = File.ReadAllText(journal, Encoding.UTF8);
            Assert.DoesNotContain(MemberKey!, text);
            Assert.DoesNotContain(env.Secrets.Read(ConsoleAddress.Origin(console))!, text);

            await app.SignOutAsync();
            Assert.Null(app.Remote.Service);
        }
        finally
        {
            app.Shutdown();
            await Task.Delay(500);
            try
            {
                Directory.Delete(root, recursive: true);
            }
            catch (IOException)
            {
            }
        }
    });
}
