import SwiftUI

/// Sign-in until there is a key, then the home screen.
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
                HomeView()
            }
        }
        .tint(Theme.foreground)
    }
}
