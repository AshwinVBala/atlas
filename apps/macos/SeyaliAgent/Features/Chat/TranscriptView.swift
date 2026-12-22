import AppKit
import SwiftUI
import SeyaliCore

/// The conversation: the person's messages in a bubble on the right, the agent's turns full width with their steps
/// folded into "Worked for 3.2s" (T1).
struct TranscriptView: View {
    let transcript: Transcript

    var body: some View {
        let turns = ChatTurn.turns(transcript.messages)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Space.xl) {
                    ForEach(turns) { turn in
                        TurnView(turn: turn, running: transcript.running && turn.id == turns.last?.id)
                            .id(turn.id)
                    }
                    if transcript.running && !lastTurnIsAgent(turns) {
                        WorkingRow()
                    }
                    if let failure = transcript.failure {
                        ErrorLine(text: failure)
                            .id("failure")
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, Theme.Space.xl)
                .padding(.top, Theme.Space.xl)
                .padding(.bottom, Theme.Space.sm)
                .frame(maxWidth: Theme.Layout.readingWidth)
                .frame(maxWidth: .infinity)
            }
            .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
            .onChange(of: transcript) { _, _ in
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
    }

    private func lastTurnIsAgent(_ turns: [ChatTurn]) -> Bool {
        guard let last = turns.last else { return false }
        if case .agent = last.kind { return true }
        return false
    }
}

struct TurnView: View {
    let turn: ChatTurn
    let running: Bool

    var body: some View {
        switch turn.kind {
        case .user(let message):
            UserBubble(text: message.text, attachments: message.attachments)
        case .notice(let message):
            NoticeTurn(message: message)
        case .agent(let agent):
            AgentTurnView(turn: agent, running: running)
        }
    }
}

/// The person's message, right-aligned in a muted bubble, with the images they attached above it.
struct UserBubble: View {
    let text: String
    var attachments: [TranscriptAttachment] = []
    @State private var previewed: TranscriptAttachment?

    var body: some View {
        HStack {
            Spacer(minLength: 80)
            VStack(alignment: .trailing, spacing: 6) {
                if !attachments.isEmpty {
                    AttachmentGallery(attachments: attachments) { previewed = $0 }
                }
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(text)
                        .font(Typography.reading)
                        .foregroundStyle(Theme.foreground)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: Theme.Radius.panel, style: .continuous).fill(Theme.muted))
                }
            }
        }
        .sheet(item: $previewed) { attachment in
            ImagePreviewSheet(attachment: attachment)
        }
    }
}

/// The images of a message, four to a row; a click opens the larger view. A file without its bytes is a chip.
struct AttachmentGallery: View {
    static let side: CGFloat = 96
    let attachments: [TranscriptAttachment]
    let open: (TranscriptAttachment) -> Void

    var body: some View {
        let rows = stride(from: 0, to: attachments.count, by: 4).map { Array(attachments[$0..<min($0 + 4, attachments.count)]) }
        VStack(alignment: .trailing, spacing: 6) {
            ForEach(rows.indices, id: \.self) { index in
                HStack(spacing: 6) {
                    ForEach(rows[index]) { attachment in
                        tile(attachment)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func tile(_ attachment: TranscriptAttachment) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        if attachment.isImage, let data = attachment.data,
           let picture = ThumbnailCache.shared.image(id: attachment.id, data: data, maxPixels: 256) {
            Button { open(attachment) } label: {
                Image(nsImage: picture)
                    .resizable()
                    .scaledToFill()
                    .frame(width: AttachmentGallery.side, height: AttachmentGallery.side)
                    .clipShape(shape)
                    .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
                    .contentShape(shape)
            }
            .buttonStyle(.plain)
            .help("Open \(attachment.label)")
            .accessibilityLabel("Image \(attachment.label)")
        } else {
            AttachmentChip(attachment: attachment)
        }
    }
}

/// An attachment shown by name, for one whose picture is not on this Mac.
struct AttachmentChip: View {
    let attachment: TranscriptAttachment

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: attachment.isImage ? "photo" : "doc")
            Text(attachment.label)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .font(Typography.small)
        .foregroundStyle(Theme.mutedForeground)
        .padding(.horizontal, 10)
        .frame(height: 28)
        .background(Capsule().fill(Theme.muted))
    }
}

/// An attached image at a readable size, with Open in Preview.
struct ImagePreviewSheet: View {
    let attachment: TranscriptAttachment
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: Theme.Space.sm) {
                Text(attachment.label)
                    .font(Typography.bodySemibold)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer()
                Button("Open in Preview") { openInPreview() }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
                Button("Done") { dismiss() }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary))
                    .keyboardShortcut(.cancelAction)
            }
            .padding(Theme.Space.md)
            Hairline(color: Theme.hairline)
            if let data = attachment.data, let image = NSImage(data: data) {
                Image(nsImage: image)
                    .resizable()
                    .scaledToFit()
                    .padding(Theme.Space.md)
            } else {
                EmptyState(icon: "photo", title: "This image is not on this Mac", message: "Only its name was kept.")
            }
        }
        .frame(minWidth: 480, idealWidth: 860, minHeight: 360, idealHeight: 640)
        .background(Theme.surface)
    }

    /// Writes the image to a private temporary folder and opens it with the default app, usually Preview.
    private func openInPreview() {
        guard let data = attachment.data else { return }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("Seyali Agent Images", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let ext = ImageAttachments.fileExtensions.first { ImageAttachments.mime(forExtension: $0) == attachment.mime } ?? "png"
        let base = ((attachment.name ?? "image") as NSString).deletingPathExtension
        let file = folder.appendingPathComponent("\(base)-\(attachment.id).\(ext)")
        do {
            try data.write(to: file, options: .atomic)
            NSWorkspace.shared.open(file)
        } catch {
            NSSound.beep()
        }
    }
}

