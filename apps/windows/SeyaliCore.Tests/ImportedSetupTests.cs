using SeyaliCore.Engine;
using SeyaliCore.ViewModels;

namespace SeyaliCore.Tests;

/// <summary>What the engine picked up from other coding agents, against its recorded answer (<c>engine-imported-setup.json</c>, shared with the Mac app).</summary>
public sealed class ImportedSetupTests
{
    private static ImportedSetupSummary Recorded() => ImportedSetupSummary.FromJson(Fixture.Json("engine-imported-setup.json"));

    private static ImportedServer Server(string name, ImportedTool[] tools, ImportedServerStatus status = ImportedServerStatus.Off, bool decided = false) =>
        new(name, name, tools, ImportedScope.Project, "/p/.mcp.json", false, name, [], status, decided);

    [Fact]
    public void DecodesTheEnginesSummaryAndAsksAboutTheToolsWaitingForAnAnswer()
    {
        var summary = Recorded();
        Assert.Equal("/Users/dev/Projects/demo", summary.Directory);
        Assert.All(summary.Instructions, item => Assert.Equal(ImportedInstructionStatus.Active, item.Status));
        Assert.Equal(4, summary.Instructions.Count);
        Assert.Equal(ImportedInstructionKind.Glob, summary.Instructions[3].Kind);
        Assert.Equal("/Users/dev/Projects/demo/CLAUDE.md", summary.Instructions[1].ImportedBy);
        Assert.Equal([ImportedServerStatus.Off, ImportedServerStatus.Blocked, ImportedServerStatus.Blocked], summary.Servers.Select(server => server.Status));
        Assert.Equal(["echo"], summary.NewServers.Select(server => server.Name));
        Assert.Equal("Found 1 tool from Claude Code: Echo. Turn it on?", summary.ServerPrompt);
        Assert.True(summary.Servers[0].CanToggle);
        Assert.False(summary.Servers[1].CanToggle);
        Assert.Equal("Your organization only allows tools on its approved servers, and this one is on mcp.tracker.example.net.", summary.Servers[2].Reason);
    }

    [Fact]
    public void GroupsWhatWasFoundByAgentInPlainLines()
    {
        var sources = Recorded().Sources;
        Assert.Equal([ImportedTool.ClaudeCode, ImportedTool.Cursor], sources.Select(source => source.Tool));
        Assert.Equal(["Instructions", "Skills", "Commands", "2 tools"], sources[0].Lines.Select(line => line.Title));
        Assert.Equal(["2 instruction files in use", "1 in use", "/fix-issue", "1 off, 1 blocked by your organization"], sources[0].Lines.Select(line => line.Detail));
        Assert.Equal(["2 instruction files in use", "1 blocked by your organization", "1 rule keeping files away from the agent"], sources[1].Lines.Select(line => line.Detail));
        Assert.Equal([true, false, true], sources[1].Lines.Select(line => line.Active));
    }

    [Fact]
    public void ThePromptNamesEveryToolAndEverySource()
    {
        var summary = new ImportedSetupSummary("/p")
        {
            Servers =
            [
                Server("github", [ImportedTool.ClaudeCode, ImportedTool.Cursor]), Server("postgres", [ImportedTool.ClaudeCode]), Server("linear", [ImportedTool.Cursor]),
                Server("notes", [ImportedTool.Codex], ImportedServerStatus.Off, true), Server("blocked", [ImportedTool.Codex], ImportedServerStatus.Blocked),
            ],
        };
        Assert.Equal("Found 3 tools from Claude Code and Cursor: GitHub, Postgres, Linear. Turn them on?", summary.ServerPrompt);
        Assert.Null(new ImportedSetupSummary("/p") { Servers = [Server("notes", [ImportedTool.Codex], ImportedServerStatus.On, true)] }.ServerPrompt);
        Assert.Equal("Claude Code, Cursor and Codex", ImportedText.List(["Claude Code", "Cursor", "Codex"]));
    }

    [Fact]
    public void ReadableToolNames()
    {
        Assert.Equal("GitHub", ImportedServer.DisplayNameOf("github"));
        Assert.Equal("Postgres Local", ImportedServer.DisplayNameOf("postgres-local"));
        Assert.Equal("My Docs Server", ImportedServer.DisplayNameOf("my_docs.server"));
        Assert.Equal("---", ImportedServer.DisplayNameOf("---"));
    }

    [Fact]
    public async Task ReadsTheSummaryAndTurnsAServerOnForTheFolder()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("engine-imported-setup.json"));
        transport.Enqueue("""{"id":"e3688607616c7072","name":"echo","tools":["claude-code"],"scope":"project","path":"C:\\Users\\dev\\demo\\.mcp.json","transport":"local","summary":"node echo.cjs","variables":["ECHO_TOKEN"],"status":"on","decided":true}""");
        var client = new EngineClient(new Uri("http://127.0.0.1:41000"), "pw", transport);
        Assert.Equal(3, (await client.ImportedSetupAsync(@"C:\Users\dev\A & B")).Servers.Count);
        var updated = await client.SetImportedServerAsync(@"C:\Users\dev\A & B", "e3688607616c7072", true);
        Assert.Equal(ImportedServerStatus.On, updated.Status);
        Assert.True(updated.Decided);
        Assert.Equal("http://127.0.0.1:41000/api/experimental/config/imported?location%5Bdirectory%5D=C%3A%5CUsers%5Cdev%5CA%20%26%20B", transport.Recorded[0].Url.AbsoluteUri);
        Assert.Equal("PUT", transport.Recorded[1].Method);
        Assert.Equal("http://127.0.0.1:41000/api/experimental/config/imported/mcp/e3688607616c7072?location%5Bdirectory%5D=C%3A%5CUsers%5Cdev%5CA%20%26%20B", transport.Recorded[1].Url.AbsoluteUri);
        JsonAssert.Same("""{"enabled":true}""", transport.Recorded[1].BodyJson);
    }

    [Fact]
    public void TheWordsNameFilesRelativeToTheFolderAndSayWhatATurnsOn()
    {
        var summary = Recorded();
        Assert.Equal("From Claude Code. Runs a program on this PC with your access.", ImportedSetupText.Risk(summary.Servers[0]));
        Assert.Equal("CLAUDE.md", ImportedSetupText.File("/Users/dev/Projects/demo/CLAUDE.md", "/Users/dev/Projects/demo"));
        Assert.Equal(@".cursor\rules\style.mdc", ImportedSetupText.File(@"C:\Users\dev\demo\.cursor\rules\style.mdc", @"C:\Users\dev\demo"));
        Assert.Equal("Cursor. How to write tests. For *.test.ts", ImportedSetupText.InstructionDetail(summary.Instructions[3]));
        Assert.Equal("With matching files", ImportedSetupText.InstructionState(summary.Instructions[3]));
        Assert.Equal("Claude Code. Imported by CLAUDE.md", ImportedSetupText.InstructionDetail(summary.Instructions[1]));
    }
}
