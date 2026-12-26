import { describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import type { Event as NostrEvent, Filter } from "nostr-tools";
import {
  buildProfileMeta,
  checkZombie,
  classifyZombie,
  DEEP_SCAN_RELAYS,
  extractRelayHints,
  LIVENESS_KINDS,
  selectExtraRelays,
  ZOMBIE_CHECK_RELAYS,
  type ZombiePoolLike,
} from "../lib/zombieCheck";

const PUBKEY = "a".repeat(64);
const NPUB = nip19.npubEncode(PUBKEY);
const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);

function makeEvent(
  overrides: Partial<NostrEvent> & { id: string; kind: number; created_at: number },
): NostrEvent {
  return {
    pubkey: PUBKEY,
    tags: [],
    content: "",
    sig: "0".repeat(128),
    ...overrides,
  };
}

function makeMockPool(handlers: {
  subscribe?: (
    url: string,
    filter: Filter,
  ) => { events?: NostrEvent[]; eose?: boolean; closeImmediately?: boolean };
  querySync?: (relays: string[], filter: Filter) => Promise<NostrEvent[]> | NostrEvent[];
}) {
  const closedRelays: string[][] = [];
  const subscribeCalls: Array<{ url: string; filter: Filter }> = [];
  const querySyncCalls: Array<{ relays: string[]; filter: Filter }> = [];

  const pool: ZombiePoolLike = {
    subscribe: vi.fn((relays, filter, params) => {
      const url = relays[0];
      subscribeCalls.push({ url, filter });
      const res = handlers.subscribe?.(url, filter) ?? { events: [], eose: true };
      queueMicrotask(() => {
        for (const ev of res.events ?? []) {
          params.onevent?.(ev);
        }
        if (res.eose !== false) {
          params.oneose?.();
        } else if (res.closeImmediately) {
          params.onclose?.(["closed"]);
        }
      });
      return { close: vi.fn() };
    }),
    querySync: vi.fn(async (relays, filter) => {
      querySyncCalls.push({ relays, filter });
      return (await handlers.querySync?.(relays, filter)) ?? [];
    }),
    close: vi.fn((relays) => {
      closedRelays.push(relays);
    }),
  };

  return { pool, closedRelays, subscribeCalls, querySyncCalls };
}

