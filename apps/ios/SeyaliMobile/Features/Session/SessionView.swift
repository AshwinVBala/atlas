import SeyaliCore
import SwiftUI

/// One session: the thread, live while it runs, with the approval or question inline where it waits on the person,
/// and the composer pinned under it in every state.
struct SessionView: View {
    let key: String
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var session = SessionModel()
    @State private var showingPicker = false
    @FocusState private var composerFocused: Bool

    /// `preview` is a model with a conversation already in it, for previews.
    init(key: String, preview: SessionModel? = nil) {
        self.key = key
        if let preview = preview { _session = State(wrappedValue: preview) }
    }

    var body: some View {
        @Bindable var app = model
        let current = model.state.session(key: key)
        content(current)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.surface)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                composer(current)
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ThreadToolbar(title: current?.displayTitle ?? "Session", subtitle: subtitle(current),
                              openDrawer: { model.drawerOpen = true },
                              openPicker: { showingPicker = current != nil },
                              newSession: { model.startNewSession() })
            }
            .sheet(isPresented: $showingPicker) {
                if let current = current {
                    SessionPicker(current: current, session: session)
                        .presentationDetents([.medium, .large])
                }
            }
            .sheet(isPresented: $app.showingJournal) {
                JournalSheet(title: current?.displayTitle ?? "Session", messages: session.conversation.messages)
            }
            .task(id: current?.isReachable == true ? current?.sessionRef : nil) {
                guard let current = current, current.isReachable, let ref = current.sessionRef else { return }
                session.computerLabel = current.computerLabel
                session.follow(status: current.state)
                await session.open(sessionRef: ref, app: model)
            }
            .onChange(of: current?.state ?? "") { _, state in
                if !state.isEmpty { session.follow(status: state) }
            }
            .onChange(of: snapshot(current)) { before, after in
                session.signal(from: before, to: after, needsPersonLine: current?.status == .question ? "Has a question for you" : "Needs your approval")
            }
            .onChange(of: scenePhase) { _, phase in
                session.setActive(phase != .background)
            }
            .onDisappear {
                session.close()
            }
            .sensoryFeedback(.impact(weight: .light), trigger: session.sent)
            .sensoryFeedback(.success, trigger: session.finished)
            .sensoryFeedback(.warning, trigger: session.needsPerson)
    }

    private func subtitle(_ current: ControllerSession?) -> String? {
        guard let current = current else { return nil }
        if let folder = current.workspaceName, let computer = current.computerLabel { return "\(computer), \(folder)" }
        return current.computerLabel
    }

    /// What the person watching hears and feels about, compared before and after each change.
    private func snapshot(_ current: ControllerSession?) -> ThreadSnapshot {
        let turns = ChatTurn.turns(session.conversation.transcript)
        let pending = current?.state == "waiting" ? current?.pendingDetail?.requestId : nil
        let error = current?.error?.message ?? session.conversation.lastError?.message ?? session.loadError ?? session.actionError?.message
            ?? session.conversation.outbox.last(where: { $0.failure != nil })?.failure
        return ThreadSnapshot.of(turns: turns, loaded: session.conversation.loaded, status: current?.state, pendingRequest: pending, error: error)
    }

    @ViewBuilder
    private func content(_ current: ControllerSession?) -> some View {
        if let current = current {
            if current.isReachable {
                SessionThread(current: current, session: session)
            } else if current.sessionRef != nil {
                AttachableSession(current: current, session: session)
            } else {
                StartingSession(current: current)
            }
        } else if model.state.loaded && !model.refreshing {
            EmptyState(icon: "questionmark.bubble", title: "This session isn't listed",
                       message: "It may have ended, or its computer stopped reporting it.")
        } else {
            ProgressView()
        }
    }

    @ViewBuilder
    private func composer(_ current: ControllerSession?) -> some View {
        let reachable = current?.isReachable == true
        let working = reachable && current?.status == .running
        let typed = !session.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let action: ComposerAction = {
            if session.stopping || (session.sending && !typed) { return .busy }
            if typed { return .send }
            return working ? .stop : .empty
        }()
        ComposerCard(text: $session.draft, action: action,
                     disabledReason: reachable ? nil : (current?.sessionRef != nil ? "Open it on this iPhone to reply" : "Starting on the computer"),
                     focused: $composerFocused,
                     send: { Task { await session.send() } },
                     stop: { Task { await session.stop() } })
            .padding(.horizontal, Theme.Space.md)
            .padding(.top, Theme.Space.xs)
            .padding(.bottom, Theme.Space.sm)
            .background(Theme.surface)
    }
}

/// The thread of a session this phone can read and steer.
struct SessionThread: View {
    let current: ControllerSession
    let session: SessionModel
    @Environment(AppModel.self) private var model

