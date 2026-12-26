import SeyaliCore
import SwiftUI

/// What the composer's round button does.
enum ComposerAction: Equatable {
    /// Grey and disabled: nothing typed.
    case empty
    /// The brand color: send what is typed.
    case send
    /// A square: stop the agent's turn.
    case stop
    /// Waiting for a send or a stop to go through.
    case busy
}

/// The composer, pinned under the thread in every state: a raised card with 32 pt corners, the text growing with
/// its lines up to six before it scrolls, and one round send or stop button (DESIGN T5). Typed text is never cleared
/// by an error.
struct ComposerCard: View {
    @Binding var text: String
    var placeholder = ComposerSuggestions.compactPlaceholder
    let action: ComposerAction
    /// The composer can't send here; `disabledReason` says why in its placeholder.
    var disabledReason: String?
    var focused: FocusState<Bool>.Binding
    let send: () -> Void
    let stop: () -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous)
        HStack(alignment: .bottom, spacing: Theme.Space.xs) {
            TextField(disabledReason ?? placeholder, text: $text, axis: .vertical)
                .font(Typography.reading)
                .foregroundStyle(Theme.foreground)
                .lineLimit(1...6)
                .focused(focused)
                .disabled(disabledReason != nil)
                .submitLabel(.return)
                .padding(.leading, Theme.Space.lg + 2)
                .padding(.vertical, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel("Message")
            ComposerButton(action: disabledReason == nil ? action : .empty, send: send, stop: stop)
                .padding(.trailing, 2)
        }
        .background(shape.fill(Theme.surface).shadow(color: Theme.composerShadow, radius: 12, y: 2))
        .contentShape(shape)
    }
}

/// The round send or stop button: drawn at 34 pt inside a 44 pt target.
struct ComposerButton: View {
    let action: ComposerAction
    let send: () -> Void
    let stop: () -> Void

    var body: some View {
        Button {
            switch action {
            case .send: send()
            case .stop: stop()
            case .empty, .busy: break
            }
        } label: {
            ZStack {
                Circle().fill(fill)
                switch action {
                case .busy:
                    ProgressView()
                        .controlSize(.small)
                        .tint(Theme.primaryForeground)
                case .stop:
                    RoundedRectangle(cornerRadius: 2.5, style: .continuous)
                        .fill(Theme.primaryForeground)
                        .frame(width: 11, height: 11)
                case .send, .empty:
                    Image(systemName: "arrow.up")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(action == .send ? Theme.primaryForeground : Theme.mutedForeground)
                }
            }
            .frame(width: 34, height: 34)
            .frame(width: Theme.touchTarget, height: Theme.touchTarget + 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(action == .empty || action == .busy)
        .accessibilityLabel(action == .stop ? "Stop" : "Send")
    }

    private var fill: Color {
        switch action {
        case .empty: return Theme.subtle
        case .send, .stop, .busy: return Theme.primary
        }
    }
}
