using System.Net;
using System.Text.RegularExpressions;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Platform;
using SeyaliCore.ViewModels;

namespace SeyaliCore.Tests;

/// <summary>
/// The app's view models against a real console and a real <c>seyali</c> engine. Start the console with
/// <c>node apps/windows/Scripts/live-world.mts</c> and set the variables it prints; the engine is
/// <c>SEYALI_TEST_ENGINE_BIN</c>, or the Linux build in <c>vendor/opencode/packages/cli/dist</c>.
/// </summary>
public sealed partial class LiveTests
{
    internal static string? ConsoleUrl => Environment.GetEnvironmentVariable("SEYALI_TEST_CONSOLE_URL");
    internal static string? ConsoleCookie => Environment.GetEnvironmentVariable("SEYALI_TEST_CONSOLE_COOKIE");
    /// <summary>The same console under a name the engine build allows as a model host, when it does not allow loopback.</summary>
    internal static string? ModelBaseUrl => Environment.GetEnvironmentVariable("SEYALI_TEST_MODEL_BASE_URL") is { Length: > 0 } url ? url : null;

    internal static string? EngineBinary
    {
        get
        {
            if (Environment.GetEnvironmentVariable("SEYALI_TEST_ENGINE_BIN") is { Length: > 0 } explicitPath) return explicitPath;
            var name = OperatingSystem.IsWindows() ? "seyali.exe" : "seyali";
            for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
            {
                var candidate = Path.Combine(directory.FullName, "vendor", "opencode", "packages", "cli", "dist", "cli-linux-x64", "bin", name);
                if (File.Exists(candidate)) return candidate;
            }
            return null;
        }
    }

    internal static void SkipUnlessWorld()
    {
        Assert.SkipWhen(string.IsNullOrEmpty(ConsoleUrl) || string.IsNullOrEmpty(ConsoleCookie),
            "Start node apps/windows/Scripts/live-world.mts and set the SEYALI_TEST_* variables it prints");
        Assert.SkipWhen(EngineBinary is null, "Set SEYALI_TEST_ENGINE_BIN to a seyali binary that allows loopback model hosts");
    }

    /// <summary>What the browser gets after single sign-on: the console's page with the <c>seyali-agent://</c> link.</summary>
    internal static async Task<string> BrowserSignInLink()
    {
        using var client = new HttpClient(new HttpClientHandler { UseCookies = false, AllowAutoRedirect = false });
        using var request = new HttpRequestMessage(HttpMethod.Get, $"{ConsoleUrl}/desktop/sign-in?desktopScheme=seyali-agent");
        request.Headers.Add("Cookie", ConsoleCookie);
        var page = await (await client.SendAsync(request)).Content.ReadAsStringAsync();
        var link = SignInLink().Match(page);
        Assert.True(link.Success, "the console's sign-in page has the app's link");
        return WebUtility.HtmlDecode(link.Value);
    }

    [GeneratedRegex(@"seyali-agent://den-auth\?[^""<\s]+")]
    private static partial Regex SignInLink();

    /// <summary>A 1 by 1 PNG with transparency.</summary>
    internal static readonly byte[] TinyPng = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==");

    /// <summary>Reads a PNG's size from its header, enough for images that need no re-encoding.</summary>
    internal sealed class PngHeaderCodec : IImageCodec
    {
        public Task<ImageProbe?> ProbeAsync(byte[] data)
        {
            if (ImageAttachments.DetectMime(data) != "image/png" || data.Length < 26) return Task.FromResult<ImageProbe?>(null);
            int Read(int offset) => data[offset] << 24 | data[offset + 1] << 16 | data[offset + 2] << 8 | data[offset + 3];
            return Task.FromResult<ImageProbe?>(new ImageProbe(Read(16), Read(20), 1, data[25] is 4 or 6));
        }

        public Task<(byte[] Data, int Width, int Height)?> EncodeAsync(byte[] data, ImageAttachments.EncodingStep step) => Task.FromResult<(byte[], int, int)?>(null);
    }

    internal static AppEnvironment LiveEnvironment(string root, FakeDialogs dialogs, SynchronizationContext context) =>
        TestEnvironment.Make(root, dialogs, engine: () => EngineBinary, codec: new PngHeaderCodec()) with
        {
            Dispatcher = new ContextDispatcher(context),
            ModelBaseUrlOverride = ModelBaseUrl,
            Settings = new AppSettings(new JsonFileSettingsStore(Path.Combine(root, "settings.json"))),
        };

