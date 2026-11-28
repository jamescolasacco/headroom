using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Headroom.Host.Session;

/// <summary>
/// Who someone connected (or asking to connect) is, as this PC and everyone in its sessions see them.
///
/// Someone signed in to Headroom is their username and email, vouched for by the account server: this PC's own account
/// by its check-ins, a guest by the relay's "open" message for their connection (never by the browser). They show as
/// "robin (robin@example.com)". A guest without an account is the name they typed, shown as "Alex (Guest)"; a typed name
/// can't contain @ or brackets, so it can't pass for a signed-in one. Same rules as the Mac host's Person.
/// </summary>
/// <param name="Avatar">The seed every client draws this person's picture from (signed in only).</param>
/// <param name="Browser">This PC's own account: which of its browsers this is ("Safari on iPhone").</param>
public sealed record Person(string Name, bool Verified, bool Guest, string? Email = null, string? Avatar = null, string? Browser = null)
{
    /// <summary>What a typed name may not contain: with these it could pass for "name (email)".</summary>
    private const string Banned = "@()[]{}<>";

    /// <summary>"robin (robin@example.com)", or "Alex (Guest)".</summary>
    public string Label =>
        !Verified ? $"{Name} (Guest)"
        : string.IsNullOrEmpty(Email) || Email == Name ? Name
        : $"{Name} ({Email})";

    /// <summary>The shape sessions and the settings window get. What isn't known is left out, as the Mac host leaves it out.</summary>
    public JsonObject Json
    {
        get
        {
            var o = new JsonObject { ["name"] = Name };
            if (Email != null) o["email"] = Email;
            if (Avatar != null) o["avatar"] = Avatar;
            o["verified"] = Verified;
            o["guest"] = Guest;
            if (Browser != null) o["browser"] = Browser;
            o["label"] = Label;
            return o;
        }
    }

    /// <summary>A guest without an account: the name they typed, printable, without @ or brackets, at most 40 characters.</summary>
    public static Person Typed(string? name) => new(TypedName(name), Verified: false, Guest: true);

    internal static string TypedName(string? s)
    {
        var sb = new StringBuilder();
        foreach (var r in (s ?? "").EnumerateRunes())
        {
            if (Rune.GetUnicodeCategory(r) is UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.OtherNotAssigned
                or UnicodeCategory.Surrogate or UnicodeCategory.PrivateUse) continue;
            if (r.IsAscii && Banned.Contains((char)r.Value)) continue;
            sb.Append(r.ToString());
        }
        var t = sb.ToString().Trim();
        if (t.Length == 0) return "Someone";
        // 40 characters as people count them (an emoji is one), like the Mac host.
        var info = new StringInfo(t);
        return info.LengthInTextElements > 40 ? info.SubstringByTextElements(0, 40) : t;
    }

    /// <summary>Someone signed in, as the account server vouched for them ({name, email, avatar}); null if it doesn't look right.</summary>
    public static Person? SignedIn(JsonObject? o, bool guest, string? browser = null) =>
        o == null ? null : Checked(Str(o["name"]), Str(o["email"]), Str(o["avatar"]), guest, browser);

    /// <summary>The same, from a message read with JsonDocument (the relay's "open").</summary>
    public static Person? SignedIn(JsonElement o, bool guest, string? browser = null) =>
        o.ValueKind != JsonValueKind.Object ? null : Checked(Str(o, "name"), Str(o, "email"), Str(o, "avatar"), guest, browser);

    private static Person? Checked(string? name, string? email, string? avatar, bool guest, string? browser)
    {
        // A username has one form (account-server/server.mjs): lowercase a-z, digits, _ and ., so never "a (b@c.d)".
        if (name is not { Length: >= 1 and <= 40 } || !name.All(c => c is (>= 'a' and <= 'z') or (>= '0' and <= '9') or '_' or '.')) return null;
        if (email != null && !(new StringInfo(email).LengthInTextElements <= 254 && email.Contains('@') && !email.Any(IsNewline))) email = null;
        if (avatar != null && !(avatar.Length <= 64 && avatar.All(char.IsAsciiHexDigit))) avatar = null;
        return new Person(name, Verified: true, Guest: guest, Email: email, Avatar: avatar, Browser: browser);
    }

    /// <summary>Line breaks of any kind (what Swift's Character.isNewline counts).</summary>
    private static bool IsNewline(char c) => c is '\n' or '\v' or '\f' or '\r' or '\u0085' or '\u2028' or '\u2029';

    private static string? Str(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static string? Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
}
