import SeyaliCore
import SwiftUI

/// The signed-in app: one thread at a time (a new session or an open one) under an iOS navigation bar, and the
/// sessions drawer, which slides in from the leading edge and pushes the thread aside.
struct ChatShell: View {
    @Environment(AppModel.self) private var model
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var drag: CGFloat = 0

    var body: some View {
        @Bindable var app = model
        GeometryReader { geometry in
            let screen = geometry.size.width
            let width = ChatShell.drawerWidth(for: screen)
            let shown = progress(width: width)
            HStack(spacing: 0) {
                SessionsDrawer()
                    .frame(width: width)
                    .accessibilityHidden(!model.drawerOpen)
                thread
                    .frame(width: screen)
                    .overlay {
                        if shown > 0 {
                            Theme.scrim
                                .opacity(shown)
                                .ignoresSafeArea()
                                .onTapGesture { model.drawerOpen = false }
                                .accessibilityElement()
                                .accessibilityLabel("Close sessions")
                                .accessibilityAddTraits(.isButton)
                                .accessibilityAction { model.drawerOpen = false }
                        }
                    }
                    .accessibilityHidden(model.drawerOpen)
            }
            .offset(x: direction * (shown * width - width))
            .frame(width: screen, height: geometry.size.height, alignment: .leading)
            .contentShape(Rectangle())
            .simultaneousGesture(dragGesture(width: width, screen: screen))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.drawerOpen)
            .accessibilityAction(.escape) { model.drawerOpen = false }
        }
        .sheet(isPresented: $app.showingSettings) {
            SettingsView()
        }
        .sheet(isPresented: $app.showingAutomations) {
            AutomationsSheet()
        }
    }

    private var thread: some View {
        NavigationStack {
            switch model.screen {
            case .newSession:
                NewSessionView()
            case .session(let key):
                SessionView(key: key)
                    .id(key)
            }
        }
    }

    /// 0 when closed, 1 when open, following a finger while it drags.
    private func progress(width: CGFloat) -> CGFloat {
        let base: CGFloat = model.drawerOpen ? 1 : 0
        return min(1, max(0, base + direction * drag / width))
    }

    /// +1 left to right, -1 right to left, so the drawer comes from the leading edge in both.
    private var direction: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }

    /// Opens with a swipe from the leading edge and closes with a swipe back. Locations are in the screen's
    /// global coordinates, which do not mirror for right-to-left.
    private func dragGesture(width: CGFloat, screen: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .global)
            .updating($drag) { value, state, _ in
                guard model.drawerOpen || fromLeadingEdge(value.startLocation.x, screen: screen) else { return }
                guard abs(value.translation.width) > abs(value.translation.height) else { return }
                state = value.translation.width
            }
            .onEnded { value in
                guard abs(value.translation.width) > abs(value.translation.height) else { return }
                let moved = direction * value.predictedEndTranslation.width
                if model.drawerOpen {
                    if moved < -width / 3 { model.drawerOpen = false }
                } else if fromLeadingEdge(value.startLocation.x, screen: screen), moved > width / 3 {
                    model.drawerOpen = true
                }
            }
    }

    private func fromLeadingEdge(_ x: CGFloat, screen: CGFloat) -> Bool {
        direction > 0 ? x < 24 : x > screen - 24
    }

    static func drawerWidth(for screen: CGFloat) -> CGFloat {
        min(340, screen * 0.84)
    }
}
