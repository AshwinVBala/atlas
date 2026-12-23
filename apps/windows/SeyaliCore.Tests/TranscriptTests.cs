using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Tests;

public sealed class TranscriptTests
{
    internal static List<EngineEvent> Events() =>
        new SseParser().Feed(Fixture.Data("engine-events.sse")).Select(message => EngineEvent.Decode(message.Data)).OfType<EngineEvent>().ToList();

    internal static Transcript Stored() => new("ses_x", EngineMessage.ListFromJson(Fixture.Json("engine-messages.json")["data"]));

    private static EngineEvent Event(string id, string type, string data) => new(id, type, JsonNode.Parse(data)!);

    [Fact]
    public void StreamingEventsBuildTheSameTranscriptAsTheStoredMessages()
    {
        var events = Events();
        var sessionID = events.First(e => e.Type == "session.created").SessionID!;
        var live = new Transcript(sessionID);
        var sawRunning = false;
        foreach (var e in events)
        {
            live.Apply(e);
            if (live.Running) sawRunning = true;
        }
        Assert.True(sawRunning);
        Assert.False(live.Running);
        Assert.Null(live.Failure);
        Assert.Equal([MessageRole.User, MessageRole.Assistant, MessageRole.Assistant], live.Messages.Select(message => message.Role));
        Assert.Equal("please use a tool", live.Messages[0].Text);
        var first = live.Messages[1];
        Assert.Equal(["reasoning-0", "text-0", "tool-call_1"], first.Parts.Select(part => part.Id));
        Assert.Equal(new PartKind.Reasoning("Thinking about it."), first.Parts[0].Kind);
        Assert.Equal("Let me run a command.", first.Text);
        var tool = Assert.IsType<PartKind.Tool>(first.Parts[2].Kind).Activity;
        Assert.Equal("shell", tool.Name);
        Assert.Equal(ToolStatus.Completed, tool.Status);
        Assert.Equal("Print a greeting", tool.Summary);
        Assert.Equal("echo hello-from-tool", tool.Input.Str("command"));
        Assert.Contains("hello-from-tool", tool.Output, StringComparison.Ordinal);
        Assert.Equal("Hello **world**.\n\n```swift\nlet x = 1\n```", live.Messages[2].Text);
        Assert.DoesNotContain(live.Messages, message => message.Streaming);
    }

    [Fact]
    public void StoredMessagesDecode()
    {
        var page = EngineMessage.ListFromJson(Fixture.Json("engine-messages.json")["data"]);
        Assert.Equal(4, page.Count);
        var transcript = new Transcript("ses_x", page);
        Assert.Equal([MessageRole.User, MessageRole.Assistant, MessageRole.Assistant], transcript.Messages.Select(message => message.Role));
        var parts = transcript.Messages[1].Parts;
        Assert.Equal(["reasoning-0", "text-0", "tool-call_1"], parts.Select(part => part.Id));
        var tool = Assert.IsType<PartKind.Tool>(parts[2].Kind).Activity;
        Assert.Equal(ToolStatus.Completed, tool.Status);
        Assert.Equal("bash", tool.Name);
        Assert.StartsWith("<tool-repair>", tool.Output, StringComparison.Ordinal);
        var assistant = Assert.IsType<EngineMessage.Assistant>(page[1]).Message;
        Assert.Equal(new EngineModelRef("paraframes", "mock-model", "default"), assistant.Model);
        Assert.Equal("tool-calls", assistant.Finish);
        Assert.True(assistant.Completed);
    }

    [Fact]
    public void IgnoresOtherSessionsAndRecordsFailures()
    {
        var transcript = new Transcript("ses_a");
        Assert.False(transcript.Apply(Event("e1", "session.execution.started", "{\"sessionID\":\"ses_b\"}")));
        Assert.False(transcript.Running);
        transcript.Apply(Event("e2", "session.execution.started", "{\"sessionID\":\"ses_a\"}"));
        transcript.Apply(Event("e3", "session.text.delta", "{\"sessionID\":\"ses_a\",\"assistantMessageID\":\"msg_1\",\"ordinal\":0,\"delta\":\"Hi\"}"));
        Assert.Equal("Hi", transcript.Messages[0].Text);
        Assert.True(transcript.Messages[0].Streaming);
        transcript.Apply(Event("e4", "session.tool.failed", "{\"sessionID\":\"ses_a\",\"assistantMessageID\":\"msg_1\",\"id\":\"call_9\",\"error\":{\"type\":\"denied\",\"message\":\"Blocked by your organization\"}}"));
        var tool = Assert.IsType<PartKind.Tool>(transcript.Messages[0].Parts[^1].Kind).Activity;
        Assert.Equal(ToolStatus.Failed, tool.Status);
        Assert.Equal("Blocked by your organization", tool.Error);
        transcript.Apply(Event("e5", "session.execution.failed", "{\"sessionID\":\"ses_a\",\"error\":{\"type\":\"provider\",\"message\":\"Budget reached\"}}"));
        Assert.False(transcript.Running);
        Assert.Equal("Budget reached", transcript.Failure);
        Assert.False(transcript.Messages[0].Streaming);
    }

