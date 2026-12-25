import AppKit
import SwiftUI
import SeyaliCore

/// The Windows app's composer: a rounded card with attached images, the text, the `+` menu, the model pill and one
/// round send or stop button (T5). Return sends, Shift-Return or Option-Return starts a new line. Images come from
/// the `+` menu, a drop on the card, or ⌘V. `/` first opens the commands and skills menu, `@` the files, folders,
/// agents and references menu (S7): above the card, or below it when `menuBelow` (the home screen, where the card
/// sits near the top).
struct ComposerCard: View {
    @Environment(AppModel.self) private var model
    let minLines: Int
    var menuBelow = false
    @FocusState private var focused: Bool
    @State private var dropTargeted = false
    @State private var pasteMonitor: Any?
    @State private var selectionObserver: NSObjectProtocol?

    var body: some View {
        @Bindable var chat = model.chat
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous)
        let hasImages = !chat.attachments.isEmpty || chat.preparingImages > 0
        VStack(alignment: .leading, spacing: 0) {
            if hasImages {
                AttachmentStrip(images: chat.attachments, preparing: chat.preparingImages) { id in chat.removeAttachment(id) }
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.top, Theme.Space.md)
            }
            TextField("", text: $chat.draft, prompt: Text(ComposerSuggestions.placeholder), axis: .vertical)
                .textFieldStyle(.plain)
                .font(Typography.reading)
                .foregroundStyle(Theme.foreground)
                .lineLimit(minLines...12)
                .focused($focused)
                .onSubmit { submit() }
                .padding(.horizontal, Theme.Space.lg)
                .padding(.top, hasImages ? 10 : 14)
                .padding(.bottom, Theme.Space.sm)
            if let problem = chat.attachmentProblem {
                ComposerNoteLine(text: problem, tone: .error) { chat.attachmentProblem = nil }
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.bottom, Theme.Space.sm)
            }
            if let note = chat.imageNote {
                ComposerNoteLine(text: note, tone: .warning, dismiss: nil)
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.bottom, Theme.Space.sm)
            }
            if let command = chat.draftCommand {
                CommandHintLine(command: command, source: chat.composerCatalog.source(ofCommand: command.name))
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.bottom, Theme.Space.sm)
            }
            HStack(spacing: Theme.Space.xs) {
                ComposerFolderButton()
                ModelPill()
                Spacer(minLength: Theme.Space.sm)
                SendButton(submit: submit)
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(dropTargeted ? Theme.ring : focused ? Theme.border : Theme.hairline, lineWidth: dropTargeted ? 2 : 1))
        .overlay(alignment: menuBelow ? .bottom : .top) {
            if chat.menu.isOpen && focused {
                ComposerSuggestionMenu()
                    .alignmentGuide(menuBelow ? .bottom : .top) { dimensions in
                        menuBelow ? dimensions[.top] - 6 : dimensions[.bottom] + 6
                    }
            }
        }
        .onDrop(of: [.fileURL, .image], isTargeted: $dropTargeted) { providers in
            model.chat.attach(providers: providers)
        }
        .onAppear {
            focused = true
            installPasteMonitor()
        }
        .onDisappear { removePasteMonitor() }
        .onChange(of: focused) { _, now in
            model.chat.composerFocused = now
            if !now { model.chat.closeMenu() }
        }
        .onChange(of: model.chat.focusRequest) { _, _ in
            focused = true
        }
        .onChange(of: model.chat.draft) { _, _ in
            reportCaret(ComposerCard.composerEditor())
        }
        .onChange(of: model.chat.caretRequest) { _, request in
            // The field takes the new text on this update; place the caret once it has.
            DispatchQueue.main.async {
                guard let editor = ComposerCard.composerEditor(), editor.string == model.chat.composer.text else { return }
                let length = (editor.string as NSString).length
                editor.setSelectedRange(NSRange(location: min(request.position, length), length: 0))
            }
        }
    }

    /// The text view editing the composer while it has the keyboard.
    @MainActor
    static func composerEditor() -> NSTextView? {
        NSApplication.shared.keyWindow?.firstResponder as? NSTextView
    }

    private func reportCaret(_ editor: NSTextView?) {
        let chat = model.chat
        guard chat.composerFocused, let editor = editor else { return }
        let selection = editor.selectedRange()
        chat.composerCaretMoved(to: selection.location + selection.length, text: editor.string)
    }

    /// Keys the text field would otherwise take first. The field's text editor handles Return, arrows and Tab before
    /// SwiftUI's key handlers run (`onKeyPress` never sees Return here), so this has to happen before the event
    /// reaches it. The caret is followed through the editor's selection changes, so the menus see clicks and arrows.
    private func installPasteMonitor() {
        guard pasteMonitor == nil else { return }
        let chat = model.chat
        pasteMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            MainActor.assumeIsolated { ComposerCard.handle(event, chat: chat) }
        }
        selectionObserver = NotificationCenter.default.addObserver(forName: NSTextView.didChangeSelectionNotification, object: nil,
                                                                   queue: .main) { [chat] note in
            MainActor.assumeIsolated {
                guard chat.composerFocused, let editor = note.object as? NSTextView,
                      editor === ComposerCard.composerEditor() else { return }
                let selection = editor.selectedRange()
                chat.composerCaretMoved(to: selection.location + selection.length, text: editor.string)
            }
        }
    }

    /// With the menu open: Up and Down move, Return and Tab choose, Esc closes. Shift-Return always starts a new line
    /// at the cursor. Backspace or Delete next to a token selects all of it first, so it goes as a whole. ⌘V with a
    /// copied image attaches it; anything else pastes as usual.
    @MainActor
    static func handle(_ event: NSEvent, chat: ChatModel) -> NSEvent? {
        let modifiers = event.modifierFlags.intersection([.shift, .control, .option, .command])
        let code = event.keyCode
        if modifiers == .command, event.charactersIgnoringModifiers == "v" {
            return chat.composerFocused && chat.pasteImages(from: .general) ? nil : event
        }
        guard chat.composerFocused, let editor = event.window?.firstResponder as? NSTextView else { return event }
        if chat.menu.isOpen && modifiers.isEmpty {
            switch code {
            case 125:
                chat.moveMenuHighlight(1)
                return nil
            case 126:
                chat.moveMenuHighlight(-1)
                return nil
            case 36, 76, 48:
                chat.acceptMenuSelection()
                return nil
            case 53:
                chat.closeMenu()
                return nil
            default:
                break
            }
        }
        if modifiers == .shift, code == 36 || code == 76 {
            editor.insertNewlineIgnoringFieldEditor(nil)
            return nil
        }
        if code == 51 || code == 117, modifiers.subtracting(.shift).isEmpty {
            let selected = editor.selectedRange()
            if let range = chat.composerDeletionRange(selection: selected.location..<(selected.location + selected.length), forward: code == 117) {
                editor.setSelectedRange(NSRange(location: range.lowerBound, length: range.count))
            }
        }
        return event
    }

    private func removePasteMonitor() {
        if let monitor = pasteMonitor { NSEvent.removeMonitor(monitor) }
        pasteMonitor = nil
        if let observer = selectionObserver { NotificationCenter.default.removeObserver(observer) }
        selectionObserver = nil
    }

    private func submit() {
        let chat = model.chat
        guard chat.canSend else { return }
        Task { await chat.sendRequestingFolder() }
    }
}

