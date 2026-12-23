using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Http;

namespace SeyaliCore.Handoff
{
    /// <summary>The engine calls cloud handoff needs. <see cref="Engine.EngineClient"/> is the real one; tests use a fake.</summary>
    public interface IHandoffEngine
    {
        /// <summary>
        /// The UTF-8 JSON of the <c>data</c> object of <c>GET /api/experimental/session/:id/export</c>: <c>{info, messages}</c>. These
        /// exact bytes are hashed and uploaded.
        /// </summary>
        Task<byte[]> ExportSessionAsync(string sessionID, CancellationToken cancellationToken = default);
        /// <summary><c>DELETE /api/session/:id</c>. A session that is already gone is not an error.</summary>
        Task DeleteSessionAsync(string sessionID, CancellationToken cancellationToken = default);
        /// <summary><c>POST /api/experimental/session/import</c> with the export and <c>location: {directory}</c>. Keeps the session id.</summary>
        Task ImportSessionAsync(byte[] export, string directory, CancellationToken cancellationToken = default);
        Task<bool> IsRunningAsync(string sessionID, CancellationToken cancellationToken = default);
        Task<bool> InterruptAsync(string sessionID, CancellationToken cancellationToken = default);
        /// <summary>Sends a user message with this id, starting the agent.</summary>
        Task PromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken = default);
    }

    /// <summary>A session export as the bytes that are hashed and uploaded.</summary>
    public static class HandoffExport
    {
        /// <summary>Compact JSON with sorted keys, slashes and non-ASCII text left as they are, the Mac app's serialization.</summary>
        public static byte[] Serialize(JsonNode value) => Encoding.UTF8.GetBytes(Json.Canonical(value));

        /// <summary>The export's session id and whether it is a top-level session (only those can move).</summary>
        public static (string Id, bool TopLevel)? Info(byte[] export)
        {
            var value = Json.Parse(export);
            if (value.Get("info").Str("id") is not { } id) return null;
            return (id, value.Get("info").Get("parentID") is null);
        }
    }
}

namespace SeyaliCore.Engine
{
    using SeyaliCore.Handoff;

    public sealed partial class EngineClient : IHandoffEngine
    {
        public async Task<byte[]> ExportSessionAsync(string sessionID, CancellationToken cancellationToken = default)
        {
            var data = await transport.CheckedAsync(Request("GET", $"/api/experimental/session/{RequestBuilder.Segment(sessionID)}/export"), cancellationToken).ConfigureAwait(false);
            if (Json.Parse(data).Get("data") is not JsonObject export || export["info"] is null) throw HandoffFailure.Engine("The engine did not export the session.");
            return HandoffExport.Serialize(export);
        }

        public async Task DeleteSessionAsync(string sessionID, CancellationToken cancellationToken = default)
        {
            try
            {
                await DeleteAsync(sessionID, cancellationToken).ConfigureAwait(false);
            }
            catch (SeyaliException error) when (error.Kind == SeyaliErrorKind.Http && error.Status == 404)
            {
            }
        }

        public Task ImportSessionAsync(byte[] export, string directory, CancellationToken cancellationToken = default)
        {
            if (Json.Parse(export) is not JsonObject body) throw HandoffFailure.Corrupt("The cloud's session is not readable.");
            body["location"] = new JsonObject { ["directory"] = directory };
            return transport.CheckedAsync(Request("POST", "/api/experimental/session/import", body: body), cancellationToken);
        }

        Task<bool> IHandoffEngine.InterruptAsync(string sessionID, CancellationToken cancellationToken) => InterruptAsync(sessionID, cancellationToken);

        Task IHandoffEngine.PromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken) =>
            RunnerPromptAsync(sessionID, messageID, text, cancellationToken);
    }
}
