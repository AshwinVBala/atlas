import SwiftUI
import SeyaliCore

/// Automations, as in the Windows app: a header with New Automation, then the list, one Automation, or the form to
/// create one, in a centered column.
struct AutomationsView: View {
    @Environment(AppModel.self) private var model
    @State private var creating = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Hairline(color: Theme.hairline)
            ScrollView {
                page
                    .frame(maxWidth: Theme.Layout.readingWidth + 80, alignment: .leading)
                    .padding(.horizontal, 40)
                    .padding(.vertical, Theme.Space.xxl)
                    .frame(maxWidth: .infinity)
            }
        }
        .background(Theme.surface)
        .task { await model.automations.refresh(console: model.console) }
        .task(id: model.automations.selectedID) { await model.automations.followUnfinishedRuns(console: model.console) }
        .onChange(of: model.automations.selectedID) { _, _ in
            automationChanged()
        }
        .onChange(of: model.automations.selectedRunID) { _, _ in
            runChanged()
        }
    }

    private var header: some View {
        TopBar(leadingInset: SidebarToggleSlot.inset(sidebarVisible: model.sidebarVisible)) {
            SidebarToggleSlot()
            TopBarTitle(title: "Automations")
        } trailing: {
            if !creating {
                Button {
                    creating = true
                } label: {
                    Image(systemName: "plus")
                    Text("New Automation")
                }
                .buttonStyle(SeyaliButtonStyle(kind: .primary, height: 30))
            }
        }
    }

    private func automationChanged() {
        let automations = model.automations
        automations.selectedRunID = nil
        Task { await automations.loadRuns(console: model.console) }
    }

    private func runChanged() {
        let automations = model.automations
        Task { await automations.loadReceipt(console: model.console) }
    }

    @ViewBuilder
    private var page: some View {
        let automations = model.automations
        if creating {
            AutomationEditor(options: model.modelOptions, cloudAvailable: model.desktopConfig?.cloudAutomationsEnabled ?? true) { draft in
                await automations.create(draft, console: model.console)
            } close: {
                creating = false
            }
        } else if automations.selected != nil {
            AutomationDetailView()
        } else {
            AutomationListPage {
                creating = true
            }
        }
    }
}

/// The search field and the Automations as rows in one card.
struct AutomationListPage: View {
    @Environment(AppModel.self) private var model
    let create: () -> Void
    @State private var query = ""

    var body: some View {
        let automations = model.automations
        let shown = filtered(automations.items)
        VStack(alignment: .leading, spacing: Theme.Space.lg) {
            HStack(spacing: Theme.Space.sm) {
                SearchField(prompt: "Search Automations", text: $query)
                    .frame(maxWidth: 360)
                Spacer()
                IconButton(systemName: "arrow.clockwise", help: "Refresh") {
                    Task { await automations.refresh(console: model.console) }
                }
            }
            if let error = automations.error {
                ErrorLine(text: error)
            }
            SeyaliCard {
                if automations.items.isEmpty && !automations.loading {
                    EmptyState(icon: "calendar.badge.clock", title: "No Automations yet",
                               message: "Run instructions on a schedule in your organization's cloud.",
                               actionTitle: "New Automation", action: create)
                        .padding(.vertical, Theme.Space.xl)
                } else if shown.isEmpty && !query.isEmpty {
                    Text("No Automations match \"\(query)\".")
                        .font(Typography.body)
                        .foregroundStyle(Theme.mutedForeground)
                        .padding(Theme.Space.lg)
                } else {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { index, item in
                        if index > 0 { Hairline(color: Theme.hairline) }
                        AutomationRow(item: item) {
                            automations.selectedID = item.id
                        }
                    }
                }
            }
        }
    }

    private func filtered(_ items: [AutomationDetail]) -> [AutomationDetail] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return items }
        return items.filter { item in
            item.automation.name.lowercased().contains(needle) || item.revision.instructions.lowercased().contains(needle)
        }
    }
}

struct AutomationRow: View {
    let item: AutomationDetail
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: Theme.Space.md) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.automation.name)
                        .font(Typography.bodyMedium)
                        .foregroundStyle(Theme.foreground)
                        .lineLimit(1)
                    Text(item.revision.schedule.summary)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .lineLimit(1)
                }
                Spacer()
                StateBadge(state: item.automation.state)
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Theme.faint)
            }
            .padding(.horizontal, Theme.Space.lg)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: false))
    }
}

