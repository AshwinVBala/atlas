using System.Text.Json;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Tests;

public sealed class ImageAttachmentsTests
{
    private static readonly Uri Base = new("http://127.0.0.1:41000");
    private static readonly byte[] Png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

    [Fact]
    public void PastesTheImageWhenTheTextBesideItIsOnlyANameOrLink()
    {
        Assert.True(ImageAttachments.PastesAsImage(true, null));
        Assert.True(ImageAttachments.PastesAsImage(true, "  "));
        Assert.True(ImageAttachments.PastesAsImage(true, "Screenshot 2026-12-23 091502.png"));
        Assert.True(ImageAttachments.PastesAsImage(true, @"C:\Users\dev\Pictures\Screenshots\Screenshot.png"));
        Assert.True(ImageAttachments.PastesAsImage(true, "https://example.test/chart.png"));
        Assert.False(ImageAttachments.PastesAsImage(true, "First paragraph.\r\nSecond paragraph."));
        Assert.False(ImageAttachments.PastesAsImage(true, string.Concat(Enumerable.Repeat("word ", 300))));
        Assert.False(ImageAttachments.PastesAsImage(false, null));
    }

    [Fact]
    public void RecognizesImagesByTheirBytesAndExtensions()
    {
        Assert.Equal("image/png", ImageAttachments.DetectMime(Png));
        Assert.Equal("image/jpeg", ImageAttachments.DetectMime([0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10]));
        Assert.Equal("image/gif", ImageAttachments.DetectMime("GIF89a......"u8));
        Assert.Equal("image/webp", ImageAttachments.DetectMime("RIFF\0\0\0\0WEBPVP8 "u8));
        Assert.Equal("image/heic", ImageAttachments.DetectMime([0, 0, 0, 0x18, .. "ftypheic"u8, 0, 0, 0, 0]));
        Assert.Null(ImageAttachments.DetectMime([0, 0, 0, 0x18, .. "ftypmp42"u8]));
        Assert.Null(ImageAttachments.DetectMime("%PDF-1.7"u8));
        Assert.Null(ImageAttachments.DetectMime([]));
        Assert.Equal("image/jpeg", ImageAttachments.MimeForExtension("JPG"));
        Assert.Equal("image/jpeg", ImageAttachments.MimeForExtension(".jpeg"));
        Assert.Equal("image/heic", ImageAttachments.MimeForExtension("heic"));
        Assert.Null(ImageAttachments.MimeForExtension("pdf"));
        Assert.Equal(["png", "jpg", "jpeg", "gif", "webp", "heic"], ImageAttachments.FileExtensions);
    }

    [Fact]
    public void PlansTheSizeAndWhetherToReencode()
    {
        Assert.Equal((2000, 1500), ImageAttachments.Fitted(4032, 3024));
        Assert.Equal((333, 2000), ImageAttachments.Fitted(1000, 6000));
        Assert.Equal((800, 600), ImageAttachments.Fitted(800, 600));
        Assert.Equal((0, 0), ImageAttachments.Fitted(0, 10));
        Assert.False(ImageAttachments.NeedsReencoding("image/png", 1440, 900, 400_000));
        Assert.True(ImageAttachments.NeedsReencoding("image/heic", 1000, 800, 300_000));
        Assert.True(ImageAttachments.NeedsReencoding("image/jpeg", 4032, 3024, 2_000_000));
        Assert.True(ImageAttachments.NeedsReencoding("image/png", 1800, 1800, 6_000_000));
        Assert.True(ImageAttachments.NeedsReencoding("image/jpeg", 1200, 900, 300_000, orientation: 6));
        Assert.True(ImageAttachments.NeedsReencoding("image/bmp", 100, 100, 1_000));
        Assert.Equal(5 * 1024 * 1024, ImageAttachments.MaxBytes * 4 / 3);
        var photo = ImageAttachments.EncodingSteps(hasAlpha: false);
        Assert.All(photo, step => Assert.Equal(ImageAttachments.ImageFormat.Jpeg, step.Format));
        Assert.Equal(new ImageAttachments.EncodingStep(ImageAttachments.ImageFormat.Jpeg, 2000, 0.85), photo[0]);
        var screenshot = ImageAttachments.EncodingSteps(hasAlpha: true);
        Assert.Equal(ImageAttachments.ImageFormat.Png, screenshot[0].Format);
        Assert.Equal(ImageAttachments.ImageFormat.Jpeg, screenshot[^1].Format);
        foreach (var steps in new[] { photo, screenshot })
            Assert.All(steps.Zip(steps.Skip(1)), pair => Assert.True(pair.Second.MaxSide < pair.First.MaxSide || pair.Second.Quality < pair.First.Quality || pair.Second.Format != pair.First.Format));
    }

