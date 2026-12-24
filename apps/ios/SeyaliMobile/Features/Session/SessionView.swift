import SeyaliCore
import SwiftUI

/// One session: the transcript, live while it runs, a prominent card when it waits on the person, and a composer
/// for follow-ups.
struct SessionView: View {
    let key: String
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var session = SessionModel()

    var body: some View {
        let current = model.state.session(key: key)
        content(current)
            .background(Theme.surface)
            .navigationTitle(current?.displayTitle ?? "Session")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if let current = current, current.isReachable, current.status == .running {
                        StopButton(session: session)
                    }
                }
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
            .onChange(of: scenePhase) { _, phase in
                session.setActive(phase != .background)
            }
            .onDisappear {
                session.close()
            }
            .alert("Couldn't do that", isPresented: errorShown) {
                Button("OK", role: .cancel) { session.actionError = nil }
            } message: {
                Text(verbatim: session.actionError ?? "")
            }
    }

    private var errorShown: Binding<Bool> {
        Binding(get: { session.actionError != nil }, set: { shown in
            if !shown { session.actionError = nil }
        })
    }

    @ViewBuilder
    private func content(_ current: ControllerSession?) -> some View {
        if let current = current {
            if current.isReachable {
                ReachableSession(current: current, session: session)
            } else if current.sessionRef != nil {
                AttachableSession(current: current, session: session)
            } else {
                StartingSession(current: current)
            }
        } else if model.state.loaded && !model.refreshing {
            EmptyState(icon: "questionmark.bubble", title: "This session isn't listed",
                       message: "It may have ended, or its computer stopped reporting it. Pull to refresh the list.")
                .frame(maxHeight: .infinity)
        } else {
            ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

struct StopButton: View {
    let session: SessionModel

    var body: some View {
        Button {
            Task { await session.stop() }
        } label: {
            if session.stopping {
                ProgressView()
            } else {
                Label("Stop", systemImage: "stop.circle")
            }
        }
        .disabled(session.stopping)
    }
}

/// A session this phone can read and steer.
struct ReachableSession: View {
    let current: ControllerSession
    let session: SessionModel

    var body: some View {
        TranscriptScroll(current: current, session: session)
            .safeAreaInset(edge: .top, spacing: 0) {
                if let card = session.catchUp {
                    CatchUpCard(card: card) { session.dismissCatchUp() }
                        .padding(.horizontal, Theme.Space.md)
                        .padding(.vertical, Theme.Space.sm)
                        .background(.bar)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: Theme.Space.sm) {
                    ReconnectingLine()
                    if let notice = session.notice {
                        NoticeBanner(text: notice) { session.notice = nil }
                    }
                    PendingCard(current: current, session: session)
                    ComposerBar(session: session)
                }
                .padding(.horizontal, Theme.Space.md)
                .padding(.top, Theme.Space.sm)
                .padding(.bottom, Theme.Space.sm)
                .background(.bar)
            }
    }
}

/// The transcript, scrolled to the newest message as it grows.
struct TranscriptScroll: View {
    let current: ControllerSession
    let session: SessionModel

    var body: some View {
        let turns = ChatTurn.turns(session.conversation.transcript)
        let running = session.conversation.running
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Space.xl) {
                    SessionHeader(current: current)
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
                        .buttonStyle(SeyaliButtonStyle(kind: .ghost, height: 36))
                        .frame(maxWidth: .infinity)
                    }
                    if session.conversation.historyScope == "context" {
                        NoteLine(icon: "clock.arrow.circlepath", text: "Only the current context of this session is available.")
                    }
                    if turns.isEmpty && session.loading {
                        HStack {
                            Spacer()
                            ProgressView()
                            Spacer()
                        }
                    }
                    ForEach(turns) { turn in
                        TurnView(turn: turn, running: running && turn.id == turns.last?.id)
                            .id(turn.id)
                    }
                    if running && !TranscriptScroll.lastIsAgent(turns) {
                        WorkingRow()
                    }
                    FailureLines(current: current, session: session)
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, Theme.Space.lg)
                .padding(.top, Theme.Space.lg)
                .padding(.bottom, Theme.Space.sm)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await session.load()
            }
            .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
            .onChange(of: session.conversation) { _, _ in
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
        }
    }

    static func lastIsAgent(_ turns: [ChatTurn]) -> Bool {
        guard let last = turns.last else { return false }
        if case .agent = last.kind { return true }
        return false
    }
}

/// Where the session runs and its state, above the transcript.
struct SessionHeader: View {
    let current: ControllerSession

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                StateBadge(status: current.status)
                if let folder = current.workspaceName {
                    Chip(text: folder, icon: "folder")
                }
                if let computer = current.computerLabel {
                    Chip(text: computer, icon: "laptopcomputer")
                }
            }
            if current.status == .running, let step = current.latestStep {
                Text(verbatim: step)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(2)
            }
        }
    }
}

