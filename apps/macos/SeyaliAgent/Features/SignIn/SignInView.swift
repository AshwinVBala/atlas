import AppKit
import SwiftUI

/// The Windows app's activation screen: the brand, "Link this app to your organization", the console address with
/// Sign in, and "Have a sign-in code?" for when the browser cannot hand the code back.
struct SignInView: View {
    @Environment(AppModel.self) private var model
    @State private var pasting = false
    @State private var code = ""

    var body: some View {
        ZStack {
            WindowDragArea()
            card
                .padding(Theme.Space.xxl)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.surface)
        .ignoresSafeArea(.container, edges: .top)
    }

    private var card: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.window, style: .continuous)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                AppLogo(size: 26)
                Text("Seyali Agent")
                    .font(Typography.brand)
                    .tracking(-0.4)
                    .foregroundStyle(Theme.foreground)
            }
            Text("Link this app to your organization")
                .font(.system(size: 28, weight: .semibold))
                .tracking(-0.8)
                .foregroundStyle(Theme.foreground)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 36)
            Text("Enter your console address. Sign-in finishes in your browser and returns here.")
                .font(Typography.reading)
                .foregroundStyle(Theme.mutedForeground)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 10)
            SignInAddressForm()
                .padding(.top, 28)
            if let error = model.signInError {
                ErrorLine(text: error)
                    .padding(.top, Theme.Space.md)
            }
            codeSection
                .padding(.top, Theme.Space.xl)
        }
        .padding(.horizontal, 48)
        .padding(.vertical, 44)
        .frame(width: 600, alignment: .leading)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
    }

    @ViewBuilder
    private var codeSection: some View {
        if pasting {
            VStack(alignment: .leading, spacing: 6) {
                Text("Sign-in code")
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                HStack(spacing: Theme.Space.sm) {
                    TextField("sgr_…", text: $code)
                        .font(Typography.monoReading)
                        .fieldChrome(height: 36)
                        .onSubmit { useCode() }
                    Button("Use code") { useCode() }
                        .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 36))
                        .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty || model.signingIn)
                }
                Text("Paste the code the console's sign-in page shows.")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        } else {
            LinkButton(title: "Have a sign-in code?") {
                pasting = true
            }
        }
    }

    private func useCode() {
        let value = code
        guard !value.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        Task { await model.signIn(pastedCode: value) }
    }
}

/// "Console address" with the field and the Sign in button on one line.
struct SignInAddressForm: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        VStack(alignment: .leading, spacing: 6) {
            Text("Console address")
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.foreground)
            HStack(spacing: Theme.Space.sm) {
                TextField("seyali-admin.example.org", text: $model.consoleAddress)
                    .fieldChrome(height: 36)
                    .disabled(model.consoleIsManaged || model.signingIn)
                    .onSubmit { Task { await model.signIn() } }
                Button {
                    Task { await model.signIn() }
                } label: {
                    if model.signingIn {
                        ProgressView().controlSize(.small)
                    }
                    Text(model.signingIn ? "Signing in" : "Sign in")
                }
                .buttonStyle(SeyaliButtonStyle(kind: .primary, height: 36))
                .frame(minWidth: 120)
                .disabled(model.signingIn)
            }
            if model.consoleIsManaged {
                HStack(spacing: 4) {
                    Image(systemName: "lock")
                    Text("Set by your organization")
                }
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            }
        }
    }
}
