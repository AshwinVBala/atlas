import AppKit
import SwiftUI

// MARK: Buttons

/// The Windows app's `Button` variants: primary (ink on background), secondary (outline), ghost and danger.
struct SeyaliButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        case secondary
        case ghost
        case danger
    }

    var kind: Kind = .secondary
    var height: CGFloat = 32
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
    @State private var hovering = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous)
        HStack(spacing: 6) {
            configuration.label
        }
        .font(Typography.bodyMedium)
        .foregroundStyle(ink)
        .padding(.horizontal, 12)
        .frame(maxWidth: fullWidth ? .infinity : nil)
        .frame(height: height)
        .background(shape.fill(fill))
        .overlay(shape.strokeBorder(stroke, lineWidth: 1))
        .opacity(isEnabled ? 1 : 0.5)
        .contentShape(shape)
        .onHover { inside in hovering = inside }
    }

    private var ink: Color {
        switch kind {
        case .primary: return Theme.primaryForeground
        case .secondary, .ghost: return Theme.foreground
        case .danger: return Theme.destructiveText
        }
    }

    private var fill: Color {
        let active = isEnabled && (hovering || configuration.isPressed)
        switch kind {
        case .primary:
            return active ? Theme.primary.opacity(0.85) : Theme.primary
        case .secondary, .danger:
            return active ? Theme.muted : Theme.surface
        case .ghost:
            return active ? Theme.muted : Color.clear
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

/// A square icon button for toolbars and rows (`size="icon-sm"`, ghost).
struct IconButton: View {
    let systemName: String
    let help: String
    var size: CGFloat = 28
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(Theme.mutedForeground)
                .frame(width: size, height: size)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(hovering ? Theme.muted : Color.clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
        .onHover { inside in hovering = inside }
    }
}

/// A text-only action, like the React `link` and quiet ghost buttons.
struct LinkButton: View {
    let title: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .underline(hovering)
                .font(Typography.bodyMedium)
                .foregroundStyle(hovering ? Theme.foreground : Theme.mutedForeground)
        }
        .buttonStyle(.plain)
        .onHover { inside in hovering = inside }
    }
}

// MARK: Containers

/// A bordered card (`rounded-xl border bg-background`). Group with whitespace and hairlines inside, never another card
/// (S1).
struct SeyaliCard<Content: View>: View {
    var padding: CGFloat = 0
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

/// A one-pixel divider in the given color.
struct Hairline: View {
    var color: Color = Theme.border
    var vertical = false

    var body: some View {
        if vertical {
            Rectangle().fill(color).frame(width: 1)
        } else {
            Rectangle().fill(color).frame(height: 1)
        }
    }
}

/// A settings-style row: label left, state or one action right (S2).
struct SettingsRow<Trailing: View>: View {
    let title: String
    var detail: String?
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .center, spacing: Theme.Space.md) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(Typography.body)
                    .foregroundStyle(Theme.foreground)
                if let detail = detail, !detail.isEmpty {
                    Text(detail)
                        .font(Typography.small)
                        .foregroundStyle(Theme.mutedForeground)
                        .lineLimit(2)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: Theme.Space.md)
            trailing()
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, 10)
        .frame(minHeight: 44)
    }
}

// MARK: Sidebar

/// A sidebar row: icon, label, and an optional trailing shortcut or count. The selected row gets the muted fill.
struct SidebarRow: View {
    let icon: String?
    let title: String
    var trailing: String?
    var selected = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if let icon = icon {
                    Image(systemName: icon)
                        .font(.system(size: 14))
                        .foregroundStyle(selected ? Theme.foreground : Theme.mutedForeground)
                        .frame(width: 18)
                }
                Text(title)
                    .font(selected ? Typography.bodyMedium : Typography.body)
                    .foregroundStyle(Theme.foreground)
                    .lineLimit(1)
                Spacer(minLength: Theme.Space.sm)
                if let trailing = trailing {
                    Text(trailing)
                        .font(Typography.tiny)
                        .foregroundStyle(Theme.faint)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: Theme.Layout.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowHighlight(selected: selected))
    }
}

/// The hover and selected fill of sidebar and list rows.
struct RowHighlight: ViewModifier {
    let selected: Bool
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .background(
                RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
                    .fill(selected ? Theme.muted : (hovering ? Theme.muted.opacity(0.6) : Color.clear))
            )
            .onHover { inside in hovering = inside }
    }
}

/// A small heading above a group of rows ("Workspace", "Cloud").
struct SectionHeader: View {
    let title: String