/// The `+` button: images to attach, and the folder the agent works in.
struct ComposerFolderButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Button("Attach Images…") { model.chat.chooseImages() }
            Divider()
            Button("Add Folder…") { model.chat.addWorkspace() }
            let others: [String] = model.chat.workspaces.filter { $0 != model.chat.folder && !model.chat.isMissing($0) }
            if !others.isEmpty {
                Divider()
                ForEach(others, id: \.self) { path in
                    Button((path as NSString).abbreviatingWithTildeInPath) { model.chat.activate(workspace: path) }
                }
            }
        } label: {
            Image(systemName: "plus")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .frame(width: 32, height: 32)
        .help(helpText)
    }

    private var helpText: String {
        guard let folder = model.chat.folder else { return "Attach images, or choose the folder the agent works in" }
        return "Attach images. Working in " + (folder as NSString).abbreviatingWithTildeInPath
    }
}

/// The images attached to the draft, each with × to remove it, and a spinner per image still being prepared.
struct AttachmentStrip: View {
    let images: [ComposerImage]
    let preparing: Int
    let remove: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Theme.Space.sm) {
                ForEach(images) { image in
                    AttachmentThumbnail(image: image) { remove(image.id) }
                }
                ForEach(0..<preparing, id: \.self) { _ in
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: AttachmentThumbnail.side, height: AttachmentThumbnail.side)
                        .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.muted))
                }
            }
            .padding(.top, 6)
            .padding(.trailing, 6)
        }
    }
}