/// A note from the engine, or a command the person ran, in the quiet ink.
struct NoticeTurn: View {
    let message: TranscriptMessage

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(message.parts) { part in
                switch part.kind {
                case .text(let text):
                    Text(text)
                        .font(Typography.body)
                        .foregroundStyle(Theme.mutedForeground)
                        .textSelection(.enabled)
                case .reasoning:
                    EmptyView()
                case .tool(let activity):
                    ToolStepRow(activity: activity)
                }
            }
        }
    }
}

/// One answer of the agent: its steps, its reply, then copy, time and model.
struct AgentTurnView: View {
    @Environment(AppModel.self) private var model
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
                ErrorLine(text: failureText(error))
            }
            if !live && !turn.replyText.isEmpty {
                TurnFooter(text: turn.replyText, finished: turn.finished ?? turn.started,
                           modelName: model.modelLabel(for: turn.model ?? model.chat.selectedSession?.model))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var live: Bool { running || turn.streaming }

    private func failureText(_ error: String) -> String {
        guard let name = model.modelLabel(for: turn.model) else { return error }
        return "\(name): \(error)"
    }
}

/// "Working" with a spinner, while the agent has not shown a step yet.
struct WorkingRow: View {
    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            ProgressView().controlSize(.small)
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
                    .font(.system(size: 9, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
            }
            .foregroundStyle(Theme.mutedForeground)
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
                .textSelection(.enabled)
                .padding(.leading, 26)
                .padding(.vertical, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// A tool call as one sentence ("Ran echo hello", "Read plan.md"), with the raw input and output behind a quiet code
/// button (P3). A failed step keeps the same ink (T2).
struct ToolStepRow: View {
    let activity: ToolActivity
    @State private var showDetails = false
    @State private var hovering = false

    var body: some View {
        let sentence = activity.sentence
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: Theme.Space.sm) {
                leading
                    .frame(width: 18, height: 18)
                sentenceText(sentence)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: Theme.Space.sm)
                IconButton(systemName: "chevron.left.forwardslash.chevron.right", help: "Technical details", size: 22) {
                    showDetails.toggle()
                }
                .opacity(hovering || showDetails || activity.status == .failed ? 1 : 0)
            }
            .frame(minHeight: 24)
            .contentShape(Rectangle())
            .onHover { inside in hovering = inside }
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
                Text(sentence.detail)
                    .font(sentence.isCode ? Typography.mono : Typography.body)
                    .foregroundStyle(Theme.foreground)
            }
        }
    }

    @ViewBuilder
    private var leading: some View {
        switch activity.status {
        case .preparing, .running:
            ProgressView().controlSize(.mini)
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

/// The raw input, output and error of a tool call.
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
                Text(error)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.mutedForeground)
                    .textSelection(.enabled)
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
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(Theme.faint)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .frame(minHeight: 24)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                Text(text)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .textSelection(.enabled)
                    .padding(.leading, 26)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

/// Copy, the time the reply finished and the model that wrote it.
struct TurnFooter: View {
    let text: String
    let finished: Double?
    let modelName: String?
    @State private var copied = false

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            IconButton(systemName: copied ? "checkmark" : "doc.on.doc", help: copied ? "Copied" : "Copy", size: 26) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
                copied = true
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    copied = false
                }
            }
            if let finished = finished {
                Text(Date(timeIntervalSince1970: finished / 1000).formatted(date: .omitted, time: .shortened))
                    .font(Typography.small)
                    .foregroundStyle(Theme.faint)
            }
            if let modelName = modelName {
                Chip(text: modelName)
            }
        }
        .padding(.leading, -4)
    }
}

/// Monospaced text with a copy button, for code in replies and tool details.
struct CodeBlock: View {
    var title: String?
    let text: String

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if let title = title {
                    Text(title)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                }
                Spacer()
                IconButton(systemName: "doc.on.doc", help: "Copy", size: 22) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
            }
            .padding(.leading, 10)
            .padding(.trailing, 4)
            .frame(height: 28)
            ScrollView(.horizontal) {
                Text(text)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.foreground)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 10)
                    .padding(.bottom, 10)
            }
        }
        .background(shape.fill(Theme.canvas))
        .overlay(shape.strokeBorder(Theme.hairline, lineWidth: 1))
    }
}
