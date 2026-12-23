import Foundation

// The console's cloud handoff API, as `apps/seyali-admin/docs/cloud-handoff.md` describes it. Times are epoch
// milliseconds, hashes lowercase hex sha256. Unknown fields are ignored.

/// `{ code, message }`: why a session does not move, or why a handoff failed.
public struct HandoffReason: Codable, Hashable, Sendable {
    public var code: String
    public var message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

/// What applies to this Mac: `GET` and `PUT /v1/handoff/settings`.
public struct HandoffSettings: Codable, Hashable, Sendable {
    public struct Switch: Codable, Hashable, Sendable {
        public var enabled: Bool
    }

    public struct Cloud: Codable, Hashable, Sendable {
        public var available: Bool
        public var reason: HandoffReason?
    }

    public var organization: Switch
    public var computer: Switch
    public var cloud: Cloud
    public var limits: HandoffLimits
    public var offlineMoveMs: Int64
    public var retentionMs: Int64
    public var defaultIgnores: [String]

    /// Checkpoints are saved only while the organization and this Mac allow it and the console can run cloud sessions.
    public var savesCheckpoints: Bool { organization.enabled && computer.enabled && cloud.available }

    public init(organization: Bool, computer: Bool, cloudAvailable: Bool, limits: HandoffLimits = HandoffLimits(),
                defaultIgnores: [String] = HandoffFileSet.defaultIgnores) {
        self.organization = Switch(enabled: organization)
        self.computer = Switch(enabled: computer)
        self.cloud = Cloud(available: cloudAvailable, reason: nil)
        self.limits = limits
        self.offlineMoveMs = 120_000
        self.retentionMs = 604_800_000
        self.defaultIgnores = defaultIgnores
    }
}

public struct HandoffLimits: Codable, Hashable, Sendable {
    public var maxFolderBytes: Int64
    public var maxFileBytes: Int64
    public var maxFiles: Int
    public var maxSessionBytes: Int64

    public init(maxFolderBytes: Int64 = 2_147_483_648, maxFileBytes: Int64 = 104_857_600, maxFiles: Int = 100_000,
                maxSessionBytes: Int64 = 268_435_456) {
        self.maxFolderBytes = maxFolderBytes
        self.maxFileBytes = maxFileBytes
        self.maxFiles = maxFiles
        self.maxSessionBytes = maxSessionBytes
    }
}

/// `running`, `waiting` (for the person) or `idle`.
public enum HandoffSessionStatus: String, Codable, Hashable, Sendable {
    case running, waiting, idle
}

/// The console's record for one session of this Mac.
public struct Handoff: Decodable, Hashable, Sendable {
    public enum State: Hashable, Sendable {
        case local, checkpointed, moving, cloud, returning, returned, discarded, failed
        case other(String)

        init(_ raw: String) {
            switch raw {
            case "local": self = .local
            case "checkpointed": self = .checkpointed
            case "moving": self = .moving
            case "cloud": self = .cloud
            case "returning": self = .returning
            case "returned": self = .returned
            case "discarded": self = .discarded
            case "failed": self = .failed
            default: self = .other(raw)
            }
        }

        /// The session belongs to the cloud: the Mac must not run, prompt or checkpoint it.
        public var inCloud: Bool { self == .moving || self == .cloud || self == .returning }
    }

    public struct Checkpoint: Decodable, Hashable, Sendable {
        public var checkpointId: String
        public var stepAt: Int64
        public var committedAt: Int64?
        public var files: Int
        public var bytes: Int64
    }

    public var handoffId: String
    public var workspaceId: String
    public var sessionId: String
    public var state: State
    public var sessionStatus: String?
    public var checkpoint: Checkpoint?
    public var reason: HandoffReason?
    public var error: HandoffReason?
    public var movedAt: Int64?
    public var returnReady: Bool
    public var updatedAt: Int64?
    /// Set on `GET /v1/handoff/returns` items once the package is ready.
    public var packagePath: String?