    var body: some View {
        let turns = ChatTurn.turns(session.conversation.transcript)
        let running = session.conversation.running
        let waiting = current.state == "waiting" && current.pendingDetail != nil
        ThreadScroll(revision: revision(turns), jumpRequest: session.sent,
                     jumpLabel: waiting ? (current.status == .question ? "Has a question for you" : "Needs your approval") : nil) {
            if let card = session.catchUp {
                CatchUpCard(card: card) { session.dismissCatchUp() }
            }
            if session.conversation.olderCursor != nil {
                Button {
                    Task { await session.loadOlder() }
                } label: {
                    if session.loadingOlder {
                        ProgressView()
                    } else {
                        Text("Show earlier messages")
                    }
                }
                .buttonStyle(SeyaliButtonStyle(kind: .ghost, height: Theme.touchTarget))
                .frame(maxWidth: .infinity)
            }
            if session.conversation.historyScope == "context" {
                NoteLine(icon: "clock.arrow.circlepath", text: "Only the current context of this session is available.")
            }
            if turns.isEmpty && session.loading {
                ThreadSkeleton()
            }
            ForEach(turns) { turn in
                TurnView(turn: turn, running: running && turn.id == turns.last?.id, isLast: turn.id == turns.last?.id,
                         askAgain: askAgain)
                    .id(turn.id)
            }
            if running && !SessionThread.lastIsAgent(turns) {
                TypingDots()
            }
            PendingCard(current: current, session: session)
            FailureRows(current: current, session: session, askAgain: SessionThread.lastTurnFailed(turns) ? nil : askAgain)
            ReconnectingLine()
            if let notice = session.notice {
                NoticeBanner(text: notice) { session.notice = nil }
            }
        }
        .refreshable {
            await session.load()
        }
    }

    /// "Try again" after the session stopped with an error: the person's last message, sent again.
    private var askAgain: (() -> Void)? {
        guard current.status == .failed || current.status == .idle, session.lastPrompt != nil, !session.sending else { return nil }
        return { Task { await session.askAgain() } }
    }

    /// Changes whenever something arrives or grows in the thread.
    private func revision(_ turns: [ChatTurn]) -> Int {
        var hasher = Hasher()
        hasher.combine(session.conversation)
        hasher.combine(current.pendingDetail)
        hasher.combine(current.state)
        hasher.combine(session.actionError?.message)
        hasher.combine(session.notice)
        hasher.combine(session.catchUp)
        return hasher.finalize()
    }

    /// The newest turn shows its own error, with the "Try again".
    static func lastTurnFailed(_ turns: [ChatTurn]) -> Bool {
        guard case .agent(let agent)? = turns.last?.kind else { return false }
        return !agent.errors.isEmpty
    }

    static func lastIsAgent(_ turns: [ChatTurn]) -> Bool {
        guard let last = turns.last else { return false }
        if case .agent = last.kind { return true }
        return false
    }
}

/// The layout of a thread while its first page loads: a bubble and two lines of reply, where they will be.
struct ThreadSkeleton: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.lg) {
            RoundedRectangle(cornerRadius: Theme.Radius.bubble, style: .continuous)
                .fill(Theme.muted)
                .frame(width: 180, height: 40)
                .frame(maxWidth: .infinity, alignment: .trailing)
            VStack(alignment: .leading, spacing: Theme.Space.sm) {
                RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Theme.muted).frame(height: 14)
                RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Theme.muted).frame(width: 220, height: 14)
            }
        }
        .accessibilityElement()
        .accessibilityLabel("Loading the session")
    }
}

/// The session's error, a failed load, a failed action, and follow-ups that did not reach the computer: each an
/// inline row with what to try again.
struct FailureRows: View {
    let current: ControllerSession
    let session: SessionModel
    let askAgain: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            if let error = current.error {
                ErrorRow(message: error.message, retry: askAgain)
            } else if let error = session.conversation.lastError {
                ErrorRow(message: error.message, retry: askAgain)
            }
            if let error = session.loadError {
                ErrorRow(message: error, retry: session.loading ? nil : { Task { await session.load() } })
            }
            if let failed = session.actionError {
                ErrorRow(message: failed.message,
                         retry: failed.retry == nil ? nil : { Task { await session.retryAction() } },
                         dismiss: { session.dismissActionError() })
            }
            ForEach(session.conversation.outbox.filter { $0.failure != nil }) { outgoing in
                FailedSendRow(outgoing: outgoing, session: session)
            }
        }
    }
}

/// A follow-up that didn't reach the computer: the message, dimmed, and the reason with Try again and Discard.
struct FailedSendRow: View {
    let outgoing: ControllerOutgoing
    let session: SessionModel

    var body: some View {
        VStack(alignment: .trailing, spacing: Theme.Space.sm) {
            UserBubble(text: outgoing.text)
                .opacity(0.6)
            ErrorRow(message: outgoing.failure ?? "", retry: { Task { await session.retry(outgoing) } },
                     dismiss: { session.discard(outgoing) })
        }
    }
}

/// Shown while the console restarts: the phone keeps trying on its own.
struct ReconnectingLine: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.reconnecting {
            HStack(spacing: Theme.Space.sm) {
                ProgressView()
                Text("Reconnecting…")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.Space.md)
            .frame(minHeight: 36)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).fill(Theme.muted))
        }
    }
}