struct AttachmentThumbnail: View {
    static let side: CGFloat = 56
    let image: ComposerImage
    let remove: () -> Void
    @State private var hovering = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
        ZStack(alignment: .topTrailing) {
            Group {
                if let picture = ThumbnailCache.shared.image(id: image.id, data: image.data, maxPixels: 160) {
                    Image(nsImage: picture)
                        .resizable()
                        .scaledToFill()
                } else {
                    Image(systemName: "photo")
                        .foregroundStyle(Theme.faint)
                }
            }
            .frame(width: AttachmentThumbnail.side, height: AttachmentThumbnail.side)
            .background(shape.fill(Theme.muted))
            .clipShape(shape)
            .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
            Button(action: remove) {
                Image(systemName: "xmark")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(Theme.primaryForeground)
                    .frame(width: 18, height: 18)
                    .background(Circle().fill(Theme.primary))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .offset(x: 6, y: -6)
            .opacity(hovering ? 1 : 0.85)
            .help("Remove \(image.name)")
            .accessibilityLabel("Remove \(image.name)")
        }
        .onHover { inside in hovering = inside }
        .help("\(image.name), \(image.width) × \(image.height), \(ImageAttachments.byteLabel(image.data.count))")
    }
}

/// One line under the composer's text: why an image was left out (dismissible), or why send is off.
struct ComposerNoteLine: View {
    enum Tone { case warning, error }
    let text: String
    let tone: Tone
    let dismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: tone == .error ? "exclamationmark.circle" : "eye.slash")
            Text(text)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: Theme.Space.sm)
            if let dismiss = dismiss {
                Button(action: dismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .semibold))
                }
                .buttonStyle(.plain)
                .help("Dismiss")
                .accessibilityLabel("Dismiss")
            }
        }
        .font(Typography.small)
        .foregroundStyle(tone == .error ? Theme.destructiveText : Theme.warning)
    }
}

/// The round send button. While the agent works and the draft is empty it stops the agent; with a draft it queues
/// the message for when the current step ends.
struct SendButton: View {
    @Environment(AppModel.self) private var model
    let submit: () -> Void

    var body: some View {
        let chat = model.chat
        let stopping = chat.isRunning && chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && chat.attachments.isEmpty
        let enabled = stopping || chat.canSend
        Button {
            if stopping {
                Task { await chat.stop() }
            } else {
                submit()
            }
        } label: {
            Image(systemName: stopping ? "stop.fill" : "arrow.up")
                .font(.system(size: stopping ? 11 : 14, weight: .semibold))
                .foregroundStyle(enabled ? Theme.primaryForeground : Theme.faint)
                .frame(width: 32, height: 32)
                .background(Circle().fill(enabled ? Theme.primary : Theme.subtle))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .keyboardShortcut(shortcut(stopping: stopping))
        .help(help(stopping: stopping))
        .accessibilityLabel(stopping ? "Stop" : "Send")
    }

    /// ⌘. stops; ⌘⏎ sends, except while an approval waits, which owns ⌘⏎.
    private func shortcut(stopping: Bool) -> KeyboardShortcut? {
        if stopping { return KeyboardShortcut(".", modifiers: .command) }
        if model.chat.activePermission != nil { return nil }
        return KeyboardShortcut(.return, modifiers: .command)
    }

    private func help(stopping: Bool) -> String {
        if stopping { return "Stop (⌘.)" }
        if model.chat.isRunning { return "Queue for when the agent finishes this step (⏎)" }
        if model.chat.selectedModel == nil { return "Choose a model first" }
        if let note = model.chat.imageNote { return note }
        if model.chat.preparingImages > 0 { return "Preparing images" }
        return "Send (⏎)"
    }
}

/// The `/` or `@` menu above (or below) the composer (S7): a row per command, skill, file, folder, agent or reference,
/// with what it is and where it came from. The keyboard stays in the composer: Up and Down move, Return or Tab
/// chooses, Esc closes. The pointer highlights and clicks too. Long lists scroll inside; nothing animates in (V6).
struct ComposerSuggestionMenu: View {
    @Environment(AppModel.self) private var model
    static let rowHeight: CGFloat = 34
    static let maxHeight: CGFloat = 300

