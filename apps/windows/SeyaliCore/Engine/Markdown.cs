using System.Text;

namespace SeyaliCore.Engine;

/// <summary>
/// Markdown for agent replies: headings, bullet and numbered lists, paragraphs with inline styles and links, and fenced
/// code blocks. Parsed here so the window only draws the blocks.
/// </summary>
public static class Markdown
{
    public abstract record Segment
    {
        public sealed record Prose(string Text) : Segment;
        public sealed record Code(string Language, string Text) : Segment;
    }

    public abstract record Block
    {
        public sealed record Heading(string Text) : Block;
        public sealed record Item(string Marker, string Text, int Depth) : Block;
        public sealed record Paragraph(string Text) : Block;
        public sealed record CodeBlock(string Language, string Text) : Block;
    }

    [Flags]
    public enum SpanStyle
    {
        None = 0,
        Bold = 1,
        Italic = 2,
        Code = 4,
        Strike = 8,
    }

    /// <summary>A run of text with one style; <see cref="Link"/> is set for a link's text.</summary>
    public sealed record Span(string Text, SpanStyle Style = SpanStyle.None, string? Link = null);

    /// <summary>Every block of a reply, in order: prose split into headings, items and paragraphs, and code blocks.</summary>
    public static List<Block> Blocks(string text)
    {
        var blocks = new List<Block>();
        foreach (var segment in Segments(text))
        {
            if (segment is Segment.Code code) blocks.Add(new Block.CodeBlock(code.Language, code.Text));
            else if (segment is Segment.Prose prose) blocks.AddRange(ProseBlocks(prose.Text));
        }
        return blocks;
    }

    /// <summary>Splits on <c>```</c> fences. An unclosed fence (still streaming) is shown as code so far.</summary>
    public static List<Segment> Segments(string text)
    {
        var segments = new List<Segment>();
        var prose = new List<string>();
        var code = new List<string>();
        var language = "";
        var inCode = false;
        foreach (var line in text.Split('\n'))
        {
            var trimmed = line.Trim(' ', '\t', '\r');
            if (trimmed.StartsWith("```", StringComparison.Ordinal))
            {
                if (inCode)
                {
                    segments.Add(new Segment.Code(language, string.Join("\n", code)));
                    code.Clear();
                    inCode = false;
                }
                else
                {
                    var joined = string.Join("\n", prose).Trim('\n');
                    if (joined.Length > 0) segments.Add(new Segment.Prose(joined));
                    prose.Clear();
                    language = trimmed[3..].Trim();
                    inCode = true;
                }
            }
            else if (inCode)
            {
                code.Add(line);
            }
            else
            {
                prose.Add(line);
            }
        }
        if (inCode)
        {
            segments.Add(new Segment.Code(language, string.Join("\n", code)));
        }
        else
        {
            var joined = string.Join("\n", prose).Trim('\n');
            if (joined.Length > 0) segments.Add(new Segment.Prose(joined));
        }
        return segments;
    }

    /// <summary>Headings, list items and paragraphs of a prose segment.</summary>
    public static List<Block> ProseBlocks(string prose)
    {
        var blocks = new List<Block>();
        var paragraph = new List<string>();
        void Flush()
        {
            if (paragraph.Count == 0) return;
            blocks.Add(new Block.Paragraph(string.Join("\n", paragraph)));
            paragraph.Clear();
        }
        foreach (var line in prose.Split('\n'))
        {
            var trimmed = line.Trim(' ', '\t', '\r');
            if (trimmed.Length == 0)
            {
                Flush();
                continue;
            }
            var indent = line.TakeWhile(c => c is ' ' or '\t').Count();
            if (Heading(trimmed) is { } heading)
            {
                Flush();
                blocks.Add(new Block.Heading(heading));
            }
            else if (ListItem(trimmed) is { } item)
            {
                Flush();
                blocks.Add(new Block.Item(item.Marker, item.Text, Math.Min(indent / 2, 3)));
            }
            else
            {
                paragraph.Add(trimmed);
            }
        }
        Flush();
        return blocks;
    }

    public static string? Heading(string line)
    {
        var hashes = line.TakeWhile(c => c == '#').Count();
        if (hashes is 0 or > 6 || line.Length <= hashes || line[hashes] != ' ') return null;
        return line[hashes..].Trim();
    }

