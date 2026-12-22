import Foundation

/// Shapes from `@openwork/types/automations`, as the Seyali Admin Console serves them. Times are epoch milliseconds.
public struct AutomationModelRef: Codable, Hashable, Sendable {
    public var providerId: String
    public var modelId: String
    public var variant: String?

    public init(providerId: String, modelId: String, variant: String? = nil) {
        self.providerId = providerId
        self.modelId = modelId
        self.variant = variant
    }
}

public enum AutomationSchedule: Hashable, Sendable {
    case once(timezone: String, at: Int64)
    case daily(timezone: String, hour: Int, minute: Int)
    case weekly(timezone: String, daysOfWeek: [Int], hour: Int, minute: Int)
    /// Kinds this app shows but does not create: `interval`, `calendar`, `event`.
    case other(kind: String, raw: JSONValue)

    public var kind: String {
        switch self {
        case .once: return "once"
        case .daily: return "daily"
        case .weekly: return "weekly"
        case .other(let kind, _): return kind
        }
    }

    /// A short description such as "Daily at 08:30 (America/New_York)".
    public var summary: String {
        func time(_ hour: Int, _ minute: Int) -> String { String(format: "%02d:%02d", hour, minute) }
        switch self {
        case .once(let timezone, let at):
            let formatter = DateFormatter()
            formatter.dateStyle = .medium
            formatter.timeStyle = .short
            formatter.timeZone = TimeZone(identifier: timezone)
            return "Once, \(formatter.string(from: Date(timeIntervalSince1970: Double(at) / 1000))) (\(timezone))"
        case .daily(let timezone, let hour, let minute):
            return "Daily at \(time(hour, minute)) (\(timezone))"
        case .weekly(let timezone, let days, let hour, let minute):
            let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
            let list = days.filter { $0 >= 0 && $0 < 7 }.map { names[$0] }.joined(separator: ", ")
            return "Weekly on \(list) at \(time(hour, minute)) (\(timezone))"
        case .other(let kind, let raw):
            if kind == "interval", let hours = raw["everyHours"]?.intValue { return "Every \(hours) hours" }
            if kind == "calendar" { return "Around calendar meetings" }
            if kind == "event" { return "Started by hand" }
            return kind.capitalized
        }
    }
}

extension AutomationSchedule: Codable {
    private enum Keys: String, CodingKey { case kind, timezone, at, hour, minute, daysOfWeek }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "once":
            self = .once(timezone: try container.decode(String.self, forKey: .timezone), at: try container.decode(Int64.self, forKey: .at))
        case "daily":
            self = .daily(timezone: try container.decode(String.self, forKey: .timezone),
                          hour: try container.decode(Int.self, forKey: .hour),
                          minute: try container.decode(Int.self, forKey: .minute))
        case "weekly":
            self = .weekly(timezone: try container.decode(String.self, forKey: .timezone),
                           daysOfWeek: try container.decode([Int].self, forKey: .daysOfWeek),
                           hour: try container.decode(Int.self, forKey: .hour),
                           minute: try container.decode(Int.self, forKey: .minute))
        default:
            self = .other(kind: kind, raw: try JSONValue(from: decoder))
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .other(_, let raw):
            try raw.encode(to: encoder)
        case .once(let timezone, let at):
            var container = encoder.container(keyedBy: Keys.self)
            try container.encode("once", forKey: .kind)
            try container.encode(timezone, forKey: .timezone)
            try container.encode(at, forKey: .at)
        case .daily(let timezone, let hour, let minute):
            var container = encoder.container(keyedBy: Keys.self)
            try container.encode("daily", forKey: .kind)
            try container.encode(timezone, forKey: .timezone)
            try container.encode(hour, forKey: .hour)
            try container.encode(minute, forKey: .minute)
        case .weekly(let timezone, let days, let hour, let minute):
            var container = encoder.container(keyedBy: Keys.self)
            try container.encode("weekly", forKey: .kind)
            try container.encode(timezone, forKey: .timezone)
            try container.encode(days, forKey: .daysOfWeek)
            try container.encode(hour, forKey: .hour)
            try container.encode(minute, forKey: .minute)
        }
    }
}

public struct AutomationAttentionReason: Codable, Hashable, Sendable {
    public var code: String
    public var message: String
}

