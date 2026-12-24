using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Platform;
using SeyaliCore.ViewModels;

namespace SeyaliCore.Tests;

public sealed class ChatViewModelTests : IDisposable
{
    private readonly string root = TestEnvironment.TemporaryRoot();
    private readonly RoutedTransport engine = new();
    private readonly FakeDialogs dialogs = new();
    private readonly FakeImageCodec codec = new();
    private readonly string work;
    private int created;

    public ChatViewModelTests()
    {
        work = Directory.CreateDirectory(Path.Combine(root, "work")).FullName;
        engine.On("GET", "/api/session", "{\"data\":[]}");
        engine.On("GET", "/api/model", "{\"data\":[]}");
        engine.On("GET", "/api/command", "{\"data\":[{\"name\":\"review\"}]}");
        engine.On("POST", "/api/session", request =>
        {
            created++;
            var body = request.BodyJson!;
            var session = new JsonObject
            {
                ["id"] = $"ses_{created}", ["title"] = body.Str("title"), ["model"] = body["model"]?.DeepClone(),
                ["location"] = body["location"]?.DeepClone(), ["time"] = new JsonObject { ["created"] = 1, ["updated"] = 1 },
            };
            return Ok(new JsonObject { ["data"] = session });
        });
        foreach (var id in new[] { "ses_1", "ses_2" })
        {
            engine.On("POST", $"/api/session/{id}/prompt", "{\"data\":{\"id\":\"msg_u\",\"type\":\"user\"}}");
            engine.On("POST", $"/api/session/{id}/command", "{}");
            engine.On("GET", $"/api/session/{id}/message", "{\"data\":[]}");
            engine.On("GET", $"/api/session/{id}/permission", "{\"data\":[]}");
        }
    }

    public void Dispose() => Directory.Delete(root, recursive: true);

    private static HttpReply Ok(JsonNode body) => new(200, Encoding.UTF8.GetBytes(body.ToJsonString()), new Dictionary<string, string>());

    private (ChatViewModel Chat, AppEnvironment Env) Make(params ModelOption[] models)
    {
        var env = TestEnvironment.Make(root, dialogs, codec: codec) with { Dispatcher = new ContextDispatcher(SynchronizationContext.Current!) };
        var controller = new EngineController(env.Launcher, env.Dispatcher);
        controller.Connect(new EngineClient(new Uri("http://127.0.0.1:41000"), "pw", engine), "test");
        var chat = new ChatViewModel(env, controller);
        chat.Attach(() => models.Length > 0 ? models : [ImageAttachmentsTests.Option("qwen-coder", false, isDefault: true), ImageAttachmentsTests.Option("gpt-5", true)]);
        return (chat, env);
    }

    private static EngineEvent Event(string type, string data) => new("e", type, JsonNode.Parse(data)!);

    [Fact]
    public void WithoutAFolderSendAsksForOneThenCreatesTheSessionWithTheChosenModel() => AsyncPump.Run(async _ =>
    {
        var (chat, env) = Make();
        Assert.Equal("paraframes/qwen-coder", chat.SelectedModelID);
        chat.Draft = "Fix the login page\nand add a test";
        Assert.True(chat.CanSend);
        dialogs.Folders.Enqueue(work);
        await chat.SubmitAsync();
        Assert.Equal(work, chat.Folder);
        Assert.Equal("ses_1", chat.SelectedSessionID);
        Assert.Equal("", chat.Draft);
        var create = engine.Requests.First(request => request.Method == "POST" && request.Url.AbsolutePath == "/api/session");
        JsonAssert.Same($"{{\"title\":\"Fix the login page\",\"model\":{{\"id\":\"qwen-coder\",\"providerID\":\"paraframes\"}},\"location\":{{\"directory\":{JsonValue.Create(work).ToJsonString()}}}}}", create.BodyJson);
        var prompt = engine.Requests.First(request => request.Url.AbsolutePath == "/api/session/ses_1/prompt");
        JsonAssert.Same("{\"text\":\"Fix the login page\\nand add a test\"}", prompt.BodyJson);
        Assert.Equal([work], env.Settings.LoadWorkspaces(env.Paths.HomeDirectory).Paths);
        Assert.Contains(chat.SidebarItems, item => item is SidebarSession { Value.Id: "ses_1", IsSelected: true });
    });