    var body: some View {
        let chat = model.chat
        let menu = chat.menu
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        Group {
            if let empty = menu.emptyText {
                HStack(spacing: Theme.Space.sm) {
                    if menu.searching { ProgressView().controlSize(.small) }
                    Text(empty)
                        .font(Typography.body)
                        .foregroundStyle(Theme.mutedForeground)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, Theme.Space.md)
                .frame(height: 40)
                .accessibilityElement(children: .combine)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(Array(menu.items.enumerated()), id: \.element.id) { index, item in
                                ComposerSuggestionRow(item: item, highlighted: index == menu.highlighted) {
                                    chat.choose(item)
                                }
                                .id(item.id)
                                .onHover { inside in if inside { chat.highlightMenuRow(item.id) } }
                            }
                        }
                        .padding(Theme.Space.xs)
                    }
                    .frame(height: min(CGFloat(menu.items.count) * ComposerSuggestionMenu.rowHeight + Theme.Space.sm, ComposerSuggestionMenu.maxHeight))
                    .onChange(of: menu.highlighted) { _, index in
                        if menu.items.indices.contains(index) { proxy.scrollTo(menu.items[index].id) }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
        .clipShape(shape)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(menu.trigger == .command ? "Commands" : "Files, folders and agents")
    }
}

/// One row of the `/` or `@` menu: an icon for the kind, the name (monospaced for paths, V1), what it does or the
/// folder it is in, and where it came from.
struct ComposerSuggestionRow: View {
    let item: ComposerSuggestion
    let highlighted: Bool
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: Theme.Space.sm) {
                Image(systemName: icon)
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: 16)
                Text(item.title)
                    .font(isPath ? Typography.mono : Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .layoutPriority(1)
                if let detail = item.detail {
                    Text(detail)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Spacer(minLength: Theme.Space.sm)
                if let source = item.source {
                    Text(source)
                        .font(Typography.tiny)
                        .foregroundStyle(Theme.faint)
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            .padding(.horizontal, Theme.Space.sm)
            .frame(height: ComposerSuggestionMenu.rowHeight - 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .background(
            RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
                .fill(highlighted ? Theme.muted : Color.clear)
        )
        .accessibilityLabel(item.accessibilityLabel)
        .accessibilityAddTraits(highlighted ? .isSelected : [])
    }

    private var isPath: Bool { item.kind == .file || item.kind == .folder }

    private var icon: String {
        switch item.kind {
        case .command: return "chevron.right"
        case .skill: return "book"
        case .action: return "return"
        case .agent: return "person"
        case .reference: return "books.vertical"
        case .file: return "doc"
        case .folder: return "folder"
        }
    }
}

/// Under the text while it starts with a command: the command and what it does, so the person knows what to add
/// before Return runs it.
struct CommandHintLine: View {
    let command: EngineCommandInfo
    let source: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text("/" + command.name)
                .font(Typography.mono)
                .foregroundStyle(Theme.foreground)
            if let description = command.description {
                Text(description)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Spacer(minLength: Theme.Space.sm)
            if let source = source {
                Text(source)
                    .foregroundStyle(Theme.faint)
            }
            Text("⏎")
                .font(Typography.tiny)
                .foregroundStyle(Theme.faint)
        }
        .font(Typography.small)
        .accessibilityElement(children: .combine)
    }
}

/// The quiet model pill (T5): the selected model's name and a chevron, opening the picker.
struct ModelPill: View {
    @Environment(AppModel.self) private var model
    @State private var showing = false
    @State private var hovering = false

    var body: some View {
        let options = model.modelOptions
        Button {
            showing.toggle()
        } label: {
            HStack(spacing: 4) {
                Text(label(options))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
            }
            .font(Typography.body)
            .foregroundStyle(hovering ? Theme.foreground : Theme.mutedForeground)
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(hovering ? Theme.muted : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { inside in hovering = inside }
        .disabled(options.isEmpty)
        .help(options.isEmpty ? "Your organization has not given you a model yet, or the console cannot be reached." : "Choose a model")
        .onChange(of: model.chat.modelPickerRequest) { _, _ in
            if !options.isEmpty { showing = true }
        }
        .popover(isPresented: $showing, arrowEdge: .bottom) {
            ModelPickerView(options: options, organizationName: model.organizationName, selectedID: model.chat.selectedModelID) { id in
                model.chat.chooseModel(id)
                showing = false
            }
        }
    }

    private func label(_ options: [ModelOption]) -> String {
        if options.isEmpty { return "No models available" }
        return model.chat.selectedModel?.shortName ?? "Select model"
    }
}

/// The model picker: a search field and the models grouped by who makes them, with a check on the selected one.
struct ModelPickerView: View {
    let options: [ModelOption]
    let organizationName: String?
    let selectedID: String?
    let choose: (String) -> Void
    @State private var query = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        let groups = ModelCatalog.groups(options, organizationName: organizationName, query: query)
        VStack(spacing: 0) {
            HStack(spacing: Theme.Space.sm) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.faint)
                TextField("Search models...", text: $query)
                    .textFieldStyle(.plain)
                    .font(Typography.body)
                    .focused($searchFocused)
                    .onSubmit {
                        if let first = groups.first?.options.first { choose(first.id) }
                    }
            }
            .padding(.horizontal, Theme.Space.md)
            .frame(height: 40)
            Hairline(color: Theme.hairline)
            if groups.isEmpty {
                Text("No models match \"\(query)\".")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(Theme.Space.lg)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView {
                    ModelGroupList(groups: groups, selectedID: selectedID, choose: choose)
                        .padding(6)
                }
                .frame(height: ModelPickerView.listHeight(groups))
            }
        }
        .frame(width: 320)
        .background(Theme.surface)
        .onAppear { searchFocused = true }
    }

    static func listHeight(_ groups: [ModelGroup]) -> CGFloat {
        let rows = groups.reduce(0) { total, group in total + group.options.count }
        let height = CGFloat(rows) * 34 + CGFloat(groups.count) * 30 + 12
        return min(height, 380)
    }
}

struct ModelGroupList: View {
    let groups: [ModelGroup]
    let selectedID: String?
    let choose: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(groups) { group in
                Text(group.title)
                    .font(Typography.smallMedium)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.horizontal, 10)
                    .frame(height: 28, alignment: .bottomLeading)
                ForEach(group.options) { option in
                    ModelRow(option: option, badge: ModelRow.badge(group.title), selected: option.id == selectedID) {
                        choose(option.id)
                    }
                }
            }
        }
    }
}