    public static (string Marker, string Text)? ListItem(string line)
    {
        foreach (var bullet in new[] { "- ", "* ", "+ " })
            if (line.StartsWith(bullet, StringComparison.Ordinal)) return ("•", line[bullet.Length..]);
        var digits = new string(line.TakeWhile(char.IsAsciiDigit).ToArray());
        if (digits.Length is > 0 and <= 3)
        {
            var rest = line[digits.Length..];
            if (rest.StartsWith(". ", StringComparison.Ordinal) || rest.StartsWith(") ", StringComparison.Ordinal)) return (digits + ".", rest[2..]);
        }
        return null;
    }

    /// <summary>Inline styles: <c>**bold**</c>, <c>*italic*</c>, <c>_italic_</c>, <c>`code`</c>, <c>~~strike~~</c> and <c>[text](url)</c>. Unclosed markers stay as written.</summary>
    public static List<Span> Inline(string text)
    {
        var spans = new List<Span>();
        Parse(text, SpanStyle.None, spans);
        return Merge(spans);
    }

    private static void Parse(string text, SpanStyle style, List<Span> spans)
    {
        var plain = new StringBuilder();
        void FlushPlain()
        {
            if (plain.Length == 0) return;
            spans.Add(new Span(plain.ToString(), style));
            plain.Clear();
        }
        var i = 0;
        while (i < text.Length)
        {
            var c = text[i];
            if (c == '\\' && i + 1 < text.Length && "\\`*_~[]()#+-.!".Contains(text[i + 1], StringComparison.Ordinal))
            {
                plain.Append(text[i + 1]);
                i += 2;
                continue;
            }
            if (c == '`')
            {
                var close = text.IndexOf('`', i + 1);
                if (close > i)
                {
                    FlushPlain();
                    spans.Add(new Span(text[(i + 1)..close], style | SpanStyle.Code));
                    i = close + 1;
                    continue;
                }
            }
            if (c == '[')
            {
                var middle = text.IndexOf("](", i + 1, StringComparison.Ordinal);
                var end = middle > 0 ? text.IndexOf(')', middle + 2) : -1;
                if (middle > i && end > middle)
                {
                    var url = text[(middle + 2)..end].Trim();
                    if (Uri.TryCreate(url, UriKind.Absolute, out var parsed) && parsed.Scheme is "http" or "https" or "mailto")
                    {
                        FlushPlain();
                        var label = new List<Span>();
                        Parse(text[(i + 1)..middle], style, label);
                        spans.AddRange(label.Select(span => span with { Link = url }));
                        i = end + 1;
                        continue;
                    }
                }
            }
            if (Delimited(text, i, "**", out var bold) || Delimited(text, i, "__", out bold))
            {
                FlushPlain();
                Parse(text.Substring(i + 2, bold), style | SpanStyle.Bold, spans);
                i += bold + 4;
                continue;
            }
            if (Delimited(text, i, "~~", out var strike))
            {
                FlushPlain();
                Parse(text.Substring(i + 2, strike), style | SpanStyle.Strike, spans);
                i += strike + 4;
                continue;
            }
            if ((c == '*' || c == '_' && (i == 0 || !char.IsLetterOrDigit(text[i - 1]))) && Delimited(text, i, c.ToString(), out var italic))
            {
                FlushPlain();
                Parse(text.Substring(i + 1, italic), style | SpanStyle.Italic, spans);
                i += italic + 2;
                continue;
            }
            plain.Append(c);
            i++;
        }
        FlushPlain();
    }

    /// <summary>True when <paramref name="marker"/> at <paramref name="start"/> has a closing twin with non-space text between.</summary>
    private static bool Delimited(string text, int start, string marker, out int length)
    {
        length = 0;
        if (string.CompareOrdinal(text, start, marker, 0, marker.Length) != 0) return false;
        var open = start + marker.Length;
        if (open >= text.Length || char.IsWhiteSpace(text[open])) return false;
        var close = text.IndexOf(marker, open, StringComparison.Ordinal);
        while (close > open && marker.Length == 1 && close + 1 < text.Length && text[close + 1] == marker[0])
            close = text.IndexOf(marker, close + 2, StringComparison.Ordinal);
        if (close <= open || char.IsWhiteSpace(text[close - 1])) return false;
        length = close - open;
        return true;
    }

    private static List<Span> Merge(List<Span> spans)
    {
        var merged = new List<Span>();
        foreach (var span in spans.Where(span => span.Text.Length > 0))
        {
            if (merged.Count > 0 && merged[^1].Style == span.Style && merged[^1].Link == span.Link)
                merged[^1] = merged[^1] with { Text = merged[^1].Text + span.Text };
            else
                merged.Add(span);
        }
        return merged;
    }
}