    [Fact]
    public void StreamsIntoTheSameRowAndFoldsStepsWhenDone() => AsyncPump.Run(async _ =>
    {
        var (chat, _) = Make();
        await chat.AddFolderAsync(work);
        chat.Draft = "Hello";
        await chat.SendAsync();
        chat.Handle(Event("session.inbox.enqueued", "{\"sessionID\":\"ses_1\",\"inboxID\":\"msg_u\",\"item\":{\"type\":\"user\",\"payload\":{\"text\":\"Hello\"}}}"));
        chat.Handle(Event("session.execution.started", "{\"sessionID\":\"ses_1\"}"));
        Assert.True(chat.IsRunning);
        Assert.Equal(SendButtonMode.Stop, chat.SendMode);
        Assert.True(chat.ShowWorkingRow);
        chat.Handle(Event("session.tool.called", "{\"sessionID\":\"ses_1\",\"assistantMessageID\":\"msg_a\",\"id\":\"call_1\",\"name\":\"shell\",\"input\":{\"command\":\"ls\"}}"));
        chat.Handle(Event("session.text.delta", "{\"sessionID\":\"ses_1\",\"assistantMessageID\":\"msg_a\",\"ordinal\":0,\"delta\":\"Hi\"}"));
        var row = chat.Turns[^1];
        Assert.True(row.Live);
        Assert.Equal("Running", row.Steps[0].Verb);
        chat.Handle(Event("session.text.delta", "{\"sessionID\":\"ses_1\",\"assistantMessageID\":\"msg_a\",\"ordinal\":0,\"delta\":\" there\"}"));
        Assert.Same(row, chat.Turns[^1]);
        Assert.Equal("Hi there", row.ReplyText);
        chat.Handle(Event("session.execution.succeeded", "{\"sessionID\":\"ses_1\"}"));
        Assert.False(chat.IsRunning);
        Assert.False(row.Live);
        Assert.True(row.ShowFooter);
        Assert.StartsWith("Worked", row.Summary, StringComparison.Ordinal);
        Assert.Equal([ChatTurnKind.User, ChatTurnKind.Agent], chat.Turns.Select(turn => turn.Kind));
    });

    [Fact]
    public void AsksForApprovalWhereThePersonActsAndNotifiesForOtherSessions() => AsyncPump.Run(async _ =>
    {
        var (chat, env) = Make();
        await chat.AddFolderAsync(work);
        chat.Draft = "Run it";
        await chat.SendAsync();
        engine.On("POST", "/api/session/ses_1/permission/per_1/reply", "{}");
        chat.Handle(Event("permission.asked", "{\"id\":\"per_1\",\"sessionID\":\"ses_1\",\"action\":\"shell\",\"resources\":[\"rm -rf build\"]}"));
        Assert.Equal("Run a command", chat.ActivePermission?.Title);
        chat.Handle(Event("permission.asked", "{\"id\":\"per_2\",\"sessionID\":\"ses_other\",\"action\":\"edit\",\"resources\":[\"a.txt\"]}"));
        Assert.Equal("per_1", chat.ActivePermission?.Id);
        Assert.Single(((SilentNotifier)env.Notifier).Sent);
        await chat.AnswerAsync(chat.ActivePermission!, PermissionDecision.Once);
        Assert.Null(chat.ActivePermission);
        JsonAssert.Same("{\"decision\":\"once\"}", engine.Requests.Last(request => request.Url.AbsolutePath.EndsWith("/reply", StringComparison.Ordinal)).BodyJson);
        chat.Handle(Event("session.execution.succeeded", "{\"sessionID\":\"ses_other\"}"));
        Assert.Empty(chat.Permissions);
    });

