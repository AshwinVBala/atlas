using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using SeyaliCore.Http;

namespace SeyaliCore.Console;

/// <summary>Shapes from <c>@openwork/types/automations</c>, as the Seyali Admin Console serves them. Times are epoch milliseconds.</summary>
public sealed record AutomationModelRef(string ProviderId, string ModelId, string? Variant = null);

[JsonConverter(typeof(AutomationScheduleConverter))]
public abstract record AutomationSchedule
{
    public sealed record Once(string Timezone, long At) : AutomationSchedule;
    public sealed record Daily(string Timezone, int Hour, int Minute) : AutomationSchedule;
    public sealed record Weekly(string Timezone, IReadOnlyList<int> DaysOfWeek, int Hour, int Minute) : AutomationSchedule
    {
        public bool Equals(Weekly? other) => other is not null && Timezone == other.Timezone && DaysOfWeek.SequenceEqual(other.DaysOfWeek) && Hour == other.Hour && Minute == other.Minute;
        public override int GetHashCode() => HashCode.Combine(Timezone, Hour, Minute, DaysOfWeek.Count);
    }
    /// <summary>Kinds this app shows but does not create: <c>interval</c>, <c>calendar</c>, <c>event</c>.</summary>
    public sealed record Other(string KindName, JsonNode Raw) : AutomationSchedule
    {
        public bool Equals(Other? other) => other is not null && KindName == other.KindName && JsonNode.DeepEquals(Raw, other.Raw);
        public override int GetHashCode() => KindName.GetHashCode(StringComparison.Ordinal);
    }

    public string Kind => this switch
    {
        Once => "once",
        Daily => "daily",
        Weekly => "weekly",
        Other other => other.KindName,
        _ => "",
    };

    /// <summary>A short description such as "Daily at 08:30 (America/New_York)".</summary>
    public string Summary
    {
        get
        {
            static string Time(int hour, int minute) => $"{hour:00}:{minute:00}";
            switch (this)
            {
                case Once once:
                    var zone = TimeZoneLookup.Find(once.Timezone);
                    var local = TimeZoneInfo.ConvertTime(DateTimeOffset.FromUnixTimeMilliseconds(once.At), zone);
                    return $"Once, {local.ToString("MMM d, yyyy, h:mm tt", CultureInfo.InvariantCulture)} ({once.Timezone})";
                case Daily daily:
                    return $"Daily at {Time(daily.Hour, daily.Minute)} ({daily.Timezone})";
                case Weekly weekly:
                    string[] names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
                    var list = string.Join(", ", weekly.DaysOfWeek.Where(day => day is >= 0 and < 7).Select(day => names[day]));
                    return $"Weekly on {list} at {Time(weekly.Hour, weekly.Minute)} ({weekly.Timezone})";
                case Other other:
                    if (other.KindName == "interval" && other.Raw.Get("everyHours").AsInt() is { } hours) return $"Every {hours} hours";
                    if (other.KindName == "calendar") return "Around calendar meetings";
                    if (other.KindName == "event") return "Started by hand";
                    return other.KindName.Length == 0 ? "" : char.ToUpperInvariant(other.KindName[0]) + other.KindName[1..];
                default:
                    return "";
            }
        }
    }
}

public static class TimeZoneLookup
{
    public static TimeZoneInfo Find(string id)
    {
        try
        {
            return TimeZoneInfo.FindSystemTimeZoneById(id);
        }
        catch (Exception error) when (error is TimeZoneNotFoundException or InvalidTimeZoneException)
        {
            return TimeZoneInfo.Utc;
        }
    }

    /// <summary>The IANA name of this computer's time zone, which the console expects.</summary>
    public static string LocalIanaName()
    {
        var local = TimeZoneInfo.Local;
        if (local.HasIanaId) return local.Id;
        return TimeZoneInfo.TryConvertWindowsIdToIanaId(local.Id, out var iana) ? iana : "UTC";
    }
}

public sealed class AutomationScheduleConverter : JsonConverter<AutomationSchedule>
{
    public override AutomationSchedule Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var node = JsonNode.Parse(ref reader) ?? throw new JsonException("schedule is null");
        var kind = node.Str("kind") ?? throw new JsonException("schedule without kind");
        string Zone() => node.Str("timezone") ?? throw new JsonException("schedule without timezone");
        int Int(string key) => node.Get(key).AsInt() ?? throw new JsonException($"schedule without {key}");
        return kind switch
        {
            "once" => new AutomationSchedule.Once(Zone(), node.Get("at").AsLong() ?? throw new JsonException("schedule without at")),
            "daily" => new AutomationSchedule.Daily(Zone(), Int("hour"), Int("minute")),
            "weekly" => new AutomationSchedule.Weekly(Zone(), (node.Get("daysOfWeek").AsArrayOrNull() ?? throw new JsonException("no days")).Select(day => day.AsInt() ?? 0).ToList(), Int("hour"), Int("minute")),
            _ => new AutomationSchedule.Other(kind, node),
        };
    }

    public override void Write(Utf8JsonWriter writer, AutomationSchedule value, JsonSerializerOptions options)
    {
        JsonNode node = value switch
        {
            AutomationSchedule.Other other => other.Raw.DeepClone(),
            AutomationSchedule.Once once => new JsonObject { ["kind"] = "once", ["timezone"] = once.Timezone, ["at"] = once.At },
            AutomationSchedule.Daily daily => new JsonObject { ["kind"] = "daily", ["timezone"] = daily.Timezone, ["hour"] = daily.Hour, ["minute"] = daily.Minute },
            AutomationSchedule.Weekly weekly => new JsonObject
            {
                ["kind"] = "weekly", ["timezone"] = weekly.Timezone, ["daysOfWeek"] = new JsonArray(weekly.DaysOfWeek.Select(day => (JsonNode)day).ToArray()),
                ["hour"] = weekly.Hour, ["minute"] = weekly.Minute,
            },
            _ => throw new JsonException("unknown schedule"),
        };
        node.WriteTo(writer, options);
    }
}

