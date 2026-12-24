using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using SeyaliCore.Artifacts;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Tests;

public sealed class SignInTests
{
    private static readonly Uri ConsoleUrl = new("https://seyali-admin.internal.paraframes.org");

    [Fact]
    public void NormalizesConsoleAddresses()
    {
        Assert.Equal("https://seyali-admin.internal.paraframes.org/", ConsoleAddress.Normalize("seyali-admin.internal.paraframes.org").ToString());
        Assert.Equal("https://seyali-admin.internal.paraframes.org/", ConsoleAddress.Normalize(" https://Seyali-Admin.internal.paraframes.org/desktop/sign-in?x=1 ").ToString());
        Assert.Equal("https://console.example.org:8443/", ConsoleAddress.Normalize("https://console.example.org:8443/").ToString());
        Assert.Equal("http://localhost:8787/", ConsoleAddress.Normalize("http://localhost:8787").ToString());
        Assert.Throws<SeyaliException>(() => ConsoleAddress.Normalize("http://console.example.org"));
        Assert.Throws<SeyaliException>(() => ConsoleAddress.Normalize("https://user:pw@console.example.org"));
        Assert.Throws<SeyaliException>(() => ConsoleAddress.Normalize("   "));
    }

    [Fact]
    public void BuildsTheSignInUrlWithTheAppsScheme() =>
        Assert.Equal("https://seyali-admin.internal.paraframes.org/desktop/sign-in?desktopScheme=seyali-agent", DesktopSignIn.SignInUrl(ConsoleUrl).ToString());

    [Fact]
    public void ReadsTheConsolesCallback()
    {
        var link = Fixture.Text("sign-in-callback.txt").Trim();
        Assert.StartsWith(DesktopSignIn.CallbackScheme + "://", link, StringComparison.Ordinal);
        Assert.Equal(new SignInCallback("sgr_EXAMPLEgrantEXAMPLEgrantEXAMPLEgr", ConsoleUrl), DesktopSignIn.ReadCallback(link, ConsoleUrl, pinned: false));
        DesktopSignIn.ReadCallback(link.Replace("seyali-agent://", "openwork://", StringComparison.Ordinal), ConsoleUrl, pinned: false);
    }

    [Theory]
    [InlineData("seyali-agent://den-auth?grant=sgr_abcdefghijklmnop&denBaseUrl=https%3A%2F%2Fevil.example.org")]
    [InlineData("seyali-agent://elsewhere?grant=sgr_abcdefghijklmnop")]
    [InlineData("https://den-auth?grant=sgr_abcdefghijklmnop")]
    [InlineData("seyali-agent://den-auth?denBaseUrl=https%3A%2F%2Fseyali-admin.internal.paraframes.org")]
    [InlineData("seyali-agent://den-auth?grant=sgr_%3Cscript%3E12345")]
    [InlineData("not a link")]
    public void RefusesCallbacksForAnotherConsoleOrWithoutACode(string link) =>
        Assert.Equal(SeyaliErrorKind.InvalidSignInLink, Assert.Throws<SeyaliException>(() => DesktopSignIn.ReadCallback(link, ConsoleUrl, pinned: false)).Kind);

