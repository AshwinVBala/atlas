import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Sends one HTTP request and returns the whole body. Tests inject a fake; the app uses `URLSessionTransport`.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response): (Data, URLResponse) = try await withCheckedThrowingContinuation { continuation in
            let task = session.dataTask(with: request) { data, response, error in
                if let error = error {
                    continuation.resume(throwing: error)
                } else if let response = response {
                    continuation.resume(returning: (data ?? Data(), response))
                } else {
                    continuation.resume(throwing: SeyaliError.invalidResponse("No response"))
                }
            }
            task.resume()
        }
        guard let http = response as? HTTPURLResponse else {
            throw SeyaliError.invalidResponse("Not an HTTP response")
        }
        return (data, http)
    }

    /// A session for talking to the local engine: no proxy, no cookies, no cache.
    public static func loopbackSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        return URLSession(configuration: configuration)
    }

    /// A session for the console: no cookies, so only the personal key authenticates.
    public static func consoleSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 30
        return URLSession(configuration: configuration)
    }
}

public enum SeyaliError: Error, Equatable, LocalizedError, Sendable {
    /// The server answered with an error status. `code` is the console's or engine's error code when it sent one.
    case http(status: Int, code: String?, message: String)
    case invalidResponse(String)
    case invalidSignInLink(String)
    case invalidConsoleAddress(String)
    case signedOut
    case engineUnavailable(String)
    case mcp(code: Int, message: String)

    public var errorDescription: String? {
        switch self {
        case .http(let status, _, let message):
            return message.isEmpty ? "The server answered with status \(status)." : message
        case .invalidResponse(let message): return "Unexpected answer: \(message)"
        case .invalidSignInLink(let message): return message
        case .invalidConsoleAddress(let message): return message
        case .signedOut: return "Your session has ended. Sign in again."
        case .engineUnavailable(let message): return message
        case .mcp(_, let message): return message
        }
    }

    /// Builds an error from an error response body: `{error, message}` (console) or `{_tag, message}` (engine).
    static func from(status: Int, body: Data) -> SeyaliError {
        let value = try? JSONValue.parse(body)
        let code = value?["error"]?.stringValue ?? value?["_tag"]?.stringValue
        let message = value?["message"]?.stringValue
            ?? value?["error"]?["message"]?.stringValue
            ?? String(data: body.prefix(500), encoding: .utf8)
            ?? ""
        if status == 401 && code == "invalid_token" { return .signedOut }
        if OrganizationUnavailable.matches(status: status, body: value) {
            return .http(status: status, code: OrganizationUnavailable.code, message: OrganizationUnavailable.message)
        }
        if ConsoleTransient.isTransient(status: status) && value?["message"]?.stringValue == nil {
            return .http(status: status, code: code, message: ConsoleTransient.message)
        }
        return .http(status: status, code: code, message: message)
    }
}

extension HTTPTransport {
    /// Sends a request and decodes a JSON body, turning non-2xx answers into `SeyaliError.http`.
    func json<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        let data = try await checked(request)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw SeyaliError.invalidResponse("\(T.self): \(error)")
        }
    }

    /// Sends a request and returns its body when the status is 2xx.
    func checked(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else {
            throw SeyaliError.from(status: response.statusCode, body: data)
        }
        return data
    }
}

func jsonBody<T: Encodable>(_ value: T) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return try encoder.encode(value)
}