public sealed record AutomationAttentionReason(string Code, string Message);

public sealed record Automation(string Id, string Name, string State, string CurrentRevisionId, long? NextDueAt, long? LatestRunAt,
    AutomationAttentionReason? NeedsAttentionReason, long CreatedAt, long UpdatedAt);

public sealed record AutomationRevision(string Id, int Version, string Instructions, AutomationSchedule Schedule, AutomationModelRef Model,
    string? ExecutionTarget = null, int? MaximumRuntimeMs = null);

public sealed record AutomationRunError(string Code, string Message, bool? Retryable = null);

public sealed record AutomationRunUsage(long? InputTokens, long? OutputTokens, long? CostMicros);

public sealed record AutomationRun(string Id, string AutomationId, string Trigger, long? ScheduledFor, string Status, string ExecutionTarget,
    string ProviderId, string ModelId, long? StartedAt, long? FinishedAt, AutomationRunError? Error, string? ResultSummary, AutomationRunUsage? Usage, long CreatedAt)
{
    public bool IsFinished => Status is "succeeded" or "failed" or "cancelled" or "skipped";
}

public sealed record AutomationRunEvent(string Id, int Attempt, int Sequence, string Type, JsonNode? Payload, long CreatedAt)
{
    /// <summary>The event's text, when it carries one.</summary>
    public string? Text => Payload.Str("text") ?? Payload.Str("message") ?? Payload.Str("summary");
}

public sealed record AutomationDetail(Automation Automation, AutomationRevision Revision, AutomationRun? LatestRun)
{
    public string Id => Automation.Id;
}

public sealed record AutomationList(IReadOnlyList<AutomationDetail> Items, string? NextCursor);

public sealed record AutomationRunList(IReadOnlyList<AutomationRun> Items, string? NextCursor);

public sealed record AutomationRunEnvelope(AutomationRun Run);

/// <summary>
/// Under zero data retention the console never stores a run's text. It holds the result in memory until its owner
/// first opens it, then for ten more minutes (24 hours at most), and a console restart forgets it.
/// </summary>
public sealed record AutomationRunRetention(bool Kept, string? AvailableUntil)
{
    public DateTimeOffset? AvailableUntilDate =>
        AvailableUntil is { } text && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date) ? date : null;
}

public sealed record AutomationRunReceipt(AutomationRun Run, Automation Automation, AutomationRevision Revision, IReadOnlyList<AutomationRunEvent> Events, AutomationRunRetention? Retention);

/// <summary>Body of <c>POST /api/den/v1/cloud-automations</c>.</summary>
public sealed record NewCloudAutomation
{
    public sealed record ActionBody(string Instructions, AutomationModelRef Model)
    {
        public string Kind => "agent";
    }

    public string Name { get; }
    public AutomationSchedule Schedule { get; }
    public ActionBody Action { get; }

    public NewCloudAutomation(string name, string instructions, AutomationSchedule schedule, AutomationModelRef model)
    {
        Name = name;
        Schedule = schedule;
        Action = new ActionBody(instructions, model);
    }

    public JsonNode ToJson() => new JsonObject
    {
        ["name"] = Name,
        ["schedule"] = JsonSerializer.SerializeToNode(Schedule, Json.Options),
        ["action"] = new JsonObject { ["kind"] = Action.Kind, ["instructions"] = Action.Instructions, ["model"] = JsonSerializer.SerializeToNode(Action.Model, Json.Options) },
    };

    /// <summary>Problems a person can fix before sending, in the console's own limits.</summary>
    public IReadOnlyList<string> Problems(DateTimeOffset? now = null)
    {
        var problems = new List<string>();
        var trimmed = Name.Trim();
        if (trimmed.Length == 0) problems.Add("Give the Automation a name.");
        if (trimmed.Length > 120) problems.Add("Use a name of 120 characters or fewer.");
        if (string.IsNullOrWhiteSpace(Action.Instructions)) problems.Add("Write the instructions.");
        if (Schedule is AutomationSchedule.Weekly { DaysOfWeek.Count: 0 }) problems.Add("Pick at least one day.");
        if (Schedule is AutomationSchedule.Once once && once.At < (now ?? DateTimeOffset.UtcNow).ToUnixTimeMilliseconds()) problems.Add("Pick a time in the future.");
        return problems;
    }
}
