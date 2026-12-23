import Foundation

/// Images a person attaches to a message: what the composer accepts, how big they may be, how they are re-encoded
/// and how they reach the engine. Pure rules, so the app target only decodes and encodes pixels.
///
/// The limits follow the engine's own (`packages/core/src/image.ts`): it keeps images within 2000 pixels on a side
/// and 5 MiB of base64, and refuses a larger one when it cannot resize it. Seyali Guard accepts requests up to 32 MB.
public enum ImageAttachments {
    /// Longest side after downscaling, in pixels.
    public static let maxSide = 2000
    /// Largest image sent, in bytes: 5 MiB once base64 encoded.
    public static let maxBytes = 5 * 1024 * 1024 / 4 * 3
    /// Images in one message.
    public static let maxCount = 10
    /// All images of one message together, in bytes.
    public static let maxTotalBytes = 15 * 1024 * 1024

    /// File name extensions the picker, drops and pastes accept.
    public static let fileExtensions = ["png", "jpg", "jpeg", "gif", "webp", "heic"]

    /// Types the engine and the providers read as they are. Anything else (HEIC) becomes JPEG first.
    public static let sendableMimes: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp"]

    /// The type a file name extension stands for, or nil when it is not an image the composer takes.
    /// Whether ⌘V should attach the clipboard's image rather than paste its text. Screenshot tools and browsers put a
    /// file name, path or link next to the picture, so text alone doesn't mean the person copied text: only text with
    /// more than one line, or longer than a path would be, keeps the paste as text.
    public static func pastesAsImage(hasImage: Bool, text: String?) -> Bool {
        guard hasImage else { return false }
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return true }
        return !text.contains(where: \.isNewline) && text.count <= 1024
    }

    public static func mime(forExtension ext: String) -> String? {
        switch ext.lowercased() {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "heic", "heif": return "image/heic"
        default: return nil
        }
    }

    /// The image type from the first bytes, whatever the file is called. Nil for anything that is not an image the
    /// composer takes.
    public static func detectMime(_ data: Data) -> String? {
        let bytes = [UInt8](data.prefix(16))
        func starts(_ prefix: [UInt8], at offset: Int = 0) -> Bool {
            bytes.count >= offset + prefix.count && Array(bytes[offset..<(offset + prefix.count)]) == prefix
        }
        if starts([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return "image/png" }
        if starts([0xFF, 0xD8, 0xFF]) { return "image/jpeg" }
        if starts(Array("GIF87a".utf8)) || starts(Array("GIF89a".utf8)) { return "image/gif" }
        if starts(Array("RIFF".utf8)) && starts(Array("WEBP".utf8), at: 8) { return "image/webp" }
        if starts(Array("ftyp".utf8), at: 4) {
            let brand = String(decoding: bytes[8..<min(12, bytes.count)], as: UTF8.self)
            if ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].contains(brand) { return "image/heic" }
        }
        return nil
    }

    /// The size an image is drawn at so its longest side is at most `maxSide`, keeping its proportions.
    public static func fitted(width: Int, height: Int, maxSide: Int = ImageAttachments.maxSide) -> (width: Int, height: Int) {
        guard width > 0, height > 0 else { return (0, 0) }
        let longest = max(width, height)
        guard longest > maxSide else { return (width, height) }
        let scale = Double(maxSide) / Double(longest)
        return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
    }

    /// True when the original bytes cannot be sent as they are: a type providers do not read, too many pixels, too
    /// many bytes, or an EXIF orientation (other than 1, upright) that a model might not apply.
    public static func needsReencoding(mime: String, width: Int, height: Int, byteCount: Int, orientation: Int = 1) -> Bool {
        !sendableMimes.contains(mime) || max(width, height) > maxSide || byteCount > maxBytes || orientation != 1
    }

    /// One way to re-encode an image, tried in order until the result fits `maxBytes`.
    public struct EncodingStep: Hashable, Sendable {
        public enum Format: String, Hashable, Sendable {
            case png
            case jpeg

            public var mime: String { self == .png ? "image/png" : "image/jpeg" }
            public var fileExtension: String { self == .png ? "png" : "jpg" }
        }

        public var format: Format
        public var maxSide: Int
        /// JPEG quality from 0 to 1; ignored for PNG.
        public var quality: Double
    }

    /// The encodings to try for an image that needs re-encoding. Images with transparency try PNG first so screenshots
    /// keep their edges, then JPEG like photos; each step is smaller than the one before.
    public static func encodingSteps(hasAlpha: Bool) -> [EncodingStep] {
        let jpeg = [EncodingStep(format: .jpeg, maxSide: maxSide, quality: 0.85),
                    EncodingStep(format: .jpeg, maxSide: maxSide, quality: 0.7),
                    EncodingStep(format: .jpeg, maxSide: 1600, quality: 0.7),
                    EncodingStep(format: .jpeg, maxSide: 1200, quality: 0.6),
                    EncodingStep(format: .jpeg, maxSide: 1024, quality: 0.5)]
        guard hasAlpha else { return jpeg }
        return [EncodingStep(format: .png, maxSide: maxSide, quality: 1),
                EncodingStep(format: .png, maxSide: 1600, quality: 1)] + jpeg
    }

    /// `data:<mime>;base64,<bytes>`, the form the engine's prompt takes inline files in.
    public static func dataURL(mime: String, data: Data) -> String {
        "data:\(mime);base64,\(data.base64EncodedString())"
    }

    /// What adding `adding` images to `existing` ones may take, and why the rest were left out.
    public static func admit(existing: Int, adding: Int) -> (accepted: Int, message: String?) {
        let room = max(0, maxCount - existing)
        guard adding > room else { return (adding, nil) }
        return (room, "A message can have at most \(maxCount) images.")
    }

    /// True when the images together are small enough to send in one message.
    public static func withinTotal(_ byteCounts: [Int]) -> Bool {
        byteCounts.reduce(0, +) <= maxTotalBytes
    }

    /// The note under the composer when the images together are too large to send. Nil when they fit.
    public static func totalNote(_ byteCounts: [Int]) -> String? {
        guard !withinTotal(byteCounts) else { return nil }
        return "These images add up to more than \(maxTotalBytes / 1024 / 1024) MB. Remove some to send."
    }

    /// The note under the composer when the chosen model cannot read the attached images, naming models that can.
    /// Nil when there are no images or the model reads them.
    public static func modelNote(selected: ModelOption?, options: [ModelOption], hasImages: Bool) -> String? {
        guard hasImages, let selected = selected, !selected.acceptsImages else { return nil }
        let able = options.filter(\.acceptsImages).prefix(2).map(\.shortName)
        let start = "\(selected.shortName) can't see images."
        switch able.count {
        case 0: return start + " None of your models can, so remove the images to send."
        case 1: return start + " Pick a model that can, such as \(able[0])."
        default: return start + " Pick a model that can, such as \(able[0]) or \(able[1])."
        }
    }

    /// A short size for a chip, e.g. "240 KB".
    public static func byteLabel(_ bytes: Int) -> String {
        if bytes >= 1024 * 1024 { return String(format: "%.1f MB", Double(bytes) / 1_048_576) }
        if bytes >= 1024 { return "\(Int((Double(bytes) / 1024).rounded())) KB" }
        return "\(bytes) B"
    }
}

