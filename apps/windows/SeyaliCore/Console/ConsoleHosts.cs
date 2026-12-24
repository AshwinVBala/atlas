using System.Text.Json.Nodes;
using SeyaliCore.Http;
using SeyaliCore.Platform;
using SeyaliCore.Remote;

namespace SeyaliCore.Console;

/// <summary>The consoles this build knows. Customers sign in at the public console; it sends ParaFrames staff on to the internal console, and the app then keeps whichever console issued its key.</summary>
public static class ConsoleHosts
{
    /// <summary>Every app's default console. A different public host is a change to this line.</summary>
    public const string PublicAddress = "https://seyali.canoe-ai.com";

    /// <summary>ParaFrames' own console, reachable over Tailscale. The public console hands staff over to it, so the app trusts sign-in links from it. Null in a build that should only know the public console.</summary>
    public static readonly string? InternalAddress = "https://seyali-admin.internal.paraframes.org";

    public static Uri PublicConsole => ConsoleAddress.Normalize(PublicAddress);

    public static Uri? InternalConsole => InternalAddress is null ? null : ConsoleAddress.Normalize(InternalAddress);

    /// <summary>The consoles a sign-in may move the app to.</summary>
    public static IReadOnlyList<Uri> Known => InternalConsole is { } internalConsole ? [PublicConsole, internalConsole] : [PublicConsole];

    public static bool IsKnown(Uri console) => Known.Any(known => ConsoleAddress.Origin(known) == ConsoleAddress.Origin(console));

    public static bool IsInternal(Uri? console) =>
        console is not null && InternalConsole is { } internalConsole && ConsoleAddress.Origin(console) == ConsoleAddress.Origin(internalConsole);
}

/// <summary>The console the app signs in to: the one the <c>ConsoleURL</c> policy sets, else the one the last sign-in came from or the person chose, else the public console.</summary>
public sealed record ConsolePreference
{
    public ConsolePreference(string? overrideAddress, Uri? remembered)
    {
        Override = string.IsNullOrWhiteSpace(overrideAddress) ? null : overrideAddress.Trim();
        Remembered = remembered;
    }

    /// <summary>Set by policy. It wins, and sign-in cannot move the app away from it.</summary>
    public string? Override { get; }

    /// <summary>The console that issued the last key, or the one picked under "Sign in to a different server". Kept after sign-out.</summary>
    public Uri? Remembered { get; }

    public bool IsOverridden => Override is not null;

    public Uri Console() => Override is { } address ? ConsoleAddress.Normalize(address) : Remembered ?? ConsoleHosts.PublicConsole;

    /// <summary>What the sign-in screen shows: the host name alone.</summary>
    public string DisplayHost
    {
        get
        {
            try
            {
                var console = Console();
                return console.IsDefaultPort ? console.Host : $"{console.Host}:{console.Port}";
            }
            catch (SeyaliException)
            {
                return Override ?? "";
            }
        }
    }
}

/// <summary>The remembered console, and the one-time move from the setting older versions kept.</summary>
public sealed class ConsoleSettings(ISettingsStore store, string overrideKey)
{
    public const string RememberedKey = "RememberedConsole";
    public const string VersionKey = "ConsoleSettingsVersion";
    private const string Version = "1";

    /// <summary>
    /// Before 2026-12 the app saved the address typed on the sign-in screen under <c>ConsoleURL</c> and defaulted to the internal console.
    /// The first launch after the update keeps the console the app was signed in to, else the address it saved, as the remembered console,
    /// so existing installs stay where they were; an install with neither starts on the public console. The policy value stays the policy's.
    /// </summary>
    public void Migrate(Uri? signedIn)
    {
        if (store.Get(VersionKey).AsString() == Version) return;
        var managed = store.IsManaged(overrideKey);
        Uri? legacy = null;
        if (!managed && store.Get(overrideKey).AsString() is { } saved)
        {
            try
            {
                legacy = ConsoleAddress.Normalize(saved);
            }
            catch (SeyaliException)
            {
            }
        }
        if (store.Get(RememberedKey) is null && (signedIn ?? legacy) is { } kept) Remember(kept);
        if (!managed) store.Set(overrideKey, null);
        store.Set(VersionKey, Version);
    }

