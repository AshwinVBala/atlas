using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Tests;

/// <summary>
/// The <c>/</c> and <c>@</c> menus, as the Mac app's <c>ComposerTests</c>: fuzzy ranking, when the menu opens, tokens and
/// their mention ranges, and the prompt the engine receives. The catalog fixtures are answers recorded from a real
/// <c>seyali serve</c>, shared with the Mac tests.
/// </summary>
public sealed class ComposerTests
{
    private const string Folder = "/Users/dev/Projects/demo";

    [Fact]
    public void RanksWholeNamesThenStartsThenWordsThenScatteredLetters()
    {
        Assert.Null(FuzzyMatch.Score("xyz", "review"));
        Assert.Equal(0, FuzzyMatch.Score("", "review"));
        var exact = FuzzyMatch.Score("review", "review")!.Value;
        var prefix = FuzzyMatch.Score("rev", "review")!.Value;
        var word = FuzzyMatch.Score("rev", "code-review")!.Value;
        var inside = FuzzyMatch.Score("vie", "review")!.Value;
        var scattered = FuzzyMatch.Score("rvw", "review")!.Value;
        Assert.True(exact > prefix && prefix > word && word > inside && inside > scattered);
        Assert.Equal(prefix, FuzzyMatch.Score("REV", "review"));
        Assert.True(FuzzyMatch.ScorePath("auth", "src/auth.ts") > FuzzyMatch.ScorePath("auth", "docs/oauth-guide.md"));
    }

    [Fact]
    public void SlashOpensOnlyWhenTypedFirst()
    {
        var draft = new ComposerDraft();
        var menu = new ComposerMenu();
        Type("/", draft, menu);
        Assert.Equal(ComposerTrigger.Command, menu.Trigger);
        Type("re", draft, menu);
        Assert.Equal("re", menu.Query);
        Type(" ", draft, menu);
        Assert.False(menu.IsOpen);

        var other = new ComposerDraft("fix ");
        var closed = new ComposerMenu();
        Type("/", other, closed);
        Assert.False(closed.IsOpen);
    }

    [Fact]
    public void AtOpensAtAWordStartAndFollowsTheCaret()
    {
        var menu = new ComposerMenu();
        Type("@", new ComposerDraft("look at"), menu);
        Assert.False(menu.IsOpen);

        var draft = new ComposerDraft("look at (");
        Type("@", draft, menu);
        Assert.Equal(ComposerTrigger.Mention, menu.Trigger);
        Assert.Equal(9, menu.Anchor);
        Type("sr", draft, menu);
        Assert.Equal("sr", menu.Query);
        menu.Update(draft, 3, null);
        Assert.False(menu.IsOpen);

        draft = new ComposerDraft();
        Type("@", draft, menu);
        Assert.True(menu.IsOpen);
        var edit = draft.SetText("");
        menu.Update(draft, 0, edit);
        Assert.False(menu.IsOpen);
    }

    [Fact]
    public void PastedTextNeverOpensTheMenu()
    {
        var draft = new ComposerDraft("see ");
        var menu = new ComposerMenu();
        menu.Update(draft, 16, draft.SetText("see @src/auth.ts"));
        Assert.False(menu.IsOpen);
    }

    [Fact]
    public void RowsMoveWrapAndKeepTheHighlight()
    {
        var draft = new ComposerDraft();
        var menu = new ComposerMenu();
        Type("/", draft, menu);
        var rows = new[] { "a", "b", "c" }.Select(name => new ComposerSuggestion(ComposerSuggestionKind.Command, name, "/" + name)).ToList();
        menu.Show(rows, false);
        menu.Move(-1);
        Assert.Equal("c", menu.Selection?.Name);
        menu.Move(2);
        Assert.Equal("b", menu.Selection?.Name);
        menu.Show([rows[2], rows[1]], false);
        Assert.Equal("b", menu.Selection?.Name);
        menu.Show([], true);
        Assert.Equal("Searching…", menu.EmptyText);
        menu.Show([], false);
        Assert.Equal("No matches", menu.EmptyText);
    }

