import Foundation

/// Where a chat thread keeps its scroll position while content arrives: it follows new content only while the
/// person is already at the bottom, and offers a "jump to bottom" button when they scrolled up and something new
/// arrived below. Pure, so the rules are tested without a scroll view.
///
/// The view reports three things: new content (`contentChanged`), the distance from the bottom after any scroll
/// (`scrolled`), and that the person touched the thread (`touched`). Scrolls the anchor asked for itself are not
/// mistaken for the person leaving the bottom: until one lands at the bottom or the person touches the thread,
/// positions away from the bottom are the animation still on its way.
public struct ThreadScrollAnchor: Equatable, Sendable {
    public enum Action: Equatable, Sendable {
        case none
        case scrollToBottom(animated: Bool)
    }

    /// How close to the bottom, in points, still counts as at the bottom.
    public static let tolerance: Double = 48

    /// True while the thread follows new content.
    public private(set) var pinned = true
    /// True when content arrived below while the person was scrolled up.
    public private(set) var unseen = false
    private var following = false

    public init() {}

    /// Shows the jump button: scrolled up, and something new arrived below.
    public var showsJumpButton: Bool { !pinned && unseen }

    /// The thread appeared: start at the newest content.
    public mutating func appeared() -> Action {
        pinned = true
        unseen = false
        following = true
        return .scrollToBottom(animated: false)
    }

    /// Messages, steps, reply text or a card arrived or grew.
    public mutating func contentChanged() -> Action {
        if pinned {
            following = true
            return .scrollToBottom(animated: true)
        }
        unseen = true
        return .none
    }

    /// The scroll position moved, by the person or by the anchor's own scroll.
    public mutating func scrolled(distanceFromBottom: Double) {
        let atBottom = distanceFromBottom <= ThreadScrollAnchor.tolerance
        if atBottom {
            following = false
            pinned = true
            unseen = false
        } else if !following {
            pinned = false
        }
    }

    /// The person put a finger on the thread: whatever moves next is theirs.
    public mutating func touched() {
        following = false
    }

    /// The jump button, or the person sent a message: go to the newest content and follow it again.
    public mutating func jumpToBottom() -> Action {
        pinned = true
        unseen = false
        following = true
        return .scrollToBottom(animated: true)
    }
}
