import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  SimplePool,
  type Event,
  type EventTemplate,
} from "nostr-tools";
import type { MuteList } from "@/types";

vi.stubGlobal("localStorage", {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
});

const { setLazarusSocketFactory } = await import("@/lib/lazarus/relays");
const { useStore } = await import("@/lib/store");
const { setMuteListBase } = await import("@/lib/muteListBase");
const {
  FollowListUnavailableError,
  MuteListIncompleteError,
  getConfirmedFollows,
  loadOwnMuteList,
  publishFollowList,
  publishMuteList,
  unfollowMultipleUsers,
  unfollowUser,
} = await import("@/lib/nostr");

const [A, B, C, D] = ["a", "b", "c", "d"].map((c) => c.repeat(64));
const RELAYS = ["wss://one.example", "wss://two.example"];

// What each fake relay holds; a relay set to "down" refuses the connection.
let relays: Record<string, Event[] | "down">;
let published: Event[];
let secret: Uint8Array;
let me: string;
let canDecrypt: boolean;

const sign = (template: EventTemplate) => finalizeEvent(template, secret);
const list = (
  kind: number,
  created_at: number,
  tags: string[][],
  content = "",
) => sign({ kind, created_at, tags, content });
const p = (...pubkeys: string[]) => pubkeys.map((pubkey) => ["p", pubkey]);
const mutes = (
  ...items: { value: string; reason?: string; private?: boolean }[]
): MuteList => ({
  pubkeys: items.map((item) => ({ type: "pubkey", private: false, ...item })),
  words: [],
  tags: [],
  threads: [],
});
const encrypt = (tags: string[][]) => `enc:${JSON.stringify(tags)}`;

beforeEach(() => {
  secret = generateSecretKey();
  me = getPublicKey(secret);
  canDecrypt = true;
  published = [];
  relays = { [RELAYS[0]]: [], [RELAYS[1]]: [] };
  setLazarusSocketFactory((url) => {
    const socket = {
      readyState: 1,
      onopen: null as ((e: unknown) => void) | null,
      onmessage: null as ((e: { data: unknown }) => void) | null,
      onerror: null as ((e: unknown) => void) | null,
      onclose: null as ((e: unknown) => void) | null,
      send(data: string) {
        const [type, id, filter] = JSON.parse(data);
        if (type !== "REQ") return;
        queueMicrotask(() => {
          for (const event of relays[url] as Event[]) {
            if (filter.kinds.includes(event.kind)) {
              socket.onmessage?.({
                data: JSON.stringify(["EVENT", id, event]),
              });
            }
          }
          socket.onmessage?.({ data: JSON.stringify(["EOSE", id]) });
        });
      },
      close() {},
    };
    queueMicrotask(() =>
      relays[url] === "down" ? socket.onerror?.({}) : socket.onopen?.({}),
    );
    return socket;
  });
  vi.spyOn(SimplePool.prototype, "publish").mockImplementation((_, event) => {
    published.push(event);
    return [Promise.resolve("")];
  });
  useStore.setState({
    session: { pubkey: me, relays: RELAYS, connected: true } as never,
    signer: {
      getPublicKey: async () => me,
      signEvent: async (template: EventTemplate) => sign(template),
      nip44Encrypt: async (_: string, text: string) => `enc:${text}`,
      nip44Decrypt: async (_: string, text: string) => {
        if (!canDecrypt) throw new Error("denied");
        return text.slice(4);
      },
    } as never,
  });
  setMuteListBase(null);
});
afterEach(() => {
  setLazarusSocketFactory();
  vi.restoreAllMocks();
});

