using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Http;

namespace SeyaliCore.Remote;

/// <summary>Reading and writing the console's JSON field by field, so a required nullable field is sent as <c>null</c> and an optional one is left out, as the console's schemas say.</summary>
internal static class WireJson
{
    public static SeyaliException Missing(string type, string key) => SeyaliException.InvalidResponse($"{type}: {key} is missing or has the wrong type");

    public static string Str(JsonNode? node, string key, string type) => node.Str(key) ?? throw Missing(type, key);

    public static long Long(JsonNode? node, string key, string type) => node.Get(key).AsLong() ?? throw Missing(type, key);

    public static int Int(JsonNode? node, string key, string type) => node.Get(key).AsInt() ?? throw Missing(type, key);

    public static bool Bool(JsonNode? node, string key, string type) => node.Get(key).AsBool() ?? throw Missing(type, key);

    public static JsonNode Required(JsonNode? node, string key, string type) => node.Get(key) ?? throw Missing(type, key);

    public static JsonArray Array(JsonNode? node, string key, string type) => node.Get(key) as JsonArray ?? throw Missing(type, key);

    /// <summary>The items of an array, or an empty list when the field is missing or not an array.</summary>
    public static IEnumerable<JsonNode?> Items(JsonNode? node, string key) => node.Get(key) as JsonArray ?? [];

    public static JsonNode? Value(string? value) => value is null ? null : JsonValue.Create(value);

    public static JsonNode? Value(long? value) => value is null ? null : JsonValue.Create(value.Value);

    public static JsonNode? Value(int? value) => value is null ? null : JsonValue.Create(value.Value);

    public static JsonNode? Value(bool? value) => value is null ? null : JsonValue.Create(value.Value);

    public static JsonArray Strings(IEnumerable<string> values) => new(values.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray());

    public static JsonArray List<T>(IEnumerable<T> values, Func<T, JsonNode?> map) => new(values.Select(map).ToArray());

    /// <summary>Sets <paramref name="key"/> only when there is a value: an optional field.</summary>
    public static void Optional(this JsonObject obj, string key, JsonNode? value)
    {
        if (value is not null) obj[key] = value;
    }

    public static byte[] Bytes(JsonNode node) => Encoding.UTF8.GetBytes(node.ToJsonString(Json.Options));

    public static JsonNode Parse(byte[] body, string type)
    {
        try
        {
            return JsonNode.Parse(body) ?? throw SeyaliException.InvalidResponse($"{type}: empty answer");
        }
        catch (System.Text.Json.JsonException error)
        {
            throw SeyaliException.InvalidResponse($"{type}: {error.Message}");
        }
    }

    /// <summary>Decodes with <paramref name="read"/>, turning a malformed answer into <see cref="SeyaliException"/>.</summary>
    public static T Decode<T>(byte[] body, Func<JsonNode, T> read) => read(Parse(body, typeof(T).Name));

    public static ValueList<string> StringList(JsonNode? node, string key) =>
        Items(node, key).Select(item => item.AsString()).OfType<string>().ToValueList();
}
