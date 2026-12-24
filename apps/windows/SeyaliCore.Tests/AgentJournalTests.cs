using System.Security.Cryptography;
using System.Text;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;

namespace SeyaliCore.Tests;

/// <summary>The agent journal against the engine's recorded answer and file (<c>engine-journal.json</c>, <c>engine-journal.md</c>, shared with the Mac app): the API, the catch-up, the Journal view's days and the cloud return.</summary>
public sealed class AgentJournalTests
{
    private static AgentJournalEntry Entry(string id, AgentJournalType type, string title, string time, string session = "ses_a", string body = "",
        AgentJournalProof? proof = null, bool? resolved = null) => new(id, time, type, title) { Body = body, Session = session, Proof = proof, Resolved = resolved };

    private static string Sha(string text) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    [Fact]
    public void DecodesTheEnginesJournal()
    {
        var list = AgentJournalList.FromJson(Fixture.Json("engine-journal.json"));
        Assert.Equal(new AgentJournalSettings(true, false, false), list.Settings);
        Assert.Equal([AgentJournalType.DeadEnd, AgentJournalType.Question, AgentJournalType.Verification, AgentJournalType.Decision], list.Entries.Select(entry => entry.Type));
        var check = list.Entries.Single(entry => entry.Type == AgentJournalType.Verification).Proof!;
        Assert.Equal(0, check.Exit);
        Assert.True(check.Passed);
        Assert.Equal("42 passed, 0 failed", check.Excerpt);
        Assert.NotNull(list.Entries[0].Date);
        Assert.True(list.Entries[1].IsOpenQuestion);
    }