/// The session's failure, a failed load, and follow-ups that did not reach the computer.
struct FailureLines: View {
    let current: ControllerSession
    let session: SessionModel

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            if let error = current.error {
                ErrorLine(text: error.message)
            } else if let error = session.conversation.lastError {
                ErrorLine(text: error.message)
            }
            if let error = session.loadError {
                ErrorLine(text: error)
                Button("Try again") { Task { await session.load() } }
                    .font(Typography.smallMedium)
                    .disabled(session.loading)
            }
            ForEach(session.conversation.outbox.filter { $0.failure != nil }) { outgoing in
                FailedSendRow(outgoing: outgoing, session: session)
            }
        }
    }
}

struct FailedSendRow: View {
    let outgoing: ControllerOutgoing
    let session: SessionModel

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            UserBubble(text: outgoing.text)
                .opacity(0.6)
            HStack(spacing: Theme.Space.md) {
                Text(verbatim: outgoing.failure ?? "")
                    .font(Typography.small)
                    .foregroundStyle(Theme.destructiveText)
                    .multilineTextAlignment(.trailing)
                Button("Retry") { Task { await session.retry(outgoing) } }
                    .font(Typography.smallMedium)
                Button("Discard", role: .destructive) { session.discard(outgoing) }
                    .font(Typography.smallMedium)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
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
            .padding(.vertical, Theme.Space.sm)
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
            Spacer(minLength: 0)
            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, Theme.Space.md)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).fill(Theme.muted))
    }
}

/// The follow-up field and its send button.
struct ComposerBar: View {
    @Bindable var session: SessionModel
    @FocusState private var focused: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous)
        HStack(alignment: .bottom, spacing: Theme.Space.sm) {
            TextField("Message the agent", text: $session.draft, axis: .vertical)
                .font(Typography.reading)
                .lineLimit(1...6)
                .focused($focused)
                .padding(.leading, Theme.Space.lg)
                .padding(.vertical, 11)
            Button {
                Task { await session.send() }
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(session.canSend ? Theme.primaryForeground : Theme.faint)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(session.canSend ? Theme.primary : Theme.subtle))
            }
            .buttonStyle(.plain)
            .disabled(!session.canSend)
            .accessibilityLabel("Send")
            .padding(.trailing, 5)
            .padding(.bottom, 5)
        }
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(focused ? Theme.border : Theme.input, lineWidth: 1))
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
        VStack(spacing: Theme.Space.lg) {
            if waiting {
                ProgressView()
                Text(verbatim: "Waiting for \(computer)")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                Text("Keep Seyali Agent open on the computer. The session opens here as soon as it answers.")
                    .font(Typography.small)
                    .foregroundStyle(Theme.faint)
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
                    ErrorLine(text: failure)
                }
            }
            if !online {
                NoteLine(icon: "moon.zzz", text: "The computer is offline. It has to be on and running Seyali Agent.")
            }
        }
        .padding(Theme.Space.xl)
        .frame(maxHeight: .infinity)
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
                Text("It shows here as soon as the computer picks it up.")
                    .font(Typography.small)
                    .foregroundStyle(Theme.faint)
            }
        }
        .padding(Theme.Space.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// "While you were away": what the agent did, decided and needs since the person last looked, from its journal.
struct CatchUpCard: View {
    let card: AgentJournalCatchUp
    let dismiss: () -> Void
    @State private var expanded = true

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                Button {
                    expanded.toggle()
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("While you were away")
                            .font(Typography.bodyMedium)
                            .foregroundStyle(Theme.foreground)
                        Text(verbatim: card.headline)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                .buttonStyle(.plain)
                Spacer(minLength: 0)
                Button(action: dismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.mutedForeground)
                        .frame(width: 32, height: 32)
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
        .padding(Theme.Space.md)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous).fill(Theme.muted))
    }

    @ViewBuilder
    private func section(_ title: String, _ lines: [AgentJournalCatchUp.Line], icon: String, tint: Color) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Space.xs) {
                Text(title)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                ForEach(lines) { line in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: line.passed == false ? "xmark.circle" : icon)
                            .foregroundStyle(line.passed == false ? Theme.destructiveText : tint)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(verbatim: line.text.replacingOccurrences(of: "`", with: ""))
                                .font(Typography.small)
                                .foregroundStyle(Theme.foreground)
                            if let detail = line.detail {
                                Text(verbatim: detail)
                                    .font(Typography.small)
                                    .foregroundStyle(Theme.mutedForeground)
                            }
                        }
                    }
                }
            }
        }
    }
}