    [Fact]
    public void LimitsHowManyAndHowMuch()
    {
        Assert.Equal((3, (string?)null), ImageAttachments.Admit(0, 3));
        var crowded = ImageAttachments.Admit(8, 5);
        Assert.Equal(2, crowded.Accepted);
        Assert.Equal("A message can have at most 10 images.", crowded.Message);
        Assert.Equal(0, ImageAttachments.Admit(10, 1).Accepted);
        Assert.True(ImageAttachments.WithinTotal([3_000_000, 3_000_000, 3_000_000]));
        Assert.False(ImageAttachments.WithinTotal(Enumerable.Repeat(3_900_000, 5)));
        Assert.Null(ImageAttachments.TotalNote([1_000_000]));
        Assert.Equal("These images add up to more than 15 MB. Remove some to send.", ImageAttachments.TotalNote(Enumerable.Repeat(3_900_000, 5)));
        Assert.Equal("512 B", ImageAttachments.ByteLabel(512));
        Assert.Equal("239 KB", ImageAttachments.ByteLabel(245_000));
        Assert.Equal("3.3 MB", ImageAttachments.ByteLabel(3_500_000));
    }

    internal static ModelOption Option(string id, bool images, bool isDefault = false) =>
        new(new EngineModelRef("paraframes", id), new AutomationModelRef("lpr_seyali", id), id, isDefault, images);

    [Fact]
    public void NamesModelsThatCanSeeImagesWhenTheChosenOneCannot()
    {
        var qwen = Option("qwen3-coder", false);
        ModelOption[] options = [qwen, Option("openai/gpt-5", true), Option("openai/gpt-4.1", true), Option("gpt-4o", true)];
        Assert.Equal("qwen3-coder can't see images. Pick a model that can, such as gpt-5 or gpt-4.1.", ImageAttachments.ModelNote(qwen, options, true));
        Assert.Equal("qwen3-coder can't see images. Pick a model that can, such as gpt-4o.", ImageAttachments.ModelNote(qwen, [qwen, Option("gpt-4o", true)], true));
        Assert.Equal("qwen3-coder can't see images. None of your models can, so remove the images to send.", ImageAttachments.ModelNote(qwen, [qwen], true));
        Assert.Null(ImageAttachments.ModelNote(qwen, options, false));
        Assert.Null(ImageAttachments.ModelNote(options[1], options, true));
    }

    [Fact]
    public async Task SendsImagesToTheEngineAsDataUrls()
    {
        var transport = new FakeTransport();
        transport.Enqueue("{\"data\":{\"id\":\"msg_1\",\"type\":\"user\"}}");
        transport.Enqueue("{\"data\":{\"id\":\"msg_2\",\"type\":\"user\"}}");
        var client = new EngineClient(Base, "pw", transport);
        var image = new ComposerImage("shot.png", "image/png", Png, 1, 1);
        Assert.Equal("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", image.PromptFile.Uri);
        await client.PromptAsync("ses_1", "What is this?", [image.PromptFile]);
        await client.PromptAsync("ses_1", "No images");
        JsonAssert.Same("{\"text\":\"What is this?\",\"files\":[{\"uri\":\"data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==\",\"name\":\"shot.png\"}]}", transport.Recorded[0].BodyJson);
        JsonAssert.Same("{\"text\":\"No images\"}", transport.Recorded[1].BodyJson);
        var raw = System.Text.Encoding.UTF8.GetString(transport.Recorded[0].Body!);
        Assert.DoesNotContain("\\/", raw, StringComparison.Ordinal);
        Assert.DoesNotContain("\\u002B", raw, StringComparison.Ordinal);
    }

