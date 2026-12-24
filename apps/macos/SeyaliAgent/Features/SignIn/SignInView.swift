import AppKit
import SeyaliCore
import SwiftUI

/// The activation screen: the brand, "Link this app to your organization", Sign in, the server it signs in to with
/// "Sign in to a different server", and "Have a sign-in code?" for when the browser cannot hand the code back.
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
            Text("Sign in with your work email, Google or Apple. Sign-in finishes in your browser and returns here.")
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

/// Sign in, with the server it signs in to and the way to pick another. A pinned server shows with a lock (P4).
struct SignInAddressForm: View {
    @Environment(AppModel.self) private var model
    @State private var choosing = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Button {
                Task { await model.signIn() }
            } label: {
                if model.signingIn {
                    ProgressView().controlSize(.small)
                }
                Text(model.signingIn ? "Signing in" : "Sign in")
            }
            .buttonStyle(SeyaliButtonStyle(kind: .primary, height: 36))
            .frame(minWidth: 160)
            .disabled(model.signingIn)
            .keyboardShortcut(.defaultAction)
            HStack(spacing: 6) {
                if model.consoleIsManaged {
                    Image(systemName: "lock")
                    Text("Server \(model.consoleHost), set on this Mac")
                } else {
                    Text("Server \(model.consoleHost)")
                    LinkButton(title: "Sign in to a different server") { choosing = true }
                        .disabled(model.signingIn)
                }
            }
            .font(Typography.small)
            .foregroundStyle(Theme.mutedForeground)
        }
        .sheet(isPresented: $choosing) {
            ServerChoiceSheet { choosing = false }
        }
    }
}

/// "Sign in to a different server": the customers' console, ParaFrames' own when this Mac has been there, or another
/// address, which must use HTTPS and answer like a console before it is kept.
struct ServerChoiceSheet: View {
    @Environment(AppModel.self) private var model
    let done: () -> Void
    @State private var choice: ConsoleChoice = .publicConsole
    @State private var address = ""
    @State private var checking = false
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            Text("Sign in to a different server")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            Picker("Server", selection: $choice) {
                ForEach(model.consoleChoices, id: \.self) { option in
                    Text(option.detail.map { "\(option.title) (\($0))" } ?? option.title).tag(option)
                }
            }
            .pickerStyle(.radioGroup)
            .labelsHidden()
            if choice == .custom {
                TextField("https://console.example.org", text: $address)
                    .fieldChrome()
                    .onSubmit(use)
            }
            if let problem = problem {
                ErrorLine(text: problem)
            }
            HStack(spacing: Theme.Space.sm) {
                Spacer()
                Button("Cancel", action: done)
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
                    .keyboardShortcut(.cancelAction)
                Button(checking ? "Checking" : "Use this server", action: use)
                    .buttonStyle(SeyaliButtonStyle(kind: .primary))
                    .keyboardShortcut(.defaultAction)
                    .disabled(checking || (choice == .custom && address.trimmingCharacters(in: .whitespaces).isEmpty))
            }
        }
        .padding(20)
        .frame(width: 400)
        .background(Theme.surface)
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
