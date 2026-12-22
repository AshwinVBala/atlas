import AppKit
import SwiftUI
import SeyaliCore

struct ComposerView: View {
    @Environment(AppModel.self) private var model
    @FocusState private var focused: Bool

    var body: some View {
        @Bindable var chat = model.chat
        VStack(alignment: .leading, spacing: 8) {
            TextEditor(text: $chat.draft)
                .font(.body)
                .focused($focused)
                .frame(minHeight: 60, maxHeight: 180)
                .scrollContentBackground(.hidden)
                .padding(6)
                .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.25)))
                .overlay(alignment: .topLeading) {
                    if chat.draft.isEmpty {
                        Text("Ask the agent to do something in this folder")
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .allowsHitTesting(false)
                    }
                }
            HStack(spacing: 12) {
                modelPicker
                Spacer()
                if chat.isRunning {
                    Button {
                        Task { await chat.stop() }
                    } label: {
                        Label("Stop", systemImage: "stop.fill")
                    }
                    .keyboardShortcut(".", modifiers: .command)
                    .help("Stop the agent")
                }
                Button {
                    Task { await chat.send() }
                } label: {
                    Label(chat.isRunning ? "Queue" : "Send", systemImage: "arrow.up.circle.fill")
                }
                .keyboardShortcut(.return, modifiers: .command)
                .buttonStyle(.borderedProminent)
                .disabled(!chat.canSend)
                .help(chat.isRunning ? "The agent reads this when it finishes its current step" : "Send (Command-Return)")
            }
        }
        .padding(12)
        .onAppear { focused = true }
    }

    @ViewBuilder
    private var modelPicker: some View {
        @Bindable var chat = model.chat
        let options = model.modelOptions
        if options.isEmpty {
            Label("No models available", systemImage: "exclamationmark.circle")
                .font(.callout)
                .foregroundStyle(.secondary)
                .help("Your organization has not given you a model yet, or the console cannot be reached.")
        } else {
            Picker("Model", selection: $chat.selectedModelID) {
                ForEach(options) { option in
                    Text(option.isDefault ? "\(option.name) (default)" : option.name)
                        .tag(Optional(option.id))
                }
            }
            .pickerStyle(.menu)
            .frame(maxWidth: 280)
        }
    }
}

struct PermissionSheet: View {
    let request: PermissionRequest
    let answer: (PermissionDecision) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label(request.title, systemImage: "hand.raised.fill")
                .font(.title2.weight(.semibold))
            Text("The agent wants to do this. Your organization's rules ask you to approve it first.")
                .foregroundStyle(.secondary)
            if let message = request.message, !message.isEmpty {
                Text(message)
            }
            if !request.resources.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(request.resources, id: \.self) { resource in
                            Text(resource)
                                .font(.system(.body, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(10)
                }
                .frame(maxHeight: 220)
                .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
            }
            HStack {
                Button("Deny", role: .destructive) { answer(.reject) }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                if request.canAlwaysAllow {
                    Button("Always Allow") { answer(.always) }
                        .help("Allow this now and remember it for this project")
                }
                Button("Allow Once") { answer(.once) }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 520)
    }
}