    [Fact]
    public void SignsInRunsTheEngineStreamsARepliesApprovesAndSeesAnImage() => AsyncPump.Run(async pump =>
    {
        SkipUnlessWorld();
        var root = TestEnvironment.TemporaryRoot();
        var work = Directory.CreateDirectory(Path.Combine(root, "My Project")).FullName;
        var dialogs = new FakeDialogs();
        var env = LiveEnvironment(root, dialogs, pump);
        env.Settings.Console.Remember(new Uri(ConsoleUrl!));
        var app = new AppViewModel(env);
        try
        {
            await app.LaunchAsync();
            Assert.Equal(AppPhase.SignedOut, app.Phase);
            app.SignIn();
            Assert.Equal($"{ConsoleUrl}/desktop/sign-in?desktopScheme=seyali-agent", dialogs.Opened.Single().ToString());
            await app.HandleCallbackAsync(await BrowserSignInLink());
            Assert.Null(app.SignInError);
            Assert.Equal(AppPhase.Ready, app.Phase);
            Assert.Equal("dev@paraframes.org", app.Account?.User.Email);
            var key = env.Secrets.Read(ConsoleAddress.Origin(new Uri(ConsoleUrl!)));
            Assert.StartsWith("sey_", key, StringComparison.Ordinal);

            await AsyncPump.Until("the engine to start", () => app.Engine.IsRunning || app.EngineProblem is not null, 90);
            Assert.Null(app.EngineProblem);
            await AsyncPump.Until("the console's models", () => app.ModelOptions.Count > 0);
            Assert.Contains(app.ModelOptions, option => option.Id == "paraframes/gpt-5" && option.AcceptsImages);
            Assert.Contains(app.ModelOptions, option => option.Id == "paraframes/qwen-coder" && !option.AcceptsImages);
            var chat = app.Chat;
            chat.ChooseModel("paraframes/qwen-coder");

            dialogs.Folders.Enqueue(work);
            chat.Draft = "Say hello";
            await chat.SubmitAsync();
            Assert.Null(chat.Notice);
            Assert.Equal(WorkspacePath.Normalize(work), chat.Folder);
            Assert.NotNull(chat.SelectedSessionID);
            await AsyncPump.Until("the streamed reply", () => !chat.IsRunning && chat.Turns.Any(turn => turn.IsAgent && turn.ReplyText.Length > 0), 60,
                () => $"notice={chat.Notice} running={chat.IsRunning} turns={string.Join(" | ", chat.Turns.Select(turn => $"{turn.Kind}:{turn.Text}{turn.ReplyText}:{string.Join(",", turn.Errors)}"))} failure={chat.Failure}");
            var hello = chat.Turns.Last(turn => turn.IsAgent);
            Assert.Equal("Hello **from** the mock model.", hello.ReplyText);
            Assert.Contains(hello.ReplyBlocks, block => block is Markdown.Block.Paragraph);
            Assert.Equal("qwen-coder", hello.ModelName);
            Assert.True(hello.ShowFooter);
            Assert.Equal("Say hello", chat.Turns.First(turn => turn.IsUser).Text);
            await AsyncPump.Until("the session in the sidebar", () => chat.SidebarItems.Any(item => item is SidebarSession { Title: "Say hello" }));

            chat.Draft = "please use a tool";
            await chat.SubmitAsync();
            await AsyncPump.Until("the approval card", () => chat.ActivePermission is not null, 60);
            var request = chat.ActivePermission!;
            Assert.Equal("Run a command", request.Title);
            Assert.Contains("echo hello-from-windows", request.Resources);
            Assert.Contains(chat.SidebarItems, item => item is SidebarSession { NeedsApproval: true });
            await chat.AnswerAsync(request, PermissionDecision.Once);
            await AsyncPump.Until("the reply after the command", () => !chat.IsRunning && chat.Turns.Any(turn => turn.ReplyText == "All done."), 60);
            var worked = chat.Turns.Last(turn => turn.IsAgent);
            var step = worked.Steps.Single(item => item.IsTool);
            Assert.Equal(("Ran", "echo hello-from-windows", true), (step.Verb, step.Detail, step.DetailIsCode));
            Assert.Contains("hello-from-windows", step.TechnicalOutput, StringComparison.Ordinal);
            Assert.StartsWith("Worked for", worked.Summary, StringComparison.Ordinal);
            Assert.EndsWith("1 step", worked.Summary, StringComparison.Ordinal);

            chat.AttachData(TinyPng, "Pasted image.png");
            await AsyncPump.Until("the attachment", () => chat.Attachments.Count == 1 && chat.PreparingImages == 0);
            Assert.Equal("qwen-coder can't see images. Pick a model that can, such as gpt-5.", chat.ImageNote);
            Assert.False(chat.CanSend);
            chat.ChooseModel("paraframes/gpt-5");
            chat.Draft = "What is in this picture?";
            Assert.True(chat.CanSend);
            await chat.SubmitAsync();
            await AsyncPump.Until("the reply about the image", () => !chat.IsRunning && chat.Turns.Any(turn => turn.ReplyText == "I can see the image you attached."), 60);
            var asked = chat.Turns.Last(turn => turn.IsUser);
            Assert.Equal("What is in this picture?", asked.Text);
            Assert.Equal(TinyPng, asked.Attachments.Single().Data);
            Assert.Equal("gpt-5", chat.Turns.Last(turn => turn.IsAgent).ModelName);

            var sessionID = chat.SelectedSessionID!;
            chat.NewSession();
            Assert.Empty(chat.Turns);
            await app.OpenSessionAsync(sessionID, chat.Folder!);
            await AsyncPump.Until("the reloaded conversation", () => chat.Turns.Count >= 6);
            Assert.Equal(["Say hello", "please use a tool", "What is in this picture?"], chat.Turns.Where(turn => turn.IsUser).Select(turn => turn.Text));
            Assert.Equal(TinyPng, chat.Turns.Last(turn => turn.IsUser).Attachments.Single().Data);

            await app.SignOutAsync();
            Assert.Equal(AppPhase.SignedOut, app.Phase);
            Assert.False(app.Engine.IsRunning);
            var revoked = await Assert.ThrowsAsync<SeyaliException>(() => new ConsoleClient(new Uri(ConsoleUrl!), key).MeAsync());
            Assert.Equal(SeyaliErrorKind.SignedOut, revoked.Kind);
        }
        finally
        {
            app.Shutdown();
            await Task.Delay(500);
            try
            {
                if (System.Environment.GetEnvironmentVariable("SEYALI_TEST_KEEP") is null) Directory.Delete(root, recursive: true);
                else await System.Console.Error.WriteLineAsync($"Kept {root}");
            }
            catch (IOException)
            {
            }
        }
    });
}
