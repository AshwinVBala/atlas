import AppKit
import SwiftUI

/// Settings > Account, as in the Windows app: the console and its state, who is signed in, and the organization.
struct AccountView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var confirmSignOut = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xl) {
            PageHeader(title: "Account", description: "Your sign-in and your organization.")
            Hairline(color: Theme.hairline)
            consoleSection
            serverCard
            personRow
            organizationCard
        }
        .confirmationDialog("Sign out of Seyali Agent?", isPresented: $confirmSignOut) {
            Button("Sign Out", role: .destructive) { Task { await model.signOut() } }
        } message: {
            Text("The agent stops and this Mac's key is revoked in the console. Your sessions stay on this Mac.")
        }
    }

    private var host: String {
        guard let console = model.console?.console else { return AppSettings.consoleAddress }
        return console.host ?? console.absoluteString
    }

    private var consoleSection: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            HStack(spacing: Theme.Space.md) {
                Text("Seyali Admin Console")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(Theme.foreground)
                StatusDot(color: Theme.success, label: "Connected")
            }
            Text("Signed in to \(host).")
                .font(Typography.body)
                .foregroundStyle(Theme.mutedForeground)
            if let email = model.account?.user.email, !email.isEmpty {
                Text("Signed in as \(email).")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.horizontal, Theme.Space.md)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.muted))
                    .padding(.top, Theme.Space.sm)
            }
        }
    }

    private var serverCard: some View {
        SeyaliCard {
            SettingsRow(title: "Server") {
                Text(model.console?.console.absoluteString ?? AppSettings.consoleAddress)
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .textSelection(.enabled)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
    }

    private var personRow: some View {
        HStack(spacing: Theme.Space.md) {
            Avatar(name: model.account?.user.name ?? "", size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.account?.user.name ?? "")
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                Text(model.account?.user.email ?? "")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
            Spacer()
            if let console = model.console?.console {
                Button {
                    openURL(console)
                } label: {
                    Text("Open console")
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(SeyaliButtonStyle(kind: .secondary))
            }
            Button {
                confirmSignOut = true
            } label: {
                Image(systemName: "rectangle.portrait.and.arrow.right")
                Text("Sign out")
            }
            .buttonStyle(SeyaliButtonStyle(kind: .secondary))
        }
    }

    private var organizationCard: some View {
        SeyaliCard {
            HStack(spacing: Theme.Space.md) {
                Image(systemName: "building.2")
                    .font(.system(size: 15))
                    .foregroundStyle(Theme.successText)
                    .frame(width: 36, height: 36)
                    .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.success.opacity(0.12)))
                VStack(alignment: .leading, spacing: 2) {
                    Text(model.account?.organization.name ?? "Organization")
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                    Text("Connected")
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                }
                Spacer()
                Image(systemName: "checkmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.successText)
            }
            .padding(Theme.Space.lg)
        }
    }
}
