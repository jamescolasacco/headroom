import Foundation

/// Who someone connected (or asking to connect) is, as this computer and everyone in its sessions see them.
///
/// Someone signed in to Headroom is their username and email, vouched for by the account server: this computer's own
/// account by its check-ins, a guest by the relay's "open" message for their connection (never by the browser). They
/// show as "robin (robin@example.com)". A guest without an account is the name they typed, shown as "Alex (Guest)";
/// a typed name can't contain @ or brackets, so it can't pass for a signed-in one.
public struct Person: Equatable {
    public var name: String
    public var email: String?
    /// The seed every client draws this person's picture from (signed in only).
    public var avatar: String?
    public var verified: Bool
    public var guest: Bool
    /// This computer's own account: which of its browsers this is ("Safari on iPhone").
    public var browser: String?

    public init(name: String, email: String? = nil, avatar: String? = nil, verified: Bool, guest: Bool, browser: String? = nil) {
        self.name = name
        self.email = email
        self.avatar = avatar
        self.verified = verified
        self.guest = guest
        self.browser = browser
    }

    /// "robin (robin@example.com)", or "Alex (Guest)".
    public var label: String {
        guard verified else { return "\(name) (Guest)" }
        guard let email, !email.isEmpty, email != name else { return name }
        return "\(name) (\(email))"
    }

    public var json: JSONObject {
        ["name": name, "email": email as Any?, "avatar": avatar as Any?, "verified": verified, "guest": guest,
         "browser": browser as Any?, "label": label]
    }

    /// A guest without an account: the name they typed, printable, without @ or brackets, at most 40 characters.
    public static func typed(_ name: String?) -> Person {
        Person(name: typedName(name), verified: false, guest: true)
    }

    static func typedName(_ s: String?) -> String {
        let banned = CharacterSet(charactersIn: "@()[]{}<>")
        let kept = (s ?? "").unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0) && !CharacterSet.illegalCharacters.contains($0) && !banned.contains($0)
        }
        let t = String(String.UnicodeScalarView(kept)).trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "Someone" : String(t.prefix(40))
    }

    /// Someone signed in, as the account server vouched for them ({name, email, avatar}); nil if it doesn't look right.
    public static func signedIn(_ o: JSONObject?, guest: Bool, browser: String? = nil) -> Person? {
        guard let o, let name = o.str("name"), (1...40).contains(name.count),
              name.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "_" || $0 == ".") }) else { return nil }
        let email = o.str("email").flatMap { $0.count <= 254 && $0.contains("@") && !$0.contains(where: \.isNewline) ? $0 : nil }
        let avatar = o.str("avatar").flatMap { $0.count <= 64 && $0.allSatisfy(\.isHexDigit) ? $0 : nil }
        return Person(name: name, email: email, avatar: avatar, verified: true, guest: guest, browser: browser)
    }
}
