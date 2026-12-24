import SwiftUI
import SeyaliCore

/// The Journal page of a workspace: what the agent decided, dropped, assumed, asked and checked, by day. Search and the
/// type filter on top; each entry opens its session and can be edited in place.
struct JournalView: View {
    @Environment(AppModel.self) private var model
    let folder: String

    var body: some View {
        @Bindable var journal = model.journal
        VStack(spacing: 0) {
            TopBar(leadingInset: SidebarToggleSlot.inset(sidebarVisible: model.sidebarVisible)) {
                SidebarToggleSlot()
                TopBarTitle(title: "Journal", subtitle: "· " + (folder as NSString).lastPathComponent)
            } trailing: {
                IconButton(systemName: "gearshape", help: "Journal settings") {
                    model.route = .settings(.journal)
                }
                IconButton(systemName: "arrow.clockwise", help: "Refresh") {
                    Task { await model.journal.load(folder: folder) }
                }
            }
            Hairline(color: Theme.hairline)
            HStack(spacing: Theme.Space.sm) {
                SearchField(prompt: "Search the journal", text: $journal.search)
                    .frame(maxWidth: 280)
                JournalTypeFilter()
                Spacer()
            }
            .padding(.horizontal, Theme.Space.xl)
            .padding(.vertical, Theme.Space.md)
            content
        }
        .background(Theme.surface)
        .task(id: "\(folder)|\(model.engine.generation)") {
            await model.journal.load(folder: folder)
        }
    }

    @ViewBuilder
    private var content: some View {
        let journal = model.journal
        let days = journal.days
        if let problem = journal.problem {
            ErrorLine(text: problem)
                .padding(.horizontal, Theme.Space.xl)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        if let settings = journal.settings, !settings.enabled {
            EmptyState(icon: settings.blocked ? "lock" : "book.closed",
                       title: settings.blocked ? "Turned off by your organization" : "The journal is off for this folder",
                       message: settings.blocked ? "Ask your administrator to allow the journal." : nil,
                       actionTitle: settings.blocked ? nil : "Turn on the journal",
                       action: settings.blocked ? nil : { Task { await model.journal.setEnabled(true) } })
            Spacer()
        } else if days.isEmpty && !journal.loading {
            EmptyState(icon: "book",
                       title: journal.entries.isEmpty ? "No entries yet" : "No entries match",
                       message: journal.entries.isEmpty
                           ? "The agent writes here as it works: decisions and why, dead ends, assumptions, questions for you and the checks it ran."
                           : nil)
            Spacer()
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Space.xl) {
                    ForEach(days) { day in
                        VStack(alignment: .leading, spacing: Theme.Space.sm) {
                            Text(day.date.formatted(date: .complete, time: .omitted))
                                .font(Typography.smallMedium)
                                .foregroundStyle(Theme.mutedForeground)
                            SeyaliCard {
                                ForEach(Array(day.entries.enumerated()), id: \.element.id) { index, entry in
                                    if index > 0 { Hairline(color: Theme.hairline) }
                                    JournalEntryRow(entry: entry, folder: folder)
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: Theme.Layout.readingWidth, alignment: .leading)
                .padding(.horizontal, Theme.Space.xl)
                .padding(.bottom, Theme.Space.xxl)
                .frame(maxWidth: .infinity)
            }
        }
    }
}

/// Chips that show or hide each kind of entry.
struct JournalTypeFilter: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: Theme.Space.xs) {
            ForEach(AgentJournalType.allCases, id: \.self) { type in
                let on = model.journal.types.contains(type)
                Button {
                    if on && model.journal.types.count > 1 {
                        model.journal.types.remove(type)
                    } else {
                        model.journal.types.insert(type)
                    }
                } label: {
                    Text(type.filterLabel)
                        .font(Typography.small)
                        .foregroundStyle(on ? Theme.foreground : Theme.faint)
                        .padding(.horizontal, Theme.Space.sm)
                        .frame(height: 24)
                        .background(Capsule().fill(on ? Theme.muted : Color.clear))
                        .overlay(Capsule().strokeBorder(Theme.border, lineWidth: on ? 0 : 1))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
    }
}

/// One entry: its kind and title, the reason, the captured check, and its session. Editing swaps the text for fields.
struct JournalEntryRow: View {
    @Environment(AppModel.self) private var model
    let entry: AgentJournalEntry
    let folder: String
    @State private var title = ""
    @State private var text = ""

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                JournalTypeLabel(entry: entry)
                if model.journal.editing == entry.id {
                    TextField("Title", text: $title)
                        .textFieldStyle(.plain)
                        .font(Typography.bodyMedium)
                        .fieldChrome()
                } else {
                    Text(entry.title)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                        .textSelection(.enabled)
                }
                Spacer(minLength: Theme.Space.sm)
                if let date = entry.date {
                    Text(date.formatted(date: .omitted, time: .shortened))
                        .font(Typography.small)
                        .foregroundStyle(Theme.faint)
                }
            }
            if let proof = entry.proof {
                JournalProofLine(proof: proof)
            }
            if model.journal.editing == entry.id {
                TextEditor(text: $text)
                    .font(Typography.body)
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 60, maxHeight: 160)
                    .fieldChrome(height: nil)
                HStack(spacing: Theme.Space.sm) {
                    Spacer()
                    Button("Cancel") { model.journal.editing = nil }
                        .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
                        .keyboardShortcut(.cancelAction)
                    Button("Save entry") {
                        Task { await model.journal.save(entry, title: title, body: text) }
                    }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary, height: 28))
                    .keyboardShortcut(.defaultAction)
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            } else if !entry.body.isEmpty {
                Text(entry.body)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !entry.refs.isEmpty {
                Text(entry.refs.joined(separator: ", "))
                    .font(Typography.mono)
                    .foregroundStyle(Theme.faint)
                    .lineLimit(2)
                    .truncationMode(.middle)
            }
            if model.journal.editing != entry.id {
                actions
            }
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, Theme.Space.md)
    }

    private var actions: some View {
        HStack(spacing: Theme.Space.md) {
            if let session = entry.session {
                LinkButton(title: sessionTitle(session)) {
                    model.openSession(session, in: folder)
                }
            }
            Spacer()
            if entry.type == .question {
                LinkButton(title: entry.resolved == true ? "Mark open" : "Mark answered") {
                    Task { await model.journal.setAnswered(entry, entry.resolved != true) }
                }
            }
            LinkButton(title: "Edit") {
                title = entry.title
                text = entry.body
                model.journal.editing = entry.id
            }
        }
    }

    private func sessionTitle(_ id: String) -> String {
        let session = model.chat.sessionsByWorkspace[folder]?.first(where: { $0.id == id })
        return "Open \(session?.displayTitle ?? "session")"
    }
}

