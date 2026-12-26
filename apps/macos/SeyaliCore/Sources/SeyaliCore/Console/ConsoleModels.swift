import Foundation

public struct ConsoleUser: Codable, Hashable, Sendable {
    public var id: String
    public var email: String
    public var name: String

    public init(id: String, email: String, name: String) {
        self.id = id
        self.email = email
        self.name = name
    }
}

public struct ConsoleOrganization: Codable, Hashable, Sendable {
    public var id: String
    public var slug: String
    public var name: String

    public init(id: String, slug: String, name: String) {
        self.id = id
        self.slug = slug
        self.name = name
    }
}

/// `POST /api/den/v1/auth/desktop-handoff/exchange`. `token` is the member's personal key.
public struct DesktopHandoffExchange: Codable, Sendable {
    public var token: String
    public var user: ConsoleUser
    public var organization: ConsoleOrganization
}

/// `GET /api/den/v1/me`. `session.activeOrganizationId` is the organization the key belongs to.
public struct ConsoleMe: Codable, Sendable {
    public struct Session: Codable, Sendable {
        public var activeOrganizationId: String?
    }

    /// What the member may do beyond the basics. Absent from older consoles.
    public struct Capabilities: Codable, Sendable {
        /// The member may use the security model, which writes security reports.
        public var cyber: Bool?
    }

    public var user: ConsoleUser
    public var session: Session?
    public var capabilities: Capabilities?

    public var organizationId: String? { session?.activeOrganizationId }
    public var hasCyberAccess: Bool { capabilities?.cyber == true }
}

/// `GET /api/den/v1/me/orgs`.
public struct ConsoleOrgs: Codable, Sendable {
    public struct Entry: Codable, Hashable, Sendable {
        public var id: String
        public var slug: String
        public var name: String
        public var role: String?
    }

    public var orgs: [Entry]
    public var activeOrgId: String?
}

/// One model the console offers this member, from `GET /api/den/v1/llm-providers`.
public struct ConsoleProviderModel: Codable, Hashable, Sendable {
    /// The model's settings in the desktop's provider config: whether it takes attachments and what it reads.
    public struct Config: Codable, Hashable, Sendable {
        public struct Modalities: Codable, Hashable, Sendable {
            public var input: [String]?
        }

        public var attachment: Bool?
        public var modalities: Modalities?

        public init(attachment: Bool? = nil, input: [String]? = nil) {
            self.attachment = attachment
            self.modalities = input.map { Modalities(input: $0) }
        }
    }

    public var id: String
    public var name: String
    public var config: Config?
    /// Whether the model's provider keeps requests; nil when an older console does not say.
    public var retention: ModelRetention?

    public init(id: String, name: String, config: Config? = nil, retention: ModelRetention? = nil) {
        self.id = id
        self.name = name
        self.config = config
        self.retention = retention
    }

    private enum CodingKeys: String, CodingKey { case id, name, config, retention }

    /// A config or retention this app cannot read leaves the model listed, as text only and with no retention label.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        config = try? container.decodeIfPresent(Config.self, forKey: .config)
        retention = try? container.decodeIfPresent(ModelRetention.self, forKey: .retention)
    }

    /// True when the console says this model reads images; nil when an older console does not say.
    public var acceptsImages: Bool? {
        if let input = config?.modalities?.input { return input.contains { $0.hasPrefix("image") } }
        return config?.attachment
    }
}

public struct ConsoleProvider: Codable, Hashable, Sendable {
    public var id: String
    public var providerId: String?
    public var name: String
    public var models: [ConsoleProviderModel]
    public var pinnedModelIds: [String]?
}

public struct ConsoleProviderList: Codable, Sendable {
    public var llmProviders: [ConsoleProvider]
}

/// `GET /api/den/v1/me/desktop-config`. Only the fields this app reads.
public struct ConsoleDesktopConfig: Codable, Sendable {
    public struct DefaultModel: Codable, Hashable, Sendable {
        public var providerID: String
        public var modelID: String
    }

    public var defaultModel: DefaultModel?
    public var automationsEnabled: Bool?
    public var cloudAutomationsEnabled: Bool?
}

/// `GET /api/den/v1/gateway/usage/me?days=30`.
public struct ConsoleUsage: Codable, Sendable {
    public struct Series: Codable, Hashable, Sendable {
        public var id: String
        public var label: String
    }

    public struct Day: Codable, Hashable, Sendable {
        public var date: String
        public var totalTokens: Int
        public var values: [String: Int]
        public var totalCostMicroUsd: Int
        public var costValues: [String: Int?]
    }

    public struct Summary: Codable, Sendable {
        public var days: Int
        public var from: String
        public var to: String
        public var requestCount: Int
        public var totalTokens: Int
        public var totalCostMicroUsd: Int
        public var unpricedRequests: Int?
        public var series: [Series]
        public var daily: [Day]
    }

    public struct Price: Codable, Hashable, Sendable {
        public var input: Double
        public var output: Double
    }

    public struct Model: Codable, Hashable, Sendable {
        public var id: String
        public var name: String
        public var price: Price?
    }

    public var usage: Summary
    public var models: [Model]

    public struct ModelTotal: Hashable, Sendable, Identifiable {
        public var model: String
        public var tokens: Int
        /// Nil when some of the model's use has no price, so the true cost is unknown.
        public var costMicroUsd: Int?
        public var id: String { model }
    }

