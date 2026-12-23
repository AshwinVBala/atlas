import AppKit
import SwiftUI
import SeyaliCore

/// The question about tools found in the folder's Claude Code, Codex, Cursor or VS Code setup, above the
/// conversation while it waits for an answer. Each tool has its own switch; nothing runs until the person says yes
/// (P9, T4).
struct ImportedToolsPrompt: View {
    @Environment(AppModel.self) private var model
    let question: String

    var body: some View {
        let imports = model.imports
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                Image(systemName: "puzzlepiece.extension")
                    .foregroundStyle(Theme.mutedForeground)
                Text(question)
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(imports.summary?.newServers ?? []) { server in
                    Toggle(isOn: Binding(get: { imports.choice(for: server) }, set: { imports.promptChoices[server.id] = $0 })) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(server.displayName)
                                .font(Typography.body)
                                .foregroundStyle(Theme.foreground)
                            Text(ImportedSetupText.risk(server))
                                .font(Typography.small)
                                .foregroundStyle(Theme.mutedForeground)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .help(server.summary)
                        }
                    }
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .padding(.vertical, 3)
                }
            }
            .padding(.leading, 22)
            HStack(spacing: Theme.Space.sm) {
                Spacer()
                Button("Not now") { Task { await imports.answerPrompt(turnOn: false) } }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 28))
                Button("Turn on") { Task { await imports.answerPrompt(turnOn: true) } }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary, height: 28))
                    .disabled(!(imports.summary?.newServers.contains(where: { imports.choice(for: $0) }) ?? false))
            }
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, Theme.Space.md)
        .background(Theme.muted)
    }
}

/// Settings, Imported setup: what this folder brings from other coding agents, what is in use and what is off, with
/// a switch per tool (S2). Blocked items stay visible with the reason (P4, C5).
struct ImportedSetupView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let imports = model.imports
        VStack(alignment: .leading, spacing: Theme.Space.xl) {
            PageHeader(title: "Imported setup", description: folderLine)
            if let problem = imports.problem {
                ErrorLine(text: problem)
            }
            if let summary = imports.summary, summary.directory == model.chat.folder {
                if summary.isEmpty {
                    EmptyState(icon: "tray", title: "Nothing to import",
                               message: "This folder has no CLAUDE.md, AGENTS.md, Cursor rules, Copilot instructions or agent tools.")
                } else {
                    sources(summary)
                    if !summary.servers.isEmpty { servers(summary) }
                    if !summary.instructions.isEmpty { instructions(summary) }
                    if !summary.permissions.isEmpty { limits(summary) }
                }
            } else if model.chat.folder == nil {
                EmptyState(icon: "folder", title: "No folder chosen", message: "Choose a folder to see what it brings from other agents.",
                           actionTitle: "Add folder", action: { model.chat.addWorkspace() })
            } else {
                SeyaliCard {
                    ForEach(0..<3, id: \.self) { index in
                        if index > 0 { Hairline(color: Theme.hairline) }
                        SettingsRow(title: " ", detail: " ") { EmptyView() }
                            .redacted(reason: .placeholder)
                    }
                }
            }
        }
        .task(id: "\(model.chat.folder ?? "")|\(model.engine.generation)") {
            await imports.refresh(folder: model.chat.folder, force: true)
        }
    }

    private var folderLine: String {
        guard let folder = model.chat.folder else { return "No folder chosen" }
        return (folder as NSString).abbreviatingWithTildeInPath
    }

    private func sources(_ summary: ImportedSetupSummary) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Imported from")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                ForEach(Array(summary.sources.enumerated()), id: \.element.id) { index, source in
                    if index > 0 { Hairline(color: Theme.hairline) }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(source.tool.label)
                            .font(Typography.bodyMedium)
                            .foregroundStyle(Theme.foreground)
                        ForEach(source.lines, id: \.title) { line in
                            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                                Text(line.title)
                                    .font(Typography.small)
                                    .foregroundStyle(Theme.mutedForeground)
                                    .frame(width: 96, alignment: .leading)
                                Text(line.detail)
                                    .font(Typography.small)
                                    .foregroundStyle(line.active ? Theme.foreground : Theme.mutedForeground)
                            }
                        }
                    }
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.vertical, Theme.Space.md)
                }
            }
        }
    }

    private func servers(_ summary: ImportedSetupSummary) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Tools")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                ForEach(Array(summary.servers.enumerated()), id: \.element.id) { index, server in
                    if index > 0 { Hairline(color: Theme.hairline) }
                    SettingsRow(title: server.displayName, detail: ImportedSetupText.serverDetail(server)) {
                        serverControl(server)
                    }
                    .help(server.summary)
                }
            }
        }
    }

    @ViewBuilder
    private func serverControl(_ server: ImportedServer) -> some View {
        let imports = model.imports
        switch server.status {
        case .on, .off:
            Toggle("", isOn: Binding(get: { server.status == .on }, set: { value in Task { await imports.set(server, enabled: value) } }))
                .toggleStyle(.switch)
                .controlSize(.small)
                .labelsHidden()
                .disabled(imports.changing.contains(server.id))
                .accessibilityLabel("Use \(server.displayName)")
        case .blocked:
            HStack(spacing: 4) {
                Image(systemName: "lock")
                Text("Blocked")
            }
            .font(Typography.small)
            .foregroundStyle(Theme.mutedForeground)
        case .unavailable:
            Text("Can't run here")
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
        }
    }

    private func instructions(_ summary: ImportedSetupSummary) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Instructions")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                ForEach(Array(summary.instructions.enumerated()), id: \.offset) { index, item in
                    if index > 0 { Hairline(color: Theme.hairline) }
                    SettingsRow(title: ImportedSetupText.file(item.path, in: summary.directory),
                                detail: ImportedSetupText.instructionDetail(item)) {
                        Text(ImportedSetupText.instructionState(item))
                            .font(Typography.small)
                            .foregroundStyle(item.status == .active ? Theme.foreground : Theme.mutedForeground)
                    }
                }
            }
        }
    }

    private func limits(_ summary: ImportedSetupSummary) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("File limits")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                ForEach(Array(summary.permissions.enumerated()), id: \.offset) { index, rule in
                    if index > 0 { Hairline(color: Theme.hairline) }
                    SettingsRow(title: rule.rule, detail: rule.reason ?? "From \(rule.tool.label), \(ImportedSetupText.file(rule.path, in: summary.directory))") {
                        Text(rule.status == .active ? "Applied" : "Not imported")
                            .font(Typography.small)
                            .foregroundStyle(rule.status == .active ? Theme.foreground : Theme.mutedForeground)
                    }
                }
            }
        }
    }
}

