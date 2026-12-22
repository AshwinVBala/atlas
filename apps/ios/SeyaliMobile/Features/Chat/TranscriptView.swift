import SeyaliCore
import SwiftUI
import UIKit

/// One row of the conversation, drawn like the Mac app's chat: the person's message in a bubble on the right, the
/// agent's turn full width with its steps folded into "Worked for 3.2s".
struct TurnView: View {
    let turn: ChatTurn
    let running: Bool

    var body: some View {
        switch turn.kind {
        case .user(let message):
            UserBubble(text: message.text, attachments: message.attachments)
        case .notice(let message):
            Text(verbatim: message.text)
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
        case .agent(let agent):
            AgentTurnView(turn: agent, running: running)
        }
    }
}

/// The person's message, right-aligned in a muted bubble. Images attached on the Mac show as chips with their names:
/// their pictures stay on the Mac.
struct UserBubble: View {
    let text: String
    var attachments: [TranscriptAttachment] = []

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                ForEach(attachments) { attachment in
                    AttachmentChip(attachment: attachment)
                }
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(verbatim: text)
                        .font(Typography.reading)
                        .foregroundStyle(Theme.foreground)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: Theme.Radius.bubble, style: .continuous).fill(Theme.muted))
                }
            }
        }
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

/// One answer of the agent: its steps, its reply, then copy and time.
struct AgentTurnView: View {
    let turn: AgentTurn
    let running: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            if !turn.steps.isEmpty {
                StepsView(turn: turn, live: live)
            } else if live && turn.reply.isEmpty {
                WorkingRow()
            }
            ForEach(turn.reply) { part in
                if case .text(let text) = part.kind {
                    MarkdownText(text: text)
                }
            }
            ForEach(Array(turn.errors.enumerated()), id: \.offset) { _, error in
                ErrorLine(text: error)
            }
            if !live && !turn.replyText.isEmpty {
                TurnFooter(text: turn.replyText, finished: turn.finished ?? turn.started)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var live: Bool { running || turn.streaming }
}

/// "Working" with a spinner, while the agent has not shown a step yet.
struct WorkingRow: View {
    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            ProgressView()
                .controlSize(.small)
            Text("Working")
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
        }
    }
}

/// The steps of a turn: shown while the agent works, folded into one line once it is done.
struct StepsView: View {
    let turn: AgentTurn
    let live: Bool
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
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
            withAnimation(.easeOut(duration: 0.15)) { expanded.toggle() }
        } label: {
            HStack(spacing: 6) {
                Text(summary)
                    .font(Typography.body)
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
            }
            .foregroundStyle(Theme.mutedForeground)
            .frame(minHeight: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var summary: String {
        let worked = turn.duration.map { "Worked for " + ChatTurn.formatDuration($0) } ?? "Worked"
        let count = turn.toolCount
        if count == 0 { return worked }
        return worked + " · " + (count == 1 ? "1 step" : "\(count) steps")
    }

    private var rail: some View {
        VStack(alignment: .leading, spacing: 4) {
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

/// A tool call as one compact sentence ("Ran npm test", "Read notes.md"). Tapping it shows the input and output.
struct ToolStepRow: View {
    let activity: ToolActivity
    @State private var showDetails = false

    var body: some View {
        let sentence = activity.sentence
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { showDetails.toggle() }
            } label: {
                HStack(spacing: Theme.Space.sm) {
                    leading
                        .frame(width: 18, height: 18)
                    sentenceText(sentence)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if showDetails {
                ToolDetails(activity: activity)
                    .padding(.leading, 26)
            }
        }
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

/// "Thought", with the reasoning behind a disclosure, collapsed by default.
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
                        .fill(Theme.faint)
                        .frame(width: 5, height: 5)
                        .frame(width: 18, height: 18)
                    Text("Thought")
                        .font(Typography.body)
                        .foregroundStyle(Theme.mutedForeground)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.faint)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .frame(minHeight: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                Text(verbatim: text)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.leading, 26)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

/// Copy, and the time the reply finished.
struct TurnFooter: View {
    let text: String
    let finished: Double?
    @State private var copied = false

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            Button {
                UIPasteboard.general.string = text
                copied = true
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copied ? "Copied" : "Copy")
            if let finished = finished {
                Text(Date(timeIntervalSince1970: finished / 1000).formatted(date: .omitted, time: .shortened))
                    .font(Typography.small)
                    .foregroundStyle(Theme.faint)
            }
        }
        .padding(.leading, -6)
    }
}
