import SeyaliCore
import SwiftUI

/// The person's Automations from the console: each one's state, schedule and latest run. They are created and edited
/// in the Mac app.
struct AutomationsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var items: [AutomationDetail] = []
    @State private var loaded = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error = error {
                    ErrorRow(message: error, retry: { Task { await load() } })
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                }
                if !loaded && error == nil {
                    ForEach(0..<3, id: \.self) { _ in
                        AutomationSkeletonRow()
                    }
                } else if loaded && items.isEmpty {
                    EmptyState(icon: "clock.badge.checkmark", title: "No Automations yet",
                               message: "Create one in Seyali Agent on your Mac.")
                        .listRowBackground(Color.clear)
                }
                ForEach(items.filter { $0.automation.state != "archived" }) { item in
                    AutomationRow(item: item)
                }
            }
            .listStyle(.insetGrouped)
            .refreshable { await load() }
            .navigationTitle("Automations")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        guard let client = model.consoleClient else { return }
        do {
            items = try await client.automations()
            error = nil
        } catch {
            self.error = model.handle(error)
        }
        loaded = true
    }
}

struct AutomationRow: View {
    let item: AutomationDetail

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                Text(verbatim: item.automation.name)
                    .font(Typography.bodySemibold)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(2)
                Spacer(minLength: Theme.Space.sm)
                StatusDot(color: AutomationRow.color(item.automation.state), label: AutomationRow.label(item.automation.state))
            }
            Text(verbatim: item.revision.schedule.summary)
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            if let reason = item.automation.needsAttentionReason {
                Text(verbatim: reason.message)
                    .font(Typography.small)
                    .foregroundStyle(Theme.destructiveText)
            } else if let run = item.latestRun {
                HStack(spacing: 4) {
                    Text("Last run")
                    Text(AutomationRow.label(run.status))
                    if let finished = run.finishedAt ?? run.startedAt {
                        AgoText(date: Date(timeIntervalSince1970: Double(finished) / 1000))
                    }
                }
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    static func label(_ state: String) -> String {
        switch state {
        case "active": return "On"
        case "inactive": return "Off"
        case "needs_attention": return "Needs attention"
        case "archived": return "Archived"
        case "succeeded": return "succeeded"
        case "failed": return "failed"
        case "running", "claimed": return "running"
        case "queued": return "queued"
        case "cancelled": return "cancelled"
        case "skipped": return "skipped"
        default: return state
        }
    }

    static func color(_ state: String) -> Color {
        switch state {
        case "active": return Theme.success
        case "needs_attention": return Theme.destructive
        default: return Theme.mutedForeground
        }
    }
}

struct AutomationSkeletonRow: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Theme.muted).frame(width: 160, height: 14)
            RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Theme.muted).frame(width: 110, height: 11)
        }
        .padding(.vertical, 6)
        .accessibilityHidden(true)
    }
}
