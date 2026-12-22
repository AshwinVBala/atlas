import AuthenticationServices
import SeyaliCore
import SwiftUI

/// The Mac app's activation screen on iPhone: the brand, "Link this app to your organization", the console address
/// with Sign in, and "Have a sign-in code?" for when the browser cannot hand the code back.
struct SignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var pasting = false
    @State private var code = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                brand
                Text("Link this app to your organization")
                    .font(.system(.largeTitle, weight: .semibold))
                    .tracking(-0.6)
                    .foregroundStyle(Theme.foreground)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 40)
                Text("Follow and steer the agent sessions on your computers. Sign-in finishes in the browser and returns here.")
                    .font(Typography.reading)
                    .foregroundStyle(Theme.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
                addressForm
                    .padding(.top, 28)
                if let error = model.signInError {
                    ErrorLine(text: error)
                        .padding(.top, Theme.Space.md)
                }
                NoteLine(icon: "network", text: "This iPhone must be on the company Tailscale network to reach the console.")
                    .padding(.top, Theme.Space.lg)
                codeSection
                    .padding(.top, Theme.Space.xl)
            }
            .padding(.horizontal, Theme.Space.xl)
            .padding(.vertical, Theme.Space.xxl)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.surface)
    }

    private var brand: some View {
        HStack(spacing: 10) {
            AppLogo(size: 30)
            Text("Seyali")
                .font(Typography.brand)
                .tracking(-0.4)
                .foregroundStyle(Theme.foreground)
        }
    }

    private var addressForm: some View {
        @Bindable var model = model
        return VStack(alignment: .leading, spacing: 8) {
            Text("Console address")
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.foreground)
            TextField("seyali-admin.example.org", text: $model.consoleAddress)
                .font(Typography.reading)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textContentType(.URL)
                .submitLabel(.go)
                .onSubmit { signIn() }
                .padding(.horizontal, 12)
                .frame(height: Theme.touchTarget)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).fill(Theme.surface))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).strokeBorder(Theme.input, lineWidth: 1))
                .disabled(model.consoleIsManaged || model.signingIn)
            if model.consoleIsManaged {
                NoteLine(icon: "lock", text: "Set by your organization")
            }
            Button {
                signIn()
            } label: {
                if model.signingIn {
                    ProgressView()
                        .tint(Theme.primaryForeground)
                }
                Text(model.signingIn ? "Signing in" : "Sign in")
            }
            .buttonStyle(SeyaliButtonStyle(kind: .primary, fullWidth: true))
            .disabled(model.signingIn)
            .padding(.top, Theme.Space.sm)
        }
    }

    @ViewBuilder
    private var codeSection: some View {
        if pasting {
            VStack(alignment: .leading, spacing: 8) {
                Text("Sign-in code")
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.foreground)
                TextField("sgr_…", text: $code)
                    .font(Typography.monoReading)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { useCode() }
                    .padding(.horizontal, 12)
                    .frame(height: Theme.touchTarget)
                    .overlay(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).strokeBorder(Theme.input, lineWidth: 1))
                Text("Paste the code the console's sign-in page shows.")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                Button("Use code") { useCode() }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, fullWidth: true))
                    .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty || model.signingIn)
            }
        } else {
            Button("Have a sign-in code?") { pasting = true }
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.mutedForeground)
        }
    }

    private func signIn() {
        guard !model.signingIn, let console = model.beginSignIn() else { return }
        let session = webAuthenticationSession
        Task {
            do {
                let callback = try await session.authenticate(using: ControllerSignIn.signInURL(console: console),
                                                              callbackURLScheme: ControllerSignIn.callbackScheme)
                await model.finishSignIn(console: console, callback: callback)
            } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
                model.signInFailed(nil)
            } catch {
                model.signInFailed(error)
            }
        }
    }

    private func useCode() {
        let value = code
        guard !value.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        Task { await model.signIn(pastedCode: value) }
    }
}
