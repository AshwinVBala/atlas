import SwiftUI
import SeyaliCore

/// Settings > Usage, as in the Windows app: the person's limits, then the last 30 days with spend, requests, tokens
/// and the top model, and each model's share.
struct UsageView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let usageModel = model.usage
        VStack(alignment: .leading, spacing: Theme.Space.xl) {
            HStack(alignment: .top) {
                PageHeader(title: "Usage", description: "How much of your limits is left.")
                IconButton(systemName: "arrow.clockwise", help: "Refresh") {
                    Task { await usageModel.refresh(console: model.console) }
                }
            }
            if let error = usageModel.error {
                ErrorLine(text: "Usage could not be loaded: \(error)")
            }
            UsageLimitsSection(limits: usageModel.limits, loading: usageModel.loading)
            if let usage = usageModel.usage {
                UsagePeriodSection(usage: usage)
            } else if usageModel.loading {
                ProgressView().controlSize(.small)
            }
        }
        .task { await usageModel.refresh(console: model.console) }
    }
}

struct UsageLimitsSection: View {
    let limits: ConsoleUsageLimits?
    let loading: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Text("Your limits")
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            SeyaliCard {
                if let limits = limits {
                    if let credits = limits.credits {
                        CreditsRow(credits: credits)
                        if !limits.buckets.isEmpty { Hairline(color: Theme.hairline) }
                    } else if limits.buckets.isEmpty {
                        SettingsRow(title: "No limit") { EmptyView() }
                    }
                    ForEach(Array(limits.buckets.enumerated()), id: \.element.id) { index, bucket in
                        if index > 0 { Hairline(color: Theme.hairline) }
                        BucketRow(bucket: bucket)
                    }
                    if limits.coverage.unpricedRequests > 0 {
                        Hairline(color: Theme.hairline)
                        Text("\(limits.coverage.unpricedRequests) requests used models without a price, so they do not count toward these limits.")
                            .font(Typography.small)
                            .foregroundStyle(Theme.warning)
                            .padding(Theme.Space.lg)
                    }
                } else {
                    SettingsRow(title: loading ? "Checking your limits" : "Limits are not available") { EmptyView() }
                }
            }
        }
    }
}

/// The organization's credits this month, and a warning from 80%.
struct CreditsRow: View {
    let credits: ConsoleUsageLimits.Credits

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Organization credits this month")
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                Spacer()
                Text("\(UsageFormat.credits(credits.organizationUsed)) of \(UsageFormat.credits(credits.allowance))")
                    .font(Typography.body)
                    .monospacedDigit()
                    .foregroundStyle(Theme.foreground)
            }
            MeterBar(fraction: Double(min(100, max(0, credits.percent))) / 100)
            Text("You used \(UsageFormat.credits(credits.usedByYou)). Resets \(UsageFormat.date(credits.resetAt)).")
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            if let warning = credits.warning {
                Text(warning)
                    .font(Typography.small)
                    .foregroundStyle(Theme.warning)
            }
        }
        .padding(Theme.Space.lg)
    }
}

struct BucketRow: View {
    let bucket: ConsoleUsageLimits.Bucket

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(bucket.policyName)
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                Spacer()
                Text("\(formatMicroUsd(bucket.usedMicroUsd)) of \(formatMicroUsd(bucket.allowanceMicroUsd))")
                    .font(Typography.body)
                    .monospacedDigit()
                    .foregroundStyle(Theme.foreground)
            }
            MeterBar(fraction: bucket.fractionUsed)
            Text(caption)
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
        }
        .padding(Theme.Space.lg)
    }

    private var caption: String {
        let reset = UsageFormat.date(bucket.resetAt)
        return bucket.hardLimit ? "Requests stop at the limit. Resets \(reset)." : "A warning only. Resets \(reset)."
    }
}

/// A thin capsule meter. Neutral until it is nearly used up (V2).
struct MeterBar: View {
    let fraction: Double

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.muted)
                Capsule()
                    .fill(fraction >= 0.9 ? Theme.destructive : Theme.foreground)
                    .frame(width: max(4, geometry.size.width * CGFloat(min(max(fraction, 0), 1))))
            }
        }
        .frame(height: 6)
    }
}

struct UsagePeriodSection: View {
    let usage: ConsoleUsage

    var body: some View {
        let totals = usage.totalsByModel
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Past \(usage.usage.days) days")
                    .font(Typography.sectionTitle)
                    .foregroundStyle(Theme.foreground)
                Text("UTC, \(usage.usage.from.prefix(10)) to \(usage.usage.to.prefix(10))")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            }
            SeyaliCard {
                HStack(spacing: 0) {
                    UsageStat(title: "Recorded spend", value: formatMicroUsd(usage.usage.totalCostMicroUsd), note: "Approximate")
                    Hairline(color: Theme.border, vertical: true)
                    UsageStat(title: "Requests", value: usage.usage.requestCount.formatted(), note: nil)
                    Hairline(color: Theme.border, vertical: true)
                    UsageStat(title: "Tokens", value: usage.usage.totalTokens.formatted(), note: nil)
                    Hairline(color: Theme.border, vertical: true)
                    UsageStat(title: "Top model", value: totals.first?.model ?? "None", note: nil)
                }
                .fixedSize(horizontal: false, vertical: true)
                ForEach(totals) { total in
                    Hairline(color: Theme.border)
                    ModelTotalRow(total: total)
                }
            }
            if let unpriced = usage.usage.unpricedRequests, unpriced > 0 {
                Text("\(unpriced) requests used models without a price, so spend leaves them out.")
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
    }
}

struct UsageStat: View {
    let title: String
    let value: String
    let note: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            Text(value)
                .font(.system(size: 17, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(Theme.foreground)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            if let note = note {
                Text(note)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
        .padding(Theme.Space.lg)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct ModelTotalRow: View {
    let total: ConsoleUsage.ModelTotal

    var body: some View {
        HStack(spacing: Theme.Space.lg) {
            Text(total.model)
                .font(Typography.body)
                .foregroundStyle(Theme.foreground)
                .lineLimit(1)
            Spacer()
            Text("\(total.tokens.formatted()) tokens")
                .font(Typography.small)
                .monospacedDigit()
                .foregroundStyle(Theme.mutedForeground)
            Text(total.costMicroUsd.map { formatMicroUsd($0) } ?? "Not priced")
                .font(Typography.body)
                .monospacedDigit()
                .foregroundStyle(Theme.foreground)
                .frame(minWidth: 64, alignment: .trailing)
        }
        .padding(.horizontal, Theme.Space.lg)
        .frame(height: 44)
    }
}

enum UsageFormat {
    static func date(_ iso: String) -> String {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return iso }
        return date.formatted(date: .abbreviated, time: .shortened)
    }

    static func credits(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0...2)))
    }
}
