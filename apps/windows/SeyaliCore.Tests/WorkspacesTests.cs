using SeyaliCore.Engine;

namespace SeyaliCore.Tests;

public sealed class WorkspacesTests
{
    private const string Home = "/Users/dev";

    private static WorkspaceList List(string[]? paths = null, string[]? expanded = null, string? active = null) =>
        new(paths, expanded, active, Home, PathStyle.Posix);

    [Fact]
    public void NormalizeExpandsTildeAndDropsTrailingSlashes()
    {
        string N(string path) => WorkspacePath.Normalize(path, Home, style: PathStyle.Posix);
        Assert.Equal("/Users/dev/Projects/demo", N("~/Projects/demo/"));
        Assert.Equal("/Users/dev", N("~"));
        Assert.Equal("/Users/dev/Projects/demo", N("/Users/dev/Projects//demo///"));
        Assert.Equal("/Users/dev/Projects/demo", N("/Users/dev/Projects/./x/../demo"));
        Assert.Equal("/Users/dev/Projects/demo", N("Projects/demo"));
        Assert.Equal("", N("  "));
        Assert.Equal("/", N("/"));
    }

    [Fact]
    public void NormalizesWindowsPaths()
    {
        const string home = @"C:\Users\dev";
        string N(string path) => WorkspacePath.Normalize(path, home, style: PathStyle.Windows);
        Assert.Equal(@"C:\Users\dev\Projects\demo", N(@"~\Projects\demo\"));
        Assert.Equal(@"C:\Users\dev\Projects\demo", N("~/Projects/demo"));
        Assert.Equal(@"C:\Users\dev\Projects\demo", N(@"c:\Users\dev\Projects\\.\x\..\demo\\"));
        Assert.Equal(@"C:\Users\dev\Projects\demo", N(@"Projects\demo"));
        Assert.Equal(@"D:\", N(@"d:\"));
        Assert.Equal(@"\\nas\share\team", N(@"\\nas\share\team\"));
        Assert.True(WorkspacePath.IsAncestor(@"C:\Users\dev\a", @"C:\Users\dev\a\src", PathStyle.Windows));
        Assert.True(WorkspacePath.IsAncestor(@"C:\", @"C:\Users", PathStyle.Windows));
        Assert.False(WorkspacePath.IsAncestor(@"C:\Users\dev\a", @"C:\Users\dev\ab", PathStyle.Windows));
        Assert.Equal("demo", WorkspacePath.DisplayName(@"C:\Users\dev\Projects\demo"));
        var list = new WorkspaceList([@"C:\Users\dev\a", @"C:\Users\dev\a\nested"], home: home, style: PathStyle.Windows);
        Assert.Equal(@"C:\Users\dev\a\nested", list.WorkspaceContaining(@"C:\Users\dev\a\nested\deeper", home));
        Assert.Equal(@"C:\Users\dev\a", list.WorkspaceContaining(@"c:\users\dev\a\src", home));
    }

    [Fact]
    public void NormalizeResolvesSymbolicLinks()
    {
        if (OperatingSystem.IsWindows()) return;
        var root = TestEnvironment.TemporaryRoot();
        try
        {
            var real = Directory.CreateDirectory(Path.Combine(root, "real")).FullName;
            var link = Path.Combine(root, "link");
            Directory.CreateSymbolicLink(link, real);
            var viaLink = WorkspacePath.Normalize(link + "/", Home, style: PathStyle.Posix);
            var direct = WorkspacePath.Normalize(real, Home, style: PathStyle.Posix);
            Assert.Equal(direct, viaLink);
            Assert.EndsWith("/real", viaLink, StringComparison.Ordinal);
            var list = List();
            list.Add(real, Home);
            list.Add(link, Home);
            Assert.Equal([direct], list.Paths);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void ColorMatchesTheReactApp()
    {
        Assert.Equal(9, WorkspacePath.ColorIndex("/Users/dev/Projects/demo"));
        Assert.Equal(2, WorkspacePath.ColorIndex("/Users/dev/café"));
        Assert.Equal(0xD9921Au, WorkspacePath.Color("/Users/dev/café"));
    }

    [Fact]
    public void DisplayName()
    {
        Assert.Equal("agent-world", WorkspacePath.DisplayName("/Users/dev/agent-world"));
        Assert.Equal("/", WorkspacePath.DisplayName("/"));
    }

    [Fact]
    public void MigrationKeepsEveryRecentFolderWithTheCurrentOneFirst()
    {
        var list = WorkspaceList.Migrated(["/Users/dev/b", "/Users/dev/a/", "/Users/dev/c", "/Users/dev/b"], "/Users/dev/a", Home, PathStyle.Posix);
        Assert.Equal(["/Users/dev/a", "/Users/dev/b", "/Users/dev/c"], list.Paths);
        Assert.Equal("/Users/dev/a", list.Active);
        Assert.Equal(["/Users/dev/a"], list.Expanded);
        Assert.True(WorkspaceList.Migrated([], null, Home, PathStyle.Posix).IsEmpty);
    }

    [Fact]
    public void AnActiveFolderMissingFromTheSavedListIsAddedBack()
    {
        var list = List(["/Users/dev/a"], ["/Users/dev/zzz"], "/Users/dev/b");
        Assert.Equal(["/Users/dev/a", "/Users/dev/b"], list.Paths);
        Assert.Equal("/Users/dev/b", list.Active);
        Assert.Empty(list.Expanded);
    }

    [Fact]
    public void AddAppendsActivatesAndExpands()
    {
        var list = List();
        Assert.Equal("/Users/dev/a", list.Add("/Users/dev/a", Home));
        list.Add("~/b/", Home);
        Assert.Equal(["/Users/dev/a", "/Users/dev/b"], list.Paths);
        Assert.Equal("/Users/dev/b", list.Active);
        Assert.Equal(["/Users/dev/a", "/Users/dev/b"], list.Expanded);
    }

    [Fact]
    public void AddingAListedFolderOnlyActivatesIt()
    {
        var list = List(["/Users/dev/a", "/Users/dev/b"], active: "/Users/dev/b");
        list.Add("/Users/dev/a/", Home);
        Assert.Equal(["/Users/dev/a", "/Users/dev/b"], list.Paths);
        Assert.Equal("/Users/dev/a", list.Active);
        Assert.Equal(["/Users/dev/a"], list.Expanded);
    }

    [Fact]
    public void ActivateIgnoresFoldersNotListed()
    {
        var list = List(["/Users/dev/a"], active: "/Users/dev/a");
        list.Activate("/Users/dev/other");
        Assert.Equal("/Users/dev/a", list.Active);
        list.Activate(null);
        Assert.Null(list.Active);
    }

    [Fact]
    public void ToggleExpandedKeepsSidebarOrder()
    {
        var list = List(["/Users/dev/a", "/Users/dev/b", "/Users/dev/c"]);
        list.ToggleExpanded("/Users/dev/c");
        list.ToggleExpanded("/Users/dev/a");
        Assert.Equal(["/Users/dev/a", "/Users/dev/c"], list.Expanded);
        list.ToggleExpanded("/Users/dev/a");
        Assert.Equal(["/Users/dev/c"], list.Expanded);
        list.ToggleExpanded("/Users/dev/missing");
        Assert.Equal(["/Users/dev/c"], list.Expanded);
    }

    [Fact]
    public void RemovingTheActiveFolderActivatesTheNextOne()
    {
        var list = List(["/Users/dev/a", "/Users/dev/b", "/Users/dev/c"], active: "/Users/dev/b");
        list.Remove("/Users/dev/b");
        Assert.Equal(["/Users/dev/a", "/Users/dev/c"], list.Paths);
        Assert.Equal("/Users/dev/c", list.Active);
        Assert.True(list.IsExpanded("/Users/dev/c"));
    }

    [Fact]
    public void RemovingTheLastActiveFolderFallsBackToThePreviousOne()
    {
        var list = List(["/Users/dev/a", "/Users/dev/b"], active: "/Users/dev/b");
        list.Remove("/Users/dev/b");
        Assert.Equal("/Users/dev/a", list.Active);
        list.Remove("/Users/dev/a");
        Assert.Null(list.Active);
        Assert.True(list.IsEmpty);
    }

    [Fact]
    public void RemovingSkipsFoldersThatAreGone()
    {
        var list = List(["/Users/dev/a", "/Users/dev/b", "/Users/dev/gone"], active: "/Users/dev/b");
        list.Remove("/Users/dev/b", path => path != "/Users/dev/gone");
        Assert.Equal("/Users/dev/a", list.Active);
        list.Remove("/Users/dev/a", path => path != "/Users/dev/gone");
        Assert.Null(list.Active);
        Assert.Equal(["/Users/dev/gone"], list.Paths);
    }

    [Fact]
    public void RemovingAnInactiveFolderKeepsTheActiveOne()
    {
        var list = List(["/Users/dev/a", "/Users/dev/b"], ["/Users/dev/a"], "/Users/dev/b");
        list.Remove("/Users/dev/a");
        Assert.Equal("/Users/dev/b", list.Active);
        Assert.Empty(list.Expanded);
    }

    [Fact]
    public void RelocateKeepsPositionAndRole()
    {
        var list = List(["/Users/dev/a", "/Users/dev/old", "/Users/dev/c"], ["/Users/dev/old"], "/Users/dev/old");
        list.Relocate("/Users/dev/old", "/Users/dev/new/", Home);
        Assert.Equal(["/Users/dev/a", "/Users/dev/new", "/Users/dev/c"], list.Paths);
        Assert.Equal("/Users/dev/new", list.Active);
        Assert.Equal(["/Users/dev/new"], list.Expanded);
    }

    [Fact]
    public void RelocateOntoAListedFolderMergesThem()
    {
        var list = List(["/Users/dev/a", "/Users/dev/old"], active: "/Users/dev/old");
        list.Relocate("/Users/dev/old", "/Users/dev/a", Home);
        Assert.Equal(["/Users/dev/a"], list.Paths);
        Assert.Equal("/Users/dev/a", list.Active);
    }

    [Fact]
    public void RoutesSessionsToTheirWorkspaceByDirectory()
    {
        var list = List(["/Users/dev/a", "/Users/dev/a/nested", "/Users/dev/b"]);
        Assert.Equal("/Users/dev/a", list.WorkspaceContaining("/Users/dev/a", Home));
        Assert.Equal("/Users/dev/a", list.WorkspaceContaining("/Users/dev/a/", Home));
        Assert.Equal("/Users/dev/a", list.WorkspaceContaining("/Users/dev/a/src", Home));
        Assert.Equal("/Users/dev/a/nested", list.WorkspaceContaining("/Users/dev/a/nested/deeper", Home));
        Assert.Equal("/Users/dev/b", list.WorkspaceContaining("~/b", Home));
        Assert.Null(list.WorkspaceContaining("/Users/dev/ab", Home));
        Assert.Null(list.WorkspaceContaining("/Users/dev/other", Home));
        Assert.Null(list.WorkspaceContaining(null, Home));
    }

    [Fact]
    public void CopiesAreIndependent()
    {
        var list = List(["/Users/dev/a"], active: "/Users/dev/a");
        var copy = list.Copy();
        copy.Add("/Users/dev/b", Home);
        Assert.Equal(["/Users/dev/a"], list.Paths);
        Assert.NotEqual(list, copy);
        Assert.Equal(list, List(["/Users/dev/a"], null, "/Users/dev/a"));
    }
}

public sealed class MarkdownTests
{
    [Fact]
    public void SplitsCodeFencesAndKeepsAnUnclosedFenceAsCode()
    {
        var blocks = Markdown.Blocks("# Plan\n\nDo **this** first.\nThen that.\n\n- one\n  - nested\n2. two\n\n```swift\nlet x = 1\n```\nAfter.\n```sh\necho still streaming");
        Assert.Equal(
        [
            new Markdown.Block.Heading("Plan"),
            new Markdown.Block.Paragraph("Do **this** first.\nThen that."),
            new Markdown.Block.Item("•", "one", 0),
            new Markdown.Block.Item("•", "nested", 1),
            new Markdown.Block.Item("2.", "two", 0),
            new Markdown.Block.CodeBlock("swift", "let x = 1"),
            new Markdown.Block.Paragraph("After."),
            new Markdown.Block.CodeBlock("sh", "echo still streaming"),
        ], blocks);
        Assert.Null(Markdown.Heading("#hashtag"));
    }

    [Fact]
    public void InlineStylesAndLinks()
    {
        Assert.Equal(
        [
            new Markdown.Span("Hello "), new Markdown.Span("world", Markdown.SpanStyle.Bold), new Markdown.Span(", run "),
            new Markdown.Span("make cli", Markdown.SpanStyle.Code), new Markdown.Span(" and read "),
            new Markdown.Span("the docs", Link: "https://example.test/docs"), new Markdown.Span(". "),
            new Markdown.Span("Very", Markdown.SpanStyle.Italic), new Markdown.Span(" "), new Markdown.Span("old", Markdown.SpanStyle.Strike), new Markdown.Span("."),
        ], Markdown.Inline("Hello **world**, run `make cli` and read [the docs](https://example.test/docs). *Very* ~~old~~."));
        Assert.Equal([new Markdown.Span("2 * 3 = 6 and snake_case_name stay, as does [x](javascript:alert)")],
            Markdown.Inline("2 * 3 = 6 and snake_case_name stay, as does [x](javascript:alert)"));
        Assert.Equal([new Markdown.Span("**unclosed")], Markdown.Inline("**unclosed"));
    }
}