    [Fact]
    public async Task ListsSearchesEditsAndChangesSettingsForTheFolder()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("engine-journal.json"));
        transport.Enqueue(Fixture.Data("engine-journal.json"));
        transport.Enqueue("""{"id":"j1","time":"2026-12-24T20:00:00.000Z","type":"question","title":"Expire rows?","body":"Yes.","refs":[],"resolved":true,"file":".seyali/journal/2026-12.md"}""");
        transport.Enqueue("""{"enabled":true,"git":true,"blocked":false}""");
        var client = new EngineClient(new Uri("http://127.0.0.1:41000"), "pw", transport);
        await client.JournalAsync("/Users/dev/A & B", since: DateTimeOffset.FromUnixTimeSeconds(1_798_142_400), session: "ses_1");
        await client.SearchJournalAsync("/Users/dev/A & B", "socket events");
        var edited = await client.UpdateJournalEntryAsync("/Users/dev/A & B", "j1", new AgentJournalUpdate(Body: "Yes.", Resolved: true));
        Assert.True(edited.Resolved);
        var settings = await client.SetJournalSettingsAsync("/Users/dev/A & B", git: true);
        Assert.True(settings.Git);

        Assert.Equal(["GET /api/experimental/journal", "GET /api/experimental/journal/search", "PATCH /api/experimental/journal/entry/j1", "PUT /api/experimental/journal/settings"], transport.Calls);
        var query = Uri.UnescapeDataString(transport.Recorded[0].Url.Query);
        Assert.Contains("location[directory]=/Users/dev/A & B", query);
        Assert.Contains("since=2026-12-24T20:00:00.000Z", query);
        Assert.Contains("session=ses_1", query);
        Assert.Contains("query=socket events", Uri.UnescapeDataString(transport.Recorded[1].Url.Query));
        JsonAssert.Same("""{"body":"Yes.","resolved":true}""", transport.Recorded[2].BodyJson);
        JsonAssert.Same("""{"git":true}""", transport.Recorded[3].BodyJson);
    }

    [Fact]
    public void TheCatchUpSaysWhatTheAgentDidDecidedAndNeedsSinceThePersonLooked()
    {
        var seen = DateTimeOffset.Parse("2026-12-24T12:00:00Z");
        AgentJournalEntry[] entries =
        [
            Entry("old", AgentJournalType.Decision, "Before you looked", "2026-12-24T11:00:00.000Z"),
            Entry("d1", AgentJournalType.Decision, "Store the cache in SQLite", "2026-12-24T12:10:00.000Z", body: "Redis was more than we need. It also costs more."),
            Entry("x1", AgentJournalType.DeadEnd, "Polling the socket", "2026-12-24T12:20:00.000Z", body: "Events between polls were lost."),
            Entry("v1", AgentJournalType.Verification, "Unit tests pass", "2026-12-24T12:30:00.000Z", proof: new AgentJournalProof("bun test", 0, "42 pass\n0 fail")),
            Entry("v2", AgentJournalType.Verification, "Lint", "2026-12-24T12:31:00.000Z", proof: new AgentJournalProof("npm run lint", 1, "3 errors")),
            Entry("q1", AgentJournalType.Question, "Should rows expire after a day?", "2026-12-24T12:40:00.000Z"),
            Entry("q2", AgentJournalType.Question, "Keep v1?", "2026-12-24T12:41:00.000Z", resolved: true),
            Entry("other", AgentJournalType.Assumption, "Another session's guess", "2026-12-24T12:50:00.000Z", session: "ses_b"),
        ];
        var card = AgentJournalCatchUp.Build(entries, seen, "ses_a");
        Assert.Equal(["Tried and dropped: Polling the socket", "Unit tests pass: `bun test` passed", "Lint: `npm run lint` failed (exit 1)"], card.Did.Select(line => line.Text));
        Assert.Equal([null, true, false], card.Did.Select(line => line.Passed));
        Assert.Equal("42 pass", card.Did[1].Detail);
        Assert.Equal(["Store the cache in SQLite"], card.Decided.Select(line => line.Text));
        Assert.Equal("Redis was more than we need.", card.Decided[0].Detail);
        Assert.Equal(["Should rows expire after a day?"], card.Needs.Select(line => line.Text));
        Assert.Equal("3 checks and attempts, 1 decision, 1 question for you", card.Headline);
        Assert.Equal(["Store the cache in SQLite", "Assumed: Another session's guess"], AgentJournalCatchUp.Build(entries, seen).Decided.Select(line => line.Text));
        Assert.True(AgentJournalCatchUp.Build(entries, DateTimeOffset.UtcNow).IsEmpty);
    }

    [Fact]
    public void TheTimelineGroupsByDayNewestFirstAndFilters()
    {
        var zone = TimeZoneInfo.CreateCustomTimeZone("UTC-5", TimeSpan.FromHours(-5), "UTC-5", "UTC-5");
        AgentJournalEntry[] entries =
        [
            Entry("a", AgentJournalType.Decision, "Use SQLite", "2026-12-24T03:00:00.000Z"),
            Entry("b", AgentJournalType.DeadEnd, "Polling the socket", "2026-12-24T15:00:00.000Z"),
            Entry("c", AgentJournalType.Verification, "Tests pass", "2026-12-24T16:00:00.000Z", proof: new AgentJournalProof("pytest -q", 0, "42 passed")),
        ];
        var days = AgentJournalTimeline.Days(entries, zone: zone);
        Assert.Equal(["2026-12-24", "2026-12-23"], days.Select(day => day.Key));
        Assert.Equal(["c", "b"], days[0].Entries.Select(entry => entry.Id));
        Assert.Equal(["b"], AgentJournalTimeline.Days(entries, new HashSet<AgentJournalType> { AgentJournalType.DeadEnd }, zone: zone).SelectMany(day => day.Entries).Select(entry => entry.Id));
        Assert.Equal(["c"], AgentJournalTimeline.Days(entries, search: "PYTEST", zone: zone).SelectMany(day => day.Entries).Select(entry => entry.Id));
    }

    [Fact]
    public void ACheckpointHoldsTheJournalThoughGitIgnoresItAndDoesNotSendItsIgnoreLine()
    {
        var git = HandoffGit.Find();
        Assert.SkipWhen(git is null, "git is not installed");
        using var folder = new TemporaryFolder();
        git!.Run(["init", "-q"], folder.Path);
        folder.Write("src/app.ts", "app");
        folder.Write(".seyali/journal/2026-12.md", Fixture.Text("engine-journal.md"));
        folder.Write(".seyali/other.json", "{}");
        folder.Write(".git/info/exclude", "*.log\n# Seyali Agent journal, kept out of git (Settings, Journal, Include in git)\n/.seyali/journal/\n/.seyali/other.json\n");
        folder.Write("debug.log", "noise");
        var scan = HandoffFileSet.Scan(folder.Path, git: git);
        Assert.Equal([".seyali/journal/2026-12.md", "src/app.ts"], scan.Files.Select(file => file.Path));
        Assert.Contains("*.log", scan.Ignores);
        Assert.Contains("/.seyali/other.json", scan.Ignores);
        Assert.DoesNotContain("/.seyali/journal/", scan.Ignores);
        Assert.True(AgentJournalFile.CoversJournal(".seyali/journal/*"));
        Assert.False(AgentJournalFile.CoversJournal(".seyali/"));
    }

    [Fact]
    public void AJournalThePcAndTheCloudBothWroteIsMergedNotCopied()
    {
        using var folder = new TemporaryFolder();
        const string path = ".seyali/journal/2026-12.md";
        var basis = Fixture.Text("engine-journal.md");
        var mine = basis + "\n<!-- journal {\"id\":\"jpc\",\"time\":\"2026-12-24T21:00:00.000Z\",\"type\":\"decision\"} -->\n### Decision, 2026-12-24 21:00 UTC: Written on the PC\n\nWhile the cloud worked.\n";
        var cloud = basis.Replace("Events between polls were lost.", "Edited in the cloud.")
            + "\n<!-- journal {\"id\":\"jcloud\",\"time\":\"2026-12-24T20:30:00.000Z\",\"type\":\"question\"} -->\n### Open question, 2026-12-24 20:30 UTC: Asked in the cloud\n";
        folder.Write(path, mine);
        var change = new HandoffChange(path, HandoffChangeAction.Write, HandoffKind.File, Sha(cloud), Encoding.UTF8.GetByteCount(cloud), 0b110_100_100,
            Base: new HandoffChange.BaseEntry(HandoffKind.File, Sha(basis), null));
        var result = new HandoffApplier(folder.Path).Apply([change], _ => Encoding.UTF8.GetBytes(cloud));
        Assert.Equal([path], result.Merged);
        Assert.Empty(result.Conflicts);
        Assert.False(folder.Exists(".seyali/journal/2026-12.cloud.md"));
        var merged = folder.Read(path)!;
        Assert.StartsWith("# Agent journal, December 2026\n\nWritten by Seyali Agent", merged);
        Assert.Contains("Asked in the cloud", merged);
        Assert.Contains("Written on the PC", merged);
        Assert.Contains("Events between polls were lost.", merged);
        Assert.DoesNotContain("Edited in the cloud.", merged);
        var order = new[] { "Store the cache in SQLite", "Polling the socket dropped events", "Asked in the cloud", "Written on the PC" }.Select(text => merged.IndexOf(text, StringComparison.Ordinal)).ToList();
        Assert.Equal(order.Order(), order);
        Assert.Equal(6, merged.Split("<!-- journal ").Length - 1);
        Assert.True(AgentJournalFile.IsJournal(path));
        Assert.False(AgentJournalFile.IsJournal(".seyali/journal/notes.md"));
    }

    [Fact]
    public void RemembersWhenThePersonLastLookedAtASession()
    {
        using var folder = new TemporaryFolder();
        var settings = new SeyaliCore.Platform.AppSettings(new SeyaliCore.Platform.JsonFileSettingsStore(folder.Full("settings.json")));
        Assert.Null(settings.JournalSeen("ses_a"));
        settings.SetJournalSeen("ses_a", DateTimeOffset.FromUnixTimeSeconds(100));
        Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(100), settings.JournalSeen("ses_a"));
        for (var index = 0; index <= SeyaliCore.Platform.AppSettings.JournalSeenLimit; index++) settings.SetJournalSeen($"ses_{index}", DateTimeOffset.FromUnixTimeSeconds(200 + index));
        Assert.Null(settings.JournalSeen("ses_a"));
        Assert.NotNull(settings.JournalSeen($"ses_{SeyaliCore.Platform.AppSettings.JournalSeenLimit}"));
    }
}