    public ConsolePreference Preference
    {
        get
        {
            var overrideAddress = store.IsManaged(overrideKey) ? store.Get(overrideKey).AsString() : null;
            Uri? remembered = null;
            if (store.Get(RememberedKey).AsString() is { } text)
            {
                try
                {
                    remembered = ConsoleAddress.Normalize(text);
                }
                catch (SeyaliException)
                {
                }
            }
            return new ConsolePreference(overrideAddress, remembered);
        }
    }

    public void Remember(Uri console) => store.Set(RememberedKey, ConsoleAddress.Origin(console));
}

/// <summary>Which console issued a sign-in, from the <c>denBaseUrl</c> in its link.</summary>
public static class ConsoleIssuer
{
    /// <summary>Without <c>denBaseUrl</c>, the console the sign-in started at. A sign-in may move the app to another console only when this build knows it, so a link from elsewhere cannot point the app at another server; a policy pins the app to its console.</summary>
    public static Uri Of(string? baseUrl, Uri startedAt, bool pinned)
    {
        if (string.IsNullOrWhiteSpace(baseUrl)) return startedAt;
        var text = baseUrl.Trim();
        Uri issuer;
        try
        {
            if (!text.Contains("://", StringComparison.Ordinal)) throw SeyaliException.InvalidConsoleAddress(text);
            issuer = ConsoleAddress.Normalize(text);
        }
        catch (SeyaliException)
        {
            throw SeyaliException.InvalidSignInLink($"This sign-in link is for another console ({text}). Sign in again.");
        }
        if (ConsoleAddress.Origin(issuer) == ConsoleAddress.Origin(startedAt)) return startedAt;
        if (pinned || !ConsoleHosts.IsKnown(issuer)) throw SeyaliException.InvalidSignInLink($"This sign-in link is for another console ({text}). Sign in again.");
        return issuer;
    }

    /// <summary>Where a pasted code is tried: the console the sign-in started at, then, unless pinned, the other consoles this build knows. The public console sends staff on to the internal one, whose sign-in page shows the code.</summary>
    public static IReadOnlyList<Uri> Candidates(Uri startedAt, bool pinned) =>
        pinned ? [startedAt] : [startedAt, .. ConsoleHosts.Known.Where(known => ConsoleAddress.Origin(known) != ConsoleAddress.Origin(startedAt))];

    /// <summary>Exchanges a pasted code at each candidate in turn while the first answers that it does not know the code. The first console's answer is the one the person sees when none takes it.</summary>
    public static async Task<(Uri Console, T Result)> ExchangeAsync<T>(IReadOnlyList<Uri> candidates, Func<Uri, Task<T>> exchange)
    {
        Exception? first = null;
        for (var index = 0; index < candidates.Count; index++)
        {
            try
            {
                return (candidates[index], await exchange(candidates[index]).ConfigureAwait(false));
            }
            catch (Exception error)
            {
                if (index == 0)
                {
                    first = error;
                    if (!IsUnknownCode(error)) throw;
                }
            }
        }
        throw first ?? SeyaliException.InvalidSignInLink("That sign-in code is not valid. Sign in again.");
    }

    private static bool IsUnknownCode(Exception error) => error is SeyaliException { Kind: SeyaliErrorKind.Http, Status: 400, Code: "invalid_grant" };
}

/// <summary>Checks a console address before the app keeps it: <c>GET /healthz</c> must answer <c>{"ok": true}</c> within a few seconds.</summary>
public static class ConsoleReachability
{
    public static readonly TimeSpan Timeout = TimeSpan.FromSeconds(5);

