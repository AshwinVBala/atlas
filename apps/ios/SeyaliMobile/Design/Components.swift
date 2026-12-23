import SeyaliCore
import SwiftUI
import UIKit

// MARK: Buttons

/// The Mac app's button variants (primary ink on background, secondary outline, ghost and danger), at iPhone touch
/// size.
struct SeyaliButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        case secondary
        case ghost
        case danger
    }

    var kind: Kind = .secondary
    var height: CGFloat = Theme.touchTarget
    var fullWidth = false

    func makeBody(configuration: Configuration) -> some View {
        SeyaliButtonBody(configuration: configuration, kind: kind, height: height, fullWidth: fullWidth)
    }
}

struct SeyaliButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let kind: SeyaliButtonStyle.Kind
    let height: CGFloat
    let fullWidth: Bool
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous)
        HStack(spacing: 6) {
            configuration.label
        }
        .font(Typography.bodySemibold)
        .foregroundStyle(ink)
        .padding(.horizontal, Theme.Space.lg)
        .frame(maxWidth: fullWidth ? .infinity : nil)
        .frame(height: height)
        .background(shape.fill(fill))
        .overlay(shape.strokeBorder(stroke, lineWidth: 1))
        .opacity(isEnabled ? 1 : 0.5)
        .contentShape(shape)
    }

    private var ink: Color {
        switch kind {
        case .primary: return Theme.primaryForeground
        case .secondary, .ghost: return Theme.foreground
        case .danger: return Theme.destructiveText
        }
    }

    private var fill: Color {
        let pressed = isEnabled && configuration.isPressed
        switch kind {
        case .primary: return pressed ? Theme.primary.opacity(0.8) : Theme.primary
        case .secondary, .danger: return pressed ? Theme.muted : Theme.surface
        case .ghost: return pressed ? Theme.muted : Color.clear
        }
    }

    private var stroke: Color {
        switch kind {
        case .primary, .ghost: return Color.clear
        case .secondary: return Theme.border
        case .danger: return Theme.destructive.opacity(0.4)
        }
    }
}

// MARK: Containers

/// A bordered card. Group with whitespace and hairlines inside, never another card.
struct SeyaliCard<Content: View>: View {
    var padding: CGFloat = Theme.Space.lg
    @ViewBuilder let content: () -> Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            content()
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(Theme.surface))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
    }
}

// MARK: Feedback

/// An empty state: what is missing and the next step.
struct EmptyState: View {
    let icon: String
    let title: String
    var message: String?

    var body: some View {
        VStack(spacing: Theme.Space.md) {
            Image(systemName: icon)
                .font(.system(size: 20))
                .foregroundStyle(Theme.mutedForeground)
                .frame(width: 44, height: 44)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).fill(Theme.muted))
            Text(title)
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
                .multilineTextAlignment(.center)
            if let message = message {
                Text(message)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(Theme.Space.xl)
        .frame(maxWidth: .infinity)
    }
}

/// A failure with the next step. Red is for failures only.
struct ErrorLine: View {
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "exclamationmark.circle")
            Text(verbatim: text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(Typography.body)
        .foregroundStyle(Theme.destructiveText)
    }
}

/// A quiet note in the muted ink, with an icon.
struct NoteLine: View {
    let icon: String
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: icon)
            Text(text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(Typography.small)
        .foregroundStyle(Theme.mutedForeground)
    }
}

/// A colored dot with a label, for states such as "Online".
struct StatusDot: View {
    let color: Color
    var label: String?

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 7, height: 7)
            if let label = label {
                Text(label)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
    }
}

/// A quiet chip, e.g. a folder name.
struct Chip: View {
    let text: String
    var icon: String?

    var body: some View {
        HStack(spacing: 4) {
            if let icon = icon {
                Image(systemName: icon)
            }
            Text(verbatim: text)
                .lineLimit(1)
        }
        .font(Typography.tiny)
        .foregroundStyle(Theme.mutedForeground)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Capsule().fill(Theme.muted))
    }
}

/// A session's state: running, needs approval, has a question, idle or error.
struct StateBadge: View {
    let status: ControllerSessionStatus

    var body: some View {
        HStack(spacing: 5) {
            if status == .running || status == .starting {
                ProgressView()
                    .controlSize(.mini)
            } else {
                Circle().fill(dot).frame(width: 7, height: 7)
            }
            Text(status.label)
                .font(Typography.tinyMedium)
                .foregroundStyle(ink)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Capsule().fill(fill))
    }

    private var dot: Color {
        switch status {
        case .needsApproval, .question: return Theme.warningDot
        case .failed: return Theme.destructive
        case .idle: return Theme.success
        case .running, .starting, .unknown: return Theme.faint
        }
    }

    private var ink: Color {
        switch status {
        case .needsApproval, .question: return Theme.warning
        case .failed: return Theme.destructiveText
        default: return Theme.mutedForeground
        }
    }

    private var fill: Color {
        status.needsPerson ? Theme.warningFill : Theme.muted
    }
}

/// Initials in a circle, for the signed-in person.
struct Avatar: View {
    let name: String
    var size: CGFloat = 40

    var body: some View {
        Text(Avatar.initials(name))
            .font(.system(size: size * 0.36, weight: .semibold))
            .foregroundStyle(Theme.avatarInk)
            .frame(width: size, height: size)
            .background(Circle().fill(Theme.avatarFill))
    }

    static func initials(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "." || $0 == "@" }).prefix(2)
        let letters = words.compactMap { word -> String? in
            guard let first = word.first else { return nil }
            return String(first)
        }
        .joined()
        return letters.isEmpty ? "?" : letters.uppercased()
    }
}

/// The app's logo, filled from the brand image by `Scripts/app-icon.sh`.
struct AppLogo: View {
    var size: CGFloat = 28

    var body: some View {
        Image("Logo")
            .resizable()
            .interpolation(.high)
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.22, style: .continuous))
    }
}

/// The icon of a computer's platform.
struct PlatformIcon: View {
    let platform: ControllerComputer.Platform

    var body: some View {
        Image(systemName: PlatformIcon.symbol(platform))
            .font(.system(size: 15))
            .foregroundStyle(Theme.mutedForeground)
            .frame(width: 22)
    }

    static func symbol(_ platform: ControllerComputer.Platform) -> String {
        switch platform {
        case .mac: return "laptopcomputer"
        case .windows: return "pc"
        case .linux, .other: return "desktopcomputer"
        case .cloud: return "cloud"
        }
    }
}

/// Monospaced text with a copy button, for code in replies and tool details.
struct CodeBlock: View {
    var title: String?
    let text: String

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if let title = title {
                    Text(verbatim: title)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                }
                Spacer()
                Button {
                    UIPasteboard.general.string = text
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.mutedForeground)
                        .frame(width: 36, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy")
            }
            .padding(.leading, 10)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(verbatim: text)
                    .font(Typography.mono)
                    .foregroundStyle(Theme.foreground)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 10)
                    .padding(.bottom, 10)
            }
        }
        .background(shape.fill(Theme.canvas))
        .overlay(shape.strokeBorder(Theme.border, lineWidth: 1))
    }
}

/// "5m ago", kept current every minute.
struct AgoText: View {
    let date: Date?

    var body: some View {
        TimelineView(.everyMinute) { context in
            Text(ControllerTime.ago(date, now: context.date))
                .font(Typography.small)
                .foregroundStyle(Theme.faint)
                .monospacedDigit()
        }
    }
}
