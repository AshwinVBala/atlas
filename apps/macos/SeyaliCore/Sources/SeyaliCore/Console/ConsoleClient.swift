import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The Seyali Admin Console's Den-compatible API (`<console>/api/den/v1/*`), authenticated with the member's personal key.
public struct ConsoleClient: Sendable {
    public let console: URL
    public let token: String?
    private let transport: any HTTPTransport
    private let userAgent: String

    public init(console: URL, token: String?, transport: any HTTPTransport = ConsoleRetryingTransport(URLSessionTransport(session: URLSessionTransport.consoleSession())),
                userAgent: String = "SeyaliAgent-mac") {
        self.console = console
        self.token = token
        self.transport = transport
        self.userAgent = userAgent
    }

    public func withToken(_ token: String?) -> ConsoleClient {
        ConsoleClient(console: console, token: token, transport: transport, userAgent: userAgent)
    }

    /// `<console>/v1`: Seyali Guard's OpenAI-compatible endpoint, which the engine uses as its model provider.
    public var guardBaseURL: URL { console.appendingPathComponent("v1") }

    // MARK: Sign-in

    public func exchange(grant: String) async throws -> DesktopHandoffExchange {
        struct Body: Encodable { var grant: String }
        let request = try makeRequest("POST", "/api/den/v1/auth/desktop-handoff/exchange", body: Body(grant: grant), authenticated: false)
        return try await transport.json(request, as: DesktopHandoffExchange.self)
    }

    /// Revokes this app's key. The console answers `{success: true}`.
    public func signOut() async throws {
        let request = try makeRequest("POST", "/api/den/api/auth/sign-out", body: JSONValue.object([:]))
        _ = try await transport.checked(request)
    }

    // MARK: Account

    public func me() async throws -> ConsoleMe {
        try await transport.json(try makeRequest("GET", "/api/den/v1/me"), as: ConsoleMe.self)
    }

    public func orgs() async throws -> ConsoleOrgs {
        try await transport.json(try makeRequest("GET", "/api/den/v1/me/orgs"), as: ConsoleOrgs.self)
    }

    public func desktopConfig() async throws -> ConsoleDesktopConfig {
        try await transport.json(try makeRequest("GET", "/api/den/v1/me/desktop-config"), as: ConsoleDesktopConfig.self)
    }

    public func providers() async throws -> [ConsoleProvider] {
        try await transport.json(try makeRequest("GET", "/api/den/v1/llm-providers"), as: ConsoleProviderList.self).llmProviders
    }

    // MARK: Usage

    public func usage(days: Int = 30) async throws -> ConsoleUsage {
        try await transport.json(try makeRequest("GET", "/api/den/v1/gateway/usage/me", query: [URLQueryItem(name: "days", value: String(days))]), as: ConsoleUsage.self)
    }

    public func usageLimits() async throws -> ConsoleUsageLimits {
        try await transport.json(try makeRequest("GET", "/api/den/v1/gateway/usage-limits/me"), as: ConsoleUsageLimits.self)
    }

    // MARK: Artifacts

    public func artifacts() async throws -> [ConsoleArtifact] {
        try await transport.json(try makeRequest("GET", "/api/den/v1/mcp-apps"), as: ConsoleArtifactList.self).apps
    }

    /// The MCP server of one artifact, `<console>/mcp/agent/connections/<id>`.
    public func artifactServer(_ connectionId: String) -> MCPClient {
        MCPClient(endpoint: console.appendingPathComponent("mcp/agent/connections").appendingPathComponent(connectionId),
                  token: token ?? "", transport: transport)
    }

    // MARK: Automations

    public func automations() async throws -> [AutomationDetail] {
        var items: [AutomationDetail] = []
        var cursor: String? = nil
        repeat {
            var query = [URLQueryItem(name: "limit", value: "100")]
            if let cursor = cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
            let page = try await transport.json(try makeRequest("GET", "/api/den/v1/automations", query: query), as: AutomationList.self)
            items.append(contentsOf: page.items)
            cursor = page.nextCursor
        } while cursor != nil && items.count < 1_000
        return items
    }

    public func createCloudAutomation(_ automation: NewCloudAutomation) async throws -> AutomationDetail {
        try await transport.json(try makeRequest("POST", "/api/den/v1/cloud-automations", body: automation), as: AutomationDetail.self)
    }

    public func setActive(automationId: String, active: Bool) async throws -> AutomationDetail {
        let path = "/api/den/v1/automations/\(escape(automationId))/\(active ? "activate" : "deactivate")"
        return try await transport.json(try makeRequest("POST", path, body: JSONValue.object([:])), as: AutomationDetail.self)
    }

    /// Archives the Automation. It stops running and leaves the list.
    public func archive(automationId: String) async throws {
        _ = try await transport.checked(try makeRequest("DELETE", "/api/den/v1/automations/\(escape(automationId))"))
    }

    public func runNow(automationId: String) async throws -> AutomationRun {
        let body: JSONValue = ["executionTarget": "cloud"]
        return try await transport.json(try makeRequest("POST", "/api/den/v1/automations/\(escape(automationId))/run", body: body), as: AutomationRunEnvelope.self).run
    }

    public func runs(automationId: String, limit: Int = 50) async throws -> [AutomationRun] {
        let request = try makeRequest("GET", "/api/den/v1/automations/\(escape(automationId))/runs", query: [URLQueryItem(name: "limit", value: String(limit))])
        return try await transport.json(request, as: AutomationRunList.self).items
    }

    public func receipt(runId: String) async throws -> AutomationRunReceipt {
        try await transport.json(try makeRequest("GET", "/api/den/v1/automation-runs/\(escape(runId))"), as: AutomationRunReceipt.self)
    }

    public func cancel(runId: String) async throws -> AutomationRun {
        try await transport.json(try makeRequest("POST", "/api/den/v1/automation-runs/\(escape(runId))/cancel", body: JSONValue.object([:])), as: AutomationRunEnvelope.self).run
    }

    // MARK: Requests

    private func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? segment
    }

    func makeRequest(_ method: String, _ path: String, query: [URLQueryItem] = []) throws -> URLRequest {
        try makeRequest(method, path, query: query, bodyData: nil, authenticated: true)
    }

    func makeRequest<Body: Encodable>(_ method: String, _ path: String, body: Body, authenticated: Bool = true) throws -> URLRequest {
        try makeRequest(method, path, query: [], bodyData: try jsonBody(body), authenticated: authenticated)
    }

    private func makeRequest(_ method: String, _ path: String, query: [URLQueryItem], bodyData: Data?, authenticated: Bool) throws -> URLRequest {
        guard var components = URLComponents(url: console, resolvingAgainstBaseURL: false) else {
            throw SeyaliError.invalidConsoleAddress(console.absoluteString)
        }
        components.percentEncodedPath = path
        components.queryItems = query.isEmpty ? nil : query
        guard let url = components.url else { throw SeyaliError.invalidConsoleAddress(console.absoluteString) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        if let bodyData = bodyData {
            request.httpBody = bodyData
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if authenticated {
            guard let token = token, !token.isEmpty else { throw SeyaliError.signedOut }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }
}