    [Fact]
    public void ImagesWaitForAModelThatCanSeeThemAndGoAsDataUrls() => AsyncPump.Run(async _ =>
    {
        var (chat, _) = Make();
        await chat.AddFolderAsync(work);
        codec.Probes[7] = new ImageProbe(10, 10, 1, false);
        await chat.Prepare([.. Enumerable.Range(0, 11).Select(i => (Func<Task<ComposerImage>>)(() => Task.FromResult(new ComposerImage($"shot{i}.png", "image/png", [0x89, 7], 10, 10))))]);
        Assert.Equal(10, chat.Attachments.Count);
        Assert.Equal("A message can have at most 10 images.", chat.AttachmentProblem);
        foreach (var image in chat.Attachments.Skip(1).ToList()) chat.RemoveAttachment(image.Id);
        Assert.Equal("qwen-coder can't see images. Pick a model that can, such as gpt-5.", chat.ImageNote);
        Assert.False(chat.CanSend);
        chat.ChooseModel("paraframes/gpt-5");
        Assert.Null(chat.ImageNote);
        Assert.True(chat.CanSend);
        await chat.SubmitAsync();
        var prompt = engine.Requests.First(request => request.Url.AbsolutePath == "/api/session/ses_1/prompt");
        Assert.Equal("data:image/png;base64,iQc=", prompt.BodyJson.Get("files").AsArrayOrNull()![0].Str("uri"));
        Assert.Empty(chat.Attachments);
    });

    [Fact]
    public void AFailedSendKeepsTheDraftAndTheImagesAndSaysWhy() => AsyncPump.Run(async _ =>
    {
        var (chat, _) = Make();
        await chat.AddFolderAsync(work);
        engine.On("POST", "/api/session/ses_1/prompt", "{\"_tag\":\"BudgetError\",\"message\":\"Your monthly budget is used up.\"}", 402);
        chat.ChooseModel("paraframes/gpt-5");
        chat.AttachData([1, 2, 3], "x.png");
        codec.Probes[3] = new ImageProbe(10, 10, 1, false);
        await AsyncPump.Until("the image", () => chat.Attachments.Count == 1 || chat.AttachmentProblem is not null);
        chat.Draft = "Look at this";
        await chat.SendAsync();
        Assert.Equal("Look at this", chat.Draft);
        Assert.Single(chat.Attachments);
        Assert.Equal("The message was not sent: Your monthly budget is used up.", chat.Notice);
    });

    [Fact]
    public void AKnownSlashCommandRunsTheCommand() => AsyncPump.Run(async _ =>
    {
        var (chat, _) = Make();
        await chat.AddFolderAsync(work);
        await chat.RefreshCommandsAsync();
        chat.Draft = "/review the auth module";
        await chat.SendAsync();
        JsonAssert.Same("{\"name\":\"review\",\"text\":\"the auth module\"}", engine.Requests.Single(request => request.Url.AbsolutePath == "/api/session/ses_1/command").BodyJson);
    });

    [Fact]
    public void TypingSlashAndAtFillsTheMenusAndSendsMentions() => AsyncPump.Run(async _ =>
    {
        engine.On("GET", "/api/command", System.Text.Encoding.UTF8.GetString(Fixture.Data("engine-command-list.json")));
        engine.On("GET", "/api/skill", System.Text.Encoding.UTF8.GetString(Fixture.Data("engine-skill-list.json")));
        engine.On("GET", "/api/agent", System.Text.Encoding.UTF8.GetString(Fixture.Data("engine-agent-list.json")));
        engine.On("GET", "/api/reference", System.Text.Encoding.UTF8.GetString(Fixture.Data("engine-reference-list.json")));
        engine.On("GET", "/api/experimental/config/imported", System.Text.Encoding.UTF8.GetString(Fixture.Data("engine-imported-commands.json")));
        engine.On("GET", "/api/fs/find", System.Text.Encoding.UTF8.GetString(Fixture.Data("engine-fs-find.json")));
        var (chat, _) = Make();
        await chat.AddFolderAsync(work);
        await chat.RefreshCommandsAsync();
        void Type(string text)
        {
            foreach (var character in text)
            {
                chat.Draft += character;
                chat.ComposerCaretMoved(chat.Draft.Length, chat.Draft);
            }
        }

        Type("/");
        Assert.Equal(ComposerTrigger.Command, chat.Menu.Trigger);
        Assert.Contains(chat.Menu.Items, row => row.Name == "new" && row.Kind == ComposerSuggestionKind.Action);
        Type("brand");
        Assert.Equal("brand-voice", chat.Menu.Selection?.Name);
        chat.AcceptMenuSelection();
        Assert.Equal("/brand-voice ", chat.Draft);
        Assert.Equal(13, chat.CaretPosition);
        Type("Check ");
        Type("@auth");
        Assert.True(chat.Menu.Searching);
        await AsyncPump.Until("the file search", () => !chat.Menu.Searching);
        Assert.Equal("src/auth.ts", chat.Menu.Selection?.Name);
        chat.MoveMenuHighlight(1);
        chat.MoveMenuHighlight(-1);
        chat.AcceptMenuSelection();
        Type("with @res");
        chat.AcceptMenuSelection();
        Assert.Equal("/brand-voice Check @src/auth.ts with @researcher ", chat.Draft);

        chat.Draft = "pasted @x";
        chat.ComposerCaretMoved(chat.Draft.Length, chat.Draft);
        Assert.False(chat.Menu.IsOpen);
        chat.Draft = "/brand-voice Check @src/auth.ts with @researcher ";
        Assert.Empty(chat.Composer.Tokens);

        chat.Draft = "";
        Type("@res");
        chat.AcceptMenuSelection();
        Type("look at ");
        await chat.SendAsync();
        JsonAssert.Same("{\"text\":\"@researcher look at\",\"agents\":[{\"name\":\"researcher\",\"mention\":{\"start\":0,\"end\":11,\"text\":\"@researcher\"}}]}",
            engine.Requests.Last(request => request.Url.AbsolutePath == "/api/session/ses_1/prompt").BodyJson);

        Type("/");
        chat.AcceptMenuSelection();
        Assert.Equal("/init ", chat.Draft);
        Assert.Equal("init", chat.DraftCommand?.Name);
        chat.Draft = "";
        Type("/new");
        chat.AcceptMenuSelection();
        Assert.Null(chat.SelectedSessionID);
        Assert.Equal("", chat.Draft);
    });

