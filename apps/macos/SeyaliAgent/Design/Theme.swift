import AppKit
import SeyaliCore
import SwiftUI

/// Design tokens of the Windows app (`apps/app/src/app/index.css` and `styles/colors.css`), for light and dark.
///
/// Every color follows the system appearance: it is an `NSColor` with a dynamic provider, so a view never checks
/// the color scheme itself. The neutrals are the Radix slate scale the React app uses; the primary action is the
/// foreground ink on the background (black on white, white on black), like the React `Button` default variant.
enum Theme {
    // MARK: Surfaces

    /// `--dls-sidebar`, `--dls-canvas` (slate-2): the window, the sidebar and the top bar.
    static let canvas = dynamic(0xF9F9FB, 0x18191B)
    /// `--background`, `--dls-surface` (slate-1): the content panel, cards, popovers and the composer.
    static let surface = dynamic(0xFCFCFD, 0x111113)
    /// `--muted`, `--dls-hover`, `--sidebar-accent` (slate-3): hover, the selected row, the person's message.
    static let muted = dynamic(0xF0F0F3, 0x212225)
    /// slate-4 (`bg-gray-4`): the send button when it cannot send, badges.
    static let subtle = dynamic(0xE8E8EC, 0x272A2D)

    // MARK: Lines

    /// `--border` (slate-5): cards, inputs, outline buttons.
    static let border = dynamic(0xE0E1E6, 0x2E3135)
    /// `--dls-border`: the composer and the content panel.
    static let hairline = dynamic(0xF3F4F6, 0x262626)
    /// `--input` (slate-6): text fields.
    static let input = dynamic(0xD9D9E0, 0x363A3F)
    /// `--ring` (slate-8): the focus ring.
    static let ring = dynamic(0xB9BBC6, 0x5A6169)

    // MARK: Ink

    /// `--foreground` (slate-12).
    static let foreground = dynamic(0x1C2024, 0xEDEEF0)
    /// `--muted-foreground` (slate-11).
    static let mutedForeground = dynamic(0x60646C, 0xB0B4BA)
    /// slate-10 (`text-gray-10`, `text-sidebar-foreground/50`): shortcuts, times, placeholders.
    static let faint = dynamic(0x80838D, 0x777B84)

    /// The primary action: `bg-foreground text-background`.
    static let primary = foreground
    static let primaryForeground = surface

    // MARK: State colors (color marks the minority that needs attention, V2)

    /// `--destructive` (red-9) and red-11 for text.
    static let destructive = dynamic(0xE5484D, 0xE5484D)
    static let destructiveText = dynamic(0xCE2C31, 0xFF9592)
    /// green-9 and green-11.
    static let success = dynamic(0x30A46C, 0x30A46C)
    static let successText = dynamic(0x218358, 0x3DD68C)
    /// `--warning` (amber-11) and amber-9 for dots.
    static let warning = dynamic(0xAB6400, 0xFFCA16)
    static let warningDot = dynamic(0xFFC53D, 0xFFC53D)
    /// blue-3 and blue-11: the account avatar.
    static let avatarFill = dynamic(0xE6F4FE, 0x0D2847)
    static let avatarInk = dynamic(0x0D74CE, 0x70B8FF)
    /// A workspace's dot: the Windows app's avatar palette, picked by a hash of the folder path so it never changes.
    static func workspaceColor(for path: String) -> Color {
        let value = WorkspacePath.color(for: path)
        return dynamic(value, value)
    }

    // MARK: Radii (V4)

    enum Radius {
        /// `--radius` (0.45rem): inputs, rows, small controls.
        static let control: CGFloat = 8
        /// `rounded-xl` buttons.
        static let button: CGFloat = 10
        /// Cards and popovers.
        static let card: CGFloat = 12
        /// `--dls-radius`: the content panel.
        static let panel: CGFloat = 16
        /// The composer (`rounded-[18px]`).
        static let composer: CGFloat = 18
        /// `--dls-radius-lg`: windows and the sign-in card.
        static let window: CGFloat = 24
    }

    // MARK: Spacing (P6: 12 to 16pt desktop density)

    enum Space {
        static let xs: CGFloat = 4
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 16
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 32
    }

    // MARK: Layout

    enum Layout {
        static let sidebarWidth: CGFloat = 280
        /// The height of the window title bar area, which holds the traffic lights.
        static let titleBarHeight: CGFloat = 40
        /// Room for the traffic lights at the left of the title bar.
        static let trafficLightsWidth: CGFloat = 76
        static let rowHeight: CGFloat = 32
        static let readingWidth: CGFloat = 720
        static let composerWidth: CGFloat = 640
    }

    // MARK: Building colors

    static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
        let color = NSColor(name: nil, dynamicProvider: { (appearance: NSAppearance) -> NSColor in
            let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            return Theme.rgb(isDark ? dark : light)
        })
        return Color(nsColor: color)
    }

    static func rgb(_ value: UInt32) -> NSColor {
        let red = CGFloat((value >> 16) & 0xFF) / 255
        let green = CGFloat((value >> 8) & 0xFF) / 255
        let blue = CGFloat(value & 0xFF) / 255
        return NSColor(srgbRed: red, green: green, blue: blue, alpha: 1)
    }
}

/// The type scale of the Windows app (V1): the system font, 13pt body, hierarchy from weight before size, headings
/// at most 20pt with slight negative tracking. The React app's font stack starts with `-apple-system`, which is SF
/// Pro on a Mac, so the system font is the same face the web build shows there.
enum Typography {
    /// 13pt body (`text-sm`, 0.8125rem).
    static let body = Font.system(size: 13)
    static let bodyMedium = Font.system(size: 13, weight: .medium)
    static let bodySemibold = Font.system(size: 13, weight: .semibold)
    /// 14pt for conversation text and the composer.
    static let reading = Font.system(size: 14)
    static let readingMedium = Font.system(size: 14, weight: .medium)
    /// 12pt (`text-xs`): captions, section headers, times.
    static let small = Font.system(size: 12)
    static let smallMedium = Font.system(size: 12, weight: .medium)
    /// 11pt: keyboard chords and badges.
    static let tiny = Font.system(size: 11)
    static let tinyMedium = Font.system(size: 11, weight: .medium)
    /// The brand name in the sidebar (`text-[15px] font-medium tracking-[-0.4px]`).
    static let brand = Font.system(size: 15, weight: .medium)
    /// Section titles inside a page.
    static let sectionTitle = Font.system(size: 14, weight: .semibold)
    /// Page titles and the home question.
    static let title = Font.system(size: 20, weight: .semibold)
    /// Monospaced text for commands, ids and file names.
    static let mono = Font.system(size: 12, design: .monospaced)
    static let monoReading = Font.system(size: 13, design: .monospaced)
}
