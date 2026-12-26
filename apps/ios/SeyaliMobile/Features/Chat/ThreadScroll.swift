import SeyaliCore
import SwiftUI

/// A chat thread's scroll view. It follows new content only while the person is at the bottom, and shows a floating
/// button when they scrolled up and something new arrived below (`ThreadScrollAnchor` decides both). `revision`
/// changes whenever content arrives or grows; `jumpRequest` changes when the person sends, which always shows the
/// bottom.
struct ThreadScroll<Content: View>: View {
    let revision: Int
    var jumpRequest = 0
    /// Names the button when what arrived below needs the person, e.g. "Needs your approval".
    var jumpLabel: String?
    @ViewBuilder let content: () -> Content

    @State private var anchor = ThreadScrollAnchor()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static var bottomID: String { "thread-bottom" }
    private static var space: String { "thread" }

    var body: some View {
        GeometryReader { outer in
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: Theme.Space.xl) {
                        content()
                        Color.clear
                            .frame(height: 1)
                            .id(ThreadScroll.bottomID)
                            .background(GeometryReader { bottom in
                                Color.clear.preference(key: ThreadBottomKey.self, value: bottom.frame(in: .named(ThreadScroll.space)).maxY)
                            })
                    }
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.top, Theme.Space.md)
                    .padding(.bottom, Theme.Space.sm)
                    .environment(\.bubbleWidth, min(280, outer.size.width * 0.75))
                }
                .scrollDismissesKeyboard(.interactively)
                .simultaneousGesture(DragGesture(minimumDistance: 2).onChanged { _ in anchor.touched() })
                .onPreferenceChange(ThreadBottomKey.self) { maxY in
                    anchor.scrolled(distanceFromBottom: Double(maxY - outer.size.height))
                }
                .onAppear { perform(anchor.appeared(), proxy) }
                .onChange(of: revision) { _, _ in perform(anchor.contentChanged(), proxy) }
                .onChange(of: jumpRequest) { _, _ in perform(anchor.jumpToBottom(), proxy) }
                .overlay(alignment: .bottom) {
                    if anchor.showsJumpButton {
                        JumpButton(label: jumpLabel) { perform(anchor.jumpToBottom(), proxy) }
                            .padding(.bottom, Theme.Space.md)
                            .transition(.opacity)
                    }
                }
            }
            .coordinateSpace(.named(ThreadScroll.space))
        }
    }

    private func perform(_ action: ThreadScrollAnchor.Action, _ proxy: ScrollViewProxy) {
        guard case .scrollToBottom(let animated) = action else { return }
        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(ThreadScroll.bottomID, anchor: .bottom) }
        } else {
            proxy.scrollTo(ThreadScroll.bottomID, anchor: .bottom)
        }
    }
}

/// The bottom of the thread's content, in the thread's coordinates.
struct ThreadBottomKey: PreferenceKey {
    static let defaultValue: CGFloat = 0

    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

/// The floating "jump to the newest" button: a round arrow, or a labeled capsule when what arrived needs the person.
struct JumpButton: View {
    var label: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down")
                    .font(.system(size: 14, weight: .semibold))
                if let label = label {
                    Text(verbatim: label)
                        .font(Typography.bodySemibold)
                }
            }
            .foregroundStyle(Theme.foreground)
            .padding(.horizontal, label == nil ? 0 : Theme.Space.lg)
            .frame(minWidth: 40, minHeight: 40)
            .background(Capsule().fill(Theme.muted).shadow(color: Theme.composerShadow, radius: 8, y: 2))
            .frame(minWidth: Theme.touchTarget, minHeight: Theme.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label.map { "Jump to the newest message. \($0)" } ?? "Jump to the newest message")
    }
}
