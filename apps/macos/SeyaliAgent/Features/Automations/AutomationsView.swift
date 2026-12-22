import SwiftUI
import SeyaliCore

struct AutomationsView: View {
    @Environment(AppModel.self) private var model
    @State private var creating = false

    var body: some View {
        @Bindable var automations = model.automations
        HSplitView {
            List(selection: $automations.selectedID) {
                ForEach(automations.items) { item in
                    AutomationRow(item: item).tag(item.id)
                }
            }
            .frame(minWidth: 240, idealWidth: 300, maxWidth: 400)
            .overlay {
                if automations.items.isEmpty && !automations.loading {
                    ContentUnavailableView {
                        Label("No Automations", systemImage: "clock.arrow.circlepath")
                    } description: {
                        Text("Automations run instructions on a schedule in your organization's cloud.")
                    } actions: {
                        Button("New Automation…") { creating = true }
                    }
                }
            }

            AutomationDetailView()
                .frame(minWidth: 420, maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationTitle("Automations")
        .toolbar {
            ToolbarItemGroup {
                Button {
                    creating = true
                } label: {
                    Label("New Automation", systemImage: "plus")
                }
                Button {
                    Task { await automations.refresh(console: model.console) }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
            }
        }
        .task { await automations.refresh(console: model.console) }
        .onChange(of: automations.selectedID) { _, _ in
            automations.selectedRunID = nil
            Task { await automations.loadRuns(console: model.console) }
        }
        .onChange(of: automations.selectedRunID) { _, _ in
            Task { await automations.loadReceipt(console: model.console) }
        }
        .sheet(isPresented: $creating) {
            AutomationEditor(options: model.modelOptions, cloudAvailable: model.desktopConfig?.cloudAutomationsEnabled ?? true) { draft in
                await automations.create(draft, console: model.console)
            }
        }
    }
}

struct AutomationRow: View {
    let item: AutomationDetail

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(item.automation.name).lineLimit(1)
                Spacer()
                StateBadge(state: item.automation.state)
            }
            Text(item.revision.schedule.summary)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.vertical, 2)
    }
}

struct StateBadge: View {
    let state: String

    var body: some View {
        Text(label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.18), in: Capsule())
            .foregroundStyle(color)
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
        default: return state.capitalized
        }
    }

    private var color: Color {
        switch state {
        case "active", "succeeded": return .green
        case "needs_attention", "failed": return .red
        case "running", "claimed", "queued": return .blue
        default: return .secondary
        }
    }
}

struct AutomationDetailView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmArchive = false

    var body: some View {
        @Bindable var automations = model.automations
        if let item = automations.selected {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(item.automation.name).font(.title2.weight(.semibold))
                        StateBadge(state: item.automation.state)
                        Spacer()
                    }
                    if let reason = item.automation.needsAttentionReason {
                        Label(reason.message, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                    if let error = automations.error {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                    }
                    Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 6) {
                        GridRow {
                            Text("Schedule").foregroundStyle(.secondary)
                            Text(item.revision.schedule.summary)
                        }
                        GridRow {
                            Text("Model").foregroundStyle(.secondary)
                            Text(item.revision.model.modelId)
                        }
                        GridRow {
                            Text("Runs in").foregroundStyle(.secondary)
                            Text(item.revision.executionTarget == "desktop" ? "A desktop computer (managed in the Electron app)" : "Your organization's cloud")
                        }
                        if let next = item.automation.nextDueAt {
                            GridRow {
                                Text("Next run").foregroundStyle(.secondary)
                                Text(Date(timeIntervalSince1970: Double(next) / 1000), format: .dateTime)
                            }
                        }
                    }
                    GroupBox("Instructions") {
                        Text(item.revision.instructions)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    HStack {
                        Button("Run Now") { Task { await automations.runNow(console: model.console) } }
                            .buttonStyle(.borderedProminent)
                        if item.automation.state == "inactive" {
                            Button("Turn On") { Task { await automations.setActive(true, console: model.console) } }
                        } else {
                            Button("Turn Off") { Task { await automations.setActive(false, console: model.console) } }
                        }
                        Spacer()
                        Button("Archive…", role: .destructive) { confirmArchive = true }
                    }
                    .disabled(automations.working)

                    Text("Runs").font(.headline)
                    if automations.runs.isEmpty {
                        Text("No runs yet.").foregroundStyle(.secondary)
                    }
                    ForEach(automations.runs) { run in
                        RunRow(run: run, selected: automations.selectedRunID == run.id)
                            .contentShape(Rectangle())
                            .onTapGesture { automations.selectedRunID = run.id }
                    }
                    if let receipt = automations.receipt, receipt.run.id == automations.selectedRunID {
                        ReceiptView(receipt: receipt) {
                            Task { await automations.cancelRun(console: model.console) }
                        }
                    }
                }
                .padding(20)
            }
            .confirmationDialog("Archive this Automation?", isPresented: $confirmArchive) {
                Button("Archive", role: .destructive) { Task { await automations.archive(console: model.console) } }
            } message: {
                Text("It stops running and leaves the list. Past runs stay in the console.")
            }
        } else {
            ContentUnavailableView("Choose an Automation", systemImage: "clock.arrow.circlepath")
        }
    }
}

struct RunRow: View {
    let run: AutomationRun
    let selected: Bool

    var body: some View {
        HStack {
            StateBadge(state: run.status)
            Text(Date(timeIntervalSince1970: Double(run.startedAt ?? run.createdAt) / 1000), format: .dateTime)
            Text(run.trigger == "manual" ? "Started by hand" : "Scheduled")
                .foregroundStyle(.secondary)
            Spacer()
            if let summary = run.error?.message ?? run.resultSummary {
                Text(summary).lineLimit(1).foregroundStyle(.secondary).frame(maxWidth: 260, alignment: .trailing)
            }
        }
        .padding(8)
        .background(selected ? Color.accentColor.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
    }
}

struct ReceiptView: View {
    let receipt: AutomationRunReceipt
    let cancel: () -> Void

    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Run details").font(.headline)
                    Spacer()
                    if !receipt.run.isFinished {
                        Button("Cancel Run", role: .destructive, action: cancel)
                    }
                }
                if let error = receipt.run.error {
                    Label("\(error.message) (\(error.code))", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }
                if let summary = receipt.run.resultSummary, !summary.isEmpty {
                    MarkdownText(text: summary)
                }
                if let usage = receipt.run.usage, usage.inputTokens != nil || usage.outputTokens != nil {
                    Text("Tokens: \(usage.inputTokens ?? 0) in, \(usage.outputTokens ?? 0) out" + (usage.costMicros.map { ", " + formatMicroUsd($0) } ?? ""))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                ForEach(receipt.events) { event in
                    if let text = event.text, !text.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(event.type.replacingOccurrences(of: "_", with: " ").capitalized)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Text(text).textSelection(.enabled)
                        }
                    }
                }
                if receipt.events.isEmpty && receipt.run.resultSummary == nil && receipt.run.error == nil {
                    Text(receipt.run.isFinished ? "This run left no details." : "The run has not reported anything yet.")
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