/// The kind of an entry, in neutral ink; an open question stands out in the warning color.
struct JournalTypeLabel: View {
    let entry: AgentJournalEntry

    var body: some View {
        let label = entry.type == .question && entry.resolved == true ? "Answered" : entry.type.label
        Text(label)
            .font(Typography.tinyMedium)
            .foregroundStyle(entry.isOpenQuestion ? Theme.warning : Theme.mutedForeground)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(Theme.muted))
            .fixedSize()
    }
}

/// "Ran `pytest -q`, passed: 42 passed": the check as the engine captured it from the shell.
struct JournalProofLine: View {
    let proof: AgentJournalProof

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: proof.passed ? "checkmark.circle" : "xmark.circle")
                .foregroundStyle(proof.passed ? Theme.successText : Theme.destructiveText)
            VStack(alignment: .leading, spacing: 2) {
                Text("Ran `\(proof.command)`, \(outcome)")
                    .font(Typography.small)
                    .foregroundStyle(Theme.foreground)
                if !proof.excerpt.isEmpty {
                    Text(proof.excerpt)
                        .font(Typography.mono)
                        .foregroundStyle(Theme.mutedForeground)
                        .textSelection(.enabled)
                        .lineLimit(3)
                }
            }
        }
    }

    private var outcome: String {
        guard let exit = proof.exit else { return "no exit code" }
        return exit == 0 ? "passed" : "failed with exit \(exit)"
    }
}

// MARK: While you were away