/// Plain wording for imported items, kept apart from the views so the strings stay in one place.
enum ImportedSetupText {
    /// What turning a tool on does, in one line (P9).
    static func risk(_ server: ImportedServer) -> String {
        let source = ImportedSetupSummary.list(server.tools.map(\.label))
        switch server.transport {
        case .local: return "From \(source). Runs a program on this Mac with your access."
        case .remote: return "From \(source). Connects to \(host(server.summary))."
        }
    }

    static func serverDetail(_ server: ImportedServer) -> String {
        switch server.status {
        case .on: return "On for this folder. \(risk(server))"
        case .off: return server.reason ?? risk(server)
        case .blocked, .unavailable: return server.reason ?? risk(server)
        }
    }

    static func host(_ address: String) -> String {
        URL(string: address)?.host ?? address
    }

    static func file(_ path: String, in directory: String) -> String {
        if path.hasPrefix(directory + "/") { return String(path.dropFirst(directory.count + 1)) }
        return (path as NSString).abbreviatingWithTildeInPath
    }

    static func instructionDetail(_ item: ImportedInstruction) -> String {
        if let reason = item.reason { return reason }
        var parts = [item.tool.label]
        if let description = item.description { parts.append(description) }
        if let globs = item.globs, !globs.isEmpty { parts.append("For \(globs.joined(separator: ", "))") }
        if let importedBy = item.importedBy { parts.append("Imported by \((importedBy as NSString).lastPathComponent)") }
        return parts.joined(separator: ". ")
    }

    static func instructionState(_ item: ImportedInstruction) -> String {
        switch (item.status, item.kind) {
        case (.active, .glob): return "With matching files"
        case (.active, _): return "In use"
        case (.listed, _): return "When needed"
        case (.duplicate, _): return "Already loaded"
        case (.skipped, _): return "Not used"
        }
    }
}
