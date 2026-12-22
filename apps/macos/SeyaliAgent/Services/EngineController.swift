import AppKit
import Foundation
import Observation
import SeyaliCore

/// Starts the bundled `seyali` engine, waits until it answers, restarts it when it crashes and stops it on quit.
///
/// The engine runs in stdio mode: it exits as soon as its standard input closes, so it stops with the app even when
/// the app is force-quit. Its output goes to `~/Library/Logs/Seyali Agent/engine.log`.
@Observable
@MainActor
final class EngineController {
    enum State: Equatable {
        case stopped
        case starting
        case running(version: String)
        case failed(String)
    }

    private(set) var state: State = .stopped
    private(set) var client: EngineClient?
    /// Bumped each time a new engine is ready, so views reload sessions and reconnect the event stream.
    private(set) var generation = 0

    @ObservationIgnored private var process: Process?
    @ObservationIgnored private var stdinPipe: Pipe?
    @ObservationIgnored private var configuration: EngineProcessConfiguration?
    @ObservationIgnored private var stopping = false
    @ObservationIgnored private var crashTimes: [Date] = []
    @ObservationIgnored private var log: FileHandle?
    private let outputBuffer = LineBuffer()

    static let logFile = AppSettings.logDirectory.appendingPathComponent("engine.log")

    /// The `seyali` binary the build copies into `Contents/MacOS`.
    static func bundledExecutable() -> URL? {
        #if DEBUG
        if let override = ProcessInfo.processInfo.environment["SEYALI_ENGINE_PATH"], !override.isEmpty {
            return URL(fileURLWithPath: override)
        }
        #endif
        if let url = Bundle.main.url(forAuxiliaryExecutable: "seyali") { return url }
        let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/seyali")
        return FileManager.default.isExecutableFile(atPath: helper.path) ? helper : nil
    }

    var isRunning: Bool {
        if case .running = state { return true }
        return false
    }