    [Fact]
    public void ASignInAdoptsTheKnownConsoleThatIssuedIt()
    {
        var publicConsole = new Uri("https://seyali.canoe-ai.com");
        Assert.Equal(ConsoleHosts.PublicConsole, publicConsole);
        Assert.Equal(publicConsole, ConsoleIssuer.Of(null, publicConsole, pinned: false));
        Assert.Equal(ConsoleUrl, ConsoleIssuer.Of("https://seyali-admin.internal.paraframes.org", publicConsole, pinned: false));
        Assert.Throws<SeyaliException>(() => ConsoleIssuer.Of("https://evil.example.org", publicConsole, pinned: false));
        Assert.Throws<SeyaliException>(() => ConsoleIssuer.Of("http://seyali-admin.internal.paraframes.org", publicConsole, pinned: false));
        Assert.Throws<SeyaliException>(() => ConsoleIssuer.Of("https://seyali-admin.internal.paraframes.org", publicConsole, pinned: true));
        var custom = new Uri("https://console.example.org");
        Assert.Equal(custom, ConsoleIssuer.Of("https://console.example.org/", custom, pinned: false));
        Assert.Equal([publicConsole, ConsoleUrl], ConsoleIssuer.Candidates(publicConsole, pinned: false));
        Assert.Equal([publicConsole], ConsoleIssuer.Candidates(publicConsole, pinned: true));
        Assert.Equal([ConsoleChoice.PublicConsole, ConsoleChoice.Custom], ConsoleChoices.Offered(publicConsole));
        Assert.Equal([ConsoleChoice.PublicConsole, ConsoleChoice.InternalConsole, ConsoleChoice.Custom], ConsoleChoices.Offered(ConsoleUrl));
        Assert.Equal(ConsoleChoice.Custom, ConsoleChoices.Current(custom));
        Assert.Equal("Seyali (customers)", ConsoleChoices.Title(ConsoleChoice.PublicConsole));
    }

    [Fact]
    public void AnotherServerMustUseHttpsAndAnswerLikeAConsole() => AsyncPump.Run(async _ =>
    {
        var good = new FakeTransport();
        good.Enqueue("{\"ok\":true}");
        Assert.Equal(new Uri("https://console.example.org"), await ConsoleChoices.ConsoleAsync(ConsoleChoice.Custom, " console.example.org/sign-in ", good));
        Assert.Equal("https://console.example.org/healthz", good.Recorded.Single().Url.ToString());
        var html = new FakeTransport();
        html.Enqueue("<html></html>");
        Assert.Equal("console.example.org is not a Seyali console.", (await Assert.ThrowsAsync<SeyaliException>(() => ConsoleChoices.ConsoleAsync(ConsoleChoice.Custom, "https://console.example.org", html))).Message);
        Assert.Equal("The console address must start with https://.", (await Assert.ThrowsAsync<SeyaliException>(() => ConsoleChoices.ConsoleAsync(ConsoleChoice.Custom, "http://console.example.org", good))).Message);
        var down = new FakeTransport();
        down.Enqueue(_ => throw new HttpRequestException("no route"));
        Assert.Equal("console.example.org can't be reached. Check the address and your network.", (await Assert.ThrowsAsync<SeyaliException>(() => ConsoleChoices.ConsoleAsync(ConsoleChoice.Custom, "https://console.example.org", down))).Message);
    });

    [Fact]
    public void AcceptsAPastedCode()
    {
        Assert.Equal("sgr_abcdefghijklmnop", DesktopSignIn.GrantFromPasted("  sgr_abcdefghijklmnop\r\n"));
        Assert.Throws<SeyaliException>(() => DesktopSignIn.GrantFromPasted("sey_abcdefghijklmnop"));
    }

    [Fact]
    public async Task ExchangesTheCodeWithoutAKey()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("console-exchange.json"));
        var exchange = await new ConsoleClient(ConsoleUrl, null, transport).ExchangeAsync("sgr_abcdefghijklmnop");
        Assert.Equal("sey_EXAMPLEpersonalkey", exchange.Token);
        var request = transport.Recorded[0];
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/auth/desktop-handoff/exchange", request.Url.ToString());
        Assert.Null(request.Header("Authorization"));
        JsonAssert.Same("{\"grant\":\"sgr_abcdefghijklmnop\"}", request.BodyJson);
    }
}

public sealed class ConsoleTests
{
    private static readonly Uri ConsoleUrl = new("https://seyali-admin.internal.paraframes.org");

    private static T Decode<T>(string fixture) => JsonSerializer.Deserialize<T>(Fixture.Data(fixture), Json.Options)!;