/// At the top of a session the agent worked on while the person was away: what it did, decided and needs, from its
/// journal. Closing it keeps the conversation as it is.
struct JournalCatchUpCard: View {
    @Environment(AppModel.self) private var model
    let card: AgentJournalCatchUp

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            HStack(alignment: .firstTextBaseline) {
                Text("While you were away")
                    .font(Typography.bodySemibold)
                    .foregroundStyle(Theme.foreground)
                Text(card.headline)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                Spacer()
                IconButton(systemName: "xmark", help: "Close", size: 24) {
                    model.journal.dismissCatchUp()
                }
            }
            section("Needs you", card.needs, icon: "questionmark.circle", tint: Theme.warning)
            section("Decided", card.decided, icon: "arrow.triangle.branch", tint: Theme.mutedForeground)
            section("Did", card.did, icon: "checkmark.circle", tint: Theme.mutedForeground)
            if let folder = model.chat.folder {
                LinkButton(title: "Open the journal") { model.route = .journal(folder) }
            }
        }
        .padding(Theme.Space.lg)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
        .frame(maxWidth: Theme.Layout.readingWidth + 40)
        .padding(.horizontal, Theme.Space.xl)
        .padding(.top, Theme.Space.md)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func section(_ title: String, _ lines: [AgentJournalCatchUp.Line], icon: String, tint: Color) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Space.xs) {
                Text(title)
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.mutedForeground)
                ForEach(lines) { line in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: line.passed == false ? "xmark.circle" : icon)
                            .foregroundStyle(line.passed == false ? Theme.destructiveText : tint)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(MarkdownText.attributed(line.text))
                                .font(Typography.body)
                                .foregroundStyle(Theme.foreground)
                            if let detail = line.detail {
                                Text(detail)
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

// MARK: Settings

/// Settings, Journal: whether the agent keeps a journal in this folder, and whether it goes into git (S2, P4).
struct JournalSettingsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xl) {
            PageHeader(title: "Journal", description: "Why the agent did what it did, kept with the folder in .seyali/journal/. New sessions read it, so they don't repeat a dead end or ask again.")
            if let folder = model.chat.folder {
                SeyaliCard {
                    SettingsRow(title: "Keep a journal", detail: enabledDetail) {
                        Toggle("Keep a journal", isOn: enabledBinding)
                            .labelsHidden()
                            .toggleStyle(.switch)
                            .disabled(blocked || model.journal.changingSettings || model.journal.settings == nil)
                    }
                    Hairline(color: Theme.hairline)
                    SettingsRow(title: "Include in git", detail: gitDetail) {
                        Toggle("Include in git", isOn: gitBinding)
                            .labelsHidden()
                            .toggleStyle(.switch)
                            .disabled(model.journal.changingSettings || model.journal.settings == nil)
                    }
                    if blocked {
                        Hairline(color: Theme.hairline)
                        SettingsRow(title: "Set by your organization", detail: "Your organization turned the journal off.") {
                            Image(systemName: "lock").foregroundStyle(Theme.mutedForeground)
                        }
                    }
                    Hairline(color: Theme.hairline)
                    SettingsRow(title: "Entries", detail: (folder as NSString).abbreviatingWithTildeInPath + "/.seyali/journal") {
                        Button("Open journal") { model.route = .journal(folder) }
                            .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
                    }
                }
                .task(id: "\(folder)|\(model.engine.generation)") {
                    await model.journal.loadSettings(folder: folder)
                }
                if let problem = model.journal.problem {
                    ErrorLine(text: problem)
                }
            } else {
                EmptyState(icon: "folder", title: "No folder open", message: "Add a folder to set its journal.", actionTitle: "Add folder") {
                    model.chat.addWorkspace()
                }
            }
        }
    }

    private var blocked: Bool { model.journal.settings?.blocked ?? false }

    private var enabledDetail: String {
        if blocked { return "Off" }
        return (model.journal.settings?.enabled ?? true) ? "On for this folder" : "Off for this folder"
    }

    private var gitDetail: String {
        (model.journal.settings?.git ?? false) ? "Committed with the project" : "Kept out of git in .git/info/exclude"
    }

    private var enabledBinding: Binding<Bool> {
        Binding(get: { model.journal.settings?.enabled ?? false }, set: { value in Task { await model.journal.setEnabled(value) } })
    }

    private var gitBinding: Binding<Bool> {
        Binding(get: { model.journal.settings?.git ?? false }, set: { value in Task { await model.journal.setIncludedInGit(value) } })
    }
}
