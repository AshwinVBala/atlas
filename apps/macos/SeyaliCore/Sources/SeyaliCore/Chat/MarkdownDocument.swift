import Foundation

/// A table in an agent's reply, as GitHub-flavored Markdown writes it: a header row, a delimiter row that sets each
/// column's alignment, then body rows. Every row has as many cells as the header.
public struct MarkdownTable: Hashable, Sendable {
    public enum Alignment: Hashable, Sendable {
        case leading, center, trailing
    }

    public var header: [String]
    public var alignments: [Alignment]
    public var rows: [[String]]

    public init(header: [String], alignments: [Alignment], rows: [[String]]) {
        self.header = header
        self.alignments = alignments
        self.rows = rows
    }

    public var columnCount: Int { header.count }
}

/// One block of an agent's reply, drawn by the chat views. Inline styles (bold, code spans, links) stay in the text
/// and are parsed when drawn.
public enum MarkdownBlock: Hashable, Sendable {
    case heading(level: Int, text: String)
    /// A list item. `marker` is `•` or the item's number with its period (`3.`). `depth` is 0 to 3.
    case item(marker: String, text: String, depth: Int)
    case paragraph(String)
    case quote(String)
    case rule
    /// A fenced code block. `closed` is false while the reply still streams inside it.
    case code(language: String, code: String, closed: Bool)
    case table(MarkdownTable)
}