struct NoticeBanner: View {
    let text: String
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            Image(systemName: "info.circle")
                .foregroundStyle(Theme.mutedForeground)
            Text(verbatim: text)
                .font(Typography.small)
                .foregroundStyle(Theme.foreground)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: Theme.touchTarget, height: Theme.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, Theme.Space.md)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).fill(Theme.muted))
    }
}

/// A session the phone has not started: it can follow it once attached, when the computer allows it. While the
/// computer opens it the screen waits for it, and a refusal shows its reason under the button.
struct AttachableSession: View {
    let current: ControllerSession
    let session: SessionModel
    @Environment(AppModel.self) private var model

    var body: some View {
        let computer = current.computerLabel ?? "the computer"
        let online = model.state.computer(current.computerId)?.online ?? false
        let failure = session.attachState.failure
        let waiting = failure == nil && (session.attachState == .waiting || current.reach == "connecting")
        ScrollView {
            VStack(spacing: Theme.Space.lg) {
                if waiting {
                    ProgressView()
                    Text(verbatim: "Waiting for \(computer)")
                        .font(Typography.body)
                        .foregroundStyle(Theme.mutedForeground)
                    Text("Keep Seyali Agent open on the computer. The session opens here as soon as it answers.")
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .multilineTextAlignment(.center)
                } else {
                    EmptyState(icon: "laptopcomputer", title: "Started on \(computer)",
                               message: "Open it on this iPhone to read it, send follow-ups and answer approvals. Nothing changes in the session.")
                    Button {
                        Task { await session.attach(current, app: model) }
                    } label: {
                        if session.attachState == .opening {
                            ProgressView()
                                .tint(Theme.primaryForeground)
                        }
                        Text(session.attachState == .opening ? "Opening" : "Open on this iPhone")
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary, fullWidth: true))
                    .disabled(session.attachState.isBusy || !online)
                    if let failure = failure {
                        ErrorRow(message: failure, retry: online ? { Task { await session.attach(current, app: model) } } : nil)
                    }
                }
                if !online {
                    NoteLine(icon: "moon.zzz", text: "The computer is offline. It has to be on and running Seyali Agent.")
                }
            }
            .padding(Theme.Space.xl)
        }
    }
}

/// A task that is still starting.
struct StartingSession: View {
    let current: ControllerSession

    var body: some View {
        VStack(spacing: Theme.Space.md) {
            if current.status == .failed {
                EmptyState(icon: "exclamationmark.triangle", title: "This task didn't start", message: current.error?.message)
            } else {
                ProgressView()
                Text(current.status == .starting ? "Starting on \(current.computerLabel ?? "the computer")" : "Connecting to the computer")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
        .padding(Theme.Space.xl)
    }
}

/// "While you were away" at the top of a returning session: what the agent did, decided and needs since the person
/// last looked, from its journal. Flat in the thread, with a hairline under it, like the rest of the reply.
struct CatchUpCard: View {
    let card: AgentJournalCatchUp
    let dismiss: () -> Void
    @State private var expanded = true

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            HStack(alignment: .center, spacing: Theme.Space.sm) {
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: Theme.Space.sm) {
                        Image(systemName: "book")
                            .foregroundStyle(Theme.mutedForeground)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("While you were away")
                                .font(Typography.bodySemibold)
                                .foregroundStyle(Theme.foreground)
                            Text(verbatim: card.headline)
                                .font(Typography.small)
                                .foregroundStyle(Theme.mutedForeground)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(Theme.mutedForeground)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: Theme.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                Button(action: dismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.mutedForeground)
                        .frame(width: Theme.touchTarget, height: Theme.touchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
            }
            if expanded {
                section("Needs you", card.needs, icon: "questionmark.circle", tint: Theme.warning)
                section("Decided", card.decided, icon: "arrow.triangle.branch", tint: Theme.mutedForeground)
                section("Did", card.did, icon: "checkmark.circle", tint: Theme.mutedForeground)
            }
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.bottom, expanded ? Theme.Space.md : 0)
        .background(shape.fill(Theme.canvas))
    }

    @ViewBuilder
    private func section(_ title: String, _ lines: [AgentJournalCatchUp.Line], icon: String, tint: Color) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Space.xs) {
                Text(title)
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.mutedForeground)
                    .accessibilityAddTraits(.isHeader)
                ForEach(lines) { line in
                    JournalLineRow(line: line, icon: icon, tint: tint)
                }
            }
        }
    }
}

/// One line of the journal: a check that passed or failed, a decision, or a question, with its first sentence.
struct JournalLineRow: View {
    let line: AgentJournalCatchUp.Line
    let icon: String
    let tint: Color

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: line.passed == false ? "xmark.circle" : icon)
                .foregroundStyle(line.passed == false ? Theme.destructiveText : tint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: line.text.replacingOccurrences(of: "`", with: ""))
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .fixedSize(horizontal: false, vertical: true)
                if let detail = line.detail {
                    Text(verbatim: detail)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}
