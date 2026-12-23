using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace SeyaliCore.Http;

/// <summary>JSON settings shared by every client, and lenient readers for open-ended payloads.</summary>
public static class Json
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        NumberHandling = JsonNumberHandling.AllowReadingFromString,
    };

    public static string? Str(this JsonNode? node, string key) =>
        node is JsonObject obj && obj.TryGetPropertyValue(key, out var value) && value is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    public static string? AsString(this JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    public static double? AsDouble(this JsonNode? node)
    {
        if (node is not JsonValue v) return null;
        if (v.GetValueKind() != JsonValueKind.Number) return null;
        // A parsed number reads as any type; one built in code reads only as the type it was built with.
        if (v.TryGetValue<double>(out var d)) return d;
        if (v.TryGetValue<long>(out var l)) return l;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<ulong>(out var u)) return u;
        if (v.TryGetValue<decimal>(out var m)) return (double)m;
        if (v.TryGetValue<float>(out var f)) return f;
        return null;
    }

    public static long? AsLong(this JsonNode? node)
    {
        var d = node.AsDouble();
        return d is { } value && Math.Abs(value) < 9.0e15 && Math.Round(value) == value ? (long)value : null;
    }

    public static int? AsInt(this JsonNode? node) => node.AsLong() is { } l && l is >= int.MinValue and <= int.MaxValue ? (int)l : null;

    public static bool? AsBool(this JsonNode? node)
    {
        if (node is not JsonValue v) return null;
        return v.GetValueKind() switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null,
        };
    }

    public static JsonNode? Get(this JsonNode? node, string key) =>
        node is JsonObject obj && obj.TryGetPropertyValue(key, out var value) ? value : null;

    public static JsonArray? AsArrayOrNull(this JsonNode? node) => node as JsonArray;

    public static JsonObject? AsObjectOrNull(this JsonNode? node) => node as JsonObject;

    public static bool IsNullOrMissing(this JsonNode? node) => node is null;

    public static T? Decode<T>(JsonNode? node)
    {
        if (node is null) return default;
        try
        {
            return node.Deserialize<T>(Options);
        }
        catch (JsonException)
        {
            return default;
        }
        catch (InvalidOperationException)
        {
            return default;
        }
    }

    public static JsonNode? Parse(string text)
    {
        try
        {
            return JsonNode.Parse(text);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static JsonNode? Parse(byte[] data)
    {
        try
        {
            return data.Length == 0 ? null : JsonNode.Parse(data);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>Compact JSON text with sorted keys, for logs, summaries and the "Technical details" view.</summary>
    public static string Canonical(JsonNode? node, bool pretty = false)
    {
        var sorted = Sorted(node);
        return sorted?.ToJsonString(new JsonSerializerOptions { WriteIndented = pretty, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) ?? "null";
    }

    private static JsonNode? Sorted(JsonNode? node) => node switch
    {
        JsonObject obj => new JsonObject(obj.OrderBy(pair => pair.Key, StringComparer.Ordinal).Select(pair => KeyValuePair.Create(pair.Key, Sorted(pair.Value)))),
        JsonArray array => new JsonArray(array.Select(Sorted).ToArray()),
        null => null,
        _ => node.DeepClone(),
    };

    /// <summary>True when two JSON trees hold the same data, whatever the key order.</summary>
    public static bool Same(JsonNode? a, JsonNode? b) => JsonNode.DeepEquals(a, b);
}