    [Fact]
    public void QueuedUserMessagesAppearOnceAndCanBeWithdrawn()
    {
        var transcript = new Transcript("ses_a");
        var enqueued = Event("e1", "session.inbox.enqueued", "{\"sessionID\":\"ses_a\",\"inboxID\":\"msg_u\",\"item\":{\"type\":\"user\",\"payload\":{\"text\":\"Do it\"}}}");
        Assert.True(transcript.Apply(enqueued));
        Assert.False(transcript.Apply(enqueued));
        Assert.Equal(["Do it"], transcript.Messages.Select(message => message.Text));
        transcript.Apply(Event("e2", "session.inbox.cancelled", "{\"sessionID\":\"ses_a\",\"inboxID\":\"msg_u\"}"));
        Assert.Empty(transcript.Messages);
    }

    [Fact]
    public void EveryChangeMovesTheRevisionSoTheListRedrawsOnlyChangedRows()
    {
        var transcript = new Transcript("ses_a");
        transcript.Apply(Event("e1", "session.text.delta", "{\"sessionID\":\"ses_a\",\"assistantMessageID\":\"msg_1\",\"ordinal\":0,\"delta\":\"Hi\"}"));
        var before = ChatTurn.Turns(transcript.Messages)[0].Version;
        transcript.Apply(Event("e2", "session.text.delta", "{\"sessionID\":\"ses_a\",\"assistantMessageID\":\"msg_1\",\"ordinal\":0,\"delta\":\" there\"}"));
        Assert.NotEqual(before, ChatTurn.Turns(transcript.Messages)[0].Version);
        Assert.Equal("Hi there", transcript.Messages[0].Text);
    }
}

public sealed class SseParserTests
{
    [Fact]
    public void ParsesEventsAcrossChunksAndLineEndings()
    {
        var parser = new SseParser();
        var messages = new List<SseMessage>();
        messages.AddRange(parser.Feed("data: {\"a\":"));
        Assert.Empty(messages);
        messages.AddRange(parser.Feed("1}\r\n\r\n: heartbeat\n\nevent: ping\nid: 7\ndata: one\ndata: two\n\n"));
        messages.AddRange(parser.Feed("data:no-space\r"));
        messages.AddRange(parser.Feed("\n\r\n"));
        Assert.Equal([new SseMessage("{\"a\":1}"), new SseMessage("one\ntwo", "ping", "7"), new SseMessage("no-space", null, "7")], messages);
    }

    [Fact]
    public void KeepsMultiByteCharactersSplitAcrossChunks()
    {
        var parser = new SseParser();
        var messages = new List<SseMessage>();
        foreach (var b in "data: héllo ✓\n\n"u8.ToArray()) messages.AddRange(parser.Feed([b]));
        Assert.Equal(["héllo ✓"], messages.Select(message => message.Data));
    }

    [Fact]
    public void DropsAnUnfinishedEventAndCommentsAndEmptyData()
    {
        var parser = new SseParser();
        Assert.Empty(parser.Feed(": only a comment\n\nevent: x\n\n"));
        Assert.Empty(parser.Feed("data: partial"));
        parser.Finish();
        Assert.Equal(["next"], parser.Feed("data: next\n\n").Select(message => message.Data));
    }

    [Fact]
    public void DecodesTheRecordedEngineStream()
    {
        var messages = new SseParser().Feed(Fixture.Data("engine-events.sse"));
        var events = messages.Select(message => EngineEvent.Decode(message.Data)).OfType<EngineEvent>().ToList();
        Assert.Equal(messages.Count, events.Count);
        Assert.Equal("server.connected", events[0].Type);
        Assert.Contains(events, e => e.Type == "session.text.delta");
        var asked = events.First(e => e.Type == "permission.asked").Permission;
        Assert.NotNull(asked);
        Assert.Equal("shell", asked.Action);
        Assert.Equal(["echo hello-from-tool"], asked.Resources);
        Assert.Equal("call_1", asked.Source?.Id);
        Assert.False(asked.CanAlwaysAllow);
        Assert.Equal("/Users/dev/Projects/demo", events.First(e => e.Type == "session.created").Directory);
    }

    [Fact]
    public void DecodesDoubleEncodedEvents()
    {
        var inner = "{\"id\":\"evt_1\",\"type\":\"session.renamed\",\"data\":{\"sessionID\":\"ses_1\",\"title\":\"T\"}}";
        var outer = JsonValue.Create(inner).ToJsonString();
        Assert.Equal("session.renamed", EngineEvent.Decode(outer)?.Type);
        Assert.Null(EngineEvent.Decode("not json"));
        Assert.Null(EngineEvent.Decode("{\"id\":\"x\"}"));
    }
}