    [Fact]
    public void DecodesTheConsolesRealAnswers()
    {
        var exchange = Decode<DesktopHandoffExchange>("console-exchange.json");
        Assert.Equal(new ConsoleOrganization("org_seyali", "paraframes", "ParaFrames"), exchange.Organization);
        Assert.Equal("dev@paraframes.org", exchange.User.Email);
        Assert.Equal("dev@paraframes.org", Decode<ConsoleMe>("console-me.json").User.Email);
        Assert.Equal("member", Decode<ConsoleOrgs>("console-orgs.json").Orgs[0].Role);
        var providers = Decode<ConsoleProviderList>("console-llm-providers.json").LlmProviders;
        Assert.Equal(["lpr_seyali"], providers.Select(provider => provider.Id));
        Assert.Equal(["qwen-coder", "gpt-5", "claude-opus"], providers[0].Models.Select(model => model.Id));
        Assert.Equal(["qwen-coder"], providers[0].PinnedModelIds!);
        Assert.Equal("qwen-coder", Decode<ConsoleDesktopConfig>("console-desktop-config.json").DefaultModel?.ModelID);
        var usage = Decode<ConsoleUsage>("console-usage.json");
        Assert.Equal(1, usage.Usage.RequestCount);
        Assert.Equal([new ConsoleUsage.ModelTotal("qwen-coder", 1500, null)], usage.TotalsByModel);
        var limits = Decode<ConsoleUsageLimits>("console-usage-limits.json");
        Assert.Equal("unlimited", limits.State);
        Assert.Equal(1, limits.Coverage.UnpricedRequests);
        var artifacts = Decode<ConsoleArtifactList>("console-mcp-apps.json").Apps;
        Assert.Equal("open_app", artifacts[0].ToolName);
        Assert.StartsWith("ui://openwork/apps/", artifacts[0].ResourceUri, StringComparison.Ordinal);
    }

    [Fact]
    public void DecodesAUsageLimitBucket()
    {
        const string json = """
        {"serverTime":"2026-12-22T17:00:00.000Z","organizationId":"org_seyali","memberId":"mem_1","state":"limited",
         "coverage":{"complete":true,"unpricedRequests":0,"historicalCoverage":"tracked_since_epoch","trackingStartedAt":null},
         "buckets":[{"id":"bud_1","timeframe":"month","policyId":"bud_1","policyName":"Monthly personal budget",
           "baseAllowanceMicroUsd":50000000,"extensionMicroUsd":0,"allowanceMicroUsd":50000000,"usedMicroUsd":12500000,
           "remainingMicroUsd":37500000,"resetAt":"2027-01-01T00:00:00.000Z","hardLimit":true,"allowRequestReset":false,
           "canRequestReset":false,"resetRequestStatus":null}]}
        """;
        var limits = JsonSerializer.Deserialize<ConsoleUsageLimits>(json, Json.Options)!;
        Assert.Equal(0.25, limits.Buckets[0].FractionUsed);
        Assert.Equal("$12.50", Money.FormatMicroUsd(12_500_000));
        Assert.Equal("$0.0042", Money.FormatMicroUsd(4_200));
    }

    [Fact]
    public void DecodesAutomations()
    {
        var created = Decode<AutomationDetail>("console-automation-created.json");
        Assert.Equal(new AutomationSchedule.Daily("America/New_York", 8, 30), created.Revision.Schedule);
        Assert.Equal("Daily at 08:30 (America/New_York)", created.Revision.Schedule.Summary);
        Assert.Equal(new AutomationModelRef("lpr_seyali", "qwen-coder"), created.Revision.Model);
        Assert.Equal("cloud", created.Revision.ExecutionTarget);
        Assert.Equal(["Morning build check"], Decode<AutomationList>("console-automation-list.json").Items.Select(item => item.Automation.Name));
        var run = Decode<AutomationRunEnvelope>("console-automation-run.json").Run;
        Assert.Equal("manual", run.Trigger);
        Assert.False(run.IsFinished);
        Assert.Equal(run.Id, Decode<AutomationRunList>("console-automation-runs.json").Items[0].Id);
        var receipt = Decode<AutomationRunReceipt>("console-automation-receipt.json");
        Assert.Equal(run.Id, receipt.Run.Id);
        Assert.Null(receipt.Retention);
        Assert.Equal("inactive", Decode<AutomationDetail>("console-automation-deactivated.json").Automation.State);
    }

