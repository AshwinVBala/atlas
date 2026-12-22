import Charts
import SwiftUI
import SeyaliCore

struct UsageView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let usageModel = model.usage
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let error = usageModel.error {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
                }
                if let limits = usageModel.limits {
                    limitsSection(limits)
                }
                if let usage = usageModel.usage {
                    usageSection(usage)
                } else if usageModel.loading {
                    ProgressView()
                }
                Text("Spend counts only models your organization has priced in the console.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(24)
            .frame(maxWidth: 820, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("Usage")
        .toolbar {
            ToolbarItem {
                Button {
                    Task { await usageModel.refresh(console: model.console) }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
            }
        }
        .task { await usageModel.refresh(console: model.console) }
    }

    @ViewBuilder
    private func limitsSection(_ limits: ConsoleUsageLimits) -> some View {
        Text("Budgets").font(.title3.weight(.semibold))
        if limits.buckets.isEmpty {
            Text("No budget limits apply to you.").foregroundStyle(.secondary)
        }
        ForEach(limits.buckets) { bucket in
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(bucket.policyName)
                    Spacer()
                    Text("\(formatMicroUsd(bucket.usedMicroUsd)) of \(formatMicroUsd(bucket.allowanceMicroUsd))")
                        .monospacedDigit()
                }
                ProgressView(value: bucket.fractionUsed)
                    .tint(bucket.fractionUsed >= 0.9 ? Color.red : Color.accentColor)
                Text(bucket.hardLimit ? "Requests stop when this is reached. Resets \(resetText(bucket.resetAt))." : "A warning only. Resets \(resetText(bucket.resetAt)).")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        if limits.coverage.unpricedRequests > 0 {
            Text("\(limits.coverage.unpricedRequests) requests used models without a price, so they are not counted against budgets.")
                .font(.caption)
                .foregroundStyle(.orange)
        }
    }

    @ViewBuilder
    private func usageSection(_ usage: ConsoleUsage) -> some View {
        Text("Last \(usage.usage.days) days").font(.title3.weight(.semibold))
        HStack(spacing: 32) {
            stat("Requests", "\(usage.usage.requestCount)")
            stat("Tokens", usage.usage.totalTokens.formatted())
            stat("Spend", formatMicroUsd(usage.usage.totalCostMicroUsd))
        }
        Chart(usage.usage.daily, id: \.date) { day in
            BarMark(x: .value("Day", day.date), y: .value("Tokens", day.totalTokens))
        }
        .chartXAxis(.hidden)
        .frame(height: 160)
        Grid(alignment: .leading, horizontalSpacing: 24, verticalSpacing: 6) {
            GridRow {
                Text("Model").foregroundStyle(.secondary)
                Text("Tokens").foregroundStyle(.secondary)
                Text("Spend").foregroundStyle(.secondary)
            }
            ForEach(usage.totalsByModel) { total in
                GridRow {
                    Text(total.model)
                    Text(total.tokens.formatted()).monospacedDigit()
                    Text(total.costMicroUsd.map(formatMicroUsd) ?? "Not priced").monospacedDigit()
                }
            }
        }
    }

    private func stat(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.title2.weight(.semibold)).monospacedDigit()
        }
    }

    private func resetText(_ iso: String) -> String {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return iso }
        return date.formatted(date: .abbreviated, time: .shortened)
    }
}
