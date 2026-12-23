using Microsoft.UI.Xaml.Media.Imaging;
using SeyaliCore.Engine;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace SeyaliAgent.Services;

/// <summary>
/// Decodes and encodes pictures with Windows Imaging Component. Pictures are drawn upright (EXIF orientation applied),
/// scaled with the Fant filter and written as PNG or JPEG; the rules of when and how much are <see cref="ImageAttachments"/>.
/// HEIC needs the HEIF Image Extensions from the Microsoft Store; without them a HEIC file is reported as one this PC cannot open.
/// </summary>
public sealed class WindowsImageCodec : IImageCodec
{
    public async Task<ImageProbe?> ProbeAsync(byte[] data)
    {
        try
        {
            using var stream = await StreamOf(data);
            var decoder = await BitmapDecoder.CreateAsync(stream);
            var orientation = 1;
            var properties = await decoder.BitmapProperties.GetPropertiesAsync(["System.Photo.Orientation"]);
            if (properties.TryGetValue("System.Photo.Orientation", out var value) && value.Value is ushort exif) orientation = exif;
            var hasAlpha = decoder.BitmapAlphaMode != BitmapAlphaMode.Ignore && decoder.DecoderInformation.CodecId != BitmapDecoder.JpegDecoderId;
            return new ImageProbe((int)decoder.OrientedPixelWidth, (int)decoder.OrientedPixelHeight, orientation, hasAlpha);
        }
        catch (Exception error) when (error is ArgumentException or System.Runtime.InteropServices.COMException or InvalidOperationException)
        {
            return null;
        }
    }

    public async Task<(byte[] Data, int Width, int Height)?> EncodeAsync(byte[] data, ImageAttachments.EncodingStep step)
    {
        try
        {
            using var input = await StreamOf(data);
            var decoder = await BitmapDecoder.CreateAsync(input);
            var (width, height) = ImageAttachments.Fitted((int)decoder.OrientedPixelWidth, (int)decoder.OrientedPixelHeight, step.MaxSide);
            var rotated = decoder.OrientedPixelWidth != decoder.PixelWidth;
            var transform = new BitmapTransform
            {
                ScaledWidth = (uint)(rotated ? height : width),
                ScaledHeight = (uint)(rotated ? width : height),
                InterpolationMode = BitmapInterpolationMode.Fant,
            };
            var alpha = step.Format == ImageAttachments.ImageFormat.Png ? BitmapAlphaMode.Straight : BitmapAlphaMode.Ignore;
            var pixels = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, alpha, transform, ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb);
            using var output = new InMemoryRandomAccessStream();
            var encoderId = step.Format == ImageAttachments.ImageFormat.Png ? BitmapEncoder.PngEncoderId : BitmapEncoder.JpegEncoderId;
            var options = new BitmapPropertySet();
            if (step.Format == ImageAttachments.ImageFormat.Jpeg) options.Add("ImageQuality", new BitmapTypedValue(step.Quality, Windows.Foundation.PropertyType.Single));
            var encoder = await BitmapEncoder.CreateAsync(encoderId, output, options);
            encoder.SetPixelData(BitmapPixelFormat.Bgra8, alpha, (uint)width, (uint)height, 96, 96, pixels.DetachPixelData());
            await encoder.FlushAsync();
            var bytes = new byte[output.Size];
            using var reader = new DataReader(output.GetInputStreamAt(0));
            await reader.LoadAsync((uint)output.Size);
            reader.ReadBytes(bytes);
            return (bytes, width, height);
        }
        catch (Exception error) when (error is ArgumentException or System.Runtime.InteropServices.COMException or InvalidOperationException)
        {
            return null;
        }
    }

    /// <summary>A small upright picture for chips and bubbles, decoded once at the size it is drawn.</summary>
    public static async Task<BitmapImage?> ThumbnailAsync(byte[] data, int maxPixels)
    {
        try
        {
            using var stream = await StreamOf(data);
            var image = new BitmapImage { DecodePixelWidth = maxPixels, DecodePixelType = DecodePixelType.Logical };
            await image.SetSourceAsync(stream);
            return image;
        }
        catch (Exception error) when (error is ArgumentException or System.Runtime.InteropServices.COMException)
        {
            return null;
        }
    }

    private static async Task<InMemoryRandomAccessStream> StreamOf(byte[] data)
    {
        var stream = new InMemoryRandomAccessStream();
        using (var writer = new DataWriter(stream.GetOutputStreamAt(0)))
        {
            writer.WriteBytes(data);
            await writer.StoreAsync();
            await writer.FlushAsync();
            writer.DetachStream();
        }
        stream.Seek(0);
        return stream;
    }
}