    [Fact]
    public void AReceiptSaysWhenItsResultIsNotStored()
    {
        var retention = JsonSerializer.Deserialize<AutomationRunRetention>("{\"kept\": false, \"availableUntil\": \"2026-12-22T21:12:00.000Z\"}", Json.Options)!;
        Assert.False(retention.Kept);
        Assert.Equal(1_797_973_920, retention.AvailableUntilDate?.ToUnixTimeSeconds());
    }

    [Fact]
    public void SchedulesRoundTripInTheConsolesShape()
    {
        AutomationSchedule weekly = new AutomationSchedule.Weekly("Europe/Berlin", [1, 3], 9, 5);
        var encoded = JsonSerializer.SerializeToNode(weekly, Json.Options);
        JsonAssert.Same("{\"kind\":\"weekly\",\"timezone\":\"Europe/Berlin\",\"daysOfWeek\":[1,3],\"hour\":9,\"minute\":5}", encoded);
        Assert.Equal(weekly, JsonSerializer.Deserialize<AutomationSchedule>(encoded, Json.Options));
        Assert.Equal("Weekly on Mon, Wed at 09:05 (Europe/Berlin)", weekly.Summary);
        var interval = JsonSerializer.Deserialize<AutomationSchedule>("{\"kind\":\"interval\",\"timezone\":\"UTC\",\"everyHours\":3}", Json.Options)!;
        Assert.Equal("interval", interval.Kind);
        Assert.Equal("Every 3 hours", interval.Summary);
        Assert.Equal(3, JsonSerializer.SerializeToNode(interval, Json.Options)!["everyHours"]!.GetValue<int>());
        Assert.StartsWith("Once, Jan 1, 2027", new AutomationSchedule.Once("UTC", 1_798_761_600_000).Summary, StringComparison.Ordinal);
    }

    [Fact]
    public async Task CreatesCloudAutomationsWithTheMembersKey()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("console-automation-created.json"), 201);
        var client = new ConsoleClient(ConsoleUrl, "sey_key", transport);
        var draft = new NewCloudAutomation("Morning build check", "Check the build.", new AutomationSchedule.Daily("America/New_York", 8, 30), new AutomationModelRef("lpr_seyali", "qwen-coder"));
        Assert.Empty(draft.Problems());
        var detail = await client.CreateCloudAutomationAsync(draft);
        Assert.Equal("active", detail.Automation.State);
        var request = transport.Recorded[0];
        Assert.Equal("POST", request.Method);
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/cloud-automations", request.Url.ToString());
        Assert.Equal("Bearer sey_key", request.Header("Authorization"));
        JsonAssert.Same("""
            {"name":"Morning build check","schedule":{"kind":"daily","timezone":"America/New_York","hour":8,"minute":30},
             "action":{"kind":"agent","instructions":"Check the build.","model":{"providerId":"lpr_seyali","modelId":"qwen-coder"}}}
            """, request.BodyJson);
    }

    [Fact]
    public void DraftProblems()
    {
        var draft = new NewCloudAutomation(" ", "", new AutomationSchedule.Weekly("UTC", [], 1, 0), new AutomationModelRef("lpr_seyali", "m"));
        Assert.Equal(["Give the Automation a name.", "Write the instructions.", "Pick at least one day."], draft.Problems());
        var past = new NewCloudAutomation("Once", "Do it", new AutomationSchedule.Once("UTC", 1_000), new AutomationModelRef("lpr_seyali", "m"));
        Assert.Equal(["Pick a time in the future."], past.Problems());
    }

    [Fact]
    public async Task RunsSignsOutAndReportsExpiredKeys()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("console-automation-run.json"), 201);
        transport.Enqueue("{\"success\":true}");
        transport.Enqueue("{\"error\":\"invalid_token\",\"message\":\"Sign in to Seyali again\"}", 401);
        transport.Enqueue("{\"error\":\"cloud_unavailable\",\"message\":\"The cloud worker is not running\"}", 400);
        var client = new ConsoleClient(ConsoleUrl, "sey_key", transport);
        Assert.Equal("queued", (await client.RunNowAsync("aut_1")).Status);
        await client.SignOutAsync();
        Assert.Equal(SeyaliErrorKind.SignedOut, (await Assert.ThrowsAsync<SeyaliException>(() => client.MeAsync())).Kind);
        var refused = await Assert.ThrowsAsync<SeyaliException>(() => client.AutomationsAsync());
        Assert.Equal((400, "cloud_unavailable", "The cloud worker is not running"), (refused.Status, refused.Code, refused.Message));
        Assert.Equal(["POST /api/den/v1/automations/aut_1/run", "POST /api/den/api/auth/sign-out", "GET /api/den/v1/me", "GET /api/den/v1/automations"], transport.Calls);
        JsonAssert.Same("{\"executionTarget\":\"cloud\"}", transport.Recorded[0].BodyJson);
    }

    [Fact]
    public async Task RefusesToSendWithoutAKey() =>
        Assert.Equal(SeyaliErrorKind.SignedOut, (await Assert.ThrowsAsync<SeyaliException>(() => new ConsoleClient(ConsoleUrl, null, new FakeTransport()).MeAsync())).Kind);
}