    [Fact]
    public void ChoosingACommandWritesItsNameAndAnActionRunsInstead()
    {
        var draft = new ComposerDraft();
        var menu = new ComposerMenu();
        Type("/rev", draft, menu);
        var choice = menu.Choose(new ComposerSuggestion(ComposerSuggestionKind.Command, "review", "/review"), draft);
        Assert.Equal("/review ", draft.Text);
        Assert.Equal(8, choice.Caret);
        Assert.Empty(draft.Tokens);
        draft.SetText("/review the sign in code");
        var catalog = RecordedCatalog();
        Assert.Equal("Review the changes for bugs", catalog.CommandStarting(draft)?.Description);
        Assert.Equal(new ComposerSubmission(new EnginePrompt("the sign in code"), "review"), draft.Submission(catalog.CommandNames, Folder));

        draft = new ComposerDraft();
        Type("/ne", draft, menu);
        Assert.Equal("new", menu.Choose(new ComposerSuggestion(ComposerSuggestionKind.Action, "new", "/new"), draft).Action);
        Assert.Equal("", draft.Text);
    }

    [Fact]
    public void AFileTokenKeepsItsRangeAsTextBeforeItChanges()
    {
        var draft = new ComposerDraft("check  please");
        var menu = new ComposerMenu();
        menu.Update(draft, 7, draft.SetText("check @ please"));
        Assert.True(menu.IsOpen);
        Type("au", draft, menu, 7);
        var choice = menu.Choose(new ComposerSuggestion(ComposerSuggestionKind.File, "src/auth.ts", "src/auth.ts"), draft);
        Assert.Equal("check @src/auth.ts please", draft.Text);
        Assert.Equal(19, choice.Caret);
        Assert.Equal([6], draft.Tokens.Select(token => token.Start));
        draft.SetText("Please check @src/auth.ts please");
        Assert.Equal([13], draft.Tokens.Select(token => token.Start));
        draft.SetText("😀 Please check @src/auth.ts please");
        Assert.Equal([16], draft.Tokens.Select(token => token.Start));
        draft.SetText("😀 Please check @src/aXuth.ts please");
        Assert.Empty(draft.Tokens);
    }

    [Fact]
    public void BackspaceIntoATokenRemovesTheWholeToken()
    {
        var draft = new ComposerDraft("ask ");
        draft.InsertToken(ComposerTokenKind.Agent, "explore", "@explore", 4, 0);
        Assert.Equal("ask @explore ", draft.Text);
        Assert.Null(draft.DeletionRange(13, 0, false));
        Assert.Equal((4, 8), draft.DeletionRange(12, 0, false));
        Assert.Equal((4, 8), draft.DeletionRange(4, 0, true));
        Assert.Null(draft.DeletionRange(4, 0, false));
        Assert.Equal((2, 10), draft.DeletionRange(2, 4, false));
        draft.Replace(4, 8, "");
        Assert.Empty(draft.Tokens);
        Assert.Equal(new ComposerSubmission(new EnginePrompt("ask")), draft.Submission(new HashSet<string>(), Folder));
    }

    [Fact]
    public void BuildsThePromptWithEveryMentionMeasuredInTheSentText()
    {
        var draft = new ComposerDraft("  ");
        var caret = draft.InsertToken(ComposerTokenKind.Skill, "brand-voice", "/brand-voice", 2, 0);
        caret = draft.Replace(caret, 0, "Check ");
        caret = draft.InsertToken(ComposerTokenKind.File, "src/auth.ts", "@src/auth.ts", caret, 0);
        caret = draft.Replace(caret, 0, "and ");
        caret = draft.InsertToken(ComposerTokenKind.Folder, "My Docs/", "@My Docs/", caret, 0);
        caret = draft.Replace(caret, 0, "with ");
        caret = draft.InsertToken(ComposerTokenKind.Agent, "researcher", "@researcher", caret, 0);
        caret = draft.InsertToken(ComposerTokenKind.Reference, "other", "@other", caret, 0, "/Users/dev/Projects/other-repo");
        draft.Replace(caret, 0, "\n");

        var submission = draft.Submission(new HashSet<string> { "brand-voice" }, Folder);
        Assert.False(submission.IsCommand, "a skill token at the start is not a command, even when a command has its name");
        JsonAssert.Same("""
            {"text":"/brand-voice Check @src/auth.ts and @My Docs/ with @researcher @other",
             "files":[
              {"uri":"file:///Users/dev/Projects/demo/src/auth.ts","name":"src/auth.ts","mention":{"start":19,"end":31,"text":"@src/auth.ts"}},
              {"uri":"file:///Users/dev/Projects/demo/My%20Docs/","name":"My Docs","mention":{"start":36,"end":45,"text":"@My Docs/"}},
              {"uri":"file:///Users/dev/Projects/other-repo/","name":"other","mention":{"start":63,"end":69,"text":"@other"}}],
             "agents":[{"name":"researcher","mention":{"start":51,"end":62,"text":"@researcher"}}],
             "skills":[{"id":"brand-voice","mention":{"start":0,"end":12,"text":"/brand-voice"}}]}
            """, submission.Prompt.ToJson());
    }

