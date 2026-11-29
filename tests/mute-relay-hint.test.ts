import { describe, it, expect } from "vitest";
import type { Event } from "nostr-tools";
import { parseMuteListEvent, muteListToTags } from "@/lib/nostr";
import { muteListFromTags } from "@/lib/lazarus/local";

const AUTHOR =
  "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
const NOTE =
  "7fbdb29d4a282077096095e1479c71938224452f4b0682c6b0e5abffc11116f2";

function muteEvent(tags: string[][]): Event {
  return {
    id: NOTE,
    pubkey: AUTHOR,
    created_at: Math.floor(Date.now() / 1000),
    kind: 10000,
    tags,
    sig: "",
    content: "",
  } as unknown as Event;
}

describe("mute tag relay hints", () => {
  it("parses reason, event ref, and relay hint from [p, A, reason, N, relay]", async () => {
    const tag = ["p", AUTHOR, "spam", NOTE, "wss://r.example"];
    const list = await parseMuteListEvent(muteEvent([tag]));

    const item = list.pubkeys[0];
    expect(item.reason).toBe("spam");
    expect(item.eventRef).toBe(NOTE);
    expect(item.eventRelay).toBe("wss://r.example");

    const fromRestore = muteListFromTags([tag]).pubkeys[0];
    expect(fromRestore.reason).toBe("spam");
    expect(fromRestore.eventRef).toBe(NOTE);
    expect(fromRestore.eventRelay).toBe("wss://r.example");
  });

  it("parses [p, A, relay] as no reason and no relay", async () => {
    const tag = ["p", AUTHOR, "wss://r.example"];
    const list = await parseMuteListEvent(muteEvent([tag]));

    const item = list.pubkeys[0];
    expect(item.reason).toBeUndefined();
    expect(item.eventRef).toBeUndefined();
    expect(item.eventRelay).toBeUndefined();
  });

  it("reads and writes back [p, A, '', N, relay] unchanged", () => {
    const tag = ["p", AUTHOR, "", NOTE, "wss://r.example"];
    const list = muteListFromTags([tag]);
    expect(muteListToTags(list)).toEqual([tag]);
  });

  it("keeps a hintless entry hintless through a roundtrip", () => {
    const tag = ["p", AUTHOR, "spam", NOTE];
    const list = muteListFromTags([tag]);
    expect(muteListToTags(list)).toEqual([tag]);
  });
});
