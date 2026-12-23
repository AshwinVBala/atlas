import Foundation
import XCTest
@testable import SeyaliCore

final class ImageAttachmentsTests: XCTestCase {
    private let base = URL(string: "http://127.0.0.1:41000")!
    private let png = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])

    func testPastesTheImageWhenTheTextBesideItIsOnlyANameOrLink() {
        XCTAssertTrue(ImageAttachments.pastesAsImage(hasImage: true, text: nil))
        XCTAssertTrue(ImageAttachments.pastesAsImage(hasImage: true, text: "  "))
        XCTAssertTrue(ImageAttachments.pastesAsImage(hasImage: true, text: "CleanShot 2026-12-23 at 09.15.02.png"))
        XCTAssertTrue(ImageAttachments.pastesAsImage(hasImage: true, text: "/Users/dev/Desktop/Screenshot.png"))
        XCTAssertTrue(ImageAttachments.pastesAsImage(hasImage: true, text: "https://example.test/chart.png"))
        XCTAssertFalse(ImageAttachments.pastesAsImage(hasImage: true, text: "First paragraph.\nSecond paragraph."))
        XCTAssertFalse(ImageAttachments.pastesAsImage(hasImage: true, text: String(repeating: "word ", count: 300)))
        XCTAssertFalse(ImageAttachments.pastesAsImage(hasImage: false, text: nil))
    }

    func testRecognizesImagesByTheirBytesAndExtensions() {
        XCTAssertEqual(ImageAttachments.detectMime(png), "image/png")
        XCTAssertEqual(ImageAttachments.detectMime(Data([0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10])), "image/jpeg")
        XCTAssertEqual(ImageAttachments.detectMime(Data("GIF89a......".utf8)), "image/gif")
        XCTAssertEqual(ImageAttachments.detectMime(Data("RIFF\u{0}\u{0}\u{0}\u{0}WEBPVP8 ".utf8)), "image/webp")
        XCTAssertEqual(ImageAttachments.detectMime(Data([0, 0, 0, 0x18] + Array("ftypheic".utf8) + [0, 0, 0, 0])), "image/heic")
        XCTAssertEqual(ImageAttachments.detectMime(Data([0, 0, 0, 0x18] + Array("ftypmp42".utf8))), nil, "a video is not an image")
        XCTAssertNil(ImageAttachments.detectMime(Data("%PDF-1.7".utf8)))
        XCTAssertNil(ImageAttachments.detectMime(Data()))

        XCTAssertEqual(ImageAttachments.mime(forExtension: "JPG"), "image/jpeg")
        XCTAssertEqual(ImageAttachments.mime(forExtension: "heic"), "image/heic")
        XCTAssertNil(ImageAttachments.mime(forExtension: "pdf"))
        XCTAssertEqual(ImageAttachments.fileExtensions, ["png", "jpg", "jpeg", "gif", "webp", "heic"])
    }

    func testPlansTheSizeAndWhetherToReencode() {
        XCTAssertTrue(ImageAttachments.fitted(width: 4032, height: 3024) == (2000, 1500))
        XCTAssertTrue(ImageAttachments.fitted(width: 1000, height: 6000) == (333, 2000))
        XCTAssertTrue(ImageAttachments.fitted(width: 800, height: 600) == (800, 600), "small images keep their size")
        XCTAssertTrue(ImageAttachments.fitted(width: 0, height: 10) == (0, 0))

        XCTAssertFalse(ImageAttachments.needsReencoding(mime: "image/png", width: 1440, height: 900, byteCount: 400_000))
        XCTAssertTrue(ImageAttachments.needsReencoding(mime: "image/heic", width: 1000, height: 800, byteCount: 300_000), "HEIC becomes JPEG")
        XCTAssertTrue(ImageAttachments.needsReencoding(mime: "image/jpeg", width: 4032, height: 3024, byteCount: 2_000_000))
        XCTAssertTrue(ImageAttachments.needsReencoding(mime: "image/png", width: 1800, height: 1800, byteCount: 6_000_000))
        XCTAssertTrue(ImageAttachments.needsReencoding(mime: "image/jpeg", width: 1200, height: 900, byteCount: 300_000, orientation: 6),
                      "a rotated phone photo is drawn upright before sending")
        XCTAssertTrue(ImageAttachments.needsReencoding(mime: "image/tiff", width: 100, height: 100, byteCount: 1_000), "a pasted TIFF becomes PNG or JPEG")
        XCTAssertEqual(ImageAttachments.maxBytes * 4 / 3, 5 * 1024 * 1024, "the largest image is 5 MiB once base64 encoded, the engine's limit")

        let photo = ImageAttachments.encodingSteps(hasAlpha: false)
        XCTAssertTrue(photo.allSatisfy { $0.format == .jpeg })
        XCTAssertEqual(photo.first, .init(format: .jpeg, maxSide: 2000, quality: 0.85))
        let screenshot = ImageAttachments.encodingSteps(hasAlpha: true)
        XCTAssertEqual(screenshot.first?.format, .png, "transparency tries PNG first")
        XCTAssertEqual(screenshot.last?.format, .jpeg, "and falls back to JPEG")
        for steps in [photo, screenshot] {
            XCTAssertTrue(zip(steps, steps.dropFirst()).allSatisfy { $1.maxSide < $0.maxSide || $1.quality < $0.quality || $1.format != $0.format },
                          "each step is smaller than the one before")
        }
    }

    func testLimitsHowManyAndHowMuch() {
        XCTAssertTrue(ImageAttachments.admit(existing: 0, adding: 3) == (3, nil))
        let crowded = ImageAttachments.admit(existing: 8, adding: 5)
        XCTAssertEqual(crowded.accepted, 2)
        XCTAssertEqual(crowded.message, "A message can have at most 10 images.")
        XCTAssertEqual(ImageAttachments.admit(existing: 10, adding: 1).accepted, 0)
        XCTAssertTrue(ImageAttachments.withinTotal([3_000_000, 3_000_000, 3_000_000]))
        XCTAssertFalse(ImageAttachments.withinTotal(Array(repeating: 3_900_000, count: 5)))
        XCTAssertNil(ImageAttachments.totalNote([1_000_000]))
        XCTAssertEqual(ImageAttachments.totalNote(Array(repeating: 3_900_000, count: 5)), "These images add up to more than 15 MB. Remove some to send.")
        XCTAssertEqual(ImageAttachments.byteLabel(512), "512 B")
        XCTAssertEqual(ImageAttachments.byteLabel(245_000), "239 KB")
        XCTAssertEqual(ImageAttachments.byteLabel(3_500_000), "3.3 MB")
    }

    func testNamesModelsThatCanSeeImagesWhenTheChosenOneCannot() {
        func option(_ id: String, images: Bool) -> ModelOption {
            ModelOption(engineRef: EngineModelRef(providerID: "paraframes", id: id),
                        automationRef: AutomationModelRef(providerId: "lpr_seyali", modelId: id), name: id, isDefault: false, acceptsImages: images)
        }
        let qwen = option("qwen3-coder", images: false)
        let options = [qwen, option("openai/gpt-5", images: true), option("openai/gpt-4.1", images: true), option("gpt-4o", images: true)]
        XCTAssertEqual(ImageAttachments.modelNote(selected: qwen, options: options, hasImages: true),
                       "qwen3-coder can't see images. Pick a model that can, such as gpt-5 or gpt-4.1.")
        XCTAssertEqual(ImageAttachments.modelNote(selected: qwen, options: [qwen, option("gpt-4o", images: true)], hasImages: true),
                       "qwen3-coder can't see images. Pick a model that can, such as gpt-4o.")
        XCTAssertEqual(ImageAttachments.modelNote(selected: qwen, options: [qwen], hasImages: true),
                       "qwen3-coder can't see images. None of your models can, so remove the images to send.")
        XCTAssertNil(ImageAttachments.modelNote(selected: qwen, options: options, hasImages: false))
        XCTAssertNil(ImageAttachments.modelNote(selected: options[1], options: options, hasImages: true))
    }

    func testSendsImagesToTheEngineAsDataURLs() async throws {
        let transport = FakeTransport()
        transport.enqueue(json: "{\"data\":{\"id\":\"msg_1\",\"type\":\"user\"}}")
        transport.enqueue(json: "{\"data\":{\"id\":\"msg_2\",\"type\":\"user\"}}")
        let client = EngineClient(baseURL: base, password: "pw", transport: transport)
        let image = ComposerImage(name: "shot.png", mime: "image/png", data: png, width: 1, height: 1)
        XCTAssertEqual(image.promptFile.uri, "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==")
        try await client.prompt(sessionID: "ses_1", text: "What is this?", files: [image.promptFile])
        try await client.prompt(sessionID: "ses_1", text: "No images")
        XCTAssertEqual(transport.recorded[0].bodyJSON, ["text": "What is this?", "files": [["uri": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", "name": "shot.png"]]])
        XCTAssertEqual(transport.recorded[1].bodyJSON, ["text": "No images"], "no files key without images")
        let raw = String(decoding: transport.recorded[0].httpBody ?? Data(), as: UTF8.self)
        XCTAssertFalse(raw.contains("\\/"), "base64 slashes are not escaped")
    }

    func testTheTranscriptShowsTheImagesOfAMessage() throws {
        let encoded = png.base64EncodedString()
        let json = #"{"data":[{"id":"msg_u","type":"user","text":"Look","time":{"created":5},"files":[{"data":"\#(encoded)","mime":"image/png","name":"shot.png","source":{"type":"inline"}}]}]}"#
        struct Page: Decodable { var data: [EngineMessage] }
        let messages = try JSONDecoder().decode(Page.self, from: Data(json.utf8)).data
        let transcript = Transcript(sessionID: "ses_1", messages: messages)
        let attachment = try XCTUnwrap(transcript.messages.first?.attachments.first)
        XCTAssertEqual(attachment.data, png)
        XCTAssertEqual(attachment.mime, "image/png")
        XCTAssertEqual(attachment.label, "shot.png")
        XCTAssertEqual(attachment.byteCount, png.count)
        XCTAssertTrue(attachment.isImage)
        XCTAssertEqual(transcript.messages.first?.text, "Look")

        var live = Transcript(sessionID: "ses_1")
        let event = try XCTUnwrap(EngineEvent.decode(#"{"id":"e1","type":"session.inbox.enqueued","created":9,"data":{"sessionID":"ses_1","inboxID":"inb_1","item":{"type":"user","delivery":"steer","payload":{"text":"","files":[{"data":"\#(encoded)","mime":"image/png","source":{"type":"inline"}}]}}}}"#))
        XCTAssertTrue(live.apply(event))
        XCTAssertEqual(live.messages.first?.attachments.map(\.data), [png])
        XCTAssertEqual(live.messages.first?.attachments.first?.label, "Image")
        XCTAssertEqual(ChatTurn.turns(live.messages).count, 1, "a message with only an image is still a turn")
    }

    func testTheConsoleDecidesWhichModelsSeeImages() throws {
        let json = #"""
        {"llmProviders":[{"id":"lpr_seyali","name":"ParaFrames","models":[
          {"id":"qwen3-coder","name":"qwen3-coder","config":{"id":"qwen3-coder","tool_call":true,"attachment":false,"modalities":{"input":["text"],"output":["text"]}}},
          {"id":"gpt-5","name":"gpt-5","config":{"id":"gpt-5","tool_call":true,"attachment":true,"modalities":{"input":["text","image"],"output":["text"]}}},
          {"id":"old","name":"old","config":{"id":"old","tool_call":true}},
          {"id":"odd","name":"odd","config":{"modalities":{"input":"image"}}}
        ]}]}
        """#
        let providers = try JSONDecoder().decode(ConsoleProviderList.self, from: Data(json.utf8)).llmProviders
        let options = ModelCatalog.options(console: providers, engine: [], defaultModelID: nil)
        XCTAssertEqual(options.map(\.acceptsImages), [false, true, false, false], "a console that does not say means text only")
        XCTAssertEqual(options.map(\.id), ["paraframes/qwen3-coder", "paraframes/gpt-5", "paraframes/old", "paraframes/odd"])

        let engine = [EngineModel(id: "gpt-5", providerID: "paraframes", name: "gpt-5", capabilities: .init(input: ["text", "image"])),
                      EngineModel(id: "qwen3-coder", providerID: "paraframes", name: "qwen3-coder", capabilities: .init(input: ["text"])),
                      EngineModel(id: "plain", providerID: "paraframes", name: "plain")]
        XCTAssertEqual(ModelCatalog.options(console: [], engine: engine, defaultModelID: nil).map(\.acceptsImages), [true, false, false],
                       "without the console, the engine's capabilities decide")
        let decoded = try JSONDecoder().decode(EngineModel.self, from: Data(#"{"id":"m","providerID":"paraframes","name":"m","capabilities":{"tools":true,"input":["text","image"],"output":["text"]}}"#.utf8))
        XCTAssertEqual(decoded.acceptsImages, true)
    }

    func testThePhoneGetsAPlaceholderAndNeverTheBytes() throws {
        let encoded = Data(repeating: 7, count: 3000).base64EncodedString()
        let message = try EngineFixture.message(#"{"id":"msg_u","type":"user","text":"Fix this layout","time":{"created":1},"files":[{"data":"\#(encoded)","mime":"image/png","name":"layout.png","source":{"type":"inline"}}]}"#)
        let page = try RunnerTranscript.page(messages: [message], input: RunnerReadInput(), title: nil, running: false, pending: nil, pendingItems: nil,
                                             completeHistory: true)
        let wire = String(decoding: try JSONEncoder().encode(page), as: UTF8.self)
        XCTAssertFalse(wire.contains(String(encoded.prefix(40))), "no image bytes in the relay")
        XCTAssertEqual(page.messages.first?.parts, [.image(mime: "image/png", name: "layout.png", bytes: 3000), .text("Fix this layout")])
        XCTAssertEqual(page.messages.first?.text, "Fix this layout")

        let read = try JSONDecoder().decode(ControllerReadResult.self, from: try JSONEncoder().encode(page))
        var conversation = ControllerConversation()
        conversation.applyNewest(read)
        let shown = try XCTUnwrap(conversation.transcript.first)
        XCTAssertEqual(shown.text, "Fix this layout")
        XCTAssertEqual(shown.attachments.map(\.label), ["layout.png"])
        XCTAssertEqual(shown.attachments.first?.byteCount, 3000)
        XCTAssertNil(shown.attachments.first?.data, "the phone shows a chip, not the picture")

        let older = try JSONDecoder().decode(ControllerPart.self, from: Data(#"{"type":"video","uri":"x"}"#.utf8))
        XCTAssertEqual(older, .unknown, "a part the phone does not know is skipped")
    }
}