    var body: some View {
        Text(title)
            .font(Typography.smallMedium)
            .foregroundStyle(Theme.mutedForeground)
            .padding(.horizontal, 10)
            .padding(.top, Theme.Space.md)
            .padding(.bottom, Theme.Space.xs)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The page title and description at the top of a settings page.
struct PageHeader: View {
    let title: String
    var description: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(Typography.title)
                .tracking(-0.3)
                .foregroundStyle(Theme.foreground)
            if let description = description {
                Text(description)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: Feedback

/// An empty state: what is missing and the next action (C6).
struct EmptyState: View {
    let icon: String
    let title: String
    var message: String?
    var actionTitle: String?
    var action: (() -> Void)?

    var body: some View {
        VStack(spacing: Theme.Space.md) {
            Image(systemName: icon)
                .font(.system(size: 18))
                .foregroundStyle(Theme.mutedForeground)
                .frame(width: 40, height: 40)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous).fill(Theme.muted))
            Text(title)
                .font(Typography.sectionTitle)
                .foregroundStyle(Theme.foreground)
            if let message = message {
                Text(message)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let actionTitle = actionTitle, let action = action {
                Button(action: action) {
                    Image(systemName: "plus")
                    Text(actionTitle)
                }
                .buttonStyle(SeyaliButtonStyle(kind: .primary))
                .padding(.top, Theme.Space.xs)
            }
        }
        .padding(Theme.Space.xl)
        .frame(maxWidth: .infinity)
    }
}

/// A line that reports a failure with the next step. Red is for failures only (C5).
struct ErrorLine: View {
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "exclamationmark.circle")
            Text(text)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(Typography.body)
        .foregroundStyle(Theme.destructiveText)
    }
}

/// A colored dot with a label, for states such as "Connected".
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

/// A quiet chip, e.g. the model that wrote a reply.
struct Chip: View {
    let text: String

    var body: some View {
        Text(text)
            .font(Typography.tiny)
            .foregroundStyle(Theme.mutedForeground)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(Theme.muted))
    }
}

/// Initials in a circle, for the signed-in person.
struct Avatar: View {
    let name: String
    var size: CGFloat = 32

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

/// The app icon, for the brand row and the sign-in card.
struct AppLogo: View {
    var size: CGFloat = 20

    var body: some View {
        Image(nsImage: NSApplication.shared.applicationIconImage)
            .resizable()
            .interpolation(.high)
            .frame(width: size, height: size)
    }
}

// MARK: Fields

/// The React `Input`: plain text on the background with a 1pt border and an 8pt radius.
struct FieldChrome: ViewModifier {
    var height: CGFloat? = 32
    @FocusState private var focused: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
        content
            .textFieldStyle(.plain)
            .font(Typography.body)
            .focused($focused)
            .padding(.horizontal, 10)
            .padding(.vertical, height == nil ? 8 : 0)
            .frame(height: height)
            .background(shape.fill(Theme.surface))
            .overlay(shape.strokeBorder(focused ? Theme.ring : Theme.input, lineWidth: 1))
    }
}

extension View {
    /// Draws a text field like the Windows app's inputs.
    func fieldChrome(height: CGFloat? = 32) -> some View {
        modifier(FieldChrome(height: height))
    }
}

/// A search field with a magnifying glass.
struct SearchField: View {
    let prompt: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 12))
                .foregroundStyle(Theme.faint)
            TextField(prompt, text: $text)
                .textFieldStyle(.plain)
                .font(Typography.body)
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.input, lineWidth: 1))
    }
}

// MARK: Window chrome

/// The strip at the top of a column, under the hidden title bar: drags the window and leaves room for the traffic
/// lights when `leadingInset` is set.
struct TopBar<Leading: View, Trailing: View>: View {
    var leadingInset: CGFloat = 0
    @ViewBuilder let leading: () -> Leading
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            leading()
            Spacer(minLength: Theme.Space.sm)
            trailing()
        }
        .padding(.leading, leadingInset + Theme.Space.lg)
        .padding(.trailing, Theme.Space.md)
        .frame(height: Theme.Layout.titleBarHeight)
        .frame(maxWidth: .infinity)
        .background(WindowDragArea())
    }
}

extension TopBar where Trailing == EmptyView {
    init(leadingInset: CGFloat = 0, @ViewBuilder leading: @escaping () -> Leading) {
        self.init(leadingInset: leadingInset, leading: leading, trailing: { EmptyView() })
    }
}

/// A page title with an optional quiet subtitle, as in the React session header ("New session · workspace").
struct TopBarTitle: View {
    let title: String
    var subtitle: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(Typography.readingMedium)
                .foregroundStyle(Theme.foreground)
                .lineLimit(1)
            if let subtitle = subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
                    .lineLimit(1)
            }
        }
        .allowsHitTesting(false)
    }
}

/// Lets the person drag the window by an area of SwiftUI content, as the hidden title bar would. A double click
/// follows the system setting (zoom, minimize or nothing).
struct WindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> WindowDragView {
        WindowDragView()
    }

    func updateNSView(_ nsView: WindowDragView, context: Context) {}
}

final class WindowDragView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard let window = window else { return }
        if event.clickCount == 2 {
            let action = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
            if action == "Minimize" {
                window.miniaturize(nil)
            } else if action != "None" {
                window.zoom(nil)
            }
            return
        }
        window.performDrag(with: event)
    }
}