    public static async Task CheckAsync(Uri console, IHttpTransport transport)
    {
        var host = console.IsDefaultPort ? console.Host : $"{console.Host}:{console.Port}";
        HttpReply reply;
        try
        {
            using var deadline = new CancellationTokenSource(Timeout);
            reply = await transport.SendAsync(new HttpRequest("GET", new Uri($"{ConsoleAddress.Origin(console)}/healthz"), new Dictionary<string, string> { ["Accept"] = "application/json" }, null), deadline.Token).ConfigureAwait(false);
        }
        catch (Exception)
        {
            throw SeyaliException.InvalidConsoleAddress($"{host} can't be reached. Check the address and your network.");
        }
        JsonNode? body = null;
        try
        {
            body = JsonNode.Parse(reply.Body);
        }
        catch (System.Text.Json.JsonException)
        {
        }
        if (!reply.IsSuccess || body?["ok"]?.GetValueKind() != System.Text.Json.JsonValueKind.True)
            throw SeyaliException.InvalidConsoleAddress($"{host} is not a Seyali console.");
    }
}

/// <summary>A suspended organization: every call answers <c>403</c> with <c>code: "organization_unavailable"</c>.</summary>
public static class OrganizationUnavailable
{
    public const string Code = "organization_unavailable";
    public const string Message = "Your organization is suspended. Contact your administrator.";

    public static bool Matches(int status, JsonNode? body) => status == 403 && (body.Str("code") == Code || body.Str("error") == Code);

    public static bool Matches(Exception error) => error switch
    {
        SeyaliException { Kind: SeyaliErrorKind.Http, Status: 403, Code: Code } => true,
        ControllerError { Status: 403, Code: Code } => true,
        _ => false,
    };
}

/// <summary>The choices under "Sign in to a different server".</summary>
public enum ConsoleChoice
{
    PublicConsole,
    InternalConsole,
    Custom,
}

public static class ConsoleChoices
{
    public static string Title(ConsoleChoice choice) => choice switch
    {
        ConsoleChoice.PublicConsole => "Seyali (customers)",
        ConsoleChoice.InternalConsole => "ParaFrames internal",
        _ => "Another server",
    };

    /// <summary>The host a choice signs in to, for its row.</summary>
    public static string? Detail(ConsoleChoice choice) => choice switch
    {
        ConsoleChoice.PublicConsole => ConsoleHosts.PublicConsole.Host,
        ConsoleChoice.InternalConsole => ConsoleHosts.InternalConsole?.Host,
        _ => null,
    };

    /// <summary>"ParaFrames internal" is offered only by a build that knows the internal console, and only once this app has been signed in there. Staff get there by signing in at the public console with their work address, so the choice is a way back, and customers never see a server they cannot reach.</summary>
    public static IReadOnlyList<ConsoleChoice> Offered(Uri? remembered) =>
        ConsoleHosts.IsInternal(remembered) ? [ConsoleChoice.PublicConsole, ConsoleChoice.InternalConsole, ConsoleChoice.Custom] : [ConsoleChoice.PublicConsole, ConsoleChoice.Custom];

    /// <summary>The choice that matches the console the app signs in to now.</summary>
    public static ConsoleChoice Current(Uri? console)
    {
        if (console is null) return ConsoleChoice.PublicConsole;
        if (ConsoleHosts.IsInternal(console)) return ConsoleChoice.InternalConsole;
        return ConsoleAddress.Origin(console) == ConsoleAddress.Origin(ConsoleHosts.PublicConsole) ? ConsoleChoice.PublicConsole : ConsoleChoice.Custom;
    }

    /// <summary>The console to keep for a choice. Another server's address must use HTTPS and answer like a Seyali console.</summary>
    public static async Task<Uri> ConsoleAsync(ConsoleChoice choice, string customAddress, IHttpTransport transport)
    {
        switch (choice)
        {
            case ConsoleChoice.PublicConsole:
                return ConsoleHosts.PublicConsole;
            case ConsoleChoice.InternalConsole:
                return ConsoleHosts.InternalConsole ?? ConsoleHosts.PublicConsole;
            default:
                var console = ConsoleAddress.Normalize(customAddress);
                await ConsoleReachability.CheckAsync(console, transport).ConfigureAwait(false);
                return console;
        }
    }
}
