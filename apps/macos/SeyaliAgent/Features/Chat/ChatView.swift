import AppKit
import SwiftUI
import SeyaliCore

struct ChatView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let chat = model.chat
        VStack(spacing: 0) {
            if let notice = chat.notice {
                NoticeBar(text: notice) { chat.notice = nil }
            }
            content
            Divider()
            ComposerView()
        }
        .navigationTitle(chat.selectedSession?.displayTitle ?? "New Session")
        .navigationSubtitle(chat.folder.map { ($0 as NSString).abbreviatingWithTildeInPath } ?? "")
        .sheet(item: Binding(get: { chat.activePermission }, set: { _ in })) { request in
            PermissionSheet(request: request) { decision in
                Task { await chat.answer(request, decision: decision) }
            }
            .interactiveDismissDisabled()
        }
    }

    @ViewBuilder
    private var content: some View {
        let chat = model.chat
        if chat.folder == nil {
            ContentUnavailableView {
                Label("Choose a folder", systemImage: "folder.badge.plus")
            } description: {
                Text("The agent reads and changes files in the folder you choose.")
            } actions: {
                Button("Choose Folder…") { chat.chooseFolder() }
                    .buttonStyle(.borderedProminent)
            }
        } else if case .failed(let message) = model.engine.state {
            ContentUnavailableView {
                Label("The agent stopped", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button("Restart") { model.engine.restart() }
            }
        } else if chat.loadingTranscript {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let transcript = chat.transcript, !transcript.messages.isEmpty || transcript.running {
            TranscriptView(transcript: transcript)
        } else {
            ContentUnavailableView {
                Label("What should the agent do?", systemImage: "sparkles")
            } description: {
                Text("Describe the task below. The agent works in \(chat.folder.map { ($0 as NSString).lastPathComponent } ?? "this folder") and asks before anything your organization's rules mark for approval.")
            }
        }
    }
}

struct NoticeBar: View {
    let text: String
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(text).textSelection(.enabled)
            Spacer()
            Button(action: dismiss) { Image(systemName: "xmark") }
                .buttonStyle(.borderless)
                .help("Dismiss")
        }
        .padding(10)
        .background(.orange.opacity(0.12))
    }
}

struct TranscriptView: View {
    let transcript: Transcript

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    ForEach(transcript.messages) { message in
                        MessageView(message: message)
                            .id(message.id)
                    }
                    if transcript.running {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Working…").foregroundStyle(.secondary)
                        }
                        .id("working")
                    }
                    if let failure = transcript.failure {
                        Label(failure, systemImage: "exclamationmark.octagon")
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                            .id("failure")
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(20)
                .frame(maxWidth: 900, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
            .onChange(of: transcript) { _, _ in
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
    }
}

struct MessageView: View {
    let message: TranscriptMessage

    var body: some View {
        switch message.role {
        case .user:
            HStack {
                Spacer(minLength: 80)
                Text(message.text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.accentColor.opacity(0.15), in: RoundedRectangle(cornerRadius: 12))
            }
        case .notice:
            VStack(alignment: .leading, spacing: 6) {
                ForEach(message.parts) { part in
                    PartView(part: part)
                }
            }
            .font(.callout)
            .foregroundStyle(.secondary)
        case .assistant:
            VStack(alignment: .leading, spacing: 10) {
                ForEach(message.parts) { part in
                    PartView(part: part)
                }
                if let error = message.error {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }
            }
        }
    }
}

struct PartView: View {
    let part: TranscriptPart

    var body: some View {
        switch part.kind {
        case .text(let text):
            MarkdownText(text: text)
        case .reasoning(let text):
            if !text.isEmpty {
                DisclosureGroup {
                    Text(text)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Label("Reasoning", systemImage: "brain")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }
        case .tool(let activity):
            ToolRow(activity: activity)
        }
    }
}

struct ToolRow: View {
    let activity: ToolActivity
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 8) {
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
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }
            }
            .padding(.top, 4)
        } label: {
            HStack(spacing: 8) {
                statusIcon
                Text(activity.name)
                    .font(.callout.monospaced().weight(.medium))
                Text(activity.summary)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private var statusIcon: some View {
        switch activity.status {
        case .preparing, .running:
            ProgressView().controlSize(.small)
        case .completed:
            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        case .failed:
            Image(systemName: "xmark.octagon.fill").foregroundStyle(.red)
        }
    }
}

struct CodeBlock: View {
    var title: String?
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                if let title = title {
                    Text(title).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                } label: {
                    Image(systemName: "doc.on.doc")
                }
                .buttonStyle(.borderless)
                .help("Copy")
            }
            ScrollView(.horizontal) {
                Text(text)
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(8)
            }
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6))
        }
    }
}
