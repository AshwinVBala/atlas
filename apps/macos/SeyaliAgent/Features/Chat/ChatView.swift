import AppKit
import SwiftUI
import SeyaliCore

/// The chat page: the session header on the canvas, and a rounded panel with either the home screen or the
/// conversation and its composer.
struct ChatView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            TopBar(leadingInset: SidebarToggleSlot.inset(sidebarVisible: model.sidebarVisible)) {
                SidebarToggleSlot()
                TopBarTitle(title: title, subtitle: subtitle)
            }
            panel
                .padding(.trailing, Theme.Space.sm)
                .padding(.bottom, Theme.Space.sm)
                .padding(.leading, model.sidebarVisible ? 0 : Theme.Space.sm)
        }
    }

    private var title: String {
        model.chat.selectedSession?.displayTitle ?? "New session"
    }

    private var subtitle: String? {
        guard let folder = model.chat.folder else { return nil }
        return "· " + (folder as NSString).lastPathComponent
    }

    private var panel: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.panel, style: .continuous)
        return VStack(spacing: 0) {
            ChatBanners()
            ChatContent()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(shape.fill(Theme.surface))
        .clipShape(shape)
        .overlay(shape.strokeBorder(Theme.hairline, lineWidth: 1))
    }
}

/// Notices and a stopped agent, above the conversation. The conversation stays in place (P11).
struct ChatBanners: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            if case .failed(let message) = model.engine.state {
                NoticeBar(text: "The agent stopped: \(message)", actionTitle: "Restart", action: {
                    model.engine.restart()
                })
            }
            if let notice = model.chat.notice {
                NoticeBar(text: notice, dismiss: {
                    model.chat.notice = nil
                })
            }
            if let id = model.chat.selectedSessionID, let outcome = model.handoff.returned[id] {
                HandoffReturnBanner(outcome: outcome)
            }
            if let question = model.imports.prompt(for: model.chat.folder) {
                ImportedToolsPrompt(question: question)
            }
            if let id = model.chat.selectedSessionID, let catchUp = model.journal.catchUp, catchUp.session == id {
                JournalCatchUpCard(card: catchUp.card)
            }
        }
        .task(id: "\(model.chat.folder ?? "")|\(model.engine.generation)") {
            await model.imports.refresh(folder: model.chat.folder)
        }
        .task(id: "\(model.chat.selectedSessionID ?? "")|\(model.engine.generation)") {
            await model.journal.opened(session: model.chat.selectedSessionID, folder: model.chat.folder, heldInCloud: model.chat.selectedHeldInCloud)
        }
        .onChange(of: model.chat.transcript?.running) { wasRunning, running in
            // The person watched the agent reach a stop here, so its entries so far are seen.
            if wasRunning == true, running == false, let id = model.chat.selectedSessionID, !model.chat.selectedHeldInCloud {
                model.journal.watched(session: id)
            }
        }
        .onChange(of: returnedHere) { _, returned in
            if returned, let id = model.chat.selectedSessionID, let folder = model.chat.folder {
                Task { await model.journal.returned(session: id, folder: folder) }
            }
        }
    }

    /// The open session just came back from the cloud.
    private var returnedHere: Bool {
        model.chat.selectedSessionID.map { model.handoff.returned[$0] != nil } ?? false
    }
}

/// The home screen for a new session, or the conversation.
struct ChatContent: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let chat = model.chat
        if chat.loadingTranscript {
            VStack {
                Spacer()
                ProgressView().controlSize(.small)
                Spacer()
                DockedComposer()
            }
        } else if let transcript = chat.transcript, !transcript.messages.isEmpty || transcript.running {
            VStack(spacing: 0) {
                TranscriptView(transcript: transcript)
                DockedComposer()
            }
        } else {
            HomeView()
        }
    }
}

/// The composer under a conversation, with the approval card above it while the agent waits (T4).
struct DockedComposer: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: Theme.Space.sm) {
            if let id = model.chat.selectedSessionID, model.chat.selectedHeldInCloud {
                CloudSessionCard(sessionID: id)
            } else {
                if let request = model.chat.activePermission {
                    PermissionCard(request: request) { decision in
                        Task { await model.chat.answer(request, decision: decision) }
                    }
                }
                ComposerCard(minLines: 2)
                    .zIndex(1)
            }
        }
        .frame(maxWidth: Theme.Layout.readingWidth + 40)
        .padding(.horizontal, Theme.Space.xl)
        .padding(.bottom, Theme.Space.lg)
        .padding(.top, Theme.Space.xs)
        .frame(maxWidth: .infinity)
    }
}

/// "What do you need done?" with the composer and four suggestions, as in the Windows app.
struct HomeView: View {
    @Environment(AppModel.self) private var model

    static let suggestions: [(title: String, prompt: String)] = [
        ("Summarize my week", "Summarize my week: pull the highlights from my connected email and calendar and give me a short digest of what happened and what needs my attention."),
        ("Clean up a spreadsheet", "Create a sample CSV file with 20 rows of fake customer data (name, email, company, revenue). Then show me a summary of the data."),
        ("Draft a document", "Draft a one-page project brief. Ask me for the bullet points you need, then turn them into a clear, well-structured document."),
        ("Automate a web task", "Open craigslist.org in the browser and search for couches for sale. Show me the top 5 results with prices."),
    ]

    var body: some View {
        ScrollView {
            VStack(spacing: Theme.Space.xl) {
                Text("What do you need done?")
                    .font(Typography.title)
                    .tracking(-0.3)
                    .foregroundStyle(Theme.foreground)
                ComposerCard(minLines: 3, menuBelow: true)
                    .zIndex(1)
                suggestionGrid
            }
            .frame(maxWidth: Theme.Layout.composerWidth)
            .padding(.horizontal, Theme.Space.xxl)
            .padding(.top, 120)
            .padding(.bottom, Theme.Space.xxl)
            .frame(maxWidth: .infinity)
        }
    }

    private var suggestionGrid: some View {
        VStack(spacing: Theme.Space.sm) {
            HStack(spacing: Theme.Space.sm) {
                suggestion(0)
                suggestion(1)
            }
            HStack(spacing: Theme.Space.sm) {
                suggestion(2)
                suggestion(3)
            }
        }
    }

    private func suggestion(_ index: Int) -> some View {
        let item = HomeView.suggestions[index]
        return Button {
            model.chat.useSuggestion(item.prompt)
        } label: {
            Text(item.title)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 40, fullWidth: true))
    }
}

/// A notice across the top of the panel, with one action and a close button.
struct NoticeBar: View {
    let text: String
    var actionTitle: String?
    var action: (() -> Void)?
    var dismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .center, spacing: Theme.Space.sm) {
            Image(systemName: "exclamationmark.triangle")
                .foregroundStyle(Theme.warning)
            Text(text)
                .font(Typography.body)
                .foregroundStyle(Theme.foreground)
                .textSelection(.enabled)
                .lineLimit(3)
            Spacer(minLength: Theme.Space.sm)
            if let actionTitle = actionTitle, let action = action {
                Button(actionTitle, action: action)
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
            }
            if let dismiss = dismiss {
                IconButton(systemName: "xmark", help: "Dismiss", size: 24, action: dismiss)
            }
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, Theme.Space.sm)
        .background(Theme.muted)
    }
}
