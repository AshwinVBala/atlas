using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

/// <summary>
/// Images a person attaches to a message: what the composer accepts, how big they may be, how they are re-encoded
/// and how they reach the engine. Pure rules, so the app only decodes and encodes pixels.
/// The limits follow the engine's own: it keeps images within 2000 pixels on a side and 5 MiB of base64.
/// </summary>
public static class ImageAttachments
{
    public const int MaxSide = 2000;
    /// <summary>Largest image sent, in bytes: 5 MiB once base64 encoded.</summary>
    public const int MaxBytes = 5 * 1024 * 1024 / 4 * 3;
    public const int MaxCount = 10;
    public const int MaxTotalBytes = 15 * 1024 * 1024;

    public static readonly IReadOnlyList<string> FileExtensions = ["png", "jpg", "jpeg", "gif", "webp", "heic"];

    /// <summary>Types the engine and the providers read as they are. Anything else (HEIC, BMP, TIFF) becomes PNG or JPEG first.</summary>
    public static readonly IReadOnlySet<string> SendableMimes = new HashSet<string> { "image/png", "image/jpeg", "image/gif", "image/webp" };

    /// <summary>
    /// Whether Ctrl+V should attach the clipboard's image rather than paste its text. Screenshot tools and browsers put a
    /// file name, path or link next to the picture, so only text with more than one line, or longer than a path would
    /// be, keeps the paste as text.
    /// </summary>
    public static bool PastesAsImage(bool hasImage, string? text)
    {
        if (!hasImage) return false;
        var trimmed = text?.Trim();
        if (string.IsNullOrEmpty(trimmed)) return true;
        return !trimmed.Any(c => c is '\n' or '\r' or '\u2028' or '\u2029' or '\u0085') && new StringInfo(trimmed).LengthInTextElements <= 1024;
    }

    public static string? MimeForExtension(string extension) => extension.TrimStart('.').ToLowerInvariant() switch
    {
        "png" => "image/png",
        "jpg" or "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" or "heif" => "image/heic",
        _ => null,
    };

