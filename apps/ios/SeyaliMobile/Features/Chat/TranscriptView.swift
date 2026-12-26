import SeyaliCore
import SwiftUI
import UIKit

/// The widest a person's message gets: 280 pt, or 75% of the thread on a narrow screen.
struct BubbleWidthKey: EnvironmentKey {
    static let defaultValue: CGFloat = 280
}

extension EnvironmentValues {
    var bubbleWidth: CGFloat {
        get { self[BubbleWidthKey.self] }
        set { self[BubbleWidthKey.self] = newValue }
    }
}

/// One row of the conversation: the person's message in a trailing bubble, a notice, or the agent's turn as plain
/// full-width text with its steps.
struct TurnView: View {
    let turn: ChatTurn
    let running: Bool
    /// The newest turn, which may get a "Try again" on its error.
    var isLast = false
    var askAgain: (() -> Void)?

    var body: some View {
        switch turn.kind {
        case .user(let message):
            UserBubble(text: message.text, attachments: message.attachments)
        case .notice(let message):
            Text(verbatim: message.text)
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .agent(let agent):
            AgentTurnView(turn: agent, running: running, askAgain: isLast ? askAgain : nil)
        }
    }
}

/// The person's message: a trailing bubble in the soft neutral fill, 20 pt corners with a 6 pt one at the bottom
/// trailing corner. Images attached on the Mac show as chips with their names: their pictures stay on the Mac.
struct UserBubble: View {
    let text: String
    var attachments: [TranscriptAttachment] = []
    @Environment(\.bubbleWidth) private var bubbleWidth

    var body: some View {
        let shape = UnevenRoundedRectangle(topLeadingRadius: Theme.Radius.bubble, bottomLeadingRadius: Theme.Radius.bubble,
                                           bottomTrailingRadius: Theme.Radius.bubbleTail, topTrailingRadius: Theme.Radius.bubble,
                                           style: .continuous)
        VStack(alignment: .trailing, spacing: 6) {
            ForEach(attachments) { attachment in
                AttachmentChip(attachment: attachment)
            }
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: text)
                    .font(Typography.reading)
                    .foregroundStyle(Theme.foreground)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(shape.fill(Theme.muted))
                    .frame(maxWidth: bubbleWidth, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: "You: " + text))
    }
}

/// An image or file on the person's message, by name.
struct AttachmentChip: View {
    let attachment: TranscriptAttachment

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: attachment.isImage ? "photo" : "doc")
            Text(verbatim: attachment.label)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .font(Typography.small)
        .foregroundStyle(Theme.mutedForeground)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Capsule().fill(Theme.muted))
        .accessibilityLabel(attachment.isImage ? "Image \(attachment.label)" : "File \(attachment.label)")
    }
}

/// One answer of the agent, with no bubble: its steps (open while it works, folded into "Worked for" once done), the
/// reply as Markdown, its errors, then copy under the finished reply. Three dots stand in before the first word.
struct AgentTurnView: View {
    let turn: AgentTurn
    let running: Bool
    var askAgain: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            if !turn.steps.isEmpty {
                StepsView(turn: turn, live: live)
            }
            if live && turn.reply.isEmpty && turn.liveActivity == nil {
                TypingDots()
            }
            ForEach(turn.reply) { part in
                if case .text(let text) = part.kind {
                    MarkdownText(text: text)
                }
            }
            ForEach(Array(turn.errors.enumerated()), id: \.offset) { index, error in
                ErrorRow(message: error, retry: index == turn.errors.count - 1 ? askAgain : nil)
            }
            if !live && !turn.replyText.isEmpty {
                ReplyActions(text: turn.replyText, finished: turn.finished ?? turn.started)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var live: Bool { running || turn.streaming }
}

/// The steps of a turn as one rail of compact rows, each naming its activity in plain words. A finished turn folds
/// them into one "Worked for 7m 45s · 2 steps" disclosure (DESIGN T1, S3).
struct StepsView: View {
    let turn: AgentTurn
    let live: Bool
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if live {
                rail
            } else {
                header
                if expanded {
                    rail
                        .padding(.leading, Theme.Space.xs)
                }
            }
        }
    }

    private var header: some View {
        Button {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.15)) { expanded.toggle() }
        } label: {
            HStack(spacing: 6) {
                Text(turn.foldedSummary)
                    .font(Typography.body)
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(Theme.mutedForeground)
            .frame(minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        .accessibilityHint("Shows the steps")
    }

    private var rail: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(turn.steps) { part in
                StepRow(part: part)
            }
        }
    }
}

struct StepRow: View {
    let part: TranscriptPart