public sealed class ConsoleRetryTests
{
    private sealed class Clock
    {
        public DateTimeOffset Now { get; private set; } = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);
        public List<double> Sleeps { get; } = [];

        public ConsoleRetry Retry => new()
        {
            Sleep = (delay, _) =>
            {
                Sleeps.Add(delay.TotalSeconds);
                Now += delay;
                return Task.CompletedTask;
            },
            Now = () => Now,
        };
    }

    private sealed class RefusingTransport(int failures) : IHttpTransport
    {
        public int Calls { get; private set; }

        public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default)
        {
            Calls++;
            if (Calls <= failures) throw new HttpRequestException("refused", new SocketException((int)SocketError.ConnectionRefused));
            return Task.FromResult(new HttpReply(200, "{}"u8.ToArray(), new Dictionary<string, string>()));
        }
    }

    private static HttpRequest Get() => new("GET", new Uri("https://seyali-admin.internal.paraframes.org/api/den/v1/me"), new Dictionary<string, string>(), null);

    [Fact]
    public async Task WaitsOutARestartingConsoleAndSaysItIsReconnecting()
    {
        var clock = new Clock();
        var transport = new FakeTransport();
        transport.Enqueue([], 502);
        transport.Enqueue([], 503);
        transport.Enqueue("{\"user\":{\"id\":\"u\",\"email\":\"dev@paraframes.org\",\"name\":\"Dev\"}}");
        var waiting = new List<bool>();
        var reply = await clock.Retry.SendAsync(Get(), transport, value =>
        {
            waiting.Add(value);
            return Task.CompletedTask;
        });
        Assert.Equal(200, reply.Status);
        Assert.Equal([0.5, 1.0], clock.Sleeps);
        Assert.Equal([true, false], waiting);
    }

    [Fact]
    public async Task GivesUpAfterAboutThirtySecondsWithAPlainSentence()
    {
        var clock = new Clock();
        var transport = new FakeTransport();
        for (var i = 0; i < 20; i++) transport.Enqueue("<html>Bad Gateway</html>"u8.ToArray(), 502);
        var client = new ConsoleClient(new Uri("https://seyali-admin.internal.paraframes.org"), "sey_key", new ConsoleRetryingTransport(transport, clock.Retry));
        var error = await Assert.ThrowsAsync<SeyaliException>(() => client.MeAsync());
        Assert.Equal(ConsoleTransient.Message, error.Message);
        Assert.InRange(clock.Sleeps.Sum(), 20.0001, 30);
    }

    [Fact]
    public async Task ARefusedConnectionIsWaitedOutButAPostIsSentOnce()
    {
        var clock = new Clock();
        var refused = new RefusingTransport(2);
        await new ConsoleRetryingTransport(refused, clock.Retry).SendAsync(Get());
        Assert.Equal(3, refused.Calls);
        var transport = new FakeTransport();
        transport.Enqueue([], 502);
        var client = new ConsoleClient(new Uri("https://seyali-admin.internal.paraframes.org"), "sey_key", new ConsoleRetryingTransport(transport, clock.Retry));
        await Assert.ThrowsAsync<SeyaliException>(() => client.RunNowAsync("aut_1"));
        Assert.Single(transport.Recorded);
    }

    [Fact]
    public void AProxyErrorNeverReachesThePersonAsARawStatus()
    {
        Assert.Equal(ConsoleTransient.Message, SeyaliException.FromResponse(503, Encoding.UTF8.GetBytes("upstream unavailable")).Message);
        Assert.True(ConsoleTransient.IsTransient(new HttpRequestException("x", new SocketException((int)SocketError.ConnectionRefused))));
        Assert.False(ConsoleTransient.IsTransient(new HttpRequestException("x", new SocketException((int)SocketError.HostNotFound))));
    }
}

