import AppKit
import SwiftUI
import SeyaliCore

/// The Windows app's composer: a rounded card with attached images, the text, the `+` menu, the model pill and one
/// round send or stop button (T5). Return sends, Shift-Return or Option-Return starts a new line. Images come from
/// the `+` menu, a drop on the card, or ⌘V.
struct ComposerCard: View {
    @Environment(AppModel.self) private var model
    let minLines: Int
    @FocusState private var focused: Bool
    @State private var dropTargeted = false
    @State private var pasteMonitor: Any?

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
            TextField("", text: $chat.draft, prompt: Text("Describe your task..."), axis: .vertical)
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
        }
        .onChange(of: model.chat.focusRequest) { _, _ in
            focused = true
        }
    }

    /// Keys the text field would otherwise take first: ⌘V with a copied image attaches it (anything else pastes as
    /// usual), and Shift-Return starts a new line at the cursor instead of sending. The field's text editor handles
    /// Return before SwiftUI's key handlers run, so this has to happen before the event reaches it.
    private func installPasteMonitor() {
        guard pasteMonitor == nil else { return }
        let chat = model.chat
        pasteMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if modifiers == .shift, event.keyCode == 36 || event.keyCode == 76 {
                let focused = MainActor.assumeIsolated { chat.composerFocused }
                guard focused, let editor = event.window?.firstResponder as? NSTextView else { return event }
                editor.insertNewlineIgnoringFieldEditor(nil)
                return nil
            }
            guard modifiers == .command, event.charactersIgnoringModifiers == "v" else { return event }
            let attached = MainActor.assumeIsolated { chat.composerFocused && chat.pasteImages(from: .general) }
            return attached ? nil : event
        }
    }

    private func removePasteMonitor() {
        if let monitor = pasteMonitor { NSEvent.removeMonitor(monitor) }
        pasteMonitor = nil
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
                Text(option.shortName)
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                    .truncationMode(.middle)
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
            .frame(height: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: false))
        .help(option.engineRef.id)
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