/// The state of an Automation or a run. Neutral unless it needs attention or failed (V2, C5).
struct StateBadge: View {
    let state: String

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label)
                .font(Typography.smallMedium)
                .foregroundStyle(Theme.mutedForeground)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(Theme.muted))
    }

    private var label: String {
        switch state {
        case "active": return "On"
        case "inactive": return "Off"
        case "needs_attention": return "Needs attention"
        case "archived": return "Archived"
        case "succeeded": return "Succeeded"
        case "failed": return "Failed"
        case "running", "claimed": return "Running"
        case "queued": return "Queued"
        case "cancelled": return "Cancelled"
        case "skipped": return "Skipped"
        default: return state.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    private var color: Color {
        switch state {
        case "active", "succeeded": return Theme.success
        case "needs_attention", "failed": return Theme.destructive
        case "running", "claimed", "queued": return Theme.warningDot
        default: return Theme.faint
        }
    }
}

/// One Automation: its schedule, model and instructions, its actions and its runs.
struct AutomationDetailView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmArchive = false

    var body: some View {
        let automations = model.automations
        if let item = automations.selected {
            VStack(alignment: .leading, spacing: Theme.Space.xl) {
                header(item)
                if let reason = item.automation.needsAttentionReason {
                    ErrorLine(text: reason.message)
                }
                if let error = automations.error {
                    ErrorLine(text: error)
                }
                facts(item)
                instructions(item)
                actions(item)
                AutomationRuns()
            }
            .confirmationDialog("Archive this Automation?", isPresented: $confirmArchive) {
                Button("Archive", role: .destructive) { Task { await automations.archive(console: model.console) } }
            } message: {
                Text("It stops running and leaves the list. Past runs stay in the console.")
            }
        }
    }

    private func header(_ item: AutomationDetail) -> some View {
        HStack(alignment: .center, spacing: Theme.Space.md) {
            IconButton(systemName: "arrow.left", help: "All Automations") {
                model.automations.selectedID = nil
            }
            Text(item.automation.name)
                .font(Typography.title)
                .tracking(-0.3)
                .foregroundStyle(Theme.foreground)
                .lineLimit(1)
            StateBadge(state: item.automation.state)
            Spacer()
        }
    }

    private func facts(_ item: AutomationDetail) -> some View {
        SeyaliCard {
            SettingsRow(title: "Schedule") { factValue(item.revision.schedule.summary) }
            Hairline(color: Theme.hairline)
            SettingsRow(title: "Model") { factValue(item.revision.model.modelId) }
            Hairline(color: Theme.hairline)
            SettingsRow(title: "Runs in") {
                factValue(item.revision.executionTarget == "desktop" ? "A desktop computer, managed in the Windows app" : "Your organization's cloud")
            }
            if let next = item.automation.nextDueAt {
                Hairline(color: Theme.hairline)
                SettingsRow(title: "Next run") {
                    factValue(Date(timeIntervalSince1970: Double(next) / 1000).formatted(date: .abbreviated, time: .shortened))
                }
            }
        }
    }

    private func factValue(_ text: String) -> some View {
        Text(text)
            .font(Typography.body)
            .foregroundStyle(Theme.foreground)
            .lineLimit(1)
            .truncationMode(.middle)
    }

    private func instructions(_ item: AutomationDetail) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Instructions")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            Text(item.revision.instructions)
                .font(Typography.body)
                .foregroundStyle(Theme.foreground)
                .textSelection(.enabled)
                .padding(Theme.Space.md)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.muted))
        }
    }

    private func actions(_ item: AutomationDetail) -> some View {
        let automations = model.automations
        return HStack(spacing: Theme.Space.sm) {
            Button("Run now") { Task { await automations.runNow(console: model.console) } }
                .buttonStyle(SeyaliButtonStyle(kind: .primary))
            if item.automation.state == "inactive" {
                Button("Turn on") { Task { await automations.setActive(true, console: model.console) } }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
            } else {
                Button("Turn off") { Task { await automations.setActive(false, console: model.console) } }
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary))
            }
            Spacer()
            Button("Archive…") { confirmArchive = true }
                .buttonStyle(SeyaliButtonStyle(kind: .danger))
        }
        .disabled(automations.working)
    }
}