describe("zombieCheck parity with Plebs vs. Zombies", () => {
  it("ships PVZ's curated Pass-1 relays, deep relays, and full 80-kind LIVENESS_KINDS without 9735", () => {
    expect(ZOMBIE_CHECK_RELAYS).toEqual([
      "wss://relay.primal.net",
      "wss://purplepag.es",
      "wss://relay.nos.social",
      "wss://relay.ditto.pub",
      "wss://relay.nostr.net",
      "wss://soloco.nl",
    ]);
    expect(DEEP_SCAN_RELAYS).toEqual([
      "wss://soloco.nl",
      "wss://atlas.nostr.land",
      "wss://relay.ditto.pub",
      "wss://relay.nostr.net",
      "wss://relay.snort.social",
      "wss://nostr.bitcoiner.social",
    ]);
    expect(LIVENESS_KINDS).toContain(10050);
    expect(LIVENESS_KINDS).toContain(10063);
    expect(LIVENESS_KINDS).toContain(30818);
    expect(LIVENESS_KINDS).toContain(9734);
    expect(LIVENESS_KINDS).not.toContain(9735);
  });

  it("queries kind-less and LIVENESS_KINDS concurrently on every relay even when kind-less finds an older event", async () => {
    const staleEvent = makeEvent({
      id: "old-90d",
      kind: 1,
      created_at: now() - 90 * DAY,
    });
    const recentKindedEvent = makeEvent({
      id: "fresh-2d",
      kind: 0,
      created_at: now() - 2 * DAY,
      content: JSON.stringify({ name: "alice" }),
    });

    const { pool, subscribeCalls } = makeMockPool({
      subscribe(url, filter) {
        if (url === "wss://purplepag.es") {
          if (!filter.kinds) {
            return { events: [], eose: false, closeImmediately: true };
          }
          return { events: [recentKindedEvent], eose: true };
        }
        if (url === "wss://relay.ditto.pub" && !filter.kinds) {
          return { events: [staleEvent], eose: true };
        }
        return { events: [], eose: true };
      },
      querySync(_relays, filter) {
        if (filter.kinds?.[0] === 0) return [recentKindedEvent];
        return [];
      },
    });

    const result = await checkZombie(NPUB, () => {}, {
      _deps: {
        createPool: () => pool,
        fetchPrimalProfiles: vi.fn(async () => []),
        fetchVertexProfile: vi.fn(async () => null),
        verify: () => true,
        relayTimeoutMs: 500,
        profileTimeoutMs: 500,
      },
    });

    // Both filters ran on purplepag.es even though ditto.pub returned a kind-less event.
    const purpleFilters = subscribeCalls.filter((c) => c.url === "wss://purplepag.es");
    expect(purpleFilters.some((c) => c.filter.kinds === undefined)).toBe(true);
    expect(purpleFilters.some((c) => Array.isArray(c.filter.kinds))).toBe(true);

    // Recent event settled the verdict inside ALIVE_DAYS -> no Pass 3 deep scan.
    expect(result.category).toBe("active");
    expect(result.name).toBe("alice");
    expect(result.relaysQueried).toBe(ZOMBIE_CHECK_RELAYS.length);
  });

  it("falls back to Primal cache when Pass-1 relays pruned kind:0 and folds the verified kind:0 into liveness", async () => {
    const cachedProfileTs = now() - 500 * DAY;
    const cachedProfile = makeEvent({
      id: "primal-k0",
      kind: 0,
      created_at: cachedProfileTs,
      content: JSON.stringify({
        display_name: "Cassie",
        picture: "https://example.com/cassie.png",
      }),
    });

    const fetchPrimal = vi.fn(async () => [cachedProfile]);
    const fetchVertex = vi.fn(async () => null);
    const { pool, closedRelays } = makeMockPool({
      subscribe() {
        return { events: [], eose: true };
      },
      querySync() {
        return [];
      },
    });

    const result = await checkZombie(NPUB, () => {}, {
      _deps: {
        createPool: () => pool,
        fetchPrimalProfiles: fetchPrimal,
        fetchVertexProfile: fetchVertex,
        verify: () => true,
        relayTimeoutMs: 500,
        profileTimeoutMs: 500,
      },
    });

    expect(fetchPrimal).toHaveBeenCalledWith(PUBKEY);
    expect(fetchVertex).not.toHaveBeenCalled();
    expect(result.displayName).toBe("Cassie");
    expect(result.picture).toBe("https://example.com/cassie.png");
    expect(result.category).toBe("ancient");
    // Verified kind:0 was folded into liveness so lastActivity is non-null!
    expect(result.lastActivity).toBe(cachedProfileTs);
    expect(result.daysSinceActivity).toBeGreaterThanOrEqual(499);
    // 6 Pass-1 relays + 3 unique deep relays (atlas, snort, bitcoiner) = 9
    expect(result.relaysQueried).toBe(9);
    expect(closedRelays).toHaveLength(1);
    expect(closedRelays[0]).toHaveLength(9);
  });

  it("falls back to Vertex when both Pass-1 relays and Primal have no verified kind:0", async () => {
    const badPrimal = makeEvent({
      id: "forged-k0",
      kind: 0,
      created_at: now() - 10 * DAY,
      content: JSON.stringify({ name: "forged" }),
    });
    const vertexProfile = makeEvent({
      id: "vertex-k0",
      kind: 0,
      created_at: now() - 400 * DAY,
      content: JSON.stringify({ name: "vertex-user" }),
    });

    const fetchPrimal = vi.fn(async () => [badPrimal]);
    const fetchVertex = vi.fn(async () => vertexProfile);
    const { pool } = makeMockPool({
      subscribe() {
        return { events: [], eose: true };
      },
      querySync() {
        return [];
      },
    });

    const result = await checkZombie(NPUB, () => {}, {
      _deps: {
        createPool: () => pool,
        fetchPrimalProfiles: fetchPrimal,
        fetchVertexProfile: fetchVertex,
        verify: (e) => e.id === "vertex-k0",
        relayTimeoutMs: 500,
        profileTimeoutMs: 500,
      },
    });

    expect(fetchPrimal).toHaveBeenCalledOnce();
    expect(fetchVertex).toHaveBeenCalledOnce();
    expect(result.name).toBe("vertex-user");
    expect(result.lastActivity).toBe(vertexProfile.created_at);
  });

  it("prioritizes nprofile relay hints and newest NIP-65 write relays ahead of read relays and stops early when alive", async () => {
    const nprofile = nip19.nprofileEncode({
      pubkey: PUBKEY,
      relays: ["wss://hint.example/", "wss://hint.example"],
    });

    const nip65Old = makeEvent({
      id: "nip65-old",
      kind: 10002,
      created_at: now() - 400 * DAY,
      tags: [["r", "wss://ancient-relay.example"]],
    });
    const nip65New = makeEvent({
      id: "nip65-new",
      kind: 10002,
      created_at: now() - 5 * DAY,
      tags: [
        ["r", "wss://user-read.example", "read"],
        ["r", "wss://user-write.example/", "write"],
        ["r", "wss://relay.primal.net/"], // duplicate of Pass 1
      ],
    });
    const recentOnWrite = makeEvent({
      id: "recent-on-write",
      kind: 1,
      created_at: now() - 3 * DAY,
    });

    const queriedUrls: string[] = [];
    const { pool } = makeMockPool({
      subscribe(url, filter) {
        if (!filter.kinds) queriedUrls.push(url);
        if (url === "wss://user-write.example/" && !filter.kinds) {
          return { events: [recentOnWrite], eose: true };
        }
        return { events: [], eose: true };
      },
      querySync(_relays, filter) {
        if (filter.kinds?.[0] === 10002) return [nip65Old, nip65New];
        return [];
      },
    });

    const result = await checkZombie(nprofile, () => {}, {
      _deps: {
        createPool: () => pool,
        fetchPrimalProfiles: vi.fn(async () => []),
        fetchVertexProfile: vi.fn(async () => null),
        verify: () => true,
        relayTimeoutMs: 500,
        profileTimeoutMs: 500,
      },
    });

    const pass2Urls = queriedUrls.slice(ZOMBIE_CHECK_RELAYS.length);
    expect(pass2Urls).toEqual([
      "wss://hint.example/",
      "wss://user-write.example/",
      "wss://user-read.example",
    ]);
    // Verdict settled alive in Pass 2 -> deep relays were NOT scanned.
    expect(queriedUrls).not.toContain("wss://atlas.nostr.land");
    expect(result.category).toBe("active");
    expect(result.relaysQueried).toBe(ZOMBIE_CHECK_RELAYS.length + 3);
  });

  it("throws a network error instead of reporting Ancient Zombie when no relay answers", async () => {
    const { pool } = makeMockPool({
      subscribe() {
        return { events: [], eose: false, closeImmediately: true };
      },
      querySync() {
        return [];
      },
    });

    await expect(
      checkZombie(NPUB, () => {}, {
        _deps: {
          createPool: () => pool,
          fetchPrimalProfiles: vi.fn(async () => []),
          fetchVertexProfile: vi.fn(async () => null),
          relayTimeoutMs: 200,
          profileTimeoutMs: 200,
        },
      }),
    ).rejects.toThrow(/Could not reach any relay/);
  });

  describe("deletion cross-validation & profile history", () => {
    it("treats an account active >1h after deletion and <120d ago as resurrected (not burned)", () => {
      const deletedAt = now() - 40 * DAY;
      const meta = buildProfileMeta([
        makeEvent({
          id: "del-1",
          kind: 0,
          created_at: deletedAt,
          content: JSON.stringify({ name: "phoenix", deleted: true }),
        }),
      ]);

      const postAfterDeletion = {
        id: "post-1",
        kind: 1,
        created_at: now() - 10 * DAY,
      };
      const verdict = classifyZombie([postAfterDeletion], meta);
      expect(verdict.category).toBe("active");
      expect(verdict.effectiveDeleted).toBe(false);
    });

    it("keeps burned verdict if post was within 1 hour of deletion flag or >=120 days old", () => {
      const deletedAt = now() - 10 * DAY;
      const meta = buildProfileMeta([
        makeEvent({
          id: "del-1",
          kind: 0,
          created_at: deletedAt,
          content: JSON.stringify({ name: "ghost", deleted: true }),
        }),
      ]);

      // Within the 1-hour grace window (30 min after deletion) -> still burned.
      const sameSession = {
        id: "post-soon",
        kind: 1,
        created_at: deletedAt + 1800,
      };
      expect(classifyZombie([sameSession], meta).category).toBe("burned");

      // Post >1h after deletion but 150 days ago -> outside 120d active window -> still burned.
      const oldDelMeta = buildProfileMeta([
        makeEvent({
          id: "del-old",
          kind: 0,
          created_at: now() - 200 * DAY,
          content: JSON.stringify({ name: "old-ghost", deleted: true }),
        }),
      ]);
      const oldPost = {
        id: "post-old",
        kind: 1,
        created_at: now() - 150 * DAY,
      };
      expect(classifyZombie([oldPost], oldDelMeta).category).toBe("burned");
    });
  });

  describe("extractRelayHints & selectExtraRelays", () => {
    it("extracts deduplicated ws(s) relay hints from nprofile (including nostr: and URL wrappers)", () => {
      const nprofile = nip19.nprofileEncode({
        pubkey: PUBKEY,
        relays: [
          "wss://one.example/",
          "wss://one.example",
          "https://not-a-relay.example",
          "wss://two.example",
        ],
      });
      expect(extractRelayHints(`nostr:${nprofile}`)).toEqual([
        "wss://one.example/",
        "wss://two.example",
      ]);
      expect(extractRelayHints(`https://njump.me/${nprofile}`)).toEqual([
        "wss://one.example/",
        "wss://two.example",
      ]);
      expect(extractRelayHints(NPUB)).toEqual([]);
    });

    it("caps extra relays at 10", () => {
      const many = Array.from({ length: 15 }, (_, i) => `wss://r${i}.example`);
      const picked = selectExtraRelays(many, [], new Set());
      expect(picked).toHaveLength(10);
    });
  });
});
