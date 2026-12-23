using System.Web;
using SeyaliCore.Http;

namespace SeyaliCore.Console;

/// <summary>The console's address, reduced to its origin (<c>https://host[:port]</c>).</summary>
public static class ConsoleAddress
{
    public const string DefaultAddress = "https://seyali-admin.internal.paraframes.org";

    /// <summary>Accepts <c>host</c>, <c>host:port</c> or a full URL. Requires HTTPS, except on this computer for local testing.</summary>
    public static Uri Normalize(string input)
    {
        var text = input.Trim();
        if (text.Length == 0) throw SeyaliException.InvalidConsoleAddress("Enter your organization's console address.");
        if (!text.Contains("://", StringComparison.Ordinal)) text = "https://" + text;
        if (!Uri.TryCreate(text, UriKind.Absolute, out var url) || string.IsNullOrEmpty(url.Host))
            throw SeyaliException.InvalidConsoleAddress($"{input.Trim()} is not a web address.");
        var scheme = url.Scheme.ToLowerInvariant();
        var host = url.Host.ToLowerInvariant();
        var local = host is "localhost" or "127.0.0.1" or "[::1]" or "::1";
        if (scheme != "https" && !(scheme == "http" && local))
            throw SeyaliException.InvalidConsoleAddress("The console address must start with https://.");
        if (!string.IsNullOrEmpty(url.UserInfo))
            throw SeyaliException.InvalidConsoleAddress("The console address must not contain a user name or password.");
        return new Uri(Origin(url));
    }

    /// <summary>The origin of a URL, for comparing addresses: scheme, host and a port that is not the default one.</summary>
    public static string Origin(Uri url)
    {
        var scheme = url.Scheme.ToLowerInvariant();
        var host = url.Host.ToLowerInvariant();
        return url.IsDefaultPort ? $"{scheme}://{host}" : $"{scheme}://{host}:{url.Port}";
    }
}

/// <summary>The browser sign-in: open <see cref="SignInUrl"/>, and the console hands back <c>seyali-agent://den-auth?grant=...&amp;denBaseUrl=...</c>.</summary>
public static class DesktopSignIn
{
    /// <summary>The callback scheme the console's <c>/desktop/sign-in</c> uses for this app. The Windows app registers it for the signed-in user.</summary>
    public const string CallbackScheme = "seyali-agent";
    private static readonly HashSet<string> AcceptedSchemes = ["seyali-agent", "openwork"];

    public static Uri SignInUrl(Uri console) => new($"{ConsoleAddress.Origin(console)}/desktop/sign-in?desktopScheme={CallbackScheme}");

    /// <summary>The one-time code in a callback link. The console address in it, when present, must be the one signed in to, so a link from elsewhere cannot point the app at another server.</summary>
    public static string GrantFromCallback(string link, Uri console)
    {
        if (!Uri.TryCreate(link.Trim(), UriKind.Absolute, out var url) || !AcceptedSchemes.Contains(url.Scheme.ToLowerInvariant()) || !string.Equals(url.Host, "den-auth", StringComparison.OrdinalIgnoreCase))
            throw SeyaliException.InvalidSignInLink("This link is not a Seyali Agent sign-in link.");
        var items = HttpUtility.ParseQueryString(url.Query);
        var baseUrl = items["denBaseUrl"];
        if (!string.IsNullOrEmpty(baseUrl))
        {
            if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var parsed) || ConsoleAddress.Origin(parsed) != ConsoleAddress.Origin(console))
                throw SeyaliException.InvalidSignInLink($"This sign-in link is for another console ({baseUrl}). Sign in again.");
        }
        var grant = items["grant"] ?? throw SeyaliException.InvalidSignInLink("The sign-in link has no code. Sign in again.");
        return ValidGrant(grant);
    }

    /// <summary>A code pasted from the console's sign-in page.</summary>
    public static string GrantFromPasted(string text) => ValidGrant(text.Trim());

    private static string ValidGrant(string grant)
    {
        var valid = grant.StartsWith("sgr_", StringComparison.Ordinal) && grant.Length is >= 12 and <= 200
            && grant.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
        return valid ? grant : throw SeyaliException.InvalidSignInLink("That sign-in code is not valid. Sign in again.");
    }
}