    /// <summary>The image type from the first bytes, whatever the file is called.</summary>
    public static string? DetectMime(ReadOnlySpan<byte> data)
    {
        var bytes = data[..Math.Min(16, data.Length)];
        if (Starts(bytes, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return "image/png";
        if (Starts(bytes, [0xFF, 0xD8, 0xFF])) return "image/jpeg";
        if (Starts(bytes, "GIF87a"u8) || Starts(bytes, "GIF89a"u8)) return "image/gif";
        if (Starts(bytes, "RIFF"u8) && Starts(bytes, "WEBP"u8, 8)) return "image/webp";
        if (Starts(bytes, "ftyp"u8, 4) && bytes.Length > 8)
        {
            var brand = Encoding.ASCII.GetString(bytes[8..Math.Min(12, bytes.Length)]);
            if (brand is "heic" or "heix" or "hevc" or "hevx" or "heim" or "heis" or "mif1" or "msf1") return "image/heic";
        }
        return null;
    }

    private static bool Starts(ReadOnlySpan<byte> bytes, ReadOnlySpan<byte> prefix, int offset = 0) =>
        bytes.Length >= offset + prefix.Length && bytes.Slice(offset, prefix.Length).SequenceEqual(prefix);

    /// <summary>The size an image is drawn at so its longest side is at most <paramref name="maxSide"/>, keeping its proportions.</summary>
    public static (int Width, int Height) Fitted(int width, int height, int maxSide = MaxSide)
    {
        if (width <= 0 || height <= 0) return (0, 0);
        var longest = Math.Max(width, height);
        if (longest <= maxSide) return (width, height);
        var scale = (double)maxSide / longest;
        return (Math.Max(1, (int)Math.Round(width * scale, MidpointRounding.AwayFromZero)), Math.Max(1, (int)Math.Round(height * scale, MidpointRounding.AwayFromZero)));
    }

    /// <summary>True when the original bytes cannot be sent as they are.</summary>
    public static bool NeedsReencoding(string mime, int width, int height, int byteCount, int orientation = 1) =>
        !SendableMimes.Contains(mime) || Math.Max(width, height) > MaxSide || byteCount > MaxBytes || orientation != 1;

    public enum ImageFormat
    {
        Png,
        Jpeg,
    }

    public static string Mime(this ImageFormat format) => format == ImageFormat.Png ? "image/png" : "image/jpeg";
    public static string Extension(this ImageFormat format) => format == ImageFormat.Png ? "png" : "jpg";

    /// <summary>One way to re-encode an image, tried in order until the result fits <see cref="MaxBytes"/>.</summary>
    public sealed record EncodingStep(ImageFormat Format, int MaxSide, double Quality);

    /// <summary>The encodings to try. Images with transparency try PNG first so screenshots keep their edges, then JPEG like photos.</summary>
    public static IReadOnlyList<EncodingStep> EncodingSteps(bool hasAlpha)
    {
        List<EncodingStep> jpeg =
        [
            new(ImageFormat.Jpeg, MaxSide, 0.85), new(ImageFormat.Jpeg, MaxSide, 0.7), new(ImageFormat.Jpeg, 1600, 0.7),
            new(ImageFormat.Jpeg, 1200, 0.6), new(ImageFormat.Jpeg, 1024, 0.5),
        ];
        if (!hasAlpha) return jpeg;
        return [new(ImageFormat.Png, MaxSide, 1), new(ImageFormat.Png, 1600, 1), .. jpeg];
    }

    /// <summary><c>data:&lt;mime&gt;;base64,&lt;bytes&gt;</c>, the form the engine's prompt takes inline files in.</summary>
    public static string DataUrl(string mime, byte[] data) => $"data:{mime};base64,{Convert.ToBase64String(data)}";

    /// <summary>What adding <paramref name="adding"/> images to <paramref name="existing"/> ones may take, and why the rest were left out.</summary>
    public static (int Accepted, string? Message) Admit(int existing, int adding)
    {
        var room = Math.Max(0, MaxCount - existing);
        return adding <= room ? (adding, null) : (room, $"A message can have at most {MaxCount} images.");
    }

    public static bool WithinTotal(IEnumerable<int> byteCounts) => byteCounts.Sum(count => (long)count) <= MaxTotalBytes;

    public static string? TotalNote(IEnumerable<int> byteCounts) =>
        WithinTotal(byteCounts) ? null : $"These images add up to more than {MaxTotalBytes / 1024 / 1024} MB. Remove some to send.";

    /// <summary>The note under the composer when the chosen model cannot read the attached images, naming models that can.</summary>
    public static string? ModelNote(ModelOption? selected, IReadOnlyList<ModelOption> options, bool hasImages)
    {
        if (!hasImages || selected is null || selected.AcceptsImages) return null;
        var able = options.Where(option => option.AcceptsImages).Take(2).Select(option => option.ShortName).ToList();
        var start = $"{selected.ShortName} can't see images.";
        return able.Count switch
        {
            0 => start + " None of your models can, so remove the images to send.",
            1 => start + $" Pick a model that can, such as {able[0]}.",
            _ => start + $" Pick a model that can, such as {able[0]} or {able[1]}.",
        };
    }

    /// <summary>A short size for a chip, e.g. "240 KB".</summary>
    public static string ByteLabel(long bytes)
    {
        if (bytes >= 1024 * 1024) return string.Format(CultureInfo.InvariantCulture, "{0:0.0} MB", bytes / 1_048_576.0);
        if (bytes >= 1024) return $"{(int)Math.Round(bytes / 1024.0, MidpointRounding.AwayFromZero)} KB";
        return $"{bytes} B";
    }
}

/// <summary>An image ready to send: re-encoded if it had to be, with its type and size.</summary>
public sealed record ComposerImage(string Name, string Mime, byte[] Data, int Width, int Height)
{
    public string Id { get; init; } = Guid.NewGuid().ToString();

    public EnginePromptFile PromptFile => new(ImageAttachments.DataUrl(Mime, Data), Name);
}

/// <summary>One file of <c>POST /api/session/:id/prompt</c>: a <c>data:</c> or <c>file:</c> URL, its name, and for a file mentioned in the text, where (<c>@src/auth.ts</c>).</summary>
public sealed record EnginePromptFile([property: JsonPropertyName("uri")] string Uri, [property: JsonPropertyName("name")] string? Name,
    [property: JsonPropertyName("mention")] EnginePromptMention? Mention = null)
{
    public JsonObject ToJson() => EnginePrompt.WithMention(new JsonObject { ["uri"] = Uri, ["name"] = Name }, Mention);
}

/// <summary>A file on a message in the transcript. On this PC it carries the bytes; from the phone's relay only what it is.</summary>
public sealed record TranscriptAttachment(string Id, string Mime, string? Name, long? ByteCount, byte[]? Data)
{
    public bool IsImage => Mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase);

    /// <summary>"Image", "screenshot.png" or "report.pdf", for a chip without the picture.</summary>
    public string Label => !string.IsNullOrEmpty(Name) ? Name : IsImage ? "Image" : "File";
}

/// <summary><c>{data, mime, name}</c> of a user message's <c>files</c> in the engine, or of an inbox item's payload.</summary>
internal sealed record EngineFile(string? Data, string Mime, string? Name, string? Uri, long? Bytes)
{
    public static EngineFile? FromJson(JsonNode? node) =>
        node.Str("mime") is { } mime ? new EngineFile(node.Str("data"), mime, node.Str("name"), node.Str("uri"), node.Get("bytes").AsLong()) : null;

