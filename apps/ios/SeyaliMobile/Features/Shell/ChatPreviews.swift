import SeyaliCore
import SwiftUI

// Previews of the chat's main states, drawn from fixed data so Xcode's canvas shows them without a console or a
// computer: a new session, a reply streaming, an approval, an error, a long table reply, the drawer, and dark mode.

#Preview("New session") {
    PreviewScreens.newSession()
}

#Preview("Streaming") {
    PreviewScreens.session(PreviewData.streamingKey, page: PreviewData.streamingPage)
}

#Preview("Approval") {
    PreviewScreens.session(PreviewData.approvalKey, page: PreviewData.approvalPage)
}

#Preview("Error") {
    PreviewScreens.session(PreviewData.errorKey, page: PreviewData.errorPage)
}

#Preview("Long table reply") {
    PreviewScreens.session(PreviewData.tableKey, page: PreviewData.tablePage)
}

#Preview("Sessions drawer") {
    PreviewScreens.drawer()
}

#Preview("Dark mode") {
    PreviewScreens.session(PreviewData.tableKey, page: PreviewData.tablePage)
        .preferredColorScheme(.dark)
}

/// The screens the previews draw, each with an app model holding the fixed computers and sessions.
@MainActor
enum PreviewScreens {
    static func newSession() -> some View {
        ChatShell()
            .environment(app(screen: .newSession))
    }

    static func session(_ key: String, page: ControllerReadResult) -> some View {
        let session = SessionModel()
        session.showPreview(page, catchUp: key == PreviewData.tableKey ? PreviewData.catchUp : nil)
        return NavigationStack {
            SessionView(key: key, preview: session)
        }
        .environment(app(screen: .session(key)))
    }

    static func drawer() -> some View {
        SessionsDrawer()
            .environment(app(screen: .session(PreviewData.approvalKey)))
    }

    static func app(screen: AppModel.Screen) -> AppModel {
        let model = AppModel()
        model.showPreview(PreviewData.list, name: "Pat Example", cyber: true, screen: screen)
        return model
    }
}

/// Fixed computers, sessions and transcripts in the console's wire format.
enum PreviewData {
    static let streamingKey = "srf_preview_streaming"
    static let approvalKey = "srf_preview_approval"
    static let errorKey = "srf_preview_error"
    static let tableKey = "srf_preview_table"

    static let list: ControllerSessionList = decode("""
    {"computers":[
      {"computerId":"mac-preview","label":"Studio Mac","platform":"darwin","online":true,"effectiveAccess":"all","canAnswer":true,
       "supportsAccess":true,"workspaces":[{"workspaceId":"ws_web","name":"web-app","active":true},{"workspaceId":"ws_docs","name":"docs","active":false}]},
      {"computerId":"win-preview","label":"Office PC","platform":"win32","online":false,"effectiveAccess":"created","workspaces":[]},
      {"computerId":"seyali-cloud-preview","label":"Cloud","platform":null,"kind":"cloud","online":true,"effectiveAccess":"all","canAnswer":true,"workspaces":[]}
    ],
    "sessions":[
      {"key":"\(streamingKey)","sessionRef":"\(streamingKey)","computerId":"mac-preview","computerLabel":"Studio Mac","workspaceId":"ws_web",
       "workspaceName":"web-app","title":"Fix the failing login test","reach":"reachable","state":"running","latestStep":"Editing auth.ts",
       "updatedAt":"2026-12-26T09:40:00.000Z"},
      {"key":"\(approvalKey)","sessionRef":"\(approvalKey)","computerId":"mac-preview","computerLabel":"Studio Mac","workspaceId":"ws_web",
       "workspaceName":"web-app","title":"Run the tests and fix failures","reach":"reachable","state":"waiting","waitingFor":"permission",
       "pending":{"kind":"permission","requestId":"per_preview","title":"Run a command"},
       "pendingDetail":{"kind":"permission","requestId":"per_preview","title":"Run a command","detail":"Runs the auth tests in web-app.",
                        "command":"pnpm test --filter auth"},
       "updatedAt":"2026-12-26T09:35:00.000Z"},
      {"key":"\(errorKey)","sessionRef":"\(errorKey)","computerId":"mac-preview","computerLabel":"Studio Mac","workspaceId":"ws_docs",
       "workspaceName":"docs","title":"Explain this project","reach":"reachable","state":"error",
       "error":{"code":"execution_failed","message":"The model's provider didn't answer, so the agent stopped."},
       "updatedAt":"2026-12-26T09:20:00.000Z"},
      {"key":"\(tableKey)","sessionRef":"\(tableKey)","computerId":"seyali-cloud-preview","computerLabel":"Cloud","workspaceId":"ws_web",
       "workspaceName":"web-app","title":"Compare the bundle sizes of every package before and after the upgrade","reach":"reachable",
       "state":"idle","updatedAt":"2026-12-26T08:10:00.000Z"}
    ]}
    """)

