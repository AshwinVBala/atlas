import Foundation

/// A suggestion on the phone's new-session screen. Tapping it puts `prompt` in the composer.
public struct NewSessionSuggestion: Hashable, Sendable, Identifiable {
    public var title: String
    public var prompt: String
    /// An SF Symbol name.
    public var icon: String

    public var id: String { title }
}

/// The new-session screen's greeting and suggestions: things an agent working in a folder on the person's computer
/// does well. The security report is offered only to people with cyber access (`capabilities.cyber` of the console's
/// `GET /v1/me`), since only they can use the model that writes it.
public enum NewSessionSuggestions {
    public static func suggestions(cyber: Bool) -> [NewSessionSuggestion] {
        var list = [
            NewSessionSuggestion(title: "Review my latest changes", prompt: "Review my latest changes", icon: "checklist"),
            NewSessionSuggestion(title: "Run the tests and fix failures", prompt: "Run the tests and fix failures", icon: "hammer"),
            NewSessionSuggestion(title: "Explain this project", prompt: "Explain this project", icon: "book"),
        ]
        if cyber {
            list.append(NewSessionSuggestion(title: "Write a security report", prompt: "Write a security report", icon: "shield"))
        } else {
            list.append(NewSessionSuggestion(title: "Summarize this week's changes", prompt: "Summarize this week's changes", icon: "calendar"))
        }
        return list
    }

    /// "What should we work on, Sam?", or without a name when the profile has none.
    public static func greeting(name: String?) -> String {
        guard let first = firstName(name) else { return "What should we work on?" }
        return "What should we work on, \(first)?"
    }

    /// The first word of a display name. Nil for an empty name or an email address, which is not a name.
    public static func firstName(_ name: String?) -> String? {
        let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("@") else { return nil }
        return trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init)
    }
}

extension ComposerSuggestions {
    /// The composer's empty-field prompt on iPhone: the shared one without its `/` and `@` hints, which a phone does
    /// not offer.
    public static let compactPlaceholder = "Describe your task…"
}
