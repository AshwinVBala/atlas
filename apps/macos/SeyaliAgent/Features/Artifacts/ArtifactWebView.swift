import AppKit
import SwiftUI
import WebKit
import SeyaliCore

/// Shows an artifact page with JavaScript on and the network off. The page runs in a sandboxed frame; its MCP Apps
/// messages reach `ArtifactHost` through a script message handler with replies.
struct ArtifactWebView: NSViewRepresentable {
    static let handlerName = ArtifactsModel.handlerName

    let html: String
    let host: ArtifactHost

    func makeCoordinator() -> ArtifactBridge {
        ArtifactBridge(host: host)
    }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: ArtifactWebView.handlerName)
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        context.coordinator.webView = webView
        let html = self.html
        ArtifactBridge.blockNetwork(configuration.userContentController) {
            webView.loadHTMLString(html, baseURL: nil)
        }
        return webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    static func dismantleNSView(_ nsView: WKWebView, coordinator: ArtifactBridge) {
        nsView.configuration.userContentController.removeScriptMessageHandler(forName: handlerName, contentWorld: .page)
        nsView.stopLoading()
    }
}

@MainActor
final class ArtifactBridge: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKUIDelegate {
    let host: ArtifactHost
    weak var webView: WKWebView?

    init(host: ArtifactHost) {
        self.host = host
    }

    /// Blocks every web request the page or its frame could make, then calls `ready`. The page also carries its own
    /// content security policy that refuses network access.
    static func blockNetwork(_ controller: WKUserContentController, ready: @escaping () -> Void) {
        let rules = """
        [{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^file:"},"action":{"type":"block"}}]
        """
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "seyali-artifact-offline", encodedContentRuleList: rules) { list, _ in
            Task { @MainActor in
                if let list = list { controller.add(list) }
                ready()
            }
        }
    }

    private var hostContext: JSONValue {
        let dark = NSApplication.shared.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let width = Double(webView?.bounds.width ?? 800)
        let height = Double(webView?.bounds.height ?? 600)
        return [
            "theme": .string(dark ? "dark" : "light"),
            "displayMode": "inline",
            "availableDisplayModes": ["inline"],
            "platform": "desktop",
            "locale": .string(Locale.current.identifier.replacingOccurrences(of: "_", with: "-")),
            "timeZone": .string(TimeZone.current.identifier),
            "containerDimensions": ["width": .number(width), "maxHeight": .number(height)],
        ]
    }

    // MARK: Messages from the page

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let text = message.body as? String, let value = try? JSONValue.parse(text), let method = value["method"]?.stringValue else {
            replyHandler(nil, ArtifactHostError(code: -32600, message: "Invalid request").json)
            return
        }
        let isNotification = value["id"] == nil || value["id"]?.isNull == true
        if isNotification {
            if method == "ui/notifications/initialized" {
                replyHandler(JSONValue.array(host.messagesAfterInitialized()).jsonString(), nil)
            } else {
                replyHandler(nil, nil)
            }
            return
        }
        let host = self.host
        let context = hostContext
        let params = value["params"]
        Task { @MainActor in
            do {
                let result = try await host.answer(method: method, params: params, hostContext: context) { name in
                    await ArtifactBridge.confirm(toolName: name)
                }
                replyHandler(result.jsonString(), nil)
            } catch let failure as ArtifactHostError {
                replyHandler(nil, failure.json)
            } catch {
                replyHandler(nil, ArtifactHostError(code: -32000, message: error.localizedDescription).json)
            }
        }
    }

    static func confirm(toolName: String) -> Bool {
        let alert = NSAlert()
        alert.messageText = "Allow this artifact to run \(toolName)?"
        alert.informativeText = "It can change data."
        alert.alertStyle = .warning
        alert.addButton(withTitle: "Allow")
        alert.addButton(withTitle: "Don't Allow")
        return alert.runModal() == .alertFirstButtonReturn
    }

    // MARK: Navigation: only the page itself and its frame may load

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let scheme = navigationAction.request.url?.scheme?.lowercased() ?? "about"
        if scheme == "about" || scheme == "data" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil
    }
}