    static let streamingPage: ControllerReadResult = decode("""
    {"status":"running","messages":[
      {"id":"u1","role":"user","createdAt":1798277000000,"text":"The login test fails on CI. Fix it."},
      {"id":"a1","role":"assistant","createdAt":1798277001000,"text":"","parts":[
        {"type":"tool","id":"c1","name":"bash","status":"completed","input":"pnpm test --filter auth"},
        {"type":"tool","id":"c2","name":"read","status":"completed","input":"{\\"filePath\\":\\"src/auth.ts\\"}"},
        {"type":"tool","id":"c3","name":"edit","status":"running","input":"{\\"filePath\\":\\"src/auth.ts\\"}"}
      ]}
    ]}
    """)

    static let approvalPage: ControllerReadResult = decode("""
    {"status":"waiting","waitingFor":"permission","messages":[
      {"id":"u1","role":"user","createdAt":1798276000000,"text":"Run the tests and fix failures"},
      {"id":"a1","role":"assistant","createdAt":1798276001000,"text":"","parts":[
        {"type":"tool","id":"c1","name":"read","status":"completed","input":"{\\"filePath\\":\\"package.json\\"}"},
        {"type":"text","text":"The tests run with pnpm. I need your approval to run them."}
      ]}
    ]}
    """)

    static let errorPage: ControllerReadResult = decode("""
    {"status":"error","lastError":{"code":"execution_failed","message":"The model's provider didn't answer, so the agent stopped."},
     "messages":[
      {"id":"u1","role":"user","createdAt":1798275000000,"text":"Explain this project"},
      {"id":"a1","role":"assistant","createdAt":1798275001000,"completedAt":1798275009000,"text":"","parts":[
        {"type":"tool","id":"c1","name":"list","status":"completed","input":"{\\"path\\":\\"/repo\\"}"}
      ]}
    ]}
    """)

    static let tablePage: ControllerReadResult = decode("""
    {"status":"idle","messages":[
      {"id":"u1","role":"user","createdAt":1798270000000,"text":"Compare the bundle sizes of every package before and after the upgrade"},
      {"id":"a1","role":"assistant","createdAt":1798270001000,"completedAt":1798270466000,"text":"","parts":[
        {"type":"tool","id":"c1","name":"bash","status":"completed","input":"pnpm build"},
        {"type":"tool","id":"c2","name":"bash","status":"completed","input":"node scripts/sizes.mjs --json"},
        {"type":"text","text":"## Bundle sizes\\n\\nThe upgrade made **four of six** packages smaller.\\n\\n| Package | Before | After | Change | Notes |\\n| :--- | ---: | ---: | ---: | :--- |\\n| app | 412 kB | 377 kB | -8.5% | Tree shaking now drops the unused icons |\\n| editor | 1.2 MB | 1.1 MB | -6.1% | |\\n| charts | 233 kB | 241 kB | +3.4% | New date adapter |\\n| auth | 48 kB | 45 kB | -6.3% | |\\n| docs | 96 kB | 96 kB | 0% | |\\n| `shared-ui` | 310 kB | 288 kB | -7.1% | |\\n\\nTo check one package again:\\n\\n```bash\\npnpm --filter charts build && node scripts/sizes.mjs --package charts --compare main\\n```"}
      ]}
    ]}
    """)

    static let catchUp = AgentJournalCatchUp.build(entries: [
        AgentJournalEntry(id: "j1", time: "2026-12-26T08:05:00.000Z", type: .decision, title: "Measured gzip sizes, not raw sizes",
                          body: "Gzip is what users download."),
        AgentJournalEntry(id: "j2", time: "2026-12-26T08:06:00.000Z", type: .verification, title: "Build",
                          proof: AgentJournalProof(command: "pnpm build", exit: 0, excerpt: "")),
    ], since: .distantPast)

    static func decode<T: Decodable>(_ json: String) -> T {
        do {
            return try JSONDecoder().decode(T.self, from: Data(json.utf8))
        } catch {
            preconditionFailure("Preview data doesn't decode: \(error)")
        }
    }
}
