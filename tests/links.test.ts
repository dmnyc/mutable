import { describe, expect, it } from "vitest";
import { nip19 } from "nostr-tools";
import {
  getEventLink,
  getJumbleProfileLink,
  getMutedEventLink,
  getMutedNevent,
  getPostedNoteLink,
  getProfileLink,
} from "@/lib/utils/links";

const PUBKEY =
  "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
const EVENT =
  "7fbdb29d4a282077096095e1479c71938224452f4b0682c6b0e5abffc11116f2";

describe("getProfileLink", () => {
  it("links to Jumble by npub, from hex, npub, or nprofile", () => {
    const want = `https://jumble.social/users/${nip19.npubEncode(PUBKEY)}`;
    expect(getProfileLink(PUBKEY)).toBe(want);
    expect(getProfileLink(PUBKEY.toUpperCase())).toBe(want);
    expect(getProfileLink(nip19.npubEncode(PUBKEY))).toBe(want);
    expect(getProfileLink(nip19.nprofileEncode({ pubkey: PUBKEY }))).toBe(want);
  });

  it("returns # for anything else", () => {
    expect(getProfileLink("not a key")).toBe("#");
  });
});

describe("getJumbleProfileLink", () => {
  it("links to Jumble by hex pubkey, from hex, npub, or nprofile", () => {
    const want = `https://jumble.social/users/${nip19.npubEncode(PUBKEY)}`;
    expect(getJumbleProfileLink(PUBKEY)).toBe(want);
    expect(getJumbleProfileLink(PUBKEY.toUpperCase())).toBe(want);
    expect(getJumbleProfileLink(nip19.npubEncode(PUBKEY))).toBe(want);
    expect(getJumbleProfileLink(nip19.nprofileEncode({ pubkey: PUBKEY }))).toBe(
      want,
    );
  });

  it("returns # for anything else", () => {
    expect(getJumbleProfileLink("not a key")).toBe("#");
  });
});

describe("getEventLink", () => {
  it("links to Jumble by note1, from hex, note1, or nevent1", () => {
    const want = `https://jumble.social/notes/${nip19.noteEncode(EVENT)}`;
    expect(getEventLink(EVENT)).toBe(want);
    expect(getEventLink(nip19.noteEncode(EVENT))).toBe(want);
    expect(
      getEventLink(
        nip19.neventEncode({ id: EVENT, relays: ["wss://nos.lol"] }),
      ),
    ).toBe(want);
  });

  it("returns # for anything else", () => {
    expect(getEventLink("nope")).toBe("#");
  });
});

describe("getPostedNoteLink", () => {
  it("links a just-posted note on Jumble as an nevent with relay hints", () => {
    const link = getPostedNoteLink(EVENT, {
      relays: [
        "wss://a.example",
        "wss://b.example",
        "wss://c.example",
        "wss://d.example",
      ],
      author: PUBKEY,
    });
    expect(link.startsWith("https://jumble.social/notes/nevent1")).toBe(true);
    const decoded = nip19.decode(link.split("/notes/")[1]);
    expect(decoded.type).toBe("nevent");
    if (decoded.type === "nevent") {
      expect(decoded.data.id).toBe(EVENT);
      expect(decoded.data.author).toBe(PUBKEY);
      expect(decoded.data.relays).toHaveLength(3);
    }
  });
});

describe("getMutedEventLink / getMutedNevent", () => {
  it("links a muted note as an nevent with the entry's author and relay hint", () => {
    const link = getMutedEventLink(EVENT, {
      author: PUBKEY,
      relay: "wss://r.example",
    });
    expect(link).toBe(
      `https://jumble.social/notes/${getMutedNevent(EVENT, {
        author: PUBKEY,
        relay: "wss://r.example",
      })}`,
    );
    const decoded = nip19.decode(link.split("/notes/")[1]);
    expect(decoded.type).toBe("nevent");
    if (decoded.type === "nevent") {
      expect(decoded.data.id).toBe(EVENT);
      expect(decoded.data.author).toBe(PUBKEY);
      expect(decoded.data.relays).toEqual(["wss://r.example"]);
    }
  });

  it("still carries the author when the entry has no relay hint", () => {
    const decoded = nip19.decode(getMutedNevent(EVENT, { author: PUBKEY }));
    expect(decoded.type).toBe("nevent");
    if (decoded.type === "nevent") {
      expect(decoded.data.id).toBe(EVENT);
      expect(decoded.data.author).toBe(PUBKEY);
      expect(decoded.data.relays ?? []).toHaveLength(0);
    }
  });
});