struct ModelRow: View {
    let option: ModelOption
    let badge: String
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Text(badge)
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(width: 20, height: 18)
                    .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Theme.muted))
                VStack(alignment: .leading, spacing: 1) {
                    Text(option.shortName)
                        .font(Typography.body)
                        .foregroundStyle(Theme.foreground)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let retention = option.retention {
                        Text(retention.label)
                            .font(Typography.tiny)
                            .foregroundStyle(Theme.mutedForeground)
                            .lineLimit(1)
                    }
                }
                if option.isDefault {
                    Text("Default")
                        .font(Typography.tiny)
                        .foregroundStyle(Theme.faint)
                }
                Spacer(minLength: Theme.Space.sm)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.foreground)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: option.retention == nil ? 32 : 42)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: false))
        .help(option.engineRef.id)
        .accessibilityLabel(option.retention.map { "\(option.shortName), \($0.label)" } ?? option.shortName)
    }

    static func badge(_ title: String) -> String {
        String(title.filter { $0.isLetter || $0.isNumber }.prefix(2)).uppercased()
    }
}

/// The approval card (T4, P9): what the agent wants to do and to what, above the composer while it waits.
struct PermissionCard: View {
    let request: PermissionRequest
    let answer: (PermissionDecision) -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: Theme.Space.sm) {
                Image(systemName: "hand.raised")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.warning)
                Text(request.title)
                    .font(Typography.sectionTitle)
                    .foregroundStyle(Theme.foreground)
                Spacer()
            }
            Text(statement)
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
                .fixedSize(horizontal: false, vertical: true)
            if !request.resources.isEmpty {
                resources
            }
            HStack(spacing: Theme.Space.sm) {
                Spacer()
                Button("Deny") { answer(.reject) }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
                    .keyboardShortcut(.cancelAction)
                    .help("Deny (esc)")
                if request.canAlwaysAllow {
                    Button("Always allow") { answer(.always) }
                        .buttonStyle(SeyaliButtonStyle(kind: .secondary))
                        .help("Allow this now and remember it for this project")
                }
                Button {
                    answer(.once)
                } label: {
                    Text("Allow once")
                    Text("⌘⏎")
                        .font(Typography.tiny)
                        .opacity(0.7)
                }
                .buttonStyle(SeyaliButtonStyle(kind: .primary))
                .keyboardShortcut(.return, modifiers: .command)
            }
        }
        .padding(Theme.Space.lg)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
    }

    private var statement: String {
        if let message = request.message, !message.isEmpty { return message }
        return "Your organization's rules ask you to approve this before the agent continues."
    }

    private var resources: some View {
        let shown = Array(request.resources.prefix(4))
        let more = request.resources.count - shown.count
        return VStack(alignment: .leading, spacing: 4) {
            ForEach(shown, id: \.self) { resource in
                Text(resource)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(2)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }
            if more > 0 {
                Text("and \(more) more")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.muted))
    }
}