/// An image ready to send: re-encoded if it had to be, with its type and size.
public struct ComposerImage: Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var mime: String
    public var data: Data
    public var width: Int
    public var height: Int

    public init(id: String = UUID().uuidString, name: String, mime: String, data: Data, width: Int, height: Int) {
        self.id = id
        self.name = name
        self.mime = mime
        self.data = data
        self.width = width
        self.height = height
    }

    public var promptFile: EnginePromptFile {
        EnginePromptFile(uri: ImageAttachments.dataURL(mime: mime, data: data), name: name)
    }
}

/// One file of `POST /api/session/:id/prompt` (`PromptInput.FileAttachment`): a `data:` or `file:` URL, its name, and
/// for a file mentioned in the text, where (`@src/auth.ts`).
public struct EnginePromptFile: Codable, Hashable, Sendable {
    public var uri: String
    public var name: String?
    public var mention: EnginePromptMention?

    public init(uri: String, name: String?, mention: EnginePromptMention? = nil) {
        self.uri = uri
        self.name = name
        self.mention = mention
    }
}

/// Where an attachment is named in the prompt text (`Prompt.Mention`): UTF-16 offsets, as JavaScript counts them.
public struct EnginePromptMention: Codable, Hashable, Sendable {
    public var start: Int
    public var end: Int
    public var text: String