    [Fact]
    public void TheTranscriptShowsTheImagesOfAMessage()
    {
        var encoded = Convert.ToBase64String(Png);
        var json = $"[{{\"id\":\"msg_u\",\"type\":\"user\",\"text\":\"Look\",\"time\":{{\"created\":5}},\"files\":[{{\"data\":\"{encoded}\",\"mime\":\"image/png\",\"name\":\"shot.png\",\"source\":{{\"type\":\"inline\"}}}}]}}]";
        var transcript = new Transcript("ses_1", EngineMessage.ListFromJson(JsonNode.Parse(json)));
        var attachment = transcript.Messages[0].Attachments[0];
        Assert.Equal(Png, attachment.Data);
        Assert.Equal("image/png", attachment.Mime);
        Assert.Equal("shot.png", attachment.Label);
        Assert.Equal(Png.Length, attachment.ByteCount);
        Assert.True(attachment.IsImage);
        Assert.Equal("Look", transcript.Messages[0].Text);
        var live = new Transcript("ses_1");
        var e = EngineEvent.Decode($"{{\"id\":\"e1\",\"type\":\"session.inbox.enqueued\",\"created\":9,\"data\":{{\"sessionID\":\"ses_1\",\"inboxID\":\"inb_1\",\"item\":{{\"type\":\"user\",\"delivery\":\"steer\",\"payload\":{{\"text\":\"\",\"files\":[{{\"data\":\"{encoded}\",\"mime\":\"image/png\",\"source\":{{\"type\":\"inline\"}}}}]}}}}}}}}")!;
        Assert.True(live.Apply(e));
        Assert.Equal(Png, live.Messages[0].Attachments[0].Data);
        Assert.Equal("Image", live.Messages[0].Attachments[0].Label);
        Assert.Single(ChatTurn.Turns(live.Messages));
    }

    [Fact]
    public void TheConsoleDecidesWhichModelsSeeImages()
    {
        const string json = """
        {"llmProviders":[{"id":"lpr_seyali","name":"ParaFrames","models":[
          {"id":"qwen3-coder","name":"qwen3-coder","config":{"id":"qwen3-coder","tool_call":true,"attachment":false,"modalities":{"input":["text"],"output":["text"]}}},
          {"id":"gpt-5","name":"gpt-5","config":{"id":"gpt-5","tool_call":true,"attachment":true,"modalities":{"input":["text","image"],"output":["text"]}}},
          {"id":"old","name":"old","config":{"id":"old","tool_call":true}},
          {"id":"odd","name":"odd","config":{"modalities":{"input":"image"}}}
        ]}]}
        """;
        var providers = JsonSerializer.Deserialize<ConsoleProviderList>(json, Json.Options)!.LlmProviders;
        var options = ModelCatalog.Options(providers, [], null);
        Assert.Equal([false, true, false, false], options.Select(option => option.AcceptsImages));
        Assert.Equal(["paraframes/qwen3-coder", "paraframes/gpt-5", "paraframes/old", "paraframes/odd"], options.Select(option => option.Id));
        EngineModel[] engine =
        [
            new() { Id = "gpt-5", ProviderID = "paraframes", Name = "gpt-5", Capabilities = new(["text", "image"]) },
            new() { Id = "qwen3-coder", ProviderID = "paraframes", Name = "qwen3-coder", Capabilities = new(["text"]) },
            new() { Id = "plain", ProviderID = "paraframes", Name = "plain" },
        ];
        Assert.Equal([true, false, false], ModelCatalog.Options([], engine, null).Select(option => option.AcceptsImages));
        var decoded = JsonSerializer.Deserialize<EngineModel>("{\"id\":\"m\",\"providerID\":\"paraframes\",\"name\":\"m\",\"capabilities\":{\"tools\":true,\"input\":[\"text\",\"image\"],\"output\":[\"text\"]}}", Json.Options)!;
        Assert.True(decoded.AcceptsImages);
    }