    [Fact]
    public void TheSidebarListsFoldersSessionsAndFoldersThatAreGone() => AsyncPump.Run(async _ =>
    {
        var other = Directory.CreateDirectory(Path.Combine(root, "other")).FullName;
        engine.On("GET", "/api/session", request =>
        {
            var directory = System.Web.HttpUtility.ParseQueryString(request.Url.Query)["directory"];
            var sessions = directory == work
                ? "[{\"id\":\"ses_9\",\"title\":\"Tidy CSS\",\"time\":{\"created\":1,\"updated\":1,\"busy\":5,\"idle\":2}},{\"id\":\"ses_child\",\"parentID\":\"ses_9\",\"time\":{\"created\":1,\"updated\":1}}]"
                : "[]";
            return new HttpReply(200, Encoding.UTF8.GetBytes($"{{\"data\":{sessions}}}"), new Dictionary<string, string>());
        });
        var (chat, _) = Make();
        await chat.AddFolderAsync(work);
        await chat.AddFolderAsync(other);
        Assert.Equal(other, chat.Folder);
        Assert.Equal(["w:" + work, "s:ses_9", "w:" + other, "e:" + other], chat.SidebarItems.Select(item => item.Key));
        Assert.True(((SidebarSession)chat.SidebarItems[1]).IsBusy);
        Directory.Delete(other);
        await chat.CheckWorkspacesOnDiskAsync();
        Assert.True(((SidebarWorkspace)chat.SidebarItems.Single(item => item.Key == "w:" + other)).IsMissing);
        await chat.RemoveWorkspaceAsync(other);
        Assert.Equal(work, chat.Folder);
        await chat.ToggleExpandedAsync(work);
        Assert.Equal(["w:" + work], chat.SidebarItems.Select(item => item.Key));
    });
}

public sealed class AppViewModelTests : IDisposable
{
    private readonly string root = TestEnvironment.TemporaryRoot();
    private static readonly Uri ConsoleUrl = new("https://seyali-admin.internal.paraframes.org");

    public void Dispose() => Directory.Delete(root, recursive: true);

    private static IEnumerable<byte[]> SignedInReplies() =>
        new[] { "console-exchange.json", "console-me.json", "console-orgs.json", "console-desktop-config.json", "console-llm-providers.json" }.Select(Fixture.Data);

    private static FakeTransport SignedInConsole()
    {
        var console = new FakeTransport();
        foreach (var reply in SignedInReplies()) console.Enqueue(reply);
        return console;
    }