    public TranscriptAttachment Attachment(string id)
    {
        byte[]? decoded = null;
        if (Data is not null)
        {
            try
            {
                decoded = Convert.FromBase64String(Data);
            }
            catch (FormatException)
            {
                decoded = null;
            }
        }
        return new TranscriptAttachment(id, Mime, Name, decoded?.Length ?? Bytes, decoded);
    }

    public static List<TranscriptAttachment> Attachments(IReadOnlyList<EngineFile> files, string messageID) =>
        files.Select((file, index) => file.Attachment($"{messageID}-file-{index}")).ToList();
}

/// <summary>What the platform's image library says about a picture before it is sent.</summary>
public sealed record ImageProbe(int Width, int Height, int Orientation, bool HasAlpha);

/// <summary>Decodes and encodes pixels. The Windows app uses Windows.Graphics.Imaging; tests use a fake.</summary>
public interface IImageCodec
{
    /// <summary>Reads the size, EXIF orientation and transparency. Null when the bytes are not an image this computer can open.</summary>
    Task<ImageProbe?> ProbeAsync(byte[] data);

    /// <summary>Draws the image upright, its longest side at most <paramref name="step"/>.MaxSide (never enlarged), and encodes it.</summary>
    Task<(byte[] Data, int Width, int Height)?> EncodeAsync(byte[] data, ImageAttachments.EncodingStep step);
}

/// <summary>Turns a picked, dropped or pasted image into one the composer can send, following <see cref="ImageAttachments"/>.</summary>
public sealed class ImagePreparer(IImageCodec codec)
{
    public sealed class PreparationException(string message) : Exception(message);

    public async Task<ComposerImage> PrepareFileAsync(string path)
    {
        var name = WorkspacePath.DisplayName(path);
        if (ImageAttachments.MimeForExtension(System.IO.Path.GetExtension(name)) is null)
            throw new PreparationException($"{name} is not a PNG, JPEG, GIF, WebP or HEIC image.");
        byte[] data;
        try
        {
            data = await File.ReadAllBytesAsync(path).ConfigureAwait(false);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new PreparationException($"{name} could not be read.");
        }
        return await PrepareAsync(data, name).ConfigureAwait(false);
    }

    public async Task<ComposerImage> PrepareAsync(byte[] data, string name)
    {
        var probe = await codec.ProbeAsync(data).ConfigureAwait(false) ?? throw new PreparationException($"{name} is not an image this PC can open.");
        if (probe.Width <= 0 || probe.Height <= 0) throw new PreparationException($"{name} is empty.");
        var mime = ImageAttachments.DetectMime(data) ?? "image/unknown";
        if (!ImageAttachments.NeedsReencoding(mime, probe.Width, probe.Height, data.Length, probe.Orientation))
            return new ComposerImage(name, mime, data, probe.Width, probe.Height);
        foreach (var step in ImageAttachments.EncodingSteps(probe.HasAlpha))
        {
            if (await codec.EncodeAsync(data, step).ConfigureAwait(false) is not { } encoded) continue;
            if (encoded.Data.Length <= ImageAttachments.MaxBytes)
                return new ComposerImage(Renamed(name, step.Format), step.Format.Mime(), encoded.Data, encoded.Width, encoded.Height);
        }
        throw new PreparationException($"{name} is too large to send, even made smaller.");
    }

    public static string Renamed(string name, ImageAttachments.ImageFormat format)
    {
        var stem = System.IO.Path.GetFileNameWithoutExtension(name);
        return (string.IsNullOrEmpty(stem) ? "image" : stem) + "." + format.Extension();
    }
}
