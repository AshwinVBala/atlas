import SeyaliCore
import SwiftUI

/// What the session waits on, inline at the end of the thread, right above the composer: a permission to allow once
/// or deny, or a question to answer. It is the focal element while it waits (DESIGN T4).
struct PendingCard: View {
    let current: ControllerSession
    let session: SessionModel
    @Environment(AppModel.self) private var model

    var body: some View {
        if let pending = current.pendingDetail, current.state == "waiting" {
            if session.answered.contains(pending.requestId) {
                AttentionShell {
                    HStack(spacing: Theme.Space.sm) {
                        ProgressView()
                        Text("Answer sent. Waiting for the computer to continue.")
                            .font(Typography.body)
                            .foregroundStyle(Theme.foreground)
                    }
                }
            } else {
                card(pending)
            }
        }
    }

    @ViewBuilder
    private func card(_ pending: ControllerPending) -> some View {
        switch pending {
        case .permission(let permission):
            ApprovalCard(permission: permission, current: current, session: session, canAnswer: canAnswer)
        case .question(let requestId, let questions):
            QuestionCard(requestId: requestId, questions: questions, session: session, canAnswer: canAnswer)
        case .other:
            AttentionShell {
                Text("The session waits for something this app can't answer. Open it on the computer.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
            }
        }
    }

    private var canAnswer: Bool {
        model.state.computer(current.computerId)?.canAnswer ?? true
    }
}

/// The amber card that marks the one thing that needs the person.
struct AttentionShell<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            content()
        }
        .padding(Theme.Space.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(Theme.warningFill))
        .overlay(shape.strokeBorder(Theme.warningDot, lineWidth: 1))
    }
}

/// "Needs your approval": what the agent wants to do, in plain text, with Allow once and Deny. A phone never allows
/// "always".
struct ApprovalCard: View {
    let permission: ControllerPermission
    let current: ControllerSession
    let session: SessionModel
    let canAnswer: Bool

    var body: some View {
        AttentionShell {
            HStack(spacing: 6) {
                Image(systemName: "hand.raised.fill")
                    .foregroundStyle(Theme.warning)
                    .accessibilityHidden(true)
                Text("Needs your approval")
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.foreground)
                    .accessibilityAddTraits(.isHeader)
            }
            Text(verbatim: permission.title.isEmpty ? "The agent wants to continue" : permission.title)
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
                .fixedSize(horizontal: false, vertical: true)
            if let command = permission.command, !command.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(verbatim: command)
                        .font(Typography.mono)
                        .foregroundStyle(Theme.foreground)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(10)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.surface))
            }
            if !permission.detail.isEmpty {
                Text(verbatim: permission.detail)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(6)
            }
            if canAnswer {
                HStack(spacing: Theme.Space.sm) {
                    Button {
                        Task { await session.answer(.permission(requestId: permission.requestId, decision: .reject), requestId: permission.requestId) }
                    } label: {
                        Text("Deny")
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, fullWidth: true))
                    Button {
                        Task { await session.answer(.permission(requestId: permission.requestId, decision: .once), requestId: permission.requestId) }
                    } label: {
                        if busy {
                            ProgressView()
                                .tint(Theme.primaryForeground)
                        }
                        Text("Allow once")
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary, fullWidth: true))
                }
                .disabled(busy)
            } else {
                Text("Update Seyali Agent on the computer to answer from this iPhone.")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
    }

    private var busy: Bool { session.answering == permission.requestId }
}

/// A question the agent asks: options to pick, free text where it takes it, and Dismiss.
struct QuestionCard: View {
    let requestId: String
    let questions: [ControllerQuestion]
    let session: SessionModel
    let canAnswer: Bool
    @State private var chosen: [Int: Set<String>] = [:]
    @State private var typed: [Int: String] = [:]

    var body: some View {
        AttentionShell {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble.fill")
                    .foregroundStyle(Theme.warning)
                    .accessibilityHidden(true)
                Text("Has a question for you")
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.foreground)
                    .accessibilityAddTraits(.isHeader)
            }
            ForEach(Array(questions.enumerated()), id: \.offset) { index, question in
                QuestionBlock(question: question, chosen: binding(index), typed: typedBinding(index))
            }
            if canAnswer {
                HStack(spacing: Theme.Space.sm) {
                    Button("Dismiss") {
                        Task { await session.answer(.dismiss(requestId: requestId), requestId: requestId) }
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, fullWidth: true))
                    Button {
                        Task { await session.answer(.question(requestId: requestId, answers: answers), requestId: requestId) }
                    } label: {
                        if session.answering == requestId {
                            ProgressView()
                                .tint(Theme.primaryForeground)
                        }
                        Text("Answer")
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary, fullWidth: true))
                    .disabled(!complete)
                }
                .disabled(session.answering == requestId)
            }
        }
    }

    private func binding(_ index: Int) -> Binding<Set<String>> {
        Binding(get: { chosen[index] ?? [] }, set: { chosen[index] = $0 })
    }

    private func typedBinding(_ index: Int) -> Binding<String> {
        Binding(get: { typed[index] ?? "" }, set: { typed[index] = $0 })
    }

    /// One list per question: the chosen labels in the order offered, then the typed answer.
    private var answers: [[String]] {
        questions.enumerated().map { index, question in
            let picked = question.options.map(\.label).filter { (chosen[index] ?? []).contains($0) }
            let text = (typed[index] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? picked : picked + [text]
        }
    }

    private var complete: Bool {
        answers.allSatisfy { !$0.isEmpty }
    }
}

struct QuestionBlock: View {
    let question: ControllerQuestion
    @Binding var chosen: Set<String>
    @Binding var typed: String

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            if !question.header.isEmpty {
                Text(verbatim: question.header)
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.mutedForeground)
            }
            Text(verbatim: question.question)
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(question.options, id: \.label) { option in
                OptionRow(option: option, selected: chosen.contains(option.label), multiple: question.multiple) {
                    toggle(option.label)
                }
            }
            if question.custom {
                TextField("Your own answer", text: $typed, axis: .vertical)
                    .font(Typography.body)
                    .lineLimit(1...4)
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.surface))
                    .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.input, lineWidth: 1))
            }
        }
    }

    private func toggle(_ label: String) {
        if chosen.contains(label) {
            chosen.remove(label)
        } else if question.multiple {
            chosen.insert(label)
        } else {
            chosen = [label]
        }
    }
}

struct OptionRow: View {
    let option: ControllerQuestionOption
    let selected: Bool
    let multiple: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: Theme.Space.sm) {
                Image(systemName: icon)
                    .foregroundStyle(selected ? Theme.foreground : Theme.mutedForeground)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: option.label)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                    if !option.description.isEmpty {
                        Text(verbatim: option.description)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(10)
            .frame(minHeight: Theme.touchTarget)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(selected ? Theme.muted : Theme.surface))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var icon: String {
        if multiple { return selected ? "checkmark.square.fill" : "square" }
        return selected ? "largecircle.fill.circle" : "circle"
    }
}