    [Fact]
    public void SignsInFromTheBrowsersLinkKeepsTheKeyAndSignsOut() => AsyncPump.Run(async pump =>
    {
        var console = SignedInConsole();
        var dialogs = new FakeDialogs();
        var env = TestEnvironment.Make(root, dialogs, console: () => console) with { Dispatcher = new ContextDispatcher(pump) };
        var app = new AppViewModel(env);
        await app.LaunchAsync();
        Assert.Equal(AppPhase.SignedOut, app.Phase);
        Assert.Equal("seyali.canoe-ai.com", app.ConsoleHost);
        app.SignIn();
        Assert.Equal("https://seyali.canoe-ai.com/desktop/sign-in?desktopScheme=seyali-agent", dialogs.Opened.Single().ToString());
        Assert.True(app.WaitingForBrowser);
        await app.HandleCallbackAsync(Fixture.Text("sign-in-callback.txt").Trim());
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/auth/desktop-handoff/exchange", console.Recorded[0].Url.ToString());
        Assert.Equal("seyali-admin.internal.paraframes.org", app.ConsoleHost);
        Assert.Null(app.SignInError);
        Assert.Equal(AppPhase.Ready, app.Phase);
        Assert.False(app.WaitingForBrowser);
        Assert.Equal("sey_EXAMPLEpersonalkey", env.Secrets.Read("https://seyali-admin.internal.paraframes.org"));
        Assert.Equal("ParaFrames", app.OrganizationName);
        Assert.Equal(["paraframes/qwen-coder", "paraframes/gpt-5", "paraframes/claude-opus"], app.ModelOptions.Select(option => option.Id));
        Assert.Equal("paraframes/qwen-coder", app.Chat.SelectedModelID);
        Assert.IsType<EngineState.Failed>(app.EngineState);
        Assert.StartsWith("Seyali Agent is missing its engine", app.EngineProblem, StringComparison.Ordinal);

        console.Enqueue("{\"success\":true}");
        await app.SignOutAsync();
        Assert.Equal(AppPhase.SignedOut, app.Phase);
        Assert.Null(env.Secrets.Read("https://seyali-admin.internal.paraframes.org"));
        Assert.Null(env.Settings.SignedInConsole);
        Assert.Equal("POST /api/den/api/auth/sign-out", console.Calls[^1]);
        Assert.Equal("https://seyali-admin.internal.paraframes.org/", app.ConsolePreference.Console().ToString());
        Assert.Equal(new AppViewModel(env).ConsolePreference.Console(), ConsoleUrl);
    });

    [Fact]
    public void APastedCodeSignsInAndALinkForAnotherConsoleIsRefused() => AsyncPump.Run(async pump =>
    {
        var console = SignedInConsole();
        var env = TestEnvironment.Make(root, console: () => console) with { Dispatcher = new ContextDispatcher(pump) };
        var app = new AppViewModel(env);
        await app.LaunchAsync();
        await app.HandleCallbackAsync("seyali-agent://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fevil.example.org");
        Assert.Equal("This sign-in link is for another console (https://evil.example.org). Sign in again.", app.SignInError);
        await app.SignInWithCodeAsync("not-a-code");
        Assert.Equal("That sign-in code is not valid. Sign in again.", app.SignInError);
        await app.SignInWithCodeAsync(" sgr_abcdefghijklmnop ");
        Assert.Equal(AppPhase.Ready, app.Phase);
        JsonAssert.Same("{\"grant\":\"sgr_abcdefghijklmnop\"}", console.Recorded[0].BodyJson);
        Assert.Equal("https://seyali.canoe-ai.com/api/den/v1/auth/desktop-handoff/exchange", console.Recorded[0].Url.ToString());
    });

    [Fact]
    public void ARevokedKeySignsTheAppOutWithAPlainSentence() => AsyncPump.Run(async pump =>
    {
        var console = new FakeTransport();
        console.Enqueue("{\"error\":\"invalid_token\",\"message\":\"Sign in again\"}", 401);
        var env = TestEnvironment.Make(root, console: () => console) with { Dispatcher = new ContextDispatcher(pump) };
        env.Settings.SignedInConsole = ConsoleUrl;
        env.Secrets.Save("https://seyali-admin.internal.paraframes.org", "sey_old");
        var app = new AppViewModel(env);
        await app.LaunchAsync();
        Assert.Equal(AppPhase.SignedOut, app.Phase);
        Assert.Equal("Your sign-in has ended. Sign in again.", app.SignInError);
        Assert.Null(env.Secrets.Read("https://seyali-admin.internal.paraframes.org"));
    });