/// Splits an agent's reply into blocks. Pure, so the rules are tested without a view, and works on a reply that is
/// still streaming: an unclosed fence is code so far, and a table whose delimiter row has not arrived is a paragraph
/// until it does.
public enum MarkdownDocument {
    public static func blocks(_ text: String) -> [MarkdownBlock] {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var quote: [String] = []
        var index = 0

        func flush() {
            if !paragraph.isEmpty {
                blocks.append(.paragraph(paragraph.joined(separator: "\n")))
                paragraph = []
            }
            if !quote.isEmpty {
                blocks.append(.quote(quote.joined(separator: "\n")))
                quote = []
            }
        }

        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if let fence = fence(trimmed) {
                flush()
                var code: [String] = []
                var closed = false
                index += 1
                while index < lines.count {
                    let inner = lines[index]
                    if inner.trimmingCharacters(in: .whitespaces).hasPrefix(fence.marker) && closes(inner, fence.marker) {
                        closed = true
                        index += 1
                        break
                    }
                    code.append(inner)
                    index += 1
                }
                blocks.append(.code(language: fence.language, code: code.joined(separator: "\n"), closed: closed))
                continue
            }

            if trimmed.isEmpty {
                flush()
                index += 1
                continue
            }

            if index + 1 < lines.count, let header = cells(trimmed), let alignments = delimiter(lines[index + 1].trimmingCharacters(in: .whitespaces)),
               alignments.count == header.count {
                flush()
                var rows: [[String]] = []
                index += 2
                while index < lines.count {
                    let row = lines[index].trimmingCharacters(in: .whitespaces)
                    guard !row.isEmpty, row.contains("|"), let values = cells(row) else { break }
                    rows.append(fit(values, to: header.count))
                    index += 1
                }
                blocks.append(.table(MarkdownTable(header: header, alignments: alignments, rows: rows)))
                continue
            }

            if let heading = heading(trimmed) {
                flush()
                blocks.append(.heading(level: heading.level, text: heading.text))
            } else if isRule(trimmed) {
                flush()
                blocks.append(.rule)
            } else if trimmed.hasPrefix(">") {
                if !paragraph.isEmpty {
                    blocks.append(.paragraph(paragraph.joined(separator: "\n")))
                    paragraph = []
                }
                quote.append(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces))
            } else if let item = listItem(trimmed) {
                flush()
                let indent = line.prefix(while: { $0 == " " || $0 == "\t" }).reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
                blocks.append(.item(marker: item.marker, text: item.text, depth: min(indent / 2, 3)))
            } else if case .item(let marker, let text, let depth)? = blocks.last, paragraph.isEmpty, quote.isEmpty,
                      line.hasPrefix("  ") || line.hasPrefix("\t") {
                blocks[blocks.count - 1] = .item(marker: marker, text: text + "\n" + trimmed, depth: depth)
            } else {
                if !quote.isEmpty { flush() }
                paragraph.append(trimmed)
            }
            index += 1
        }
        flush()
        return blocks
    }

    // MARK: Lines

    static func fence(_ trimmed: String) -> (marker: String, language: String)? {
        for marker in ["```", "~~~"] where trimmed.hasPrefix(marker) {
            let run = trimmed.prefix(while: { $0 == marker.first })
            let language = String(trimmed.dropFirst(run.count)).trimmingCharacters(in: .whitespaces)
            if marker == "```" && language.contains("`") { return nil }
            return (String(run), language.split(separator: " ").first.map(String.init) ?? "")
        }
        return nil
    }

    static func closes(_ line: String, _ marker: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard let first = marker.first else { return false }
        let run = trimmed.prefix(while: { $0 == first })
        return run.count >= marker.count && trimmed.dropFirst(run.count).trimmingCharacters(in: .whitespaces).isEmpty
    }

    static func heading(_ line: String) -> (level: Int, text: String)? {
        let hashes = line.prefix(while: { $0 == "#" }).count
        guard hashes > 0, hashes <= 6 else { return nil }
        let rest = line.dropFirst(hashes)
        guard rest.isEmpty || rest.first == " " else { return nil }
        var text = rest.trimmingCharacters(in: .whitespaces)
        let closing = text.reversed().prefix(while: { $0 == "#" }).count
        if closing > 0, closing == text.count || text.dropLast(closing).last == " " {
            text = String(text.dropLast(closing)).trimmingCharacters(in: .whitespaces)
        }
        return (hashes, text)
    }

    static func isRule(_ line: String) -> Bool {
        let compact = line.replacingOccurrences(of: " ", with: "")
        guard compact.count >= 3, let first = compact.first, "-*_".contains(first) else { return false }
        return compact.allSatisfy { $0 == first }
    }

    static func listItem(_ line: String) -> (marker: String, text: String)? {
        for bullet in ["- ", "* ", "+ "] where line.hasPrefix(bullet) {
            return ("•", String(line.dropFirst(bullet.count)).trimmingCharacters(in: .whitespaces))
        }
        let digits = line.prefix(while: { $0.isASCII && $0.isNumber })
        if !digits.isEmpty, digits.count <= 3 {
            let rest = line.dropFirst(digits.count)
            if rest.hasPrefix(". ") || rest.hasPrefix(") ") {
                return (String(digits) + ".", String(rest.dropFirst(2)).trimmingCharacters(in: .whitespaces))
            }
        }
        return nil
    }

    // MARK: Tables

    /// The cells of a table row, or nil when the line has no unescaped `|` outside code spans. Leading and trailing
    /// pipes are optional; `\|` is a literal pipe.
    static func cells(_ line: String) -> [String]? {
        var cells: [String] = []
        var current = ""
        var sawPipe = false
        var inCode = false
        var escaped = false
        for character in line {
            if escaped {
                current.append(character == "|" ? "|" : "\\")
                if character != "|" { current.append(character) }
                escaped = false
                continue
            }
            switch character {
            case "\\":
                escaped = true
            case "`":
                inCode.toggle()
                current.append(character)
            case "|" where !inCode:
                sawPipe = true
                cells.append(current)
                current = ""
            default:
                current.append(character)
            }
        }
        if escaped { current.append("\\") }
        guard sawPipe else { return nil }
        cells.append(current)
        if line.hasPrefix("|") { cells.removeFirst() }
        if line.hasSuffix("|") && !line.hasSuffix("\\|") && !cells.isEmpty { cells.removeLast() }
        let trimmed = cells.map { $0.trimmingCharacters(in: .whitespaces) }
        return trimmed.isEmpty ? nil : trimmed
    }

    /// The alignments of a delimiter row (`| :--- | :---: | ---: |`), or nil when the line is not one.
    static func delimiter(_ line: String) -> [MarkdownTable.Alignment]? {
        guard line.contains("-"), let parts = cells(line) else { return nil }
        var alignments: [MarkdownTable.Alignment] = []
        for part in parts {
            let leading = part.hasPrefix(":")
            let trailing = part.hasSuffix(":")
            let dashes = part.dropFirst(leading ? 1 : 0).dropLast(trailing && part.count > 1 ? 1 : 0)
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            alignments.append(leading && trailing ? .center : (trailing ? .trailing : .leading))
        }
        return alignments
    }

    static func fit(_ values: [String], to count: Int) -> [String] {
        if values.count >= count { return Array(values.prefix(count)) }
        return values + Array(repeating: "", count: count - values.count)
    }
}