    [Fact]
    public async Task CommandArgumentsCarryTheirMentions()
    {
        var draft = new ComposerDraft("/review ");
        draft.InsertToken(ComposerTokenKind.File, "src/auth.ts", "@src/auth.ts", 8, 0);
        var submission = draft.Submission(new HashSet<string> { "review" }, Folder);
        Assert.Equal("review", submission.Command);
        Assert.Equal(new EnginePromptMention(0, 12, "@src/auth.ts"), submission.Prompt.Files.Single().Mention);

        var transport = new FakeTransport();
        transport.Enqueue("", 204);
        transport.Enqueue("", 204);
        var client = new EngineClient(new Uri("http://127.0.0.1:41000"), "pw", transport);
        await client.RunCommandAsync("ses_1", "review", submission.Prompt, TestContext.Current.CancellationToken);
        JsonAssert.Same("""
            {"name":"review","text":"@src/auth.ts",
             "files":[{"uri":"file:///Users/dev/Projects/demo/src/auth.ts","name":"src/auth.ts","mention":{"start":0,"end":12,"text":"@src/auth.ts"}}]}
            """, transport.Recorded[0].BodyJson);
        await client.PromptAsync("ses_1", "plain", cancellationToken: TestContext.Current.CancellationToken);
        JsonAssert.Same("{\"text\":\"plain\"}", transport.Recorded[1].BodyJson);
    }

    [Fact]
    public void FileAddressesForEveryKindOfFolder()
    {
        Assert.Equal("file:///Users/dev/A%20%26%20B/src/a%23b.ts", ComposerDraft.FileUri("/Users/dev/A & B/", "src/a#b.ts", false));
        Assert.Equal("file:///C:/Users/dev/proj/src/auth.ts", ComposerDraft.FileUri(@"C:\Users\dev\proj", "src/auth.ts", false));
        Assert.Equal("file:///C:/Users/dev/proj/My%20Docs/", ComposerDraft.FileUri(@"C:\Users\dev\proj\", "My Docs", true));
        Assert.Equal("file:///etc/", ComposerDraft.FileUri("/", "etc", true));
    }

    [Fact]
    public void ReadsTheRecordedCatalogAndSaysWhereThingsCameFrom()
    {
        var catalog = RecordedCatalog([new ComposerAction("new", "Start a new session"), new ComposerAction("review", "Shadowed")]);
        Assert.Equal(["init", "review", "goal", "automation", "tidy", "hello"], catalog.Commands.Select(command => command.Name));
        Assert.Equal(["new"], catalog.Actions.Select(action => action.Name));
        var all = ComposerSuggestions.Commands("", catalog, null);
        Assert.Equal(["/init", "/review", "/goal", "/automation", "/tidy", "/hello", "/browser", "/brand-voice", "/new"], all.Select(row => row.Title));
        var review = all.Single(row => row.Name == "review");
        Assert.Equal("Review the changes for bugs", review.Detail);
        Assert.Equal("from Claude Code", review.Source);
        Assert.Equal("from Cursor", all.Single(row => row.Name == "tidy").Source);
        Assert.Null(all.Single(row => row.Name == "hello").Source);
        Assert.Equal("from Claude Code", all.Single(row => row.Name == "brand-voice").Source);
        Assert.Equal("Built in", all.Single(row => row.Name == "browser").Source);
        Assert.Equal("Command review, Review the changes for bugs, from Claude Code", review.AccessibilityLabel);
        Assert.Equal("review", ComposerSuggestions.Commands("rv", catalog, null)[0].Name);
    }

    [Fact]
    public void LeavesTheEngineOpencodeSkillOutOfTheMenuButInTheCatalog()
    {
        var recorded = RecordedCatalog();
        Assert.Contains(recorded.Skills, skill => skill.Id == "opencode");
        Assert.Empty(ComposerSuggestions.Commands("opencode", recorded, null));
        var catalog = new ComposerCatalog(recorded.Commands, [.. recorded.Skills, new EngineSkillInfo("opencode", "opencode", Path: "/Users/dev/Projects/demo/.claude/skills/opencode/SKILL.md")]);
        var own = Assert.Single(ComposerSuggestions.Commands("opencode", catalog, null));
        Assert.Null(own.Source);
    }

    [Fact]
    public void PlaceholderNamesTheMenus() => Assert.Equal("Describe your task, / for commands, @ for files", ComposerSuggestions.Placeholder);

    [Fact]
    public void OffersAModelLimitedSkillOnlyToItsModels()
    {
        var recorded = RecordedCatalog();
        var catalog = new ComposerCatalog(recorded.Commands, [.. recorded.Skills, new EngineSkillInfo("vision-only", "vision-only", Models: ["paraframes/gpt-5", "qwen3"])]);
        List<string> Names(EngineModelRef? model) => ComposerSuggestions.Commands("vision", catalog, model).Select(row => row.Name).ToList();
        Assert.Equal(["vision-only"], Names(new EngineModelRef("paraframes", "gpt-5")));
        Assert.Equal(["vision-only"], Names(new EngineModelRef("other", "qwen3")));
        Assert.Empty(Names(new EngineModelRef("paraframes", "qwen3-coder")));
        Assert.Empty(Names(null));
    }

    [Fact]
    public void MentionsListSubagentsReferencesAndFoundFiles()
    {
        var catalog = RecordedCatalog();
        var found = (JsonNode.Parse(Fixture.Data("engine-fs-find.json"))!.Get("data").AsArrayOrNull() ?? []).Select(ComposerCatalog.FileFromJson).ToList();
        var rows = ComposerSuggestions.Mentions("", catalog, found);
        Assert.Equal(["@general", "@explore", "@researcher", "@other"], rows.Take(4).Select(row => row.Title));
        Assert.Equal("/Users/dev/Projects/other-repo", rows.Single(row => row.Name == "other").Path);
        var auth = ComposerSuggestions.Mentions("auth", catalog, found);
        Assert.Equal("src/auth.ts", auth[0].Title);
        Assert.Equal("src", auth[0].Detail);
        Assert.DoesNotContain(auth, row => row.Name == ".claude/");
    }

    [Fact]
    public async Task AsksTheEngineForFiles()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("engine-fs-find.json"));
        var client = new EngineClient(new Uri("http://127.0.0.1:41000"), "pw", transport);
        var found = await client.FindFilesAsync("/Users/dev/A & B", "a b", cancellationToken: TestContext.Current.CancellationToken);
        Assert.Equal(new EngineFileEntry("src/auth.ts", false), found[0]);
        Assert.Equal("http://127.0.0.1:41000/api/fs/find?location%5Bdirectory%5D=%2FUsers%2Fdev%2FA%20%26%20B&query=a%20b&limit=50", transport.Recorded[0].Url.AbsoluteUri);
    }