    private enum CodingKeys: String, CodingKey {
        case handoffId, workspaceId, sessionId, state, sessionStatus, checkpoint, reason, error, movedAt, returnReady, updatedAt, packagePath
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        handoffId = try container.decode(String.self, forKey: .handoffId)
        workspaceId = try container.decode(String.self, forKey: .workspaceId)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        state = State(try container.decode(String.self, forKey: .state))
        sessionStatus = try container.decodeIfPresent(String.self, forKey: .sessionStatus)
        checkpoint = try container.decodeIfPresent(Checkpoint.self, forKey: .checkpoint)
        reason = try container.decodeIfPresent(HandoffReason.self, forKey: .reason)
        error = try container.decodeIfPresent(HandoffReason.self, forKey: .error)
        movedAt = try container.decodeIfPresent(Int64.self, forKey: .movedAt)
        returnReady = try container.decodeIfPresent(Bool.self, forKey: .returnReady) ?? false
        updatedAt = try container.decodeIfPresent(Int64.self, forKey: .updatedAt)
        packagePath = try container.decodeIfPresent(String.self, forKey: .packagePath)
    }
}

/// `PUT /v1/handoff/status`.
public struct HandoffStatusReport: Encodable, Hashable, Sendable {
    public var workspaceId: String
    public var sessionId: String
    public var folderName: String
    public var status: HandoffSessionStatus
    public var lastStepAt: Int64?

    public init(workspaceId: String, sessionId: String, folderName: String, status: HandoffSessionStatus, lastStepAt: Int64?) {
        self.workspaceId = workspaceId
        self.sessionId = sessionId
        self.folderName = folderName
        self.status = status
        self.lastStepAt = lastStepAt
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(workspaceId, forKey: .workspaceId)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encode(folderName, forKey: .folderName)
        try container.encode(status, forKey: .status)
        try container.encode(lastStepAt, forKey: .lastStepAt)
    }

    private enum CodingKeys: String, CodingKey {
        case workspaceId, sessionId, folderName, status, lastStepAt
    }
}

/// One path of a checkpoint: a file with its hash, size and permission bits, or a symbolic link with its target.
public enum HandoffEntry: Codable, Hashable, Sendable {
    case file(path: String, sha256: String, size: Int64, mode: Int)
    case symlink(path: String, target: String)

    public var path: String {
        switch self {
        case .file(let path, _, _, _), .symlink(let path, _): return path
        }
    }

    public var sha256: String? {
        if case .file(_, let sha256, _, _) = self { return sha256 }
        return nil
    }

    public var size: Int64 {
        if case .file(_, _, let size, _) = self { return size }
        return 0
    }

    private enum CodingKeys: String, CodingKey {
        case path, kind, sha256, size, mode, target
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let path = try container.decode(String.self, forKey: .path)
        if try container.decode(String.self, forKey: .kind) == "symlink" {
            self = .symlink(path: path, target: try container.decode(String.self, forKey: .target))
        } else {
            self = .file(path: path, sha256: try container.decode(String.self, forKey: .sha256),
                         size: try container.decode(Int64.self, forKey: .size), mode: try container.decode(Int.self, forKey: .mode))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .file(let path, let sha256, let size, let mode):
            try container.encode(path, forKey: .path)
            try container.encode("file", forKey: .kind)
            try container.encode(sha256, forKey: .sha256)
            try container.encode(size, forKey: .size)
            try container.encode(mode, forKey: .mode)
        case .symlink(let path, let target):
            try container.encode(path, forKey: .path)
            try container.encode("symlink", forKey: .kind)
            try container.encode(target, forKey: .target)
        }
    }
}

/// `{ sha256, size }` of a session export.
public struct HandoffBlobRef: Codable, Hashable, Sendable {
    public var sha256: String
    public var size: Int64

    public init(sha256: String, size: Int64) {
        self.sha256 = sha256
        self.size = size
    }
}

/// `POST /v1/handoff/checkpoints`.
public struct HandoffBeginRequest: Encodable, Hashable, Sendable {
    public var workspaceId: String
    public var sessionId: String
    public var folderName: String
    public var sessionStatus: HandoffSessionStatus
    public var stepAt: Int64
    public var baseCheckpointId: String?
    public var git: Bool
    public var ignores: [String]
    public var session: HandoffBlobRef
    public var files: [HandoffEntry]
    public var deleted: [String]

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(workspaceId, forKey: .workspaceId)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encode(folderName, forKey: .folderName)
        try container.encode(sessionStatus, forKey: .sessionStatus)
        try container.encode(stepAt, forKey: .stepAt)
        try container.encode(baseCheckpointId, forKey: .baseCheckpointId)
        try container.encode(git, forKey: .git)
        try container.encode(ignores, forKey: .ignores)
        try container.encode(session, forKey: .session)
        try container.encode(files, forKey: .files)
        try container.encode(deleted, forKey: .deleted)
    }