    [Fact]
    public async Task PreparesImagesTheWayTheMacAppDoes()
    {
        var codec = new FakeImageCodec();
        codec.Probes[1] = new ImageProbe(1440, 900, 1, false);
        codec.Probes[2] = new ImageProbe(4032, 3024, 6, false);
        codec.Probes[3] = new ImageProbe(3000, 2000, 1, true);
        codec.Probes[4] = new ImageProbe(9000, 9000, 1, false);
        var preparer = new ImagePreparer(codec);

        byte[] small = [.. Png, 1];
        var kept = await preparer.PrepareAsync(small, "shot.png");
        Assert.Same(small, kept.Data);
        Assert.Equal(("image/png", 1440, 900), (kept.Mime, kept.Width, kept.Height));
        Assert.Empty(codec.Steps);

        var photo = await preparer.PrepareAsync([0xFF, 0xD8, 0xFF, 0xE0, 2], "IMG_0001.HEIC");
        Assert.Equal(("IMG_0001.jpg", "image/jpeg", 2000, 1500), (photo.Name, photo.Mime, photo.Width, photo.Height));

        codec.Steps.Clear();
        codec.EncodedSize = step => step.Format == ImageAttachments.ImageFormat.Png ? ImageAttachments.MaxBytes + 1 : 900_000;
        var screenshot = await preparer.PrepareAsync([.. Png, 3], "screen.png");
        Assert.Equal(["Png 2000", "Png 1600", "Jpeg 2000"], codec.Steps.Select(step => $"{step.Format} {step.MaxSide}"));
        Assert.Equal(("screen.jpg", "image/jpeg"), (screenshot.Name, screenshot.Mime));

        codec.EncodedSize = _ => ImageAttachments.MaxBytes + 1;
        var tooLarge = await Assert.ThrowsAsync<ImagePreparer.PreparationException>(() => preparer.PrepareAsync([0xFF, 0xD8, 0xFF, 4], "huge.jpg"));
        Assert.Equal("huge.jpg is too large to send, even made smaller.", tooLarge.Message);
        var notImage = await Assert.ThrowsAsync<ImagePreparer.PreparationException>(() => preparer.PrepareAsync([9, 9, 9], "notes.png"));
        Assert.Equal("notes.png is not an image this PC can open.", notImage.Message);
        var wrongType = await Assert.ThrowsAsync<ImagePreparer.PreparationException>(() => preparer.PrepareFileAsync(@"C:\Users\dev\report.pdf"));
        Assert.Equal("report.pdf is not a PNG, JPEG, GIF, WebP or HEIC image.", wrongType.Message);
    }
}

public sealed class ModelChoiceTests
{
    private static IReadOnlyList<ConsoleProvider> ConsoleProviders(string[]? pinned = null)
    {
        var pinnedJson = pinned is null ? "" : "\"pinnedModelIds\": [" + string.Join(",", pinned.Select(id => $"\"{id}\"")) + "],";
        var json = $$"""
        {"llmProviders": [{"id": "lpr_seyali", "providerId": "seyali", "name": "ParaFrames", {{pinnedJson}}
          "models": [{"id": "openai/gpt-6-luna", "name": "openai/gpt-6-luna"},
                     {"id": "anthropic/claude-opus", "name": "anthropic/claude-opus"},
                     {"id": "qwen3-coder", "name": "qwen3-coder"},
                     {"id": "openai/gpt-6-mini", "name": "openai/gpt-6-mini"}]}]}
        """;
        return JsonSerializer.Deserialize<ConsoleProviderList>(json, Json.Options)!.LlmProviders;
    }

    private static readonly EngineModel[] EngineModels =
    [
        new() { Id = "openai/gpt-6-luna", ProviderID = "paraframes", Name = "openai/gpt-6-luna", Enabled = true, Status = "active" },
        new() { Id = "qwen3-coder", ProviderID = "paraframes", Name = "qwen3-coder", Enabled = true, Status = "active" },
    ];

    [Fact]
    public void TheOrganizationDefaultIsSelectedNotTheFirstModel()
    {
        var choice = new ModelChoice();
        choice.Resolve(ModelCatalog.Options(ConsoleProviders(), EngineModels, "qwen3-coder"), null, null);
        Assert.Equal("paraframes/qwen3-coder", choice.SelectedID);
        Assert.False(choice.IsExplicit);
    }

    [Fact]
    public void TheDefaultMayNameItsProvider() =>
        Assert.Equal(["paraframes/qwen3-coder"], ModelCatalog.Options(ConsoleProviders(), [], "lpr_seyali/qwen3-coder").Where(option => option.IsDefault).Select(option => option.Id));

