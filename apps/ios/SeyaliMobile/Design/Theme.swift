import SwiftUI
import UIKit

/// The Mac app's design tokens (`apps/macos/SeyaliAgent/Design/Theme.swift`), which are the Windows app's, for light
/// and dark. Every color is a `UIColor` with a dynamic provider, so a view never checks the color scheme itself.
enum Theme {
    // MARK: Surfaces

    /// slate-2: grouped backgrounds behind lists.
    static let canvas = dynamic(0xF9F9FB, 0x18191B)
    /// slate-1: cards, sheets and the composer.
    static let surface = dynamic(0xFCFCFD, 0x111113)
    /// slate-3: the person's message, selected and pressed rows.
    static let muted = dynamic(0xF0F0F3, 0x212225)
    /// slate-4: badges and the send button when it cannot send.
    static let subtle = dynamic(0xE8E8EC, 0x272A2D)

    // MARK: Lines

    /// slate-5: cards, inputs and outline buttons.
    static let border = dynamic(0xE0E1E6, 0x2E3135)
    static let hairline = dynamic(0xF3F4F6, 0x262626)
    /// slate-6: text fields.
    static let input = dynamic(0xD9D9E0, 0x363A3F)

    // MARK: Ink

    /// slate-12.
    static let foreground = dynamic(0x1C2024, 0xEDEEF0)
    /// slate-11.
    static let mutedForeground = dynamic(0x60646C, 0xB0B4BA)
    /// slate-10: times and placeholders.
    static let faint = dynamic(0x80838D, 0x777B84)

    /// The primary action: ink on the background.
    static let primary = foreground
    static let primaryForeground = surface

    // MARK: State colors (color marks the minority that needs attention)

    static let destructive = dynamic(0xE5484D, 0xE5484D)
    static let destructiveText = dynamic(0xCE2C31, 0xFF9592)
    static let success = dynamic(0x30A46C, 0x30A46C)
    static let successText = dynamic(0x218358, 0x3DD68C)
    /// amber-11 for text, amber-9 for dots and the approval card's edge.
    static let warning = dynamic(0xAB6400, 0xFFCA16)
    static let warningDot = dynamic(0xFFC53D, 0xFFC53D)
    /// amber-2: the approval card's fill.
    static let warningFill = dynamic(0xFEFBE9, 0x1D180F)
    static let avatarFill = dynamic(0xE6F4FE, 0x0D2847)
    static let avatarInk = dynamic(0x0D74CE, 0x70B8FF)

    // MARK: Radii

    enum Radius {
        static let control: CGFloat = 8
        static let button: CGFloat = 12
        static let card: CGFloat = 14
        static let bubble: CGFloat = 18
        static let composer: CGFloat = 20
    }

    // MARK: Spacing

    enum Space {
        static let xs: CGFloat = 4
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 16
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 32
    }

    /// The smallest comfortable touch target.
    static let touchTarget: CGFloat = 44

    // MARK: Building colors

    static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
        let color = UIColor { (traits: UITraitCollection) -> UIColor in
            Theme.rgb(traits.userInterfaceStyle == .dark ? dark : light)
        }
        return Color(uiColor: color)
    }

    static func rgb(_ value: UInt32) -> UIColor {
        let red = CGFloat((value >> 16) & 0xFF) / 255
        let green = CGFloat((value >> 8) & 0xFF) / 255
        let blue = CGFloat(value & 0xFF) / 255
        return UIColor(red: red, green: green, blue: blue, alpha: 1)
    }
}

/// The Mac app's type scale adapted to iPhone: the system font, hierarchy from weight before size, and Dynamic Type
/// text styles so the person's text size setting applies.
enum Typography {
    /// 15pt body.
    static let body = Font.system(.subheadline)
    static let bodyMedium = Font.system(.subheadline, weight: .medium)
    static let bodySemibold = Font.system(.subheadline, weight: .semibold)
    /// 16pt for conversation text and the composer.
    static let reading = Font.system(.callout)
    static let readingMedium = Font.system(.callout, weight: .medium)
    /// 13pt: captions, section headers and times.
    static let small = Font.system(.footnote)
    static let smallMedium = Font.system(.footnote, weight: .medium)
    /// 11pt: badges.
    static let tiny = Font.system(.caption2)
    static let tinyMedium = Font.system(.caption2, weight: .medium)
    static let brand = Font.system(.headline, weight: .medium)
    static let sectionTitle = Font.system(.callout, weight: .semibold)
    static let title = Font.system(.title2, weight: .semibold)
    /// Monospaced text for commands and file names.
    static let mono = Font.system(.footnote, design: .monospaced)
    static let monoReading = Font.system(.subheadline, design: .monospaced)
}
