import { describe, expect, it } from "vitest";
import { nip19 } from "nostr-tools";
import {
  buildFirstNoteShare,
  formatFirstNoteTimestamp,
  formatOrdinal,
  getNostrversaryYears,
  FIRST_NOTE_CAPTION,
} from "@/lib/firstNoteShare";

const note = {
  id: "b".repeat(64),
  pubkey: "a".repeat(64),
  // 2021-03-03T16:12:00Z
  created_at: 1614787920,
};

// A local date safely away from March 3 in every timezone.
const nonAnniversaryNow = new Date(2026, 5, 15, 12, 0, 0);

const localUnix = (year: number, monthIndex: number, day: number, hour = 12) =>
  Math.floor(new Date(year, monthIndex, day, hour, 0, 0).getTime() / 1000);

describe("formatFirstNoteTimestamp", () => {
  it("formats in UTC with a 12-hour clock", () => {
    expect(formatFirstNoteTimestamp(note.created_at)).toBe(
      "March 3, 2021, 4:12 PM UTC",
    );
  });

  it("handles midnight and noon", () => {
    expect(formatFirstNoteTimestamp(1614729600)).toBe(
      "March 3, 2021, 12:00 AM UTC",
    );
    expect(formatFirstNoteTimestamp(1614772800)).toBe(
      "March 3, 2021, 12:00 PM UTC",
    );
  });
});

describe("formatOrdinal", () => {
  it("formats standard ordinals and teen exceptions", () => {
    expect(formatOrdinal(1)).toBe("1st");
    expect(formatOrdinal(2)).toBe("2nd");
    expect(formatOrdinal(3)).toBe("3rd");
    expect(formatOrdinal(4)).toBe("4th");
    expect(formatOrdinal(11)).toBe("11th");
    expect(formatOrdinal(12)).toBe("12th");
    expect(formatOrdinal(13)).toBe("13th");
    expect(formatOrdinal(21)).toBe("21st");
    expect(formatOrdinal(22)).toBe("22nd");
    expect(formatOrdinal(23)).toBe("23rd");
    expect(formatOrdinal(111)).toBe("111th");
  });
});

describe("getNostrversaryYears", () => {
  it("returns the completed year count on the anniversary", () => {
    const createdAt = localUnix(2022, 11, 16);
    expect(getNostrversaryYears(createdAt, new Date(2023, 11, 16, 9, 0))).toBe(1);
    expect(getNostrversaryYears(createdAt, new Date(2026, 11, 16, 23, 59))).toBe(4);
  });

  it("returns null on the day the note was originally posted or earlier", () => {
    const createdAt = localUnix(2026, 11, 16);
    expect(getNostrversaryYears(createdAt, new Date(2026, 11, 16, 18, 0))).toBeNull();
    expect(getNostrversaryYears(createdAt, new Date(2025, 11, 16, 18, 0))).toBeNull();
  });

  it("returns null on neighboring days or other months", () => {
    const createdAt = localUnix(2022, 11, 16);
    expect(getNostrversaryYears(createdAt, new Date(2026, 11, 15, 23, 59))).toBeNull();
    expect(getNostrversaryYears(createdAt, new Date(2026, 11, 17, 0, 1))).toBeNull();
    expect(getNostrversaryYears(createdAt, new Date(2026, 10, 16, 12, 0))).toBeNull();
  });

  it("handles Feb 29 notes in leap and non-leap years", () => {
    const leapNote = localUnix(2024, 1, 29);
    // Non-leap year celebrates on Feb 28 only
    expect(getNostrversaryYears(leapNote, new Date(2025, 1, 28, 12, 0))).toBe(1);
    expect(getNostrversaryYears(leapNote, new Date(2025, 2, 1, 12, 0))).toBeNull();
    // Leap year waits for Feb 29
    expect(getNostrversaryYears(leapNote, new Date(2028, 1, 28, 12, 0))).toBeNull();
    expect(getNostrversaryYears(leapNote, new Date(2028, 1, 29, 12, 0))).toBe(4);
  });
});

describe("buildFirstNoteShare", () => {
  it("leads with the caption and includes the timestamp and quote", () => {
    const { content, nevent, anniversaryYears } = buildFirstNoteShare(note, {
      relays: ["wss://relay.example"],
      now: nonAnniversaryNow,
    });
    expect(anniversaryYears).toBeNull();
    expect(content.startsWith(`${FIRST_NOTE_CAPTION}\n`)).toBe(true);
    expect(FIRST_NOTE_CAPTION).toBe("I found #MyFirstNote with #Mutable.");
    expect(content).toContain("🐣 March 3, 2021, 4:12 PM UTC");
    expect(content).not.toContain("#Nostrversary");
    expect(content).toContain(`nostr:${nevent}`);
  });

  it("encodes the note id, author, and relay hints in the nevent", () => {
    const { nevent } = buildFirstNoteShare(note, {
      relays: ["wss://relay.example"],
      now: nonAnniversaryNow,
    });
    const decoded = nip19.decode(nevent);
    expect(decoded.type).toBe("nevent");
    if (decoded.type === "nevent") {
      expect(decoded.data.id).toBe(note.id);
      expect(decoded.data.author).toBe(note.pubkey);
      expect(decoded.data.relays).toEqual(["wss://relay.example"]);
      expect(decoded.data.kind).toBe(1);
    }
  });

  it("tags the quote, author, hashtags, and client", () => {
    const { tags } = buildFirstNoteShare(note, {
      relays: ["wss://relay.example"],
      now: nonAnniversaryNow,
    });
    expect(tags).toContainEqual([
      "q",
      note.id,
      "wss://relay.example",
      note.pubkey,
    ]);
    expect(tags).toContainEqual(["p", note.pubkey]);
    expect(tags).toContainEqual(["t", "MyFirstNote"]);
    expect(tags).toContainEqual(["t", "Mutable"]);
    expect(tags).not.toContainEqual(["t", "Nostrversary"]);
    expect(tags).toContainEqual(["client", "Mutable"]);
  });

  it("adds anniversary wording and #Nostrversary tag on the note's anniversary", () => {
    const localNote = {
      ...note,
      created_at: localUnix(2022, 11, 16, 14),
    };
    const { content, tags, nevent, anniversaryYears } = buildFirstNoteShare(
      localNote,
      {
        relays: ["wss://relay.example"],
        now: new Date(2026, 11, 16, 10, 0, 0),
      },
    );
    expect(anniversaryYears).toBe(4);
    expect(content).toContain("🎉 Today is my 4th #Nostrversary!");
    expect(content).toContain(`🐣 ${formatFirstNoteTimestamp(localNote.created_at)}`);
    expect(content).toContain(`nostr:${nevent}`);
    expect(tags).toContainEqual(["t", "MyFirstNote"]);
    expect(tags).toContainEqual(["t", "Mutable"]);
    expect(tags).toContainEqual(["t", "Nostrversary"]);
    expect(tags).toContainEqual(["client", "Mutable"]);
  });

  it("works without relay hints", () => {
    const { tags } = buildFirstNoteShare(note, { now: nonAnniversaryNow });
    expect(tags).toContainEqual(["q", note.id, "", note.pubkey]);
  });
});
