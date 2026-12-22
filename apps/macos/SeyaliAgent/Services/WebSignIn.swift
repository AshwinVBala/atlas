import AppKit
import AuthenticationServices
import SeyaliCore

/// Opens the console's sign-in page in an `ASWebAuthenticationSession`, which shares the browser's sign-in
/// state (`prefersEphemeralWebBrowserSession = false`) and returns the `seyali-agent://den-auth` callback.
@MainActor
final class WebSignIn {
    private var session: ASWebAuthenticationSession?
    private var anchor: SignInAnchor?

    func callback(for url: URL) async throws -> URL {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<URL, Error>) in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: DesktopSignIn.callbackScheme) { callbackURL, error in
                if let callbackURL = callbackURL {
                    continuation.resume(returning: callbackURL)
                } else {
                    continuation.resume(throwing: error ?? SeyaliError.invalidSignInLink("Sign-in did not finish."))
                }
            }
            let anchor = SignInAnchor(window: NSApplication.shared.keyWindow ?? NSApplication.shared.windows.first ?? NSWindow())
            self.anchor = anchor
            session.presentationContextProvider = anchor
            session.prefersEphemeralWebBrowserSession = false
            self.session = session
            if !session.start() {
                self.session = nil
                continuation.resume(throwing: SeyaliError.invalidSignInLink("The sign-in window could not open."))
            }
        }
    }

    func cancel() {
        session?.cancel()
        session = nil
    }

    /// True when the person closed the sign-in window themselves.
    static func wasCancelled(_ error: Error) -> Bool {
        if let authError = error as? ASWebAuthenticationSessionError {
            return authError.code == .canceledLogin
        }
        return false
    }
}

/// The window the sign-in sheet attaches to.
final class SignInAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    private let window: NSWindow

    init(window: NSWindow) {
        self.window = window
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window
    }
}