    func start(console: URL, apiKey: String, workingDirectory: String?) {
        guard let executable = EngineController.bundledExecutable() else {
            state = .failed("Seyali Agent is missing its engine. Reinstall the app, or for a development build run `make cli` and build again.")
            return
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let folder = workingDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) } ?? home
        let configuration = EngineProcessConfiguration(
            executable: executable,
            console: console,
            apiKey: apiKey,
            password: EngineProcessConfiguration.randomPassword(),
            supportDirectory: AppSettings.engineSupportDirectory,
            homeDirectory: home,
            temporaryDirectory: FileManager.default.temporaryDirectory,
            workingDirectory: folder,
            userName: NSUserName(),
            shell: ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        )
        self.configuration = configuration
        crashTimes = []
        launch()
    }

    func restart() {
        guard configuration != nil else { return }
        terminate()
        crashTimes = []
        launch()
    }

    func stop() {
        configuration = nil
        terminate()
        state = .stopped
        client = nil
    }

    private func launch() {
        guard let configuration = configuration else { return }
        stopping = false
        state = .starting
        client = nil
        do {
            for directory in configuration.directories {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            }
            openLog()
            let process = Process()
            process.executableURL = configuration.executable
            process.arguments = configuration.arguments
            process.environment = configuration.environment
            process.currentDirectoryURL = configuration.workingDirectory
            let input = Pipe()
            let output = Pipe()
            let errors = Pipe()
            process.standardInput = input
            process.standardOutput = output
            process.standardError = errors
            let buffer = outputBuffer
            buffer.reset()
            let logHandle = log
            output.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard !data.isEmpty else {
                    handle.readabilityHandler = nil
                    return
                }
                logHandle?.write(data)
                for line in buffer.append(data) {
                    if let url = EngineProcessConfiguration.listeningURL(fromLine: line) {
                        Task { @MainActor [weak self] in self?.announced(url, password: configuration.password, process: process) }
                    }
                }
            }
            errors.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                if data.isEmpty {
                    handle.readabilityHandler = nil
                } else {
                    logHandle?.write(data)
                }
            }
            process.terminationHandler = { [weak self] finished in
                let status = finished.terminationStatus
                Task { @MainActor [weak self] in self?.exited(finished, status: status) }
            }
            writeLog("Starting \(configuration.executable.path) \(configuration.arguments.joined(separator: " "))\n")
            try process.run()
            self.process = process
            self.stdinPipe = input
            let launched = process
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 60_000_000_000)
                guard let self = self, self.process === launched, self.state == .starting else { return }
                self.writeLog("The engine did not start within 60 seconds.\n")
                self.state = .failed("The engine did not start. See the engine log.")
                self.terminate()
            }
        } catch {
            state = .failed("The engine could not start: \(error.localizedDescription)")
        }
    }

    private func announced(_ url: URL, password: String, process: Process) {
        guard self.process === process, state == .starting else { return }
        let client = EngineClient(baseURL: url, password: password)
        Task { @MainActor [weak self] in
            for attempt in 0..<40 {
                guard let self = self, self.process === process else { return }
                do {
                    let info = try await client.info()
                    guard info.pid == Int(process.processIdentifier) else {
                        self.state = .failed("Another program answered on the engine's address.")
                        self.terminate()
                        return
                    }
                    self.client = client
                    self.generation += 1
                    self.state = .running(version: info.version)
                    self.writeLog("Engine \(info.version) is ready at \(url.absoluteString)\n")
                    return
                } catch {
                    if attempt == 39 {
                        self.state = .failed("The engine did not answer: \(error.localizedDescription)")
                        return
                    }
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
            }
        }
    }

    private func exited(_ finished: Process, status: Int32) {
        guard finished === process else { return }
        process = nil
        stdinPipe = nil
        client = nil
        writeLog("Engine exited with status \(status)\n")
        if stopping || configuration == nil { return }
        let now = Date()
        crashTimes = crashTimes.filter { now.timeIntervalSince($0) < 300 } + [now]
        if crashTimes.count > 5 {
            state = .failed("The engine keeps stopping (status \(status)). See the engine log, then restart it from the Account page.")
            return
        }
        state = .starting
        let delay = UInt64(min(16, 1 << (crashTimes.count - 1))) * 1_000_000_000
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard let self = self, !self.stopping, self.process == nil, self.configuration != nil else { return }
            self.launch()
        }
    }

    /// Closes the engine's input, which makes it exit; terminates it if it is still running two seconds later.
    private func terminate() {
        stopping = true
        guard let process = process else { return }
        self.process = nil
        try? stdinPipe?.fileHandleForWriting.close()
        stdinPipe = nil
        if process.isRunning {
            DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
                if process.isRunning { process.terminate() }
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 6) {
                if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            }
        }
    }

    /// Called when the app quits.
    func shutdown() {
        configuration = nil
        guard let process = process else { return }
        stopping = true
        self.process = nil
        try? stdinPipe?.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
    }

    private func openLog() {
        if log != nil { return }
        let file = EngineController.logFile
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let size = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? NSNumber, size.intValue > 10_000_000 {
            let previous = file.deletingPathExtension().appendingPathExtension("previous.log")
            try? FileManager.default.removeItem(at: previous)
            try? FileManager.default.moveItem(at: file, to: previous)
        }
        if !FileManager.default.fileExists(atPath: file.path) {
            _ = FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        log = try? FileHandle(forWritingTo: file)
        _ = try? log?.seekToEnd()
    }

    private func writeLog(_ text: String) {
        let stamp = ISO8601DateFormatter().string(from: Date())
        log?.write(Data("[\(stamp)] \(text)".utf8))
    }
}

/// Splits engine output into lines across reads. Used from the pipe's background queue.
final class LineBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = Data()

    func reset() {
        lock.lock()
        pending = Data()
        lock.unlock()
    }

    func append(_ data: Data) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        pending.append(data)
        var lines: [String] = []
        while let newline = pending.firstIndex(of: 0x0A) {
            let line = pending[pending.startIndex..<newline]
            lines.append(String(decoding: line, as: UTF8.self))
            pending.removeSubrange(pending.startIndex...newline)
        }
        if pending.count > 65_536 { pending.removeAll() }
        return lines
    }
}
