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

/// An icon-only button: the glyph drawn in 32 pt, the hit target 44 by 44 pt, and a spoken label.
struct IconButton: View {
    let systemName: String
    let label: String
    var drawn: CGFloat = 32
    var weight: Font.Weight = .regular
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: drawn * 0.56, weight: weight))
                .foregroundStyle(Theme.foreground)
                .frame(width: drawn, height: drawn)
                .frame(width: Theme.touchTarget, height: Theme.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// An error in the thread: a warning icon, one sentence naming the cause, and "Try again" when there is something
/// to try again. Never a toast, and never clears what the person typed.
struct ErrorRow: View {
    let message: String
    var retryTitle = "Try again"
    var retry: (() -> Void)?
    var dismiss: (() -> Void)?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.error, style: .continuous)
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
            Image(systemName: "exclamationmark.triangle.fill")
                .accessibilityHidden(true)
            Text(verbatim: message)
                .font(Typography.body)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let retry = retry {
                Button(retryTitle, action: retry)
                    .font(Typography.bodySemibold)
                    .frame(minHeight: Theme.touchTarget)
                    .contentShape(Rectangle())
                    .buttonStyle(.plain)
            }
            if let dismiss = dismiss {
                Button(action: dismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .frame(width: Theme.touchTarget, height: Theme.touchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss")
            }
        }
        .foregroundStyle(Theme.destructiveText)
        .padding(.leading, Theme.Space.md)
        .padding(.trailing, retry == nil && dismiss == nil ? Theme.Space.md : Theme.Space.xs)
        .padding(.vertical, Theme.Space.xs)
        .frame(minHeight: Theme.touchTarget)
        .background(shape.fill(Theme.errorFill))
        .accessibilityElement(children: .combine)
    }
}

/// Three small dots while the agent has not written its first word. They pulse in turn, and hold still under Reduce
/// Motion.
struct TypingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if reduceMotion {
                dots(active: nil)
            } else {
                TimelineView(.periodic(from: Date(), by: 0.4)) { context in
                    dots(active: Int(context.date.timeIntervalSinceReferenceDate / 0.4) % 3)
                }
            }
        }
        .frame(height: 24)
        .accessibilityElement()
        .accessibilityLabel("Working")
    }

    private func dots(active: Int?) -> some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(Theme.mutedForeground)
                    .frame(width: 7, height: 7)
                    .opacity(active == nil || active == index ? 1 : 0.35)
            }
        }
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

/// Monospaced text that scrolls sideways, with a copy button, for code in replies and tool details.
struct CodeBlock: View {
    var title: String?
    let text: String
    @State private var copied = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                if let title = title {
                    Text(verbatim: title)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                }
                Spacer(minLength: 0)
                IconButton(systemName: copied ? "checkmark" : "doc.on.doc", label: copied ? "Copied" : "Copy code", drawn: 26) {
                    UIPasteboard.general.string = text
                    copied = true
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        copied = false
                    }
                }
            }
            .padding(.leading, 10)
            .frame(height: 36)
            ScrollView(.horizontal, showsIndicators: true) {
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
                .foregroundStyle(Theme.mutedForeground)
                .monospacedDigit()
        }
    }
}