describe("unfollowing", () => {
  it("publishes nothing when no relay answers", async () => {
    relays = { [RELAYS[0]]: "down", [RELAYS[1]]: "down" };
    await expect(unfollowUser(A, RELAYS)).rejects.toThrow(/reach your relays/);
    await expect(getConfirmedFollows(me, RELAYS)).rejects.toThrow();
    expect(published).toEqual([]);
  });

  it("publishes nothing when relays have no follow list", async () => {
    await expect(unfollowMultipleUsers([A], RELAYS)).rejects.toBeInstanceOf(
      FollowListUnavailableError,
    );
    expect(published).toEqual([]);
  });

  it("edits the newest list and keeps its other tags", async () => {
    relays[RELAYS[0]] = [list(3, 100, p(A, B))];
    relays[RELAYS[1]] = [list(3, 200, [...p(A, C), ["t", "nostr"]], "x")];
    await unfollowUser(A, RELAYS);
    expect(published[0].tags).toEqual([...p(C), ["t", "nostr"]]);
    expect(published[0].content).toBe("x");
  });

  it("applies quick unfollows in turn, even when relays lag", async () => {
    relays[RELAYS[0]] = [list(3, 100, p(A, B, C))];
    await Promise.all([unfollowUser(A, RELAYS), unfollowUser(B, RELAYS)]);
    expect(published[1].tags).toEqual(p(C));
    expect(published[1].created_at).toBeGreaterThan(published[0].created_at);
  });

  it("doesn't republish when there is nothing to remove", async () => {
    relays[RELAYS[0]] = [list(3, 100, p(A))];
    await unfollowUser(B, RELAYS);
    expect(published).toEqual([]);
  });

  it("dates a restore after a list from the future", async () => {
    const future = Math.floor(Date.now() / 1000) + 5000;
    relays[RELAYS[0]] = [list(3, future, p(A))];
    await publishFollowList([B], RELAYS);
    expect(published[0].created_at).toBe(future + 1);
  });
});

describe("publishing the mute list", () => {
  it("keeps mutes and unmutes made in another app", async () => {
    relays[RELAYS[0]] = [list(10000, 100, p(A, B))];
    const loaded = await loadOwnMuteList(me, RELAYS);
    relays[RELAYS[1]] = [list(10000, 200, [...p(B, C), ["x", "other"]])];

    const edited = mutes(...loaded.pubkeys, { value: D });
    useStore.getState().setMuteList(edited);
    await publishMuteList(edited, RELAYS);

    expect(published[0].tags).toEqual([["x", "other"], ...p(B, C, D)]);
    const shown = useStore.getState().muteList.pubkeys.map((i) => i.value);
    expect(shown).toEqual([B, C, D]);
  });

  it("applies the user's removals and changes to the newer list", async () => {
    relays[RELAYS[0]] = [list(10000, 100, p(A, B))];
    await loadOwnMuteList(me, RELAYS);
    relays[RELAYS[0]] = [list(10000, 200, p(A, B, C))];
    await publishMuteList(mutes({ value: B, reason: "spam" }), RELAYS);
    expect(published[0].tags).toEqual([...p(C), ["p", B, "spam"]]);
  });

  it("refuses when the list never loaded", async () => {
    relays[RELAYS[0]] = [list(10000, 100, p(A, B))];
    await expect(
      publishMuteList(mutes({ value: C }), RELAYS),
    ).rejects.toBeInstanceOf(MuteListIncompleteError);
    expect(published).toEqual([]);
  });

  it("never drops private mutes that couldn't be decrypted", async () => {
    relays[RELAYS[0]] = [list(10000, 100, p(A), encrypt(p(B)))];
    canDecrypt = false;
    const loaded = await loadOwnMuteList(me, RELAYS);
    expect(loaded.pubkeys.map((i) => i.value)).toEqual([A]);
    const edited = mutes(...loaded.pubkeys, { value: C });
    await expect(publishMuteList(edited, RELAYS)).rejects.toThrow(/decrypted/);
    expect(published).toEqual([]);

    // Once the signer cooperates, the private mute is still there
    canDecrypt = true;
    await publishMuteList(edited, RELAYS);
    expect(published[0].tags).toEqual(p(A, C));
    expect(published[0].content).toBe(encrypt(p(B)));
  });

  it("starts a first list when relays confirm there is none", async () => {
    await loadOwnMuteList(me, RELAYS);
    await publishMuteList(mutes({ value: A }), RELAYS);
    expect(published[0].tags).toEqual(p(A));
  });

  it("publishes a confirmed restore exactly as given", async () => {
    relays[RELAYS[0]] = [list(10000, 100, p(A, B))];
    await publishMuteList(mutes({ value: C }), RELAYS, { replace: true });
    expect(published[0].tags).toEqual(p(C));
  });

  it("builds a second edit on the first", async () => {
    relays[RELAYS[0]] = [list(10000, 100, p(A))];
    await loadOwnMuteList(me, RELAYS);
    await publishMuteList(mutes({ value: A }, { value: B }), RELAYS);
    await publishMuteList(mutes({ value: B }), RELAYS);
    expect(published[1].tags).toEqual(p(B));
  });
});
