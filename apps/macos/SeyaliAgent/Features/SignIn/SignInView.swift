import AppKit
import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var model
    @State private var pasting = false
    @State private var code = ""

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 20) {
            Image(nsImage: NSApplication.shared.applicationIconImage)
                .resizable()
                .frame(width: 96, height: 96)
            Text("Seyali Agent")
                .font(.largeTitle.weight(.semibold))
            Text("Sign in with your company account to work with the agent on your files.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            VStack(alignment: .leading, spacing: 6) {
                Text("Console address")
                    .font(.headline)
                TextField("https://seyali-admin.internal.paraframes.org", text: $model.consoleAddress)
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.consoleIsManaged || model.signingIn)
                    .onSubmit { Task { await model.signIn() } }
                if model.consoleIsManaged {
                    Text("Your organization set this address.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(width: 420)

            Button {
                Task { await model.signIn() }
            } label: {
                HStack(spacing: 8) {
                    if model.signingIn { ProgressView().controlSize(.small) }
                    Text(model.signingIn ? "Signing In…" : "Sign In")
                }
                .frame(width: 200)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .keyboardShortcut(.defaultAction)
            .disabled(model.signingIn)

            if let error = model.signInError {
                Label(error, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.red)
                    .frame(width: 420, alignment: .leading)
                    .textSelection(.enabled)
            }

            DisclosureGroup("Have a sign-in code?", isExpanded: $pasting) {
                HStack {
                    TextField("sgr_…", text: $code)
                        .textFieldStyle(.roundedBorder)
                        .font(.body.monospaced())
                    Button("Use Code") {
                        Task { await model.signIn(pastedCode: code) }
                    }
                    .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty || model.signingIn)
                }
                .padding(.top, 6)
            }
            .frame(width: 420)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