public sealed class ChatTurnsTests
{
    [Fact]
    public void StepsFoldIntoOneTurnWithTheReplyAfterThem()
    {
        var turns = ChatTurn.Turns(TranscriptTests.Stored().Messages);
        Assert.Equal(2, turns.Count);
        Assert.Equal(ChatTurnKind.User, turns[0].Kind);
        Assert.Equal("please use a tool", turns[0].Message!.Text);
        Assert.Equal(1797960793101, turns[0].Message!.Created);
        var agent = turns[1].Agent!;
        Assert.Equal(3, agent.Steps.Count);
        Assert.Equal(1, agent.ToolCount);
        Assert.Equal("Hello **world**.\n\n```swift\nlet x = 1\n```", agent.ReplyText);
        Assert.Equal(1797960793119, agent.Started);
        Assert.Equal(1797960793293, agent.Finished);
        Assert.Equal(0.174, agent.Duration!.Value, 4);
        Assert.Equal(new EngineModelRef("paraframes", "mock-model", "default"), agent.Model);
        Assert.False(agent.Streaming);
        Assert.Equal("Worked for 0.2s · 1 step", agent.Summary);
    }

    [Fact]
    public void StreamedEventsCarryTheirTimes()
    {
        var events = TranscriptTests.Events();
        var live = new Transcript(events.First(e => e.Type == "session.created").SessionID!);
        foreach (var e in events) live.Apply(e);
        var agent = ChatTurn.Turns(live.Messages)[^1].Agent!;
        Assert.NotNull(agent.Started);
        Assert.NotNull(agent.Duration);
        Assert.NotNull(live.Messages[0].Created);
    }

    [Fact]
    public void AFailedAttemptKeepsItsErrorAndALaterAttemptStartsANewTurn()
    {
        var ask = new TranscriptMessage { Id = "u1", Role = MessageRole.User, Parts = [new TranscriptPart("text-0", new PartKind.Text("Tidy the CSS"))] };
        var failed = new TranscriptMessage { Id = "a1", Role = MessageRole.Assistant, Error = "function tools conflict" };
        var retry = new TranscriptMessage { Id = "a2", Role = MessageRole.Assistant, Parts = [new TranscriptPart("text-0", new PartKind.Text("Working on it."))], Streaming = true };
        var turns = ChatTurn.Turns([ask, failed, retry]);
        Assert.Equal(["u1", "a1", "a2"], turns.Select(turn => turn.Id));
        Assert.Equal(["function tools conflict"], turns[1].Agent!.Errors);
        Assert.Empty(turns[2].Agent!.Errors);
        Assert.True(turns[2].Agent!.Streaming);
    }

    [Fact]
    public void AReplyWithoutStepsHasNoFoldedSteps()
    {
        var agent = new AgentTurn([new TranscriptMessage { Id = "m1", Role = MessageRole.Assistant, Parts = [new TranscriptPart("text-0", new PartKind.Text("Hi."))] }]);
        Assert.Empty(agent.Steps);
        Assert.Equal("Hi.", agent.ReplyText);
        Assert.Null(agent.Duration);
    }

    [Fact]
    public void DurationsAndAges()
    {
        Assert.Equal("0.7s", ChatTurn.FormatDuration(0.74));
        Assert.Equal("12s", ChatTurn.FormatDuration(12.4));
        Assert.Equal("1m 19s", ChatTurn.FormatDuration(79));
        Assert.Equal("2m", ChatTurn.FormatDuration(120));
        Assert.Equal("2h 5m", ChatTurn.FormatDuration(7500));
        const double now = 1_800_000_000_000;
        Assert.Equal("1s", ChatTurn.RelativeAge(now - 200, now));
        Assert.Equal("2m", ChatTurn.RelativeAge(now - 125_000, now));
        Assert.Equal("3h", ChatTurn.RelativeAge(now - 3 * 3_600_000, now));
        Assert.Equal("2d", ChatTurn.RelativeAge(now - 2 * 86_400_000, now));
    }

    [Fact]
    public void ToolSentences()
    {
        static ToolSentence Of(string name, string input, ToolStatus status = ToolStatus.Completed) =>
            new ToolActivity("c", name, status, JsonNode.Parse(input), "", "", null).Sentence;
        Assert.Equal(new ToolSentence("Ran", "echo hi", true), Of("shell", "{\"command\":\"echo hi\",\"description\":\"Say hi\"}"));
        Assert.Equal(new ToolSentence("Reading", "plan.md", true), Of("read", "{\"filePath\":\"/Users/dev/notes/plan.md\"}", ToolStatus.Running));
        Assert.Equal(new ToolSentence("Reading", "plan.md", true), Of("read", "{\"filePath\":\"C:\\\\Users\\\\dev\\\\notes\\\\plan.md\"}", ToolStatus.Running));
        Assert.Equal(new ToolSentence("Couldn't edit", "a.txt", true), Of("edit", "{\"filePath\":\"/tmp/a.txt\"}", ToolStatus.Failed));
        Assert.Equal("Updated the plan", Of("todowrite", "{}").Verb);
        Assert.Equal(new ToolSentence("Used", "lookup customer", false), Of("lookup_customer", "{}"));
    }
}