    [Fact]
    public void AManagedConsoleAddressWinsAndIsNotOverwritten()
    {
        var settings = new AppSettings(new MemorySettingsStore(new Dictionary<string, string> { [AppSettings.ConsoleUrlKey] = "https://console.example.org" }));
        Assert.True(settings.ConsoleUrlIsManaged);
        settings.MigrateConsole();
        settings.Console.Remember(new Uri("https://elsewhere.example.org"));
        Assert.True(settings.Console.Preference.IsOverridden);
        Assert.Equal("https://console.example.org/", settings.Console.Preference.Console().ToString());
    }

    [Fact]
    public void APolicyPinsSignInToItsConsole() => AsyncPump.Run(async pump =>
    {
        var console = SignedInConsole();
        var dialogs = new FakeDialogs();
        var env = TestEnvironment.Make(root, dialogs, console: () => console) with
        {
            Settings = new AppSettings(new MemorySettingsStore(new Dictionary<string, string> { [AppSettings.ConsoleUrlKey] = "https://seyali.canoe-ai.com" })),
            Dispatcher = new ContextDispatcher(pump),
        };
        var app = new AppViewModel(env);
        await app.LaunchAsync();
        Assert.True(app.ConsoleIsManaged);
        Assert.False(app.CanChooseServer);
        await app.HandleCallbackAsync(Fixture.Text("sign-in-callback.txt").Trim());
        Assert.Equal("This sign-in link is for another console (https://seyali-admin.internal.paraframes.org). Sign in again.", app.SignInError);
        Assert.Empty(console.Recorded);
    });

    [Fact]
    public void AnExistingInstallSignedInToTheInternalConsoleKeepsIt() => AsyncPump.Run(async pump =>
    {
        var console = new FakeTransport();
        console.Enqueue(Fixture.Data("console-me.json"));
        console.Enqueue(Fixture.Data("console-orgs.json"));
        var store = new MemorySettingsStore();
        store.Set(AppSettings.ConsoleUrlKey, "https://seyali-admin.internal.paraframes.org");
        var env = TestEnvironment.Make(root, console: () => console) with { Settings = new AppSettings(store), Dispatcher = new ContextDispatcher(pump) };
        env.Settings.SignedInConsole = ConsoleUrl;
        env.Secrets.Save("https://seyali-admin.internal.paraframes.org", "sey_old");
        var app = new AppViewModel(env);
        Assert.Null(store.Get(AppSettings.ConsoleUrlKey));
        Assert.False(app.ConsoleIsManaged, "the address older versions saved is not a policy");
        Assert.Equal(ConsoleUrl, app.ConsolePreference.Console());
        await app.LaunchAsync();
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/me", console.Recorded[0].Url.ToString());
        Assert.Equal([ConsoleChoice.PublicConsole, ConsoleChoice.InternalConsole, ConsoleChoice.Custom], app.ConsoleChoiceOptions);

        var signedOut = new MemorySettingsStore();
        signedOut.Set(AppSettings.ConsoleUrlKey, "console.example.org");
        var kept = new AppSettings(signedOut);
        kept.MigrateConsole();
        Assert.Equal("https://console.example.org/", kept.Console.Preference.Console().ToString());

        var fresh = new AppSettings(new MemorySettingsStore());
        fresh.MigrateConsole();
        Assert.Equal("https://seyali.canoe-ai.com/", fresh.Console.Preference.Console().ToString());
        fresh.Console.Remember(new Uri("https://seyali.canoe-ai.com"));
        fresh.Store.Set(ConsoleSettings.VersionKey, "1");
        fresh.MigrateConsole();
        Assert.Equal("https://seyali.canoe-ai.com/", fresh.Console.Preference.Console().ToString());
    });