public struct Automation: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    /// `active`, `inactive`, `needs_attention` or `archived`.
    public var state: String
    public var currentRevisionId: String
    public var nextDueAt: Int64?
    public var latestRunAt: Int64?
    public var needsAttentionReason: AutomationAttentionReason?
    public var createdAt: Int64
    public var updatedAt: Int64
}

public struct AutomationRevision: Codable, Hashable, Sendable {
    public var id: String
    public var version: Int
    public var instructions: String
    public var schedule: AutomationSchedule
    public var model: AutomationModelRef
    public var executionTarget: String?
    public var maximumRuntimeMs: Int?
}

public struct AutomationRunError: Codable, Hashable, Sendable {
    public var code: String
    public var message: String
    public var retryable: Bool?
}

public struct AutomationRunUsage: Codable, Hashable, Sendable {
    public var inputTokens: Int?
    public var outputTokens: Int?
    public var costMicros: Int?
}

public struct AutomationRun: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var automationId: String
    /// `scheduled`, `recovery` or `manual`.
    public var trigger: String
    public var scheduledFor: Int64?
    /// `queued`, `claimed`, `running`, `succeeded`, `failed`, `cancelled` or `skipped`.
    public var status: String
    public var executionTarget: String
    public var providerId: String
    public var modelId: String
    public var startedAt: Int64?
    public var finishedAt: Int64?
    public var error: AutomationRunError?
    public var resultSummary: String?
    public var usage: AutomationRunUsage?
    public var createdAt: Int64

    public var isFinished: Bool {
        ["succeeded", "failed", "cancelled", "skipped"].contains(status)
    }
}

public struct AutomationRunEvent: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var attempt: Int
    public var sequence: Int
    /// `user`, `assistant`, `capability_search`, `capability_execution`, `usage`, `warning` or `terminal`.
    public var type: String
    public var payload: JSONValue
    public var createdAt: Int64

    /// The event's text, when it carries one.
    public var text: String? {
        payload["text"]?.stringValue ?? payload["message"]?.stringValue ?? payload["summary"]?.stringValue
    }
}

public struct AutomationDetail: Codable, Hashable, Sendable, Identifiable {
    public var automation: Automation
    public var revision: AutomationRevision
    public var latestRun: AutomationRun?

    public var id: String { automation.id }
}

public struct AutomationList: Codable, Sendable {
    public var items: [AutomationDetail]
    public var nextCursor: String?
}

public struct AutomationRunList: Codable, Sendable {
    public var items: [AutomationRun]
    public var nextCursor: String?
}

public struct AutomationRunEnvelope: Codable, Sendable {
    public var run: AutomationRun
}

public struct AutomationRunReceipt: Codable, Sendable {
    public var run: AutomationRun
    public var automation: Automation
    public var revision: AutomationRevision
    public var events: [AutomationRunEvent]
    /// Absent from older consoles, which kept every result.
    public var retention: AutomationRunRetention?
}

/// Under zero data retention the console never stores a run's text. It holds the result in memory until its owner
/// first opens it, then for ten more minutes (24 hours at most), and a console restart forgets it.
public struct AutomationRunRetention: Codable, Sendable, Hashable {
    public var kept: Bool
    public var availableUntil: String?

    public var availableUntilDate: Date? {
        guard let text = availableUntil else { return nil }
        let precise = ISO8601DateFormatter()
        precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return precise.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }
}

/// Body of `POST /api/den/v1/cloud-automations`.
public struct NewCloudAutomation: Encodable, Sendable {
    public struct Action: Encodable, Sendable {
        public var kind = "agent"
        public var instructions: String
        public var model: AutomationModelRef
    }

    public var name: String
    public var schedule: AutomationSchedule
    public var action: Action

    public init(name: String, instructions: String, schedule: AutomationSchedule, model: AutomationModelRef) {
        self.name = name
        self.schedule = schedule
        self.action = Action(instructions: instructions, model: model)
    }

    /// Problems a person can fix before sending, in the console's own limits.
    public var problems: [String] {
        var problems: [String] = []
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty { problems.append("Give the Automation a name.") }
        if trimmedName.count > 120 { problems.append("Use a name of 120 characters or fewer.") }
        if action.instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { problems.append("Write the instructions.") }
        if case .weekly(_, let days, _, _) = schedule, days.isEmpty { problems.append("Pick at least one day.") }
        if case .once(_, let at) = schedule, Double(at) / 1000 < Date().timeIntervalSince1970 { problems.append("Pick a time in the future.") }
        return problems
    }
}
