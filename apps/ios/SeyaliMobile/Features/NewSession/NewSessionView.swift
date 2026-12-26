import SeyaliCore
import SwiftUI

/// A new session: the app's mark, a greeting with the person's first name, four suggestions, and the composer. The
/// header's picker chooses the computer, folder and model; sending starts the session there and opens it.
struct NewSessionView: View {
    @Environment(AppModel.self) private var model
    @State private var showingPicker = false
    @FocusState private var composerFocused: Bool

    var body: some View {
        let draft = model.newSession
        @Bindable var bindable = draft
        let computers = model.state.computersTakingTasks
        let computer = draft.computerId.flatMap { model.state.computer($0) }
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.xl) {
                AppLogo(size: 36)
                    .accessibilityHidden(true)
                Text(verbatim: NewSessionSuggestions.greeting(name: model.profileName))
                    .font(Typography.title)
                    .tracking(-0.4)
                    .foregroundStyle(Theme.foreground)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                if model.state.loaded && computers.isEmpty {
                    NoteLine(icon: "laptopcomputer", text: "No computer can take a task now. Open Seyali Agent on your Mac and turn on phone access.")
                } else {
                    VStack(alignment: .leading, spacing: Theme.Space.sm) {
                        ForEach(NewSessionSuggestions.suggestions(cyber: model.cyberAccess)) { suggestion in
                            SuggestionChip(suggestion: suggestion) {
                                draft.draft = suggestion.prompt
                                composerFocused = true
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, Theme.Space.xl)
            .padding(.top, Theme.Space.xxl)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.surface)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: Theme.Space.sm) {
                if let error = draft.error {
                    ErrorRow(message: error,
                             retry: draft.canStart ? { Task { await draft.start(app: model) } } : nil,
                             dismiss: { draft.dismissError() })
                }
                ComposerCard(text: $bindable.draft,
                             action: draft.starting ? .busy : (draft.canStart ? .send : .empty),
                             disabledReason: computers.isEmpty && model.state.loaded ? "No computer is ready" : nil,
                             focused: $composerFocused,
                             send: { Task { await draft.start(app: model) } },
                             stop: {})
            }
            .padding(.horizontal, Theme.Space.md)
            .padding(.top, Theme.Space.xs)
            .padding(.bottom, Theme.Space.sm)
            .background(Theme.surface)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ThreadToolbar(title: "New session", subtitle: subtitle(computer, folder: draft.selectedFolder?.name, model: draft.selectedModel?.name),
                          openDrawer: { model.drawerOpen = true },
                          openPicker: { showingPicker = true },
                          newSession: { composerFocused = true })
        }
        .sheet(isPresented: $showingPicker) {
            NewSessionPicker()
                .presentationDetents([.medium, .large])
        }
        .task(id: computers.map(\.computerId)) {
            draft.settle(computers: computers)
        }
        .task(id: draft.computerId) {
            if draft.detail == nil { await draft.loadDetail(app: model) }
        }
        .onChange(of: draft.error) { _, error in
            if let error = error { Announcer.alert(error) }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: draft.sent)
    }

    private func subtitle(_ computer: ControllerComputer?, folder: String?, model: String?) -> String? {
        guard let computer = computer else { return nil }
        return [computer.label, folder, model].compactMap { $0 }.joined(separator: ", ")
    }
}

/// A suggestion: tapping it puts its prompt in the composer, so the person can check where it runs before sending.
struct SuggestionChip: View {
    let suggestion: NewSessionSuggestion
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.sm) {
                Image(systemName: suggestion.icon)
                    .font(.system(size: 14))
                    .foregroundStyle(Theme.mutedForeground)
                    .accessibilityHidden(true)
                Text(verbatim: suggestion.title)
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, Theme.Space.lg)
            .padding(.vertical, 10)
            .frame(minHeight: Theme.touchTarget)
            .background(Capsule().strokeBorder(Theme.border, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}
