import XCTest
@testable import SeyaliCore

final class MarkdownDocumentTests: XCTestCase {
    func testHeadingsListsParagraphsAndRules() {
        let blocks = MarkdownDocument.blocks("""
        # Plan
        Two things to do.
        Then a second line.

        ## Steps ##
        - Read the config
          that the app loads
        - Fix the bug
            1. Write a test
            2) Run it
        ***
        > Quoted
        > twice
        After the quote
        """)
        XCTAssertEqual(blocks, [
            .heading(level: 1, text: "Plan"),
            .paragraph("Two things to do.\nThen a second line."),
            .heading(level: 2, text: "Steps"),
            .item(marker: "•", text: "Read the config\nthat the app loads", depth: 0),
            .item(marker: "•", text: "Fix the bug", depth: 0),
            .item(marker: "1.", text: "Write a test", depth: 2),
            .item(marker: "2.", text: "Run it", depth: 2),
            .rule,
            .quote("Quoted\ntwice"),
            .paragraph("After the quote"),
        ])
    }

    func testAHashWithoutASpaceIsNotAHeading() {
        XCTAssertEqual(MarkdownDocument.blocks("#hashtag and 1.5 apples"), [.paragraph("#hashtag and 1.5 apples")])
    }

    func testFencedCodeKeepsItsLinesAndLanguage() {
        let blocks = MarkdownDocument.blocks("""
        Run this:
        ```swift
        let x = 1

            indented()
        ```
        ~~~
        plain | not a table
        ~~~
        """)
        XCTAssertEqual(blocks, [
            .paragraph("Run this:"),
            .code(language: "swift", code: "let x = 1\n\n    indented()", closed: true),
            .code(language: "", code: "plain | not a table", closed: true),
        ])
    }

    func testAnUnclosedFenceWhileStreamingIsCodeSoFar() {
        XCTAssertEqual(MarkdownDocument.blocks("Here:\n```bash\nnpm test"), [
            .paragraph("Here:"),
            .code(language: "bash", code: "npm test", closed: false),
        ])
    }

    func testTablesWithAlignmentsEscapedPipesAndRaggedRows() {
        let blocks = MarkdownDocument.blocks("""
        Results:

        | File | Lines | Status |
        | :--- | ---: | :---: |
        | `a|b.ts` | 12 | ok |
        | auth.ts | 7 |
        | x \\| y | 1 | ok | extra |
        Not part of the table
        """)
        XCTAssertEqual(blocks.count, 3)
        XCTAssertEqual(blocks[0], .paragraph("Results:"))
        guard case .table(let table) = blocks[1] else { return XCTFail("expected a table") }
        XCTAssertEqual(table.header, ["File", "Lines", "Status"])
        XCTAssertEqual(table.alignments, [.leading, .trailing, .center])
        XCTAssertEqual(table.rows, [
            ["`a|b.ts`", "12", "ok"],
            ["auth.ts", "7", ""],
            ["x | y", "1", "ok"],
        ])
        XCTAssertEqual(blocks[2], .paragraph("Not part of the table"))
    }

    func testATableWithoutOuterPipes() {
        guard case .table(let table)? = MarkdownDocument.blocks("Fruit | Count\n--- | ---\nPear | 36").first else {
            return XCTFail("expected a table")
        }
        XCTAssertEqual(table.header, ["Fruit", "Count"])
        XCTAssertEqual(table.rows, [["Pear", "36"]])
    }

    func testAHeaderRowWaitsForItsDelimiterWhileStreaming() {
        XCTAssertEqual(MarkdownDocument.blocks("| File | Lines |"), [.paragraph("| File | Lines |")])
        XCTAssertEqual(MarkdownDocument.blocks("| A | B |\n| --- |\n| 1 | 2 |"), [.paragraph("| A | B |\n| --- |\n| 1 | 2 |")],
                       "a delimiter row with another column count is not a table")
    }

    func testCellsAndDelimiters() {
        XCTAssertNil(MarkdownDocument.cells("no pipes here"))
        XCTAssertEqual(MarkdownDocument.cells("|a|b|"), ["a", "b"])
        XCTAssertEqual(MarkdownDocument.delimiter("|:-:|--:|"), [.center, .trailing])
        XCTAssertNil(MarkdownDocument.delimiter("| a | --- |"))
    }
}
