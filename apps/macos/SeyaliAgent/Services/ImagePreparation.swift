import AppKit
import CoreGraphics
import Foundation
import ImageIO
import SeyaliCore
import UniformTypeIdentifiers

/// Turns a picked, dropped or pasted image into one the composer can send, with ImageIO: originals that are small
/// enough go as they are; anything else is drawn upright, scaled to at most 2000 pixels on a side and written as PNG
/// (transparent images) or JPEG until it fits. The rules are `ImageAttachments` in SeyaliCore.
enum ImagePreparation {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// Reads an image file. Only the types the composer offers are opened.
    static func prepare(fileAt url: URL) throws -> ComposerImage {
        guard ImageAttachments.mime(forExtension: url.pathExtension) != nil else {
            throw Failure(message: "\(url.lastPathComponent) is not a PNG, JPEG, GIF, WebP or HEIC image.")
        }
        let data: Data
        do {
            data = try Data(contentsOf: url, options: .mappedIfSafe)
        } catch {
            throw Failure(message: "\(url.lastPathComponent) could not be read.")
        }
        return try prepare(data: data, name: url.lastPathComponent)
    }

    /// Prepares image bytes, e.g. from the pasteboard. `name` is shown on the chip and sent to the engine.
    static func prepare(data: Data, name: String) throws -> ComposerImage {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else {
            throw Failure(message: "\(name) is not an image this Mac can open.")
        }
        let width = (properties[kCGImagePropertyPixelWidth] as? Int) ?? 0
        let height = (properties[kCGImagePropertyPixelHeight] as? Int) ?? 0
        let orientation = (properties[kCGImagePropertyOrientation] as? Int) ?? 1
        let hasAlpha = (properties[kCGImagePropertyHasAlpha] as? Bool) ?? false
        guard width > 0, height > 0 else { throw Failure(message: "\(name) is empty.") }
        let mime = ImageAttachments.detectMime(data) ?? "image/unknown"
        if !ImageAttachments.needsReencoding(mime: mime, width: width, height: height, byteCount: data.count, orientation: orientation) {
            return ComposerImage(name: name, mime: mime, data: data, width: width, height: height)
        }
        for step in ImageAttachments.encodingSteps(hasAlpha: hasAlpha) {
            guard let image = drawn(source, maxSide: step.maxSide), let encoded = encode(image, step: step) else { continue }
            if encoded.count <= ImageAttachments.maxBytes {
                return ComposerImage(name: renamed(name, to: step.format), mime: step.format.mime, data: encoded, width: image.width, height: image.height)
            }
        }
        throw Failure(message: "\(name) is too large to send, even made smaller.")
    }

    /// A small upright picture for chips and bubbles, at most `maxPixels` on a side.
    static func thumbnail(_ data: Data, maxPixels: Int) -> NSImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), let image = drawn(source, maxSide: maxPixels) else { return nil }
        return NSImage(cgImage: image, size: NSSize(width: image.width, height: image.height))
    }

    /// The image drawn upright, its longest side at most `maxSide` (never enlarged).
    private static func drawn(_ source: CGImageSource, maxSide: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static func encode(_ image: CGImage, step: ImageAttachments.EncodingStep) -> Data? {
        let output = NSMutableData()
        let type = step.format == .png ? UTType.png : UTType.jpeg
        guard let destination = CGImageDestinationCreateWithData(output as CFMutableData, type.identifier as CFString, 1, nil) else { return nil }
        let options: [CFString: Any] = step.format == .jpeg ? [kCGImageDestinationLossyCompressionQuality: step.quality] : [:]
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return Data(referencing: output)
    }

    private static func renamed(_ name: String, to format: ImageAttachments.EncodingStep.Format) -> String {
        let base = (name as NSString).deletingPathExtension
        return (base.isEmpty ? "image" : base) + "." + format.fileExtension
    }
}

/// Thumbnails drawn once per attachment, so scrolling the transcript does not decode full images again.
@MainActor
final class ThumbnailCache {
    static let shared = ThumbnailCache()
    private let cache = NSCache<NSString, NSImage>()

    func image(id: String, data: Data, maxPixels: Int) -> NSImage? {
        let key = "\(id)@\(maxPixels)" as NSString
        if let cached = cache.object(forKey: key) { return cached }
        guard let image = ImagePreparation.thumbnail(data, maxPixels: maxPixels) else { return nil }
        cache.setObject(image, forKey: key)
        return image
    }
}
