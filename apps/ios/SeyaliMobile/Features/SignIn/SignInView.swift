import AuthenticationServices
import SeyaliCore
import SwiftUI

/// The Mac app's activation screen on iPhone: the brand, "Link this app to your organization", Sign in, the server it
/// signs in to with "Sign in to a different server", and "Have a sign-in code?" for when the browser cannot hand the
/// code back.
struct SignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var pasting = false
    @State private var code = ""
    @State private var choosing = false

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
                Text("Follow and steer the agent sessions on your computers. Sign in with the work email you use on them.")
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
                if model.usesTailscale {
                    NoteLine(icon: "network", text: "This iPhone must be on the company Tailscale network to reach the console.")
                        .padding(.top, Theme.Space.lg)
                }
                codeSection
                    .padding(.top, Theme.Space.xl)
            }
            .padding(.horizontal, Theme.Space.xl)
            .padding(.vertical, Theme.Space.xxl)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.surface)
        .sheet(isPresented: $choosing) {
            ServerChoiceSheet { choosing = false }
        }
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
        VStack(alignment: .leading, spacing: 8) {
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
            if model.consoleIsManaged {
                NoteLine(icon: "lock", text: "Server \(model.consoleHost), set by your organization")
            } else {
                Text("Server \(model.consoleHost)")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                Button("Sign in to a different server") { choosing = true }
                    .font(Typography.bodyMedium)
                    .foregroundStyle(Theme.mutedForeground)
                    .disabled(model.signingIn)
            }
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

/// "Sign in to a different server": the customers' console, ParaFrames' own when this iPhone has been there, or
/// another address, which must use HTTPS and answer like a console before it is kept.
struct ServerChoiceSheet: View {
    @Environment(AppModel.self) private var model
    let done: () -> Void
    @State private var choice: ConsoleChoice = .publicConsole
    @State private var address = ""
    @State private var checking = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Server", selection: $choice) {
                        ForEach(model.consoleChoices, id: \.self) { option in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.title)
                                if let detail = option.detail {
                                    Text(verbatim: detail)
                                        .font(Typography.small)
                                        .foregroundStyle(Theme.mutedForeground)
                                }
                            }
                            .tag(option)
                        }
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                }
                if choice == .custom {
                    Section {
                        TextField("https://console.example.org", text: $address)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .submitLabel(.go)
                            .onSubmit(use)
                    }
                }
                if let problem = problem {
                    Section {
                        ErrorLine(text: problem)
                    }
                }
            }
            .navigationTitle("Sign in to a different server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: done)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(checking ? "Checking" : "Use this server", action: use)
                        .disabled(checking || (choice == .custom && address.trimmingCharacters(in: .whitespaces).isEmpty))
                }
            }
        }
        .onAppear {
            choice = model.currentConsoleChoice
            if choice == .custom { address = model.consoleHost }
        }
    }

    private func use() {
        problem = nil
        checking = true
        Task {
            do {
                try await model.choose(choice, customAddress: address)
                done()
            } catch {
                problem = error.localizedDescription
            }
            checking = false
        }
    }
}
