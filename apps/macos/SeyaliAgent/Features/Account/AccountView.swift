import AppKit
import SwiftUI

struct AccountView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmSignOut = false

    var body: some View {
        Form {
            Section("Signed in") {
                LabeledContent("Name", value: model.account?.user.name ?? "")
                LabeledContent("Email", value: model.account?.user.email ?? "")
                LabeledContent("Organization", value: model.account?.organization.name ?? "")
                LabeledContent("Console", value: model.console?.console.absoluteString ?? "")
            }
            Section("Agent") {
                LabeledContent("Status", value: engineStatus)
                LabeledContent("Folder", value: model.chat.folder.map { ($0 as NSString).abbreviatingWithTildeInPath } ?? "None")
                HStack {
                    Button("Restart Agent") { model.engine.restart() }
                    Button("Show Engine Log") {
                        NSWorkspace.shared.activateFileViewerSelecting([EngineController.logFile])
                    }
                }
            }
            Section {
                Button("Sign Out…", role: .destructive) { confirmSignOut = true }
            } footer: {
                Text("Signing out revokes this Mac's key in the console and removes it from the keychain.")
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .navigationTitle("Account")
        .confirmationDialog("Sign out of Seyali Agent?", isPresented: $confirmSignOut) {
            Button("Sign Out", role: .destructive) { Task { await model.signOut() } }
        } message: {
            Text("The agent stops. Your sessions stay on this Mac.")
        }
    }

    private var engineStatus: String {
        switch model.engine.state {
        case .running(let version): return "Running (seyali \(version))"
        case .starting: return "Starting"
        case .failed(let message): return message
        case .stopped: return "Stopped"
        }
    }
}

struct SettingsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Form {
            LabeledContent("Console", value: model.console?.console.absoluteString ?? AppSettings.consoleAddress)
            if model.consoleIsManaged {
                Text("Your organization manages this address.").font(.caption).foregroundStyle(.secondary)
            }
            LabeledContent("Engine data", value: (AppSettings.engineSupportDirectory.path as NSString).abbreviatingWithTildeInPath)
            LabeledContent("Logs", value: (AppSettings.logDirectory.path as NSString).abbreviatingWithTildeInPath)
            HStack {
                Button("Show Logs") { NSWorkspace.shared.open(AppSettings.logDirectory) }
                Button("Restart Agent") { model.engine.restart() }
                    .disabled(model.phase != .ready)
            }
        }
        .formStyle(.grouped)
        .frame(width: 480)
        .padding()
    }
}