/// The runs of the open Automation, newest first, and the details of the selected run.
struct AutomationRuns: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let automations = model.automations
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Runs")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            if automations.runs.isEmpty {
                Text("No runs yet. Run now starts one.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            } else {
                SeyaliCard {
                    ForEach(Array(automations.runs.enumerated()), id: \.element.id) { index, run in
                        if index > 0 { Hairline(color: Theme.hairline) }
                        RunRow(run: run, selected: automations.selectedRunID == run.id) {
                            if automations.selectedRunID == run.id {
                                Task { await automations.loadReceipt(console: model.console) }
                            } else {
                                automations.selectedRunID = run.id
                            }
                        }
                    }
                }
            }
            if let receipt = automations.receipt, receipt.run.id == automations.selectedRunID {
                ReceiptView(receipt: receipt) {
                    Task { await automations.cancelRun(console: model.console) }
                }
                .padding(.top, Theme.Space.sm)
            }
        }
    }
}

struct RunRow: View {
    let run: AutomationRun
    let selected: Bool
    let select: () -> Void

    var body: some View {
        Button(action: select) {
            HStack(spacing: Theme.Space.md) {
                StateBadge(state: run.status)
                Text(Date(timeIntervalSince1970: Double(run.startedAt ?? run.createdAt) / 1000).formatted(date: .abbreviated, time: .shortened))
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                Text(run.trigger == "manual" ? "Started by hand" : "Scheduled")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
                Spacer()
                if let summary = run.error?.message ?? run.resultSummary {
                    Text(summary)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .lineLimit(1)
                        .frame(maxWidth: 240, alignment: .trailing)
                }
            }
            .padding(.horizontal, Theme.Space.lg)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: selected))
    }
}

struct ReceiptView: View {
    let receipt: AutomationRunReceipt
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            HStack {
                Text("Run details")
                    .font(Typography.sectionTitle)
                    .foregroundStyle(Theme.foreground)
                Spacer()
                if !receipt.run.isFinished {
                    Button("Cancel run", action: cancel)
                        .buttonStyle(SeyaliButtonStyle(kind: .danger, height: 28))
                }
            }
            if let error = receipt.run.error {
                ErrorLine(text: "\(error.message) (\(error.code))")
            }
            if let summary = receipt.run.resultSummary, !summary.isEmpty {
                MarkdownText(text: summary)
            }
            if hasText, let retention = receipt.retention, !retention.kept {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "eye.slash")
                    Text(unkeptNote(retention))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            }
            if let usage = receipt.run.usage, usage.inputTokens != nil || usage.outputTokens != nil {
                Text(ReceiptView.tokens(usage))
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
            ForEach(receipt.events) { event in
                if let text = event.text, !text.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(event.type.replacingOccurrences(of: "_", with: " ").capitalized)
                            .font(Typography.small)
                            .foregroundStyle(Theme.mutedForeground)
                        Text(text)
                            .font(Typography.body)
                            .foregroundStyle(Theme.foreground)
                            .textSelection(.enabled)
                    }
                }
            }
            if !hasText && receipt.run.error == nil {
                Text(receipt.run.isFinished
                     ? "No text is left for this run. Under zero data retention the console never stores results: it holds them in memory until you first open them, then for ten minutes."
                     : "The run has not reported anything yet.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func unkeptNote(_ retention: AutomationRunRetention) -> String {
        guard let until = retention.availableUntilDate else { return "Not stored, under zero data retention." }
        return "Not stored, under zero data retention. You can see it until \(until.formatted(date: .omitted, time: .shortened))."
    }

    private var hasText: Bool {
        if let summary = receipt.run.resultSummary, !summary.isEmpty { return true }
        return receipt.events.contains { event in !(event.text ?? "").isEmpty }
    }

    static func tokens(_ usage: AutomationRunUsage) -> String {
        let base = "Tokens: \(usage.inputTokens ?? 0) in, \(usage.outputTokens ?? 0) out"
        guard let cost = usage.costMicros else { return base }
        return base + ", " + formatMicroUsd(cost)
    }
}