    /// Tokens and cost per model over the whole period, most tokens first.
    public var totalsByModel: [ModelTotal] {
        var tokens: [String: Int] = [:]
        var cost: [String: Int] = [:]
        var unpriced: Set<String> = []
        for day in usage.daily {
            for (model, value) in day.values { tokens[model, default: 0] += value }
            for (model, value) in day.costValues {
                if let value = value {
                    cost[model, default: 0] += value
                } else {
                    unpriced.insert(model)
                }
            }
        }
        return tokens.map { entry in
            ModelTotal(model: entry.key, tokens: entry.value, costMicroUsd: unpriced.contains(entry.key) ? nil : (cost[entry.key] ?? 0))
        }
        .sorted { $0.tokens == $1.tokens ? $0.model < $1.model : $0.tokens > $1.tokens }
    }
}

/// Whether a model's provider keeps the requests sent to it, as the console publishes it on each model.
/// Customers see only the kind and the days, never which company runs the model.
public struct ModelRetention: Codable, Hashable, Sendable {
    /// `none` when nothing is kept, `provider` when the model's provider keeps requests.
    public var kind: String
    /// How many days the provider keeps them; nil when nobody knows.
    public var days: Int?

    public init(kind: String, days: Int? = nil) {
        self.kind = kind
        self.days = days
    }

    private enum CodingKeys: String, CodingKey { case kind, days }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decode(String.self, forKey: .kind)
        days = (try? container.decodeIfPresent(Int.self, forKey: .days)) ?? nil
    }

    public var keepsNothing: Bool { kind == "none" }

    /// The line under the model in the picker.
    public var label: String {
        if keepsNothing { return "Not kept" }
        guard let days = days, days > 0 else { return "Kept by the provider for an unknown time" }
        return "Kept by the provider for up to \(days) \(days == 1 ? "day" : "days")"
    }
}

/// `GET /api/den/v1/gateway/usage-limits/me`.
public struct ConsoleUsageLimits: Codable, Sendable {
    public struct Bucket: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var timeframe: String
        public var policyName: String
        public var allowanceMicroUsd: Int
        public var usedMicroUsd: Int
        public var remainingMicroUsd: Int
        public var resetAt: String
        public var hardLimit: Bool

        public var fractionUsed: Double {
            allowanceMicroUsd > 0 ? min(1, Double(usedMicroUsd) / Double(allowanceMicroUsd)) : 0
        }
    }

    public struct Coverage: Codable, Sendable {
        public var complete: Bool?
        public var unpricedRequests: Int
    }

    /// The organization's credits this month, on plans that have them.
    public struct Credits: Codable, Hashable, Sendable {
        public var month: String
        public var resetAt: String
        public var usedByYou: Double
        public var organizationUsed: Double
        public var allowance: Double
        public var left: Double
        public var percent: Int

        public init(month: String, resetAt: String, usedByYou: Double, organizationUsed: Double, allowance: Double, left: Double, percent: Int) {
            self.month = month
            self.resetAt = resetAt
            self.usedByYou = usedByYou
            self.organizationUsed = organizationUsed
            self.allowance = allowance
            self.left = left
            self.percent = percent
        }

        /// From 80% of the month's credits the apps warn, as Guard does.
        public var warning: String? {
            if percent >= 100 { return "Your organization has used this month's credits. They reset on \(Credits.day(resetAt))." }
            if percent >= 80 { return "Your organization has used \(percent)% of this month's credits." }
            return nil
        }

        static func day(_ iso: String) -> String {
            let parser = ISO8601DateFormatter()
            parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return String(iso.prefix(10)) }
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(identifier: "UTC")
            formatter.dateFormat = "MMMM d, yyyy"
            return formatter.string(from: date)
        }
    }

    public var state: String
    public var coverage: Coverage
    public var buckets: [Bucket]
    public var credits: Credits?

    public init(state: String, coverage: Coverage, buckets: [Bucket], credits: Credits? = nil) {
        self.state = state
        self.coverage = coverage
        self.buckets = buckets
        self.credits = credits
    }

    private enum CodingKeys: String, CodingKey { case state, coverage, buckets, credits }

    /// Credits this app cannot read are left out rather than failing the whole usage view.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        state = try container.decode(String.self, forKey: .state)
        coverage = try container.decode(Coverage.self, forKey: .coverage)
        buckets = try container.decode([Bucket].self, forKey: .buckets)
        credits = (try? container.decodeIfPresent(Credits.self, forKey: .credits)) ?? nil
    }
}

/// Seyali Guard's refusals for zero data retention, credits and rate limits carry a plain sentence for the member.
/// The engine sometimes reports them with the HTTP body around that sentence; this finds the sentence again.
public enum GuardRefusal {
    public static let codes: Set<String> = ["zero_retention_required", "credits_exhausted", "rate_limited", "model_unavailable", "budget_exceeded", "model_not_allowed"]

    /// The plain sentence Guard sent, or the text unchanged when it is not a Guard refusal.
    public static func plainMessage(_ text: String) -> String {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
              let data = String(text[start...end]).data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return text }
        let error = (object["error"] as? [String: Any]) ?? object
        guard let code = error["code"] as? String, codes.contains(code), let message = error["message"] as? String, !message.isEmpty else { return text }
        return message
    }
}

/// One artifact from `GET /api/den/v1/mcp-apps`.
public struct ConsoleArtifact: Codable, Hashable, Sendable, Identifiable {
    public var connectionId: String
    public var toolName: String
    public var resourceUri: String
    public var title: String
    public var description: String?
    public var pluginName: String?
    public var isOwner: Bool?
    public var canDelete: Bool?

    public var id: String { connectionId }
}

public struct ConsoleArtifactList: Codable, Sendable {
    public var apps: [ConsoleArtifact]
}

/// Formats micro-dollars as dollars, e.g. `$1.25`.
public func formatMicroUsd(_ micro: Int) -> String {
    let dollars = Double(micro) / 1_000_000
    return String(format: dollars < 0.01 && dollars > 0 ? "$%.4f" : "$%.2f", dollars)
}
