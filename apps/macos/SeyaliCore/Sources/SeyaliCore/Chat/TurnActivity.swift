import Foundation

/// What a turn is doing, in plain words, for the phone's status rows: "Running the tests", "Editing auth.ts". Never a
/// vague "Thinking": a step the agent spends reasoning reads as planning, and before the first step the chat shows
/// its typing dots instead of words.
extension ToolActivity {
    /// The step's sentence. Well-known shell commands are named by what they do ("Running the tests"); everything else
    /// keeps the tool's own sentence ("Edited auth.ts", "Ran ls -la").
    public var stepSentence: ToolSentence {
        let base = sentence
        guard ["shell", "bash"].contains(name.lowercased()), base.isCode,
              let task = ShellTask.recognize(base.detail) else { return base }
        let running = status == .preparing || status == .running
        let verb: String
        switch status {
        case .failed: verb = task.failed
        default: verb = running ? task.present : task.past
        }
        return ToolSentence(verb: verb, detail: "", isCode: false)
    }

    /// The step as one string, for VoiceOver and the live status row.
    public var stepLine: String {
        let sentence = stepSentence
        return sentence.detail.isEmpty ? sentence.verb : sentence.verb + " " + sentence.detail
    }
}

/// Shell commands common enough to name by their purpose.
struct ShellTask: Equatable {
    var present: String
    var past: String
    var failed: String

    static let tests = ShellTask(present: "Running the tests", past: "Ran the tests", failed: "Couldn't run the tests")
    static let build = ShellTask(present: "Building the project", past: "Built the project", failed: "Couldn't build the project")
    static let install = ShellTask(present: "Installing dependencies", past: "Installed dependencies", failed: "Couldn't install dependencies")
    static let lint = ShellTask(present: "Checking the code style", past: "Checked the code style", failed: "Couldn't check the code style")
    static let changes = ShellTask(present: "Looking at the changes", past: "Looked at the changes", failed: "Couldn't look at the changes")
    static let commit = ShellTask(present: "Committing the changes", past: "Committed the changes", failed: "Couldn't commit the changes")
    static let push = ShellTask(present: "Pushing the changes", past: "Pushed the changes", failed: "Couldn't push the changes")

    /// The task of a command line, judged by its first command (after `cd dir &&` and environment assignments).
    static func recognize(_ commandLine: String) -> ShellTask? {
        var words = mainCommand(commandLine)
        guard !words.isEmpty else { return nil }
        if ["npx", "bunx", "pnpx"].contains(words[0]) { words.removeFirst() }
        if ["pnpm", "npm", "yarn", "bun"].contains(words.first ?? ""), words.count > 1, ["exec", "dlx"].contains(words[1]) {
            words.removeFirst(2)
        }
        guard let tool = words.first else { return nil }
        let rest = Array(words.dropFirst())
        let first = rest.first ?? ""
        let second = rest.dropFirst().first ?? ""

        switch tool {
        case "npm", "pnpm", "yarn", "bun":
            let script = first == "run" ? second : first
            if script == "test" || script.hasPrefix("test:") || script == "t" { return .tests }
            if script == "build" || script.hasPrefix("build:") { return .build }
            if script == "lint" || script.hasPrefix("lint:") { return .lint }
            if ["install", "i", "ci", "add"].contains(script) || ((tool == "pnpm" || tool == "yarn") && rest.isEmpty) { return .install }
            return nil
        case "swift", "cargo", "go", "dotnet", "mvn", "gradle", "./gradlew", "mix", "deno":
            if first == "test" { return .tests }
            if first == "build" || first == "compile" || first == "package" { return .build }
            if first == "clippy" || first == "vet" || first == "lint" || first == "fmt" { return .lint }
            return nil
        case "pytest", "jest", "vitest", "rspec", "phpunit", "mocha", "ava", "tap", "playwright":
            if tool == "playwright" && first != "test" { return nil }
            return .tests
        case "python", "python3":
            if first == "-m", ["pytest", "unittest"].contains(second) { return .tests }
            if first == "-m", second == "pip", rest.dropFirst(2).first == "install" { return .install }
            return nil
        case "xcodebuild":
            return rest.contains("test") ? .tests : .build
        case "make":
            if first == "test" || first == "check" { return .tests }
            if first.isEmpty || first == "build" || first == "all" { return .build }
            return nil
        case "tsc":
            return .build
        case "pip", "pip3", "brew", "bundle", "pod", "composer", "gem":
            return ["install", "add"].contains(first) || (tool == "bundle" && first.isEmpty) ? .install : nil
        case "eslint", "prettier", "swiftlint", "swiftformat", "ruff", "flake8", "rubocop", "biome", "stylelint":
            return .lint
        case "git":
            switch first {
            case "status", "diff", "log", "show": return .changes
            case "commit": return .commit
            case "push": return .push
            default: return nil
            }
        default:
            return nil
        }
    }

    /// The words of the first command that does the work: `cd dir &&` and `VAR=value` prefixes are skipped.
    static func mainCommand(_ commandLine: String) -> [String] {
        let segments = commandLine.components(separatedBy: "&&").flatMap { $0.components(separatedBy: ";") }
        for segment in segments {
            var words = segment.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
            while let first = words.first, first.contains("="), !first.hasPrefix("-") { words.removeFirst() }
            guard let first = words.first else { continue }
            if first == "cd" || first == "export" { continue }
            return words
        }
        return []
    }
}

extension AgentTurn {
    /// "Worked for 7m 45s · 2 steps", the line a finished turn's steps fold into.
    public var foldedSummary: String {
        let worked = duration.map { "Worked for " + ChatTurn.formatDuration($0) } ?? "Worked"
        let count = toolCount
        if count == 0 { return worked }
        return worked + " · " + (count == 1 ? "1 step" : "\(count) steps")
    }

    /// What the agent is doing now, while the turn runs and before its reply starts: the running step in plain words,
    /// or the last finished one. Nil before the first step and once the reply streams, when the chat shows its dots
    /// or the reply growing in place.
    public var liveActivity: String? {
        guard reply.isEmpty, let last = steps.last else { return nil }
        switch last.kind {
        case .tool(let activity):
            return activity.stepLine
        case .reasoning:
            return "Planning the next step"
        case .text:
            return nil
        }
    }
}