    public init(start: Int, end: Int, text: String) {
        self.start = start
        self.end = end
        self.text = text
    }
}

/// An agent mentioned as `@name` (`Prompt.AgentAttachment`): a hint for the model to hand work to it.
public struct EnginePromptAgent: Codable, Hashable, Sendable {
    public var name: String
    public var mention: EnginePromptMention?

    public init(name: String, mention: EnginePromptMention? = nil) {
        self.name = name
        self.mention = mention
    }
}

/// A skill to load with the message (`PromptInput.SkillAttachment`); the engine adds its instructions.
public struct EnginePromptSkill: Codable, Hashable, Sendable {
    public var id: String
    public var mention: EnginePromptMention?

    public init(id: String, mention: EnginePromptMention? = nil) {
        self.id = id
        self.mention = mention
    }
}

/// The body of `POST /api/session/:id/prompt` and, with `name`, of `/command` (`PromptInput.Prompt`). Empty lists
/// are left out.
public struct EnginePrompt: Encodable, Hashable, Sendable {
    public var text: String
    public var files: [EnginePromptFile]
    public var agents: [EnginePromptAgent]
    public var skills: [EnginePromptSkill]

    public init(text: String, files: [EnginePromptFile] = [], agents: [EnginePromptAgent] = [], skills: [EnginePromptSkill] = []) {
        self.text = text
        self.files = files
        self.agents = agents
        self.skills = skills
    }

    private enum CodingKeys: String, CodingKey { case text, files, agents, skills }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(text, forKey: .text)
        if !files.isEmpty { try container.encode(files, forKey: .files) }
        if !agents.isEmpty { try container.encode(agents, forKey: .agents) }
        if !skills.isEmpty { try container.encode(skills, forKey: .skills) }
    }
}

/// A file on a message in the transcript. On the Mac it carries the bytes; from the phone's relay only what it is.
public struct TranscriptAttachment: Identifiable, Hashable, Sendable {
    public var id: String
    public var mime: String
    public var name: String?
    public var byteCount: Int?
    public var data: Data?

    public init(id: String, mime: String, name: String?, byteCount: Int?, data: Data?) {
        self.id = id
        self.mime = mime
        self.name = name
        self.byteCount = byteCount
        self.data = data
    }

    public var isImage: Bool { mime.lowercased().hasPrefix("image/") }

    /// "Image", "screenshot.png" or "report.pdf", for a chip without the picture.
    public var label: String {
        if let name = name, !name.isEmpty { return name }
        return isImage ? "Image" : "File"
    }
}

/// `{data, mime, name}` of a user message's `files` in the engine, or of an inbox item's payload.
struct EngineFile: Decodable, Hashable, Sendable {
    var data: String?
    var mime: String
    var name: String?
    var uri: String?
    var bytes: Int?

    func attachment(id: String) -> TranscriptAttachment {
        let decoded = data.flatMap { Data(base64Encoded: $0) }
        return TranscriptAttachment(id: id, mime: mime, name: name, byteCount: decoded?.count ?? bytes, data: decoded)
    }

    static func attachments(_ files: [EngineFile], messageID: String) -> [TranscriptAttachment] {
        files.enumerated().map { index, file in file.attachment(id: "\(messageID)-file-\(index)") }
    }
}