    [Fact]
    public void PinnedModelIsTheDefaultWhenTheConsoleNamesNone()
    {
        var choice = new ModelChoice();
        choice.Resolve(ModelCatalog.Options(ConsoleProviders(["anthropic/claude-opus"]), [], null), null, null);
        Assert.Equal("paraframes/anthropic/claude-opus", choice.SelectedID);
    }

    [Fact]
    public void FirstModelOnlyWithoutAnyDefault()
    {
        var choice = new ModelChoice();
        choice.Resolve(ModelCatalog.Options(ConsoleProviders(), [], null), null, null);
        Assert.Equal("paraframes/openai/gpt-6-luna", choice.SelectedID);
    }

    [Fact]
    public void AnAutomaticChoiceMovesToTheDefaultWhenTheConsoleAnswers()
    {
        var choice = new ModelChoice();
        choice.Resolve(ModelCatalog.Options([], EngineModels, null), null, null);
        Assert.Equal("paraframes/openai/gpt-6-luna", choice.SelectedID);
        choice.Resolve(ModelCatalog.Options(ConsoleProviders(), EngineModels, "qwen3-coder"), null, null);
        Assert.Equal("paraframes/qwen3-coder", choice.SelectedID);
    }

    [Fact]
    public void ThePersonsChoiceWinsAndIsKeptUntilAnotherSessionOpens()
    {
        var options = ModelCatalog.Options(ConsoleProviders(), [], "qwen3-coder");
        var choice = new ModelChoice();
        choice.Resolve(options, null, null);
        choice.Choose("paraframes/openai/gpt-6-mini");
        choice.Resolve(options, null, new EngineModelRef("paraframes", "qwen3-coder"));
        Assert.Equal("paraframes/openai/gpt-6-mini", choice.SelectedID);
        Assert.True(choice.IsExplicit);
        choice.Release();
        choice.Resolve(options, null, new EngineModelRef("paraframes", "anthropic/claude-opus", "default"));
        Assert.Equal("paraframes/anthropic/claude-opus", choice.SelectedID);
    }

    [Fact]
    public void ASavedChoiceIsUsedWhileTheConsoleStillOffersIt()
    {
        var options = ModelCatalog.Options(ConsoleProviders(), [], "qwen3-coder");
        var choice = new ModelChoice();
        choice.Resolve(options, "paraframes/openai/gpt-6-mini", null);
        Assert.Equal("paraframes/openai/gpt-6-mini", choice.SelectedID);
        choice.Resolve(options, "paraframes/retired-model", null);
        Assert.Equal("paraframes/qwen3-coder", choice.SelectedID);
    }

    [Fact]
    public void AnExplicitChoiceTheConsoleWithdrawsFallsBackToTheDefault()
    {
        var choice = new ModelChoice();
        choice.Choose("paraframes/retired-model");
        choice.Resolve(ModelCatalog.Options(ConsoleProviders(), [], "qwen3-coder"), null, null);
        Assert.Equal("paraframes/qwen3-coder", choice.SelectedID);
        Assert.False(choice.IsExplicit);
    }

    [Fact]
    public void GroupsPutTheOrganizationFirstThenVendors()
    {
        var options = ModelCatalog.Options(ConsoleProviders(), [], "qwen3-coder");
        var groups = ModelCatalog.Groups(options, "ParaFrames");
        Assert.Equal(["ParaFrames", "OpenAI", "Anthropic"], groups.Select(group => group.Title));
        Assert.Equal(["qwen3-coder"], groups[0].Options.Select(option => option.ShortName));
        Assert.Equal(["gpt-6-luna", "gpt-6-mini"], groups[1].Options.Select(option => option.ShortName));
        Assert.Equal("Organization", ModelCatalog.Groups(options, null)[0].Title);
        var searched = ModelCatalog.Groups(options, "ParaFrames", " MINI ");
        Assert.Equal(["OpenAI"], searched.Select(group => group.Title));
        Assert.Equal(["paraframes/openai/gpt-6-mini"], searched[0].Options.Select(option => option.Id));
        Assert.Empty(ModelCatalog.Groups(options, null, "nothing-like-this"));
        Assert.Equal("PA", ModelOption.Badge("ParaFrames"));
    }
}
