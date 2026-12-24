import Foundation
import Observation
import SeyaliCore

/// One open session: its transcript, live from a stream filtered to the session, and the person's actions on it.
@MainActor
@Observable
final class SessionModel {
    private(set) var conversation = ControllerConversation()
    private(set) var loading = false
    private(set) var loadError: String?
    private(set) var loadingOlder = false
    var draft = ""
    private(set) var sending = false
    private(set) var stopping = false
    /// "Open on this iPhone", for a session started on the computer.
    private(set) var attachState: ControllerAttachState = .idle
    /// The pending request being answered, so its buttons show progress.
    private(set) var answering: String?
    /// Requests answered from this phone that the computer has not cleared yet, so they are not answered twice.
    private(set) var answered: Set<String> = []
    var actionError: String?
    var notice: String?
    /// The computer's name, for "<Computer> didn't answer".
    var computerLabel: String?
    /// What the agent did, decided and needs since the person last looked at this session on this iPhone, from the
    /// journal entries it wrote.
    private(set) var catchUp: AgentJournalCatchUp?

    @ObservationIgnored private let seen = AgentJournalSeen()
    /// When the person last looked before this visit; nil once the catch-up is closed.
    @ObservationIgnored private var catchUpSince: Date?

    @ObservationIgnored private var sessionRef: String?
    @ObservationIgnored private var client: ControllerClient?
    @ObservationIgnored private var feedTask: Task<Void, Never>?
    @ObservationIgnored private weak var app: AppModel?

    /// Shows the session: the console's cached tail at once, then the newest page from the computer, then live.
    func open(sessionRef: String, app: AppModel) async {
        guard let client = app.client else { return }
        let changed = self.sessionRef != sessionRef
        self.app = app
        self.client = client
        self.sessionRef = sessionRef
        attachState = .idle
        if changed {
            conversation = ControllerConversation()
            catchUp = nil
            catchUpSince = seen.lastSeen(sessionRef) ?? .distantPast
            seen.markSeen(sessionRef)
        }
        startFeed()
        await load()
    }

    func close() {
        feedTask?.cancel()
        feedTask = nil
    }

    func setActive(_ active: Bool) {
        if active {
            guard sessionRef != nil, feedTask == nil else { return }
            startFeed()
            Task { await load() }
        } else {
            close()
        }
    }

    func load() async {
        guard let client = client, let ref = sessionRef else { return }
        loading = true
        defer { loading = false }
        if !conversation.loaded, let tail = try? await client.tail(ref).tail {
            conversation.applyNewest(tail)
        }
        do {
            let result = try await client.settled { try await client.read(.sessionRef(ref), limit: 30) }
            if let page = result.page {
                conversation.applyNewest(page)
                loadError = nil
                refreshCatchUp()
            } else if let failure = result.failure {
                loadError = failure.message
            } else if result.isPending {
                loadError = unanswered
            }
        } catch {
            loadError = report(error)
        }
    }