    [Fact]
    public void APastedCodeFromTheInternalConsoleSignsStaffInThere() => AsyncPump.Run(async pump =>
    {
        var console = new FakeTransport();
        console.Enqueue("{\"error\":\"invalid_grant\",\"message\":\"This sign-in code has expired or was already used. Sign in again.\"}", 400);
        foreach (var reply in SignedInReplies()) console.Enqueue(reply);
        var env = TestEnvironment.Make(root, console: () => console) with { Dispatcher = new ContextDispatcher(pump) };
        var app = new AppViewModel(env);
        await app.LaunchAsync();
        await app.SignInWithCodeAsync("sgr_abcdefghijklmnop");
        Assert.Null(app.SignInError);
        Assert.Equal(AppPhase.Ready, app.Phase);
        Assert.Equal(["https://seyali.canoe-ai.com/api/den/v1/auth/desktop-handoff/exchange", "https://seyali-admin.internal.paraframes.org/api/den/v1/auth/desktop-handoff/exchange"],
            console.Recorded.Take(2).Select(request => request.Url.ToString()));
        Assert.Equal("sey_EXAMPLEpersonalkey", env.Secrets.Read("https://seyali-admin.internal.paraframes.org"));
        Assert.Equal(ConsoleUrl, env.Settings.Console.Preference.Remembered);
    });

    [Fact]
    public void ASuspendedOrganizationIsSaidInPlainWords() => AsyncPump.Run(async pump =>
    {
        var console = new FakeTransport();
        console.Enqueue("{\"error\":\"This organization is suspended. Contact ParaFrames support to restore it.\",\"code\":\"organization_unavailable\",\"message\":\"This organization is suspended. Contact ParaFrames support to restore it.\"}", 403);
        var env = TestEnvironment.Make(root, console: () => console) with { Dispatcher = new ContextDispatcher(pump) };
        var app = new AppViewModel(env);
        await app.LaunchAsync();
        await app.SignInWithCodeAsync("sgr_abcdefghijklmnop");
        Assert.Equal("Your organization is suspended. Contact your administrator.", app.SignInError);
        Assert.Single(console.Recorded);
    });

    [Fact]
    public void TheOrganizationComesFromMe()
    {
        var me = new ConsoleMe(new ConsoleUser("mem_1", "a@b.example", "A"), new ConsoleMe.SessionInfo("org_cust2"));
        var orgs = new ConsoleOrgs([new ConsoleOrgs.Entry("org_cust1", "one", "One", "owner"), new ConsoleOrgs.Entry("org_cust2", "two", "Two", "member")], null);
        Assert.Equal(new ConsoleOrganization("org_cust2", "two", "Two"), AppViewModel.Organization(me, orgs, null));
        Assert.Equal(new ConsoleOrganization("org_cust2", "two", "Two"), AppViewModel.Organization(me, null, new ConsoleOrganization("org_cust2", "two", "Two")));
        Assert.Equal("org_cust1", AppViewModel.Organization(new ConsoleMe(me.User), orgs, null)?.Id);
    }

    [Fact]
    public void SettingsSurviveARestartOnDisk()
    {
        var file = Path.Combine(root, "settings.json");
        var first = new AppSettings(new JsonFileSettingsStore(file));
        first.Account = new SavedAccount(new ConsoleUser("u1", "dev@paraframes.org", "Dev"), new ConsoleOrganization("org", "pf", "ParaFrames"));
        first.SaveWorkspaces(new WorkspaceList(["/Users/dev/a"], ["/Users/dev/a"], "/Users/dev/a", "/Users/dev", PathStyle.Posix));
        first.SetLastModel("paraframes/gpt-5", "u1");
        var runner = first.RunnerId;
        var second = new AppSettings(new JsonFileSettingsStore(file));
        Assert.Equal("Dev", second.Account?.User.Name);
        Assert.Equal(["/Users/dev/a"], second.LoadWorkspaces("/Users/dev").Paths);
        Assert.Equal("paraframes/gpt-5", second.LastModel("u1"));
        Assert.Null(second.LastModel("u2"));
        Assert.Equal(runner, second.RunnerId);
    }
}

