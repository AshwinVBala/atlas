import SeyaliCore
import SwiftUI

/// The thread's navigation bar: the sessions drawer on the leading side, the session's name with a chevron that opens
/// the computer and model picker in the middle, and a new session on the trailing side.
struct ThreadToolbar: ToolbarContent {
    let title: String
    /// Where it runs, under the title while there is room for a second line.
    var subtitle: String?
    let openDrawer: () -> Void
    let openPicker: () -> Void
    let newSession: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            IconButton(systemName: "clock.arrow.circlepath", label: "Open sessions", action: openDrawer)
        }
        ToolbarItem(placement: .principal) {
            HeaderTitle(title: title, subtitle: subtitle, action: openPicker)
        }
        ToolbarItem(placement: .topBarTrailing) {
            IconButton(systemName: "square.and.pencil", label: "New session", action: newSession)
        }
    }
}

/// The session's name, truncated at the tail, and a chevron. Under it, while Dynamic Type leaves room, the computer
/// it runs on.
struct HeaderTitle: View {
    let title: String
    var subtitle: String?
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: action) {
            VStack(spacing: 0) {
                HStack(spacing: 4) {
                    Text(verbatim: title)
                        .font(Typography.bodySemibold)
                        .foregroundStyle(Theme.foreground)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Theme.mutedForeground)
                        .accessibilityHidden(true)
                }
                if let subtitle = subtitle, !dynamicTypeSize.isAccessibilitySize {
                    Text(verbatim: subtitle)
                        .font(Typography.tiny)
                        .foregroundStyle(Theme.mutedForeground)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .frame(minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: subtitle.map { "\(title), \($0)" } ?? title))
        .accessibilityHint("Chooses the computer and the model")
    }
}
