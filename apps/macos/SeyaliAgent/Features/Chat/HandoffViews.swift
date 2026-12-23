import SwiftUI
import SeyaliCore

/// In place of the composer while the open session belongs to the cloud: where it is, and one action (T5, P1).
struct CloudSessionCard: View {
    @Environment(AppModel.self) private var model
    let sessionID: String

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous)
        HStack(alignment: .center, spacing: Theme.Space.md) {
            icon
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                Text(detail)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: Theme.Space.sm)
            CloudSessionActions(sessionID: sessionID)
        }
        .padding(Theme.Space.lg)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.hairline, lineWidth: 1))
    }

    private var place: HandoffController.Place? { model.handoff.places[sessionID] }

    @ViewBuilder
    private var icon: some View {
        if place == .returning || place == .moving {
            ProgressView().controlSize(.small).frame(width: 20)
        } else {
            Image(systemName: "cloud")
                .font(.system(size: 16))
                .foregroundStyle(Theme.mutedForeground)
                .frame(width: 20)
        }
    }

    private var title: String {
        model.handoff.label(for: sessionID) ?? "Running in the cloud"
    }

    private var detail: String {
        switch place {
        case .moving?: return "This Mac went away, so the session is moving to a private cloud copy of its folder."
        case .returning?: return "The cloud stops at the end of its step, then the session and its file changes come back here."
        case .failed(let message)?: return "\(message) The cloud keeps its work until you try again."
        case .cloud?, nil: return "It continued while this Mac was away. Follow it and answer its questions on your iPhone."
        }
    }
}

/// "Bring back now", or after a failure "Try again" and "Discard the cloud's work".
struct CloudSessionActions: View {
    @Environment(AppModel.self) private var model
    let sessionID: String

    var body: some View {
        if case .failed? = model.handoff.places[sessionID] {
            HStack(spacing: Theme.Space.sm) {
                Button("Discard the cloud's work") { model.handoff.discardCloudWork(sessionID) }
                    .buttonStyle(SeyaliButtonStyle(kind: .ghost, height: 28))
                Button("Try again") { model.handoff.bringBackNow(sessionID) }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
            }
        } else if model.handoff.places[sessionID] == .cloud {
            Button("Bring back now") { model.handoff.bringBackNow(sessionID) }
                .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
        }
    }
}

/// After a session came back: what changed while the Mac was away, and the files both sides changed (P11).
struct HandoffReturnBanner: View {
    @Environment(AppModel.self) private var model
    let outcome: HandoffReturnOutcome

    var body: some View {
        HStack(alignment: .center, spacing: Theme.Space.sm) {
            Image(systemName: "cloud")
                .foregroundStyle(Theme.mutedForeground)
            Text(text)
                .font(Typography.body)
                .foregroundStyle(Theme.foreground)
                .textSelection(.enabled)
                .lineLimit(3)
            Spacer(minLength: Theme.Space.sm)
            if !outcome.conflicts.isEmpty {
                Button("Show in Finder") { model.handoff.revealConflicts(outcome.sessionId) }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
            }
            IconButton(systemName: "xmark", help: "Dismiss", size: 24) {
                model.handoff.dismissReturned(outcome.sessionId)
            }
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, Theme.Space.sm)
        .background(Theme.muted)
    }

    private var text: String {
        HandoffText.returned(outcome)
    }
}

/// Over the window while the app quits and moves sessions to the cloud.
struct HandoffQuitOverlay: View {
    let count: Int

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        HStack(spacing: Theme.Space.md) {
            ProgressView().controlSize(.small)
            Text(count == 1 ? "Moving 1 session to the cloud…" : "Moving \(count) sessions to the cloud…")
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.foreground)
        }
        .padding(.horizontal, Theme.Space.xl)
        .padding(.vertical, Theme.Space.lg)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas.opacity(0.6))
    }
}

/// The words cloud handoff uses in the chat and in Settings.
enum HandoffText {
    static func returned(_ outcome: HandoffReturnOutcome) -> String {
        let files = outcome.changed == 1 ? "1 file changed." : "\(outcome.changed) files changed."
        var text = "Continued in the cloud while this Mac was away. \(files)"
        if !outcome.conflicts.isEmpty {
            let names = outcome.conflicts.prefix(3).map { $0.cloudCopy ?? $0.path }.joined(separator: ", ")
            let more = outcome.conflicts.count > 3 ? " and \(outcome.conflicts.count - 3) more" : ""
            let count = outcome.conflicts.count == 1 ? "1 conflict" : "\(outcome.conflicts.count) conflicts"
            text += " \(count): \(names)\(more)."
        }
        if !outcome.skipped.isEmpty {
            text += " \(outcome.skipped.count) changed in the cloud but stayed there (too large or outside the folder)."
        }
        return text
    }

    static func limits(_ limits: HandoffLimits) -> String {
        "Up to \(HandoffFileSet.formatBytes(limits.maxFileBytes)) a file and \(HandoffFileSet.formatBytes(limits.maxFolderBytes)) a folder, files git ignores left out."
    }
}