    func loadOlder() async {
        guard let client = client, let ref = sessionRef, let cursor = conversation.olderCursor, !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let result = try await client.settled { try await client.read(.sessionRef(ref), cursor: cursor, limit: 30) }
            if let page = result.page {
                conversation.prependOlder(page)
            } else if let failure = result.failure {
                actionError = failure.message
            } else if result.isPending {
                actionError = unanswered
            }
        } catch {
            actionError = report(error)
        }
    }

    /// The session's state from the list, so the transcript knows whether a turn runs.
    func follow(status: String) {
        conversation.setStatus(status)
        // The person watched it reach a stop, so what it wrote so far is seen.
        if status == "idle", let ref = sessionRef { seen.markSeen(ref) }
    }

    private func refreshCatchUp() {
        guard let since = catchUpSince else { return }
        let card = AgentJournalCatchUp.build(messages: conversation.messages, since: since)
        catchUp = card.isEmpty ? nil : card
    }

    func dismissCatchUp() {
        catchUp = nil
        catchUpSince = nil
        if let ref = sessionRef { seen.markSeen(ref) }
    }

    // MARK: Actions

    var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sending
    }

    func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let messageId = ControllerClient.newMessageId()
        conversation.queue(messageId: messageId, text: text, at: Date().timeIntervalSince1970 * 1000)
        draft = ""
        await deliver(messageId: messageId, text: text)
    }

    /// Sends a follow-up that failed again, with the same id, so the computer never adds it twice.
    func retry(_ outgoing: ControllerOutgoing) async {
        conversation.retry(messageId: outgoing.id)
        await deliver(messageId: outgoing.id, text: outgoing.text)
    }

    func discard(_ outgoing: ControllerOutgoing) {
        conversation.remove(messageId: outgoing.id)
    }

    private func deliver(messageId: String, text: String) async {
        guard let client = client, let ref = sessionRef else { return }
        sending = true
        defer { sending = false }
        do {
            let result = try await client.settled { try await client.send(.sessionRef(ref), prompt: text, messageId: messageId) }
            if let failure = result.failure {
                if failure.code == "ambiguous_send" {
                    conversation.remove(messageId: messageId)
                    actionError = failure.message
                } else {
                    conversation.fail(messageId: messageId, reason: failure.message)
                }
            } else if result.isPending {
                conversation.fail(messageId: messageId, reason: unanswered)
            }
        } catch {
            conversation.fail(messageId: messageId, reason: report(error))
        }
    }

    func stop() async {
        guard let client = client, let ref = sessionRef else { return }
        stopping = true
        defer { stopping = false }
        do {
            let result = try await client.settled { try await client.stop(.sessionRef(ref)) }
            if let failure = result.failure {
                actionError = failure.message
            } else if result.isPending {
                actionError = unanswered
            } else if result.stopped == false {
                notice = "A newer turn is running, so nothing was stopped."
            }
        } catch {
            actionError = report(error)
        }
    }

    func answer(_ answer: ControllerAnswer, requestId: String) async {
        guard let client = client, let ref = sessionRef else { return }
        answering = requestId
        defer { answering = nil }
        do {
            let result = try await client.settled { try await client.answer(.sessionRef(ref), answer) }
            if let failure = result.failure {
                actionError = failure.message
                if failure.code == "stale_request" { answered.insert(requestId) }
                return
            }
            if result.isPending {
                actionError = unanswered
                return
            }
            answered.insert(requestId)
            if result.alreadyAnswered == true {
                notice = "It was already answered on the computer."
            }
        } catch {
            actionError = report(error)
        }
    }

    /// Lets this phone follow a session that was started on the computer. The screen shows every step: opening,
    /// waiting for a computer that is slow to answer, and the computer's refusal with its reason.
    func attach(_ session: ControllerSession, app: AppModel) async {
        guard !attachState.isBusy else { return }
        self.app = app
        guard let client = app.client else {
            attachState = .failed("Sign in again to open this session.")
            return
        }
        attachState = .opening
        do {
            attachState = try await client.open(session) { [weak self] state in
                await self?.attachMoved(to: state)
            }
        } catch {
            attachState = .failed(report(error))
        }
        await app.refresh()
    }

    private func attachMoved(to state: ControllerAttachState) {
        attachState = state
    }

    // MARK: Live

    private func startFeed() {
        feedTask?.cancel()
        guard let client = client, let ref = sessionRef, let request = try? client.streamRequest(sessionRef: ref) else { return }
        feedTask = Task {
            await ControllerFeed.run(connect: {
                ControllerEventStream().events(for: request)
            }, onEvent: { [weak self] event in
                await self?.apply(event)
            }, onStatus: { _ in })
        }
    }

    private func apply(_ event: ControllerStreamEvent) {
        guard case .session(let session, let tail) = event, session.sessionRef == sessionRef else { return }
        if let tail = tail {
            conversation.applyNewest(tail)
        } else {
            follow(status: session.state)
        }
    }

    private var unanswered: String {
        ControllerClient.noAnswer(computer: computerLabel)
    }

    private func report(_ error: Error) -> String {
        app?.handle(error) ?? AppModel.message(for: error)
    }
}
