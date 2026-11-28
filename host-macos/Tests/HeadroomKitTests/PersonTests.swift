import XCTest
@testable import HeadroomKit

/// Who someone is, as this computer and everyone in its sessions see them: signed in as "username (email)" (vouched for
/// by the account server), a guest without an account as "Name (Guest)", and a typed name can't pass for a signed-in one.
final class PersonTests: XCTestCase {
    func testLabels() {
        XCTAssertEqual(Person(name: "robin", email: "robin@example.com", verified: true, guest: false).label, "robin (robin@example.com)")
        XCTAssertEqual(Person(name: "bob", email: "bob@example.com", verified: true, guest: true).label, "bob (bob@example.com)")
        XCTAssertEqual(Person.typed("Alex").label, "Alex (Guest)")
        // An account server older than usernames: the email alone.
        XCTAssertEqual(Person(name: "old@example.com", verified: true, guest: false).label, "old@example.com")
    }

    func testTypedNamesCantPassForSignedInOnes() {
        XCTAssertEqual(Person.typed("robin (robin@example.com)").name, "robin robinexample.com")
        XCTAssertEqual(Person.typed("  Bob [admin] <x> {y}  ").name, "Bob admin x y")
        XCTAssertEqual(Person.typed("\u{7}Sam\n").name, "Sam")
        XCTAssertEqual(Person.typed("").name, "Someone")
        XCTAssertEqual(Person.typed("@()").name, "Someone")
        XCTAssertEqual(Person.typed(String(repeating: "a", count: 60)).name.count, 40)
        XCTAssertFalse(Person.typed("x").verified)
        XCTAssertTrue(Person.typed("x").guest)
    }

    func testSignedInComesOnlyInTheRightShape() {
        let p = Person.signedIn(["name": "rob_in.2", "email": "robin@example.com", "avatar": "0123456789abcdef"], guest: true)
        XCTAssertEqual(p?.label, "rob_in.2 (robin@example.com)")
        XCTAssertEqual(p?.avatar, "0123456789abcdef")
        XCTAssertEqual(p?.verified, true)
        XCTAssertNil(Person.signedIn(nil, guest: true))
        XCTAssertNil(Person.signedIn(["email": "x@y.z"], guest: true), "no name")
        XCTAssertNil(Person.signedIn(["name": "Robin"], guest: true), "usernames are lowercase")
        XCTAssertNil(Person.signedIn(["name": "a (b@c.d)"], guest: true))
        XCTAssertNil(Person.signedIn(["name": "x@y.z"], guest: true))
        XCTAssertNil(Person.signedIn(["name": "robin", "avatar": "<svg>"], guest: true)?.avatar)
        XCTAssertNil(Person.signedIn(["name": "robin", "email": "not an email"], guest: true)?.email)
    }

    func testPeopleJsonCarriesTheLabel() {
        let j = Person(name: "robin", email: "robin@example.com", avatar: "ab", verified: true, guest: false, browser: "Safari on iPhone").json
        XCTAssertEqual(j["label"] as? String, "robin (robin@example.com)")
        XCTAssertEqual(j["browser"] as? String, "Safari on iPhone")
        XCTAssertEqual(j["verified"] as? Bool, true)
        XCTAssertEqual(j["guest"] as? Bool, false)
    }
}
