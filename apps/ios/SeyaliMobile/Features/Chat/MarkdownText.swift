import SeyaliCore
import SwiftUI
import UIKit

/// An agent reply as Markdown, full width and selectable: headings, lists, quotes, rules, tables with hairline borders,
/// and code blocks drawn monospaced with horizontal scrolling and a copy button. The blocks come from
/// `MarkdownDocument`, which also handles a reply that is still streaming; inline styles and links are parsed by
/// `AttributedString(markdown:)`.
struct MarkdownText: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MarkdownDocument.blocks(text).enumerated()), id: \.offset) { _, block in
                MarkdownBlockView(block: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static func attributed(_ prose: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                              failurePolicy: .returnPartiallyParsedIfPossible)
        if let parsed = try? AttributedString(markdown: prose, options: options) { return parsed }
        return AttributedString(prose)
    }
}

struct MarkdownBlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case .heading(let level, let text):
            Text(MarkdownText.attributed(text))
                .font(MarkdownBlockView.headingFont(level))
                .foregroundStyle(Theme.foreground)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, level <= 2 ? 6 : 2)
                .accessibilityAddTraits(.isHeader)
        case .item(let marker, let text, let depth):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker)
                    .font(Typography.reading)
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(minWidth: 14, alignment: .trailing)
                prose(text)
            }
            .padding(.leading, CGFloat(depth) * 16 + 2)
        case .paragraph(let text):
            prose(text)
        case .quote(let text):
            HStack(spacing: Theme.Space.md) {
                Rectangle()
                    .fill(Theme.border)
                    .frame(width: 3)
                Text(MarkdownText.attributed(text))
                    .font(Typography.reading)
                    .foregroundStyle(Theme.mutedForeground)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .rule:
            Rectangle()
                .fill(Theme.border)
                .frame(height: 1)
                .padding(.vertical, 4)
                .accessibilityHidden(true)
        case .code(let language, let code, _):
            CodeBlock(title: language.isEmpty ? nil : language, text: code)
        case .table(let table):
            MarkdownTableView(table: table)
        }
    }

    private func prose(_ text: String) -> some View {
        Text(MarkdownText.attributed(text))
            .font(Typography.reading)
            .foregroundStyle(Theme.foreground)
            .lineSpacing(3)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    static func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: return Font.system(.title3, weight: .semibold)
        case 2: return Font.system(.headline, weight: .semibold)
        default: return Typography.readingMedium.weight(.semibold)
        }
    }
}

/// A Markdown table: hairline borders, the header row in medium weight, each column aligned as the delimiter row
/// says, and horizontal scrolling when it is wider than the screen. Cells keep their inline styles.
struct MarkdownTableView: View {
    let table: MarkdownTable
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous)
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(0..<table.columnCount, id: \.self) { column in
                        cell(table.header[column], column: column, header: true, ruled: !table.rows.isEmpty)
                    }
                }
                .background(Theme.canvas)
                ForEach(Array(table.rows.enumerated()), id: \.offset) { index, row in
                    GridRow {
                        ForEach(0..<table.columnCount, id: \.self) { column in
                            cell(row[column], column: column, header: false, ruled: index < table.rows.count - 1)
                        }
                    }
                }
            }
            .clipShape(shape)
            .overlay(shape.strokeBorder(Theme.border, lineWidth: hairline))
            .padding(1)
        }
        .textSelection(.enabled)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Table, \(table.rows.count) rows")
    }

    private var hairline: CGFloat { 1 / max(displayScale, 1) }

    /// `ruled` draws the hairline under the cell; the last row has the table's border instead.
    private func cell(_ text: String, column: Int, header: Bool, ruled: Bool) -> some View {
        Text(MarkdownText.attributed(text))
            .font(header ? Typography.bodySemibold : Typography.body)
            .foregroundStyle(Theme.foreground)
            .multilineTextAlignment(textAlignment(column))
            .frame(minWidth: 64, maxWidth: 260, alignment: frameAlignment(column))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: frameAlignment(column))
            .overlay(alignment: .bottom) {
                if ruled {
                    Rectangle().fill(Theme.border).frame(height: hairline)
                }
            }
            .overlay(alignment: .trailing) {
                if column < table.columnCount - 1 {
                    Rectangle().fill(Theme.border).frame(width: hairline)
                }
            }
            .accessibilityAddTraits(header ? .isHeader : [])
    }

    private func alignment(_ column: Int) -> MarkdownTable.Alignment {
        column < table.alignments.count ? table.alignments[column] : .leading
    }

    private func frameAlignment(_ column: Int) -> Alignment {
        switch alignment(column) {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func textAlignment(_ column: Int) -> TextAlignment {
        switch alignment(column) {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}
