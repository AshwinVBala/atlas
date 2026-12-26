import Foundation
import SeyaliCore
import UIKit

/// What VoiceOver says about a session the person watches: "Working" once when generation starts, the finished reply
/// once, and errors as alerts, which interrupt other speech. Decided by `ThreadSignal`, never per token.
@MainActor
enum Announcer {
    static func announce(_ signal: ThreadSignal, needsPersonLine: String) {
        switch signal {
        case .started:
            say("Working")
        case .finished(let reply):
            say(reply.isEmpty ? "Finished" : reply)
        case .reply(let reply):
            say(reply)
        case .needsPerson:
            say(needsPersonLine)
        case .failed(let message):
            alert(message)
        }
    }

    static func say(_ text: String) {
        UIAccessibility.post(notification: .announcement, argument: text)
    }

    /// Spoken at high priority, so it is not queued behind other speech or dropped.
    static func alert(_ text: String) {
        let spoken = NSAttributedString(string: text, attributes: [.accessibilitySpeechAnnouncementPriority: UIAccessibilityPriority.high])
        UIAccessibility.post(notification: .announcement, argument: spoken)
    }
}