    var body: some View {
        switch part.kind {
        case .tool(let activity):
            ToolStepRow(activity: activity)
        case .reasoning(let text):
            ReasoningStepRow(text: text)
        case .text(let text):
            Text(MarkdownText.attributed(text))
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
                .padding(.leading, 26)
                .padding(.vertical, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// A tool call as one compact sentence in plain words ("Running the tests", "Edited auth.ts"). The details button in
/// the fixed trailing slot shows the input and output inline (DESIGN P3: always visible on touch).
struct ToolStepRow: View {
    let activity: ToolActivity
    @State private var showDetails = false

    var body: some View {
        let sentence = activity.stepSentence
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: Theme.Space.sm) {
                leading
                    .frame(width: 18, height: 18)
                    .accessibilityHidden(true)
                sentenceText(sentence)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(Text(verbatim: activity.stepLine))
                Spacer(minLength: 0)
                if hasDetails {
                    Button {
                        showDetails.toggle()
                    } label: {
                        Image(systemName: "chevron.left.forwardslash.chevron.right")
                            .font(.system(size: 11))
                            .foregroundStyle(Theme.mutedForeground)
                            .frame(width: Theme.touchTarget, height: Theme.touchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -6)
                    .accessibilityLabel(showDetails ? "Hide technical details" : "Technical details")
                }
            }
            .frame(minHeight: 32)
            if showDetails {
                ToolDetails(activity: activity)
                    .padding(.leading, 26)
            }
        }
    }

    private var hasDetails: Bool {
        activity.input != nil || !activity.rawInput.isEmpty || !activity.output.isEmpty || activity.error != nil
    }

    private func sentenceText(_ sentence: ToolSentence) -> some View {
        HStack(spacing: 5) {
            Text(sentence.verb)
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
            if !sentence.detail.isEmpty {
                Text(verbatim: sentence.detail)
                    .font(sentence.isCode ? Typography.mono : Typography.body)
                    .foregroundStyle(Theme.foreground)
            }
        }
    }

    @ViewBuilder
    private var leading: some View {
        switch activity.status {
        case .preparing, .running:
            ProgressView()
                .controlSize(.mini)
        case .completed, .failed:
            Image(systemName: ToolStepRow.icon(activity.name))
                .font(.system(size: 12))
                .foregroundStyle(Theme.mutedForeground)
        }
    }

    static func icon(_ name: String) -> String {
        switch name.lowercased() {
        case "shell", "bash": return "terminal"
        case "read": return "doc.text"
        case "write", "edit", "multiedit", "patch", "apply_patch": return "pencil"
        case "glob", "grep", "search", "codesearch", "websearch": return "magnifyingglass"
        case "list", "ls": return "folder"
        case "webfetch", "fetch": return "globe"
        case "todowrite", "todoread": return "checklist"
        default: return "wrench.and.screwdriver"
        }
    }
}

/// The input, output and error of a tool call.
struct ToolDetails: View {
    let activity: ToolActivity

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            if let input = activity.input {
                CodeBlock(title: "Input", text: input.jsonString(pretty: true))
            } else if !activity.rawInput.isEmpty {
                CodeBlock(title: "Input", text: activity.rawInput)
            }
            if !activity.output.isEmpty {
                CodeBlock(title: "Output", text: String(activity.output.prefix(20_000)))
            }
            if let error = activity.error {
                Text(verbatim: error)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
    }
}

/// Reasoning, as "Planned the next step" with the text behind a disclosure, collapsed by default.
struct ReasoningStepRow: View {
    let text: String
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                expanded.toggle()
            } label: {
                HStack(spacing: Theme.Space.sm) {
                    Circle()
                        .fill(Theme.mutedForeground)
                        .frame(width: 5, height: 5)
                        .frame(width: 18, height: 18)
                    Text("Planned the next step")
                        .font(Typography.body)
                        .foregroundStyle(Theme.mutedForeground)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.mutedForeground)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: Theme.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            if expanded {
                Text(verbatim: text)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .textSelection(.enabled)
                    .padding(.leading, 26)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

/// Under a finished reply: copy, and the time it finished. There is no retry: the phone API cannot re-run a turn.
struct ReplyActions: View {
    let text: String
    let finished: Double?
    @State private var copied = false

    var body: some View {
        HStack(spacing: 0) {
            IconButton(systemName: copied ? "checkmark" : "doc.on.doc", label: copied ? "Copied" : "Copy", drawn: 28) {
                UIPasteboard.general.string = text
                copied = true
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    copied = false
                }
            }
            if let finished = finished {
                Text(Date(timeIntervalSince1970: finished / 1000).formatted(date: .omitted, time: .shortened))
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
        .padding(.leading, -8)
        .padding(.top, -Theme.Space.sm)
    }
}