public sealed class McpTests
{
    private static readonly Uri ConsoleUrl = new("https://seyali-admin.internal.paraframes.org");

    private static ConsoleArtifact Artifact() => JsonSerializer.Deserialize<ConsoleArtifactList>(Fixture.Data("console-mcp-apps.json"), Json.Options)!.Apps[0];

    [Fact]
    public async Task OpensAnArtifactLikeTheConsolesBrowserPage()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("mcp-initialize.json"));
        transport.Enqueue("", 202);
        transport.Enqueue(Fixture.Data("mcp-tools-list.json"));
        transport.Enqueue(Fixture.Data("mcp-open-app.json"));
        transport.Enqueue(Fixture.Data("mcp-resources-read.json"));
        var app = Artifact();
        var host = new ArtifactHost(new ConsoleClient(ConsoleUrl, "sey_key", transport).ArtifactServer(app.ConnectionId));
        var html = await host.OpenAsync(app);
        Assert.StartsWith("<!doctype html>", html, StringComparison.Ordinal);
        Assert.Equal(["initialize", "notifications/initialized", "tools/list", "tools/call", "resources/read"], transport.Recorded.Select(request => request.BodyJson.Str("method")));
        Assert.Equal($"https://seyali-admin.internal.paraframes.org/mcp/agent/connections/{app.ConnectionId}", transport.Recorded[0].Url.ToString());
        Assert.Equal("Bearer sey_key", transport.Recorded[0].Header("Authorization"));
        JsonAssert.Same("{\"name\":\"open_app\",\"arguments\":{\"input\":{}}}", transport.Recorded[3].BodyJson.Get("params"));
        Assert.Equal(app.ResourceUri, transport.Recorded[4].BodyJson.Get("params").Str("uri"));
        var after = host.MessagesAfterInitialized();
        Assert.Equal(["ui/notifications/tool-input", "ui/notifications/tool-result"], after.Select(message => message.Str("method")));
        Assert.Equal(app.ConnectionId, after[1].Get("params").Get("structuredContent").Str("appId"));
    }

    [Fact]
    public async Task AnswersThePageAndAsksBeforeToolsThatChangeData()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("mcp-initialize.json"));
        transport.Enqueue("", 202);
        transport.Enqueue("""
            {"jsonrpc":"2.0","id":3,"result":{"tools":[
              {"name":"open_app","annotations":{"readOnlyHint":true},"_meta":{"ui":{"resourceUri":"ui://x/index.html","visibility":["model","app"]}}},
              {"name":"storage_read","annotations":{"readOnlyHint":true,"destructiveHint":false},"_meta":{"ui":{"visibility":["app"]}}},
              {"name":"storage_write","annotations":{"readOnlyHint":false,"destructiveHint":true},"_meta":{"ui":{"visibility":["app"]}}},
              {"name":"model_only","_meta":{"ui":{"visibility":["model"]}}}]}}
            """);
        transport.Enqueue(Fixture.Data("mcp-open-app.json"));
        transport.Enqueue(Fixture.Data("mcp-resources-read.json"));
        transport.Enqueue("{\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"[]\"}],\"structuredContent\":{\"rows\":[]}}}");
        var host = new ArtifactHost(new ConsoleClient(ConsoleUrl, "sey_key", transport).ArtifactServer("cob_1"));
        await host.OpenAsync(Artifact());
        var context = JsonNode.Parse("{\"theme\":\"dark\"}")!;
        var initialized = await host.AnswerAsync("ui/initialize", JsonNode.Parse("{\"protocolVersion\":\"2026-01-26\"}"), context, _ => Task.FromResult(false));
        JsonAssert.Same("{\"theme\":\"dark\"}", initialized["hostContext"]);
        Assert.Equal("Seyali Agent", initialized.Get("hostInfo").Str("name"));
        var asked = new List<string>();
        Task<bool> Refuse(string name)
        {
            asked.Add(name);
            return Task.FromResult(false);
        }
        var read = await host.AnswerAsync("tools/call", JsonNode.Parse("{\"name\":\"storage_read\",\"arguments\":{\"collection\":\"requests\"}}"), context, Refuse);
        JsonAssert.Same("[]", read.Get("structuredContent").Get("rows"));
        Assert.Empty(asked);
        var declined = await Assert.ThrowsAsync<ArtifactHostException>(() => host.AnswerAsync("tools/call", JsonNode.Parse("{\"name\":\"storage_write\"}"), context, Refuse));
        Assert.Equal("You declined this action.", declined.Message);
        Assert.Equal(["storage_write"], asked);
        foreach (var (method, name) in new[] { ("tools/call", "model_only"), ("tools/call", "missing"), ("ui/open-link", "") })
        {
            var error = await Assert.ThrowsAsync<ArtifactHostException>(() => host.AnswerAsync(method, new JsonObject { ["name"] = name }, context, _ => Task.FromResult(true)));
            Assert.Contains(error.Code, new[] { -32602, -32601 });
        }
        Assert.Equal(6, transport.Recorded.Count);
    }

    [Fact]
    public async Task ReportsJsonRpcErrorsAndReadsEventStreamBodies()
    {
        var transport = new FakeTransport();
        transport.Enqueue("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32002,\"message\":\"No such artifact\"}}", 404);
        transport.Enqueue("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n\n", headers: new() { ["Content-Type"] = "text/event-stream" });
        var client = new McpClient(new Uri("https://seyali-admin.internal.paraframes.org/mcp/agent/connections/cob_1"), "sey_key", transport);
        var error = await Assert.ThrowsAsync<SeyaliException>(() => client.CallAsync("tools/list", new JsonObject()));
        Assert.Equal((SeyaliErrorKind.Mcp, -32002, "No such artifact"), (error.Kind, error.Status, error.Message));
        Assert.Empty(await client.ListToolsAsync());
    }

    [Fact]
    public void ShellEmbedsTheArtifactEscapedAndTalksToWebView2()
    {
        var shell = ArtifactHost.ShellHtml("<p class=\"x\">A & B</p><script>alert('hi')</script>", "Tracker <1>");
        Assert.Contains("srcdoc=\"&lt;p class=&quot;x&quot;&gt;A &amp; B&lt;/p&gt;&lt;script&gt;alert(&#39;hi&#39;)&lt;/script&gt;\"", shell, StringComparison.Ordinal);
        Assert.Contains("sandbox=\"allow-scripts\"", shell, StringComparison.Ordinal);
        Assert.Contains("window.chrome.webview.postMessage", shell, StringComparison.Ordinal);
        Assert.Contains("<title>Tracker &lt;1&gt;</title>", shell, StringComparison.Ordinal);
        Assert.DoesNotContain("allow-same-origin", shell, StringComparison.Ordinal);
    }
}