    [Fact]
    public async Task OnlyTheNewestSearchAnswers()
    {
        using var search = new LatestSearch<string>(TimeSpan.FromMilliseconds(20));
        var delivered = new List<string>();
        var runs = new[] { "s", "sr", "src" }.Select(query => search.RunAsync(_ => Task.FromResult(query), (value, _) => delivered.Add(value!))).ToList();
        await Task.WhenAll(runs);
        Assert.Equal(["src"], delivered);
    }

    internal static ComposerCatalog RecordedCatalog(IReadOnlyList<ComposerAction>? actions = null)
    {
        static List<JsonNode?> Data(string name) => (JsonNode.Parse(Fixture.Data(name))!.Get("data").AsArrayOrNull() ?? []).ToList();
        return new ComposerCatalog(
            Data("engine-command-list.json").Select(ComposerCatalog.CommandFromJson).ToList(),
            Data("engine-skill-list.json").Select(ComposerCatalog.SkillFromJson).ToList(),
            Data("engine-agent-list.json").Select(ComposerCatalog.AgentFromJson).ToList(),
            Data("engine-reference-list.json").Select(ComposerCatalog.ReferenceFromJson).ToList(),
            ImportedSetupSummary.FromJson(JsonNode.Parse(Fixture.Data("engine-imported-commands.json"))!),
            actions);
    }

    /// <summary>Types <paramref name="text"/> one character at a time at <paramref name="position"/> (the end by default), as a keyboard would.</summary>
    private static void Type(string text, ComposerDraft draft, ComposerMenu menu, int? position = null)
    {
        var caret = position ?? draft.Text.Length;
        foreach (var character in text)
        {
            var edit = draft.SetText(draft.Text[..caret] + character + draft.Text[caret..]);
            caret++;
            menu.Update(draft, caret, edit);
        }
    }
}
