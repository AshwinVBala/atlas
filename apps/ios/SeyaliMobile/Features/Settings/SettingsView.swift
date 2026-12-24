import SeyaliCore
import SwiftUI
import UIKit

/// Account, console, notifications on this iPhone, and sign-out.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var confirmingSignOut = false
    @State private var signingOut = false

    var body: some View {
        NavigationStack {
            Form {
                accountSection
                consoleSection
                NotificationsSection(push: model.push)
                aboutSection
                signOutSection
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .confirmationDialog("Sign out of Seyali on this iPhone?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) {
                    signingOut = true
                    Task {
                        await model.signOut()
                        signingOut = false
                    }
                }
            } message: {
                Text("This iPhone's key is revoked and it stops getting notifications. Sessions keep running on your computers.")
            }
        }
    }

    @ViewBuilder
    private var accountSection: some View {
        if let account = model.account {
            Section("Account") {
                HStack(spacing: Theme.Space.md) {
                    Avatar(name: account.user.name.isEmpty ? account.user.email : account.user.name)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: account.user.name.isEmpty ? account.user.email : account.user.name)
                            .font(Typography.bodySemibold)
                            .foregroundStyle(Theme.foreground)
                        Text(verbatim: account.user.email)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                        Text(verbatim: account.organization.name)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }

    private var consoleSection: some View {
        Section {
            LabeledContent("Address") {
                Text(verbatim: model.consoleHost)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            if model.consoleIsManaged {
                NoteLine(icon: "lock", text: "Set by your organization")
            }
        } header: {
            Text("Console")
        } footer: {
            if model.usesTailscale {
                Text("The phone reaches the console through the company Tailscale network. Keep Tailscale connected to see your sessions.")
            }
        }
    }

    private var aboutSection: some View {
        Section("About") {
            LabeledContent("Version", value: SettingsView.version)
        }
    }

    private var signOutSection: some View {
        Section {
            Button(role: .destructive) {
                confirmingSignOut = true
            } label: {
                HStack {
                    Text("Sign out")
                    if signingOut {
                        Spacer()
                        ProgressView()
                    }
                }
            }
            .disabled(signingOut)
        }
    }

    static var version: String {
        let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        return "\(short) (\(build))"
    }
}

/// The per-device notifications switch, and what to do when iOS has them turned off.
struct NotificationsSection: View {
    let push: PushController
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section {
            Toggle("Notifications on this iPhone", isOn: enabled)
                .disabled(push.updating)
            if push.authorization == .denied {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Notifications for Seyali are off in iOS Settings.")
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                    Button("Open iOS Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                    .font(Typography.smallMedium)
                }
            }
            if let error = push.lastError {
                ErrorLine(text: error)
            }
        } header: {
            Text("Notifications")
        } footer: {
            Text("You're told when a session needs approval, asks a question, finishes or fails. Notifications never contain what the session says; the app loads it from the console when you open one.")
        }
    }

    private var enabled: Binding<Bool> {
        Binding(get: { push.enabled }, set: { on in
            Task { await push.setEnabled(on) }
        })
    }
}