public sealed class ConsoleFeatureTests
{
    [Fact]
    public void TheAutomationFormSaysWhatToFixFirst()
    {
        var now = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);
        var draft = new AutomationDraftViewModel([ImageAttachmentsTests.Option("qwen-coder", false, isDefault: true)], now, "Europe/Berlin");
        Assert.Null(draft.Problem);
        Assert.False(draft.CanCreate);
        draft.Name = "Morning check";
        Assert.Equal("Write the instructions.", draft.Problem);
        draft.Instructions = "Check the build.";
        Assert.True(draft.CanCreate);
        draft.Kind = ScheduleKind.Weekly;
        foreach (var day in draft.Days.ToList()) draft.ToggleDay(day);
        Assert.Equal("Pick at least one day.", draft.Problem);
        draft.ToggleDay(3);
        draft.Time = new TimeSpan(7, 45, 0);
        Assert.Equal(new AutomationSchedule.Weekly("Europe/Berlin", [3], 7, 45), draft.Draft!.Schedule);
        Assert.Equal(new AutomationModelRef("lpr_seyali", "qwen-coder"), draft.Draft.Action.Model);
        draft.Kind = ScheduleKind.Once;
        draft.RunAt = now.AddHours(-1);
        Assert.Equal("Pick a time in the future.", draft.Problem);
    }

    [Fact]
    public void TheArtifactPageGetsItsAnswersThroughTheRelay() => AsyncPump.Run(async pump =>
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("mcp-initialize.json"));
        transport.Enqueue("", 202);
        transport.Enqueue(Fixture.Data("mcp-tools-list.json"));
        transport.Enqueue(Fixture.Data("mcp-open-app.json"));
        transport.Enqueue(Fixture.Data("mcp-resources-read.json"));
        var root = TestEnvironment.TemporaryRoot();
        var console = new FakeTransport();
        console.Enqueue(Fixture.Data("console-exchange.json"));
        foreach (var name in new[] { "console-me.json", "console-orgs.json", "console-desktop-config.json", "console-llm-providers.json" }) console.Enqueue(Fixture.Data(name));
        console.Enqueue(Fixture.Data("console-mcp-apps.json"));
        var app = new AppViewModel(TestEnvironment.Make(root, console: () => new RecordingSplit(console, transport)) with { Dispatcher = new ContextDispatcher(pump) });
        await app.LaunchAsync();
        await app.SignInWithCodeAsync("sgr_abcdefghijklmnop");
        await app.Artifacts.RefreshAsync();
        var artifact = app.Artifacts.Items.Single();
        await app.Artifacts.OpenAsync(artifact);
        Assert.Null(app.Artifacts.OpenError);
        Assert.Contains("srcdoc=", app.Artifacts.OpenedHtml, StringComparison.Ordinal);
        var context = new JsonObject { ["theme"] = "dark" };
        var initialized = JsonNode.Parse(await app.Artifacts.RelayAsync("{\"ticket\":1,\"message\":\"{\\\"jsonrpc\\\":\\\"2.0\\\",\\\"id\\\":1,\\\"method\\\":\\\"ui/initialize\\\",\\\"params\\\":{}}\"}", context, _ => Task.FromResult(false)))!;
        Assert.Equal(1, initialized["ticket"]!.GetValue<int>());
        Assert.Equal("Seyali Agent", JsonNode.Parse(initialized.Str("reply")!).Get("hostInfo").Str("name"));
        var deliveries = JsonNode.Parse(await app.Artifacts.RelayAsync("{\"ticket\":2,\"message\":\"{\\\"jsonrpc\\\":\\\"2.0\\\",\\\"method\\\":\\\"ui/notifications/initialized\\\"}\"}", context, _ => Task.FromResult(false)))!;
        Assert.Equal(2, JsonNode.Parse(deliveries.Str("reply")!)!.AsArray().Count);
        var refused = JsonNode.Parse(await app.Artifacts.RelayAsync("{\"ticket\":3,\"message\":\"{\\\"jsonrpc\\\":\\\"2.0\\\",\\\"id\\\":2,\\\"method\\\":\\\"ui/open-link\\\"}\"}", context, _ => Task.FromResult(false)))!;
        Assert.Equal(-32601, JsonNode.Parse(refused.Str("error")!).Get("code").AsInt());
        Directory.Delete(root, recursive: true);
    });

    /// <summary>Sends MCP calls to one transport and the rest of the console API to another.</summary>
    private sealed class RecordingSplit(IHttpTransport console, IHttpTransport mcp) : IHttpTransport
    {
        public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default) =>
            request.Url.AbsolutePath.StartsWith("/mcp/", StringComparison.Ordinal) ? mcp.SendAsync(request, cancellationToken) : console.SendAsync(request, cancellationToken);
    }
}