    private enum CodingKeys: String, CodingKey {
        case workspaceId, sessionId, folderName, sessionStatus, stepAt, baseCheckpointId, git, ignores, session, files, deleted
    }
}

/// The `201` answer of `POST /v1/handoff/checkpoints`.
public struct HandoffBeginAnswer: Decodable, Hashable, Sendable {
    public var checkpointId: String
    public var handoffId: String
    public var missing: [String]
    public var expiresAt: Int64?
    public var files: Int
    public var bytes: Int64
}

/// `POST /v1/handoff/checkpoints/:id/commit`.
public struct HandoffCommitAnswer: Decodable, Hashable, Sendable {
    public var checkpointId: String
    public var handoff: Handoff
}

/// `PUT /v1/handoff/blobs/:sha256`.
public struct HandoffUploadAnswer: Decodable, Hashable, Sendable {
    public var sha256: String
    public var size: Int64
    public var created: Bool
}

/// `POST /v1/handoff/leave`: the Mac is quitting and asks the console to move these sessions now.
public struct HandoffLeaveRequest: Encodable, Hashable, Sendable {
    public struct Session: Encodable, Hashable, Sendable {
        public var workspaceId: String
        public var sessionId: String
        public var lastStepAt: Int64?

        public init(workspaceId: String, sessionId: String, lastStepAt: Int64?) {
            self.workspaceId = workspaceId
            self.sessionId = sessionId
            self.lastStepAt = lastStepAt
        }
    }

    public var sessions: [Session]

    public init(sessions: [Session]) {
        self.sessions = sessions
    }
}

public struct HandoffLeaveAnswer: Decodable, Hashable, Sendable {
    public struct Item: Decodable, Hashable, Sendable {
        public var workspaceId: String
        public var sessionId: String
        public var moving: Bool
        public var handoff: Handoff?
        public var reason: HandoffReason?
    }

    public var items: [Item]
}

/// A path the cloud wrote or deleted, with the checkpoint's entry it started from.
public struct HandoffChange: Decodable, Hashable, Sendable {
    public enum Action: String, Decodable, Hashable, Sendable {
        case write, delete
    }

    public enum Kind: String, Codable, Hashable, Sendable {
        case file, symlink
    }

    public struct Base: Decodable, Hashable, Sendable {
        public var kind: Kind
        public var sha256: String?
        public var target: String?

        public init(kind: Kind, sha256: String?, target: String?) {
            self.kind = kind
            self.sha256 = sha256
            self.target = target
        }
    }

    public var path: String
    public var action: Action
    public var kind: Kind?
    public var sha256: String?
    public var size: Int64?
    public var mode: Int?
    public var target: String?
    public var base: Base?

    public init(path: String, action: Action, kind: Kind? = nil, sha256: String? = nil, size: Int64? = nil, mode: Int? = nil,
                target: String? = nil, base: Base? = nil) {
        self.path = path
        self.action = action
        self.kind = kind
        self.sha256 = sha256
        self.size = size
        self.mode = mode
        self.target = target
        self.base = base
    }
}

/// `GET /v1/handoff/sessions/:id/return`: the cloud's session and its file changes.
public struct HandoffReturnPackage: Decodable, Hashable, Sendable {
    public struct Skipped: Decodable, Hashable, Sendable {
        public var path: String
        public var reason: String
    }

    public var handoffId: String
    public var workspaceId: String
    public var sessionId: String
    public var baseCheckpointId: String?
    public var createdAt: Int64?
    public var resume: Bool
    public var cloudStatus: String?
    public var continuePrompt: String?
    public var session: HandoffBlobRef
    public var changes: [HandoffChange]
    public var skipped: [Skipped]
    public var expiresAt: Int64?
}
