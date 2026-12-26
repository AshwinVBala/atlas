import SwiftUI

/// Sign-in until there is a key, then the chat: a thread under the navigation bar and the sessions drawer.
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            switch model.phase {
            case .loading:
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.canvas)
            case .signedOut:
                SignInView()
            case .signedIn:
                ChatShell()
            }
        }
        .tint(Theme.foreground)
    }
}
