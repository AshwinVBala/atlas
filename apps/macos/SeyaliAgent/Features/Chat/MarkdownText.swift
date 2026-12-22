import SwiftUI

/// Markdown for agent replies: headings, bullet and numbered lists, paragraphs with inline styles and links through
/// `AttributedString(markdown:)`, and fenced code blocks drawn monospaced with a copy button.
struct MarkdownText: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MarkdownText.segments(text).enumerated()), id: \.offset) { _, segment in
                switch segment {
                case .prose(let prose):
                    ProseView(blocks: MarkdownText.blocks(prose))
                case .code(let language, let code):
                    CodeBlock(title: language.isEmpty ? nil : language, text: code)
                }
            }
        }
    }

    enum Segment: Equatable {
        case prose(String)
        case code(language: String, code: String)
    }

    enum Block: Equatable {
        case heading(String)
        case item(marker: String, text: String, depth: Int)
        case paragraph(String)
    }

    /// Splits on ``` fences. An unclosed fence (still streaming) is shown as code so far.
    static func segments(_ text: String) -> [Segment] {
        var segments: [Segment] = []
        var prose: [Substring] = []
        var code: [Substring] = []
        var language = ""
        var inCode = false
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if inCode {
                    segments.append(.code(language: language, code: code.joined(separator: "\n")))
                    code = []
                    inCode = false
                } else {
                    let joined = prose.joined(separator: "\n").trimmingCharacters(in: .newlines)
                    if !joined.isEmpty { segments.append(.prose(joined)) }
                    prose = []
                    language = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    inCode = true
                }
            } else if inCode {
                code.append(line)
            } else {
                prose.append(line)
            }
        }
        if inCode {
            segments.append(.code(language: language, code: code.joined(separator: "\n")))
        } else {
            let joined = prose.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joined.isEmpty { segments.append(.prose(joined)) }
        }
        return segments
    }

    /// Headings, list items and paragraphs of a prose segment.
    static func blocks(_ prose: String) -> [Block] {
        var blocks: [Block] = []
        var paragraph: [String] = []
        func flush() {
            if !paragraph.isEmpty {
                blocks.append(.paragraph(paragraph.joined(separator: "\n")))
                paragraph = []
            }
        }
        for rawLine in prose.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine)
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                flush()
                continue
            }
            let indent = line.prefix(while: { $0 == " " || $0 == "\t" }).count
            if let heading = MarkdownText.heading(trimmed) {
                flush()
                blocks.append(.heading(heading))
            } else if let item = MarkdownText.listItem(trimmed) {
                flush()
                blocks.append(.item(marker: item.marker, text: item.text, depth: min(indent / 2, 3)))
            } else {
                paragraph.append(trimmed)
            }
        }
        flush()
        return blocks
    }

    static func heading(_ line: String) -> String? {
        let hashes = line.prefix(while: { $0 == "#" }).count
        guard hashes > 0, hashes <= 6 else { return nil }
        let rest = line.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        return rest.trimmingCharacters(in: .whitespaces)
    }

    static func listItem(_ line: String) -> (marker: String, text: String)? {
        for bullet in ["- ", "* ", "+ "] where line.hasPrefix(bullet) {
            return ("•", String(line.dropFirst(bullet.count)))
        }
        let digits = line.prefix(while: { $0.isNumber })
        if !digits.isEmpty, digits.count <= 3 {
            let rest = line.dropFirst(digits.count)
            if rest.hasPrefix(". ") || rest.hasPrefix(") ") {
                return (String(digits) + ".", String(rest.dropFirst(2)))
            }
        }
        return nil
    }

    static func attributed(_ prose: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                              failurePolicy: .returnPartiallyParsedIfPossible)
        if let parsed = try? AttributedString(markdown: prose, options: options) { return parsed }
        return AttributedString(prose)
    }
}

/// The blocks of one prose segment at reading size.
struct ProseView: View {
    let blocks: [MarkdownText.Block]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                ProseBlockView(block: block)
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ProseBlockView: View {
    let block: MarkdownText.Block

    var body: some View {
        switch block {
        case .heading(let text):
            Text(MarkdownText.attributed(text))
                .font(Typography.readingMedium.weight(.semibold))
                .foregroundStyle(Theme.foreground)
                .padding(.top, 4)
        case .item(let marker, let text, let depth):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker)
                    .font(Typography.reading)
                    .foregroundStyle(Theme.mutedForeground)
                    .frame(minWidth: 12, alignment: .trailing)
                Text(MarkdownText.attributed(text))
                    .font(Typography.reading)
                    .foregroundStyle(Theme.foreground)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(depth) * 16 + 4)
        case .paragraph(let text):
            Text(MarkdownText.attributed(text))
                .font(Typography.reading)
                .foregroundStyle(Theme.foreground)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
