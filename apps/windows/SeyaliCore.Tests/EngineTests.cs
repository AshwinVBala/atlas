using System.Text.Json;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Tests;

public sealed class EngineTests
{
    private static readonly Uri Base = new("http://127.0.0.1:41000");

    [Fact]
    public void BuildsTheMinimalEngineEnvironmentLikeTheMacApp()
    {
        var configuration = new EngineProcessConfiguration
        {
            Executable = "/Applications/Seyali Agent.app/Contents/MacOS/seyali",
            Console = new Uri("https://seyali-admin.internal.paraframes.org"),
            ApiKey = "sey_key",
            Password = "pw",
            SupportDirectory = "/Users/dev/Library/Application Support/Seyali Agent/engine",
            HomeDirectory = "/Users/dev",
            TemporaryDirectory = "/var/folders/xy/T",
            WorkingDirectory = "/Users/dev/Projects/demo",
            UserName = "dev",
            Shell = "/bin/zsh",
        };
        Assert.Equal(["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], configuration.Arguments);
        Assert.Equal(new Dictionary<string, string>
        {
            ["PATH"] = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            ["HOME"] = "/Users/dev",
            ["TMPDIR"] = "/var/folders/xy/T",
            ["LANG"] = "en_US.UTF-8",
            ["USER"] = "dev",
            ["LOGNAME"] = "dev",
            ["SHELL"] = "/bin/zsh",
            ["XDG_CONFIG_HOME"] = "/Users/dev/Library/Application Support/Seyali Agent/engine/config",
            ["XDG_DATA_HOME"] = "/Users/dev/Library/Application Support/Seyali Agent/engine/data",
            ["XDG_CACHE_HOME"] = "/Users/dev/Library/Application Support/Seyali Agent/engine/cache",
            ["XDG_STATE_HOME"] = "/Users/dev/Library/Application Support/Seyali Agent/engine/state",
            ["PARAFRAMES_MODEL_BASE_URL"] = "https://seyali-admin.internal.paraframes.org/v1",
            ["PARAFRAMES_MODEL_API_KEY"] = "sey_key",
            ["OPENCODE_SERVER_PASSWORD"] = "pw",
        }.OrderBy(pair => pair.Key), configuration.Environment.OrderBy(pair => pair.Key));
        Assert.Equal(5, configuration.Directories.Count);
    }

    [Fact]
    public void OnWindowsTheEngineKeepsTheSystemVariablesItNeedsAndNothingElse()
    {
        var inherited = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["Path"] = @"C:\Windows\system32;C:\Program Files\Git\cmd",
            ["SystemRoot"] = @"C:\Windows",
            ["ComSpec"] = @"C:\Windows\system32\cmd.exe",
            ["LOCALAPPDATA"] = @"C:\Users\dev\AppData\Local",
            ["PATHEXT"] = ".COM;.EXE;.BAT;.CMD",
            ["OPENAI_API_KEY"] = "sk-not-for-the-engine",
            ["GITHUB_TOKEN"] = "ghp_not-for-the-engine",
        };
        var configuration = new EngineProcessConfiguration
        {
            Executable = @"C:\Program Files\Seyali Agent\seyali.exe",
            Console = new Uri("https://console.example.org:8443/"),
            ApiKey = "sey_key",
            Password = "pw",
            SupportDirectory = @"C:\Users\dev\AppData\Local\Seyali Agent\engine\",
            HomeDirectory = @"C:\Users\dev",
            TemporaryDirectory = @"C:\Users\dev\AppData\Local\Temp",
            WorkingDirectory = @"C:\Users\dev\Projects\demo",
            UserName = "dev",
            Platform = EnginePlatform.Windows,
            Inherited = inherited,
            ExtraCertificatesFile = @"C:\Users\dev\AppData\Local\Seyali Agent\engine\roots.pem",
        };
        var environment = configuration.Environment;
        Assert.Equal(@"C:\Windows\system32;C:\Program Files\Git\cmd", environment["PATH"]);
        Assert.Equal(@"C:\Windows", environment["SystemRoot"]);
        Assert.Equal(@"C:\Windows\system32\cmd.exe", environment["ComSpec"]);
        Assert.Equal(@"C:\Users\dev", environment["USERPROFILE"]);
        Assert.Equal(@"C:\Users\dev", environment["HOME"]);
        Assert.Equal(@"C:\Users\dev\AppData\Local\Temp", environment["TEMP"]);
        Assert.Equal(@"C:\Users\dev\AppData\Local\Temp", environment["TMP"]);
        Assert.Equal("dev", environment["USERNAME"]);
        Assert.Equal(@"C:\Users\dev\AppData\Local\Seyali Agent\engine\config", environment["XDG_CONFIG_HOME"]);
        Assert.Equal(@"C:\Users\dev\AppData\Local\Seyali Agent\engine\state", environment["XDG_STATE_HOME"]);
        Assert.Equal("https://console.example.org:8443/v1", environment["PARAFRAMES_MODEL_BASE_URL"]);
        Assert.Equal("sey_key", environment["PARAFRAMES_MODEL_API_KEY"]);
        Assert.Equal("pw", environment["OPENCODE_SERVER_PASSWORD"]);
        Assert.Equal("verbatim", environment["BUN_CONFIG_DNS_RESULT_ORDER"]);
        Assert.Equal(@"C:\Users\dev\AppData\Local\Seyali Agent\engine\roots.pem", environment["NODE_EXTRA_CA_CERTS"]);
        Assert.False(environment.ContainsKey("OPENAI_API_KEY"));
        Assert.False(environment.ContainsKey("GITHUB_TOKEN"));
        Assert.False(environment.ContainsKey("TMPDIR"));
        Assert.False(environment.ContainsKey("SHELL"));
    }

    [Fact]
    public void ReadsTheListeningAddress()
    {
        Assert.Equal("http://127.0.0.1:37929/", EngineProcessConfiguration.ListeningUrl("{\"url\":\"http://127.0.0.1:37929\"}\n")?.ToString());
        Assert.Equal("http://127.0.0.1:42529/", EngineProcessConfiguration.ListeningUrl("server listening on http://127.0.0.1:42529")?.ToString());
        Assert.Null(EngineProcessConfiguration.ListeningUrl("{\"url\":\"http://10.0.0.5:80\"}"));
        Assert.Null(EngineProcessConfiguration.ListeningUrl("{\"url\":\"http://127.0.0.1\"}"));
        Assert.Null(EngineProcessConfiguration.ListeningUrl("warming up"));
        var password = EngineProcessConfiguration.RandomPassword();
        Assert.Equal(40, password.Length);
        Assert.NotEqual(password, EngineProcessConfiguration.RandomPassword());
    }

    [Fact]
    public void ModelReferences()
    {
        var reference = EngineModelRef.Parse("paraframes/openai/gpt-5");
        Assert.NotNull(reference);
        Assert.Equal("paraframes", reference.ProviderID);
        Assert.Equal("openai/gpt-5", reference.Id);
        Assert.Null(EngineModelRef.Parse("/x"));
        Assert.Null(EngineModelRef.Parse("paraframes/"));
        JsonAssert.Same("{\"id\":\"openai/gpt-5\",\"providerID\":\"paraframes\"}", JsonSerializer.SerializeToNode(reference, Json.Options));
    }

    [Fact]
    public async Task CreatesSessionsInTheChosenFolder()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("engine-session.json"));
        var client = new EngineClient(Base, "pw", transport);
        var session = await client.CreateSessionAsync("/Users/dev/Projects/demo", model: new EngineModelRef("paraframes", "mock-model"));
        Assert.Equal("Test", session.DisplayTitle);
        Assert.Equal("/Users/dev/Projects/demo", session.Location?.Directory);
        Assert.False(session.IsBusy);
        var request = transport.Recorded[0];
        Assert.Equal("http://127.0.0.1:41000/api/session", request.Url.ToString());
        Assert.Equal("Basic b3BlbmNvZGU6cHc=", request.Header("Authorization"));
        JsonAssert.Same("{\"model\":{\"id\":\"mock-model\",\"providerID\":\"paraframes\"},\"location\":{\"directory\":\"/Users/dev/Projects/demo\"}}", request.BodyJson);
    }

    [Fact]
    public async Task ListsSessionsAndModelsForAFolderWithAwkwardCharacters()
    {
        var transport = new FakeTransport();
        transport.Enqueue("{\"data\":[],\"cursor\":{}}");
        transport.Enqueue("{\"location\":{\"directory\":\"/x\"},\"data\":[{\"id\":\"mock-model\",\"modelID\":\"mock-model\",\"providerID\":\"paraframes\",\"name\":\"mock-model\",\"enabled\":true,\"status\":\"active\",\"capabilities\":{\"tools\":true,\"input\":[],\"output\":[]},\"variants\":[],\"time\":{\"released\":0},\"cost\":[],\"limit\":{\"context\":1,\"output\":1}}]}");
        var client = new EngineClient(Base, "pw", transport);
        await client.SessionsAsync("/Users/dev/A & B+C");
        var models = await client.ModelsAsync("/Users/dev/A & B+C");
        Assert.Equal(["paraframes/mock-model"], models.Select(model => model.Ref.Text));
        Assert.Equal("http://127.0.0.1:41000/api/session?directory=%2FUsers%2Fdev%2FA%20%26%20B%2BC&order=desc&limit=100&archived=false&parentID=null",
            transport.Recorded[0].Url.OriginalString);
        Assert.Equal("http://127.0.0.1:41000/api/model?location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B%2BC", transport.Recorded[1].Url.OriginalString);
    }

    [Fact]
    public async Task EncodesAWindowsFolderInTheQuery()
    {
        var transport = new FakeTransport();
        transport.Enqueue("{\"data\":[]}");
        await new EngineClient(Base, "pw", transport).SessionsAsync(@"C:\Users\dev\My Projects");
        Assert.Contains("directory=C%3A%5CUsers%5Cdev%5CMy%20Projects&", transport.Recorded[0].Url.OriginalString, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PromptsInterruptsAndAnswersPermissions()
    {
        var transport = new FakeTransport();
        transport.Enqueue("{\"data\":{\"id\":\"msg_1\",\"type\":\"user\"}}");
        transport.Enqueue("", 204);
        transport.Enqueue(Fixture.Data("engine-permissions.json"));
        transport.Enqueue("", 204);
        transport.Enqueue("{\"interrupted\":true}");
        var client = new EngineClient(Base, "pw", transport);
        await client.PromptAsync("ses_1", "Hello");
        await client.SwitchModelAsync("ses_1", new EngineModelRef("paraframes", "qwen-coder"));
        var pending = await client.PermissionsAsync("ses_1");
        Assert.Equal("Run a command", pending[0].Title);
        await client.ReplyAsync("ses_1", pending[0].Id, PermissionDecision.Once);
        Assert.True(await client.InterruptAsync("ses_1"));
        Assert.Equal(
        [
            "POST /api/session/ses_1/prompt", "POST /api/session/ses_1/model", "GET /api/session/ses_1/permission",
            $"POST /api/session/ses_1/permission/{pending[0].Id}/reply", "POST /api/session/ses_1/interrupt",
        ], transport.Calls);
        JsonAssert.Same("{\"text\":\"Hello\"}", transport.Recorded[0].BodyJson);
        JsonAssert.Same("{\"model\":{\"id\":\"qwen-coder\",\"providerID\":\"paraframes\"}}", transport.Recorded[1].BodyJson);
        JsonAssert.Same("{\"decision\":\"once\"}", transport.Recorded[3].BodyJson);
    }

    [Fact]
    public async Task ReadsMessagesOldestFirstAndEngineErrors()
    {
        var transport = new FakeTransport();
        var page = Fixture.Json("engine-messages.json");
        var reversed = new JsonObject { ["data"] = new JsonArray(page["data"]!.AsArray().Reverse().Select(item => item?.DeepClone()).ToArray()), ["cursor"] = new JsonObject() };
        transport.Enqueue(reversed.ToJsonString());
        transport.Enqueue("{\"_tag\":\"SessionNotFoundError\",\"message\":\"Session not found\"}", 404);
        var client = new EngineClient(Base, "pw", transport);
        var messages = await client.MessagesAsync("ses_1");
        Assert.Equal("msg_29ed07bf5001RXfD1mZNIDdTcU", messages[0].Id);
        Assert.Equal("?order=desc&limit=200", transport.Recorded[0].Url.Query);
        var error = await Assert.ThrowsAsync<SeyaliException>(() => client.DeleteAsync("ses_gone"));
        Assert.Equal(SeyaliErrorKind.Http, error.Kind);
        Assert.Equal(404, error.Status);
        Assert.Equal("SessionNotFoundError", error.Code);
        Assert.Equal("Session not found", error.Message);
    }

    [Fact]
    public void ModelCatalogMapsConsoleModelsToTheEngineProvider()
    {
        var providers = JsonSerializer.Deserialize<ConsoleProviderList>(Fixture.Data("console-llm-providers.json"), Json.Options)!.LlmProviders;
        var options = ModelCatalog.Options(providers, [], null);
        Assert.Equal(["paraframes/qwen-coder", "paraframes/gpt-5", "paraframes/claude-opus"], options.Select(option => option.Id));
        Assert.Equal(["paraframes/qwen-coder"], options.Where(option => option.IsDefault).Select(option => option.Id));
        Assert.Equal(new AutomationModelRef("lpr_seyali", "gpt-5"), options[1].AutomationRef);
        Assert.Equal("paraframes/gpt-5", ModelCatalog.Preferred(options, new EngineModelRef("paraframes", "gpt-5", "default"))?.Id);
        Assert.Equal("paraframes/qwen-coder", ModelCatalog.Preferred(options, null)?.Id);
        EngineModel[] engineOnly =
        [
            new() { Id = "mock-model", ProviderID = "paraframes", Name = "Mock", Enabled = true, Status = "active" },
            new() { Id = "other", ProviderID = "elsewhere", Name = "Other", Enabled = true, Status = "active" },
        ];
        Assert.Equal(["paraframes/mock-model"], ModelCatalog.Options([], engineOnly, "mock-model").Select(option => option.Id));
    }

    [Fact]
    public void SlashCommandsOnlyForKnownCommands()
    {
        var known = new HashSet<string> { "review", "fix" };
        ComposerSubmission Sent(string text) => new ComposerDraft(text).Submission(known, "/p");
        Assert.Equal(new ComposerSubmission(new EnginePrompt("the auth module"), "review"), Sent("  /review   the auth module "));
        Assert.Equal(new ComposerSubmission(new EnginePrompt(""), "fix"), Sent("/fix"));
        Assert.Equal(new ComposerSubmission(new EnginePrompt("/unknown thing")), Sent("/unknown thing"));
        Assert.Equal(new ComposerSubmission(new EnginePrompt("review")), Sent("review"));
        Assert.Equal(new ComposerSubmission(new EnginePrompt("/")), Sent("/"));
    }
}
