import { nip19, SimplePool, verifyEvent } from "nostr-tools";
import type { Event as NostrEvent, Filter } from "nostr-tools";

// Ported from Plebs vs. Zombies' Zombie Check (plebsvszombies.cc/zombiecheck).
// A single-account, read-only liveness lookup: any event the subject signed
// proves their key is still in use, so activity queries run BOTH a kind-less
// filter (matches everything) and an explicit LIVENESS_KINDS filter (for
// relays like purplepag.es that reject kind-less filters) concurrently on each
// relay. Narrowing to a handful of "social" kinds was the main source of false
// positives in the original — quiet reactors and mute-list editors looked dead
// when they weren't.
//
// Kind 9735 (zap receipt) is absent on purpose — receipts are signed by the
// recipient's zapper service, not by the user, so they never match an
// `authors` filter. Kind 9734 is the one the user actually signs.
export const LIVENESS_KINDS = [
  0, 1, 3, 4, 5, 6, 7, 8, 16, 20, 40, 41, 42, 1063, 1068, 1111, 1311, 1617,
  1621, 1984, 1985, 9734, 9802, 10000, 10001, 10002, 10003, 10015, 10030,
  30000, 30001, 30002, 30003, 30008, 30009, 30017, 30018, 30023, 30024, 30078,
  30311, 30315, 30402, 30617, 30618, 31922, 31923, 31924, 31925, 31989, 31990,
  34235, 34550,
  // Beyond the core set: other kinds a real account signs that relays keep.
  2, 9, 10, 11, 12, 21, 22, 43, 44, 1018, 1222, 1244, 9021,
  9041, 10005, 10006, 10007, 10009, 10012, 10050, 10063, 30004, 30005, 30015,
  30030, 30063, 30818, 31890,
];

// Pass-1 relays, mirrored from Plebs vs. Zombies' Zombie Check. Kept separate
// from Mutable's kind:10000 DEFAULT_RELAYS (which is tuned for mute-list
// coverage) so both apps scan the exact same healthy, high-retention set.
export const ZOMBIE_CHECK_RELAYS = [
  "wss://relay.primal.net",
  "wss://purplepag.es",
  "wss://relay.nos.social",
  "wss://relay.ditto.pub",
  "wss://relay.nostr.net",
  "wss://soloco.nl",
];

// High-retention public relays, scanned only when the verdict is still
// unsettled. They keep events long after regular relays have pruned them, so
// an account that looks years-dead on pass 1 sometimes has recent activity
// here. Mirrors Plebs vs. Zombies' DEEP_RELAYS / DEEP_SCAN_RELAYS.
export const DEEP_SCAN_RELAYS = [
  "wss://soloco.nl",
  "wss://atlas.nostr.land",
  "wss://relay.ditto.pub",
  "wss://relay.nostr.net",
  "wss://relay.snort.social",
  "wss://nostr.bitcoiner.social",
];

// Profile cache / indexer fallbacks for inactive accounts whose kind:0 has
// been pruned from regular relays — the exact population Zombie Check inspects.
const PRIMAL_CACHE_ENDPOINTS = [
  "wss://cache2.primal.net/v1",
  "wss://cache1.primal.net/v1",
];
const VERTEX_RELAY = "wss://relay.vertexlab.io";

const RELAY_TIMEOUT_MS = 6000;
const PROFILE_TIMEOUT_MS = 6000;
const PRIMAL_TIMEOUT_MS = 5000;
const MAX_EXTRA_RELAYS = 10;

// Below this many days the verdict is already "Alive" and no further relay
// can improve it, so the deep scan stops early.
const ALIVE_DAYS = 60;

// Days after which an account counts as a zombie (Plebs vs. Zombies defaults).
const ACTIVE_CUTOFF_DAYS = 120;
const FRESH_DAYS = 90;
const ROTTING_DAYS = 180;
const ANCIENT_DAYS = 365;

// Display-only: the classifier lumps everyone under 120 days into "active";
// anyone quiet for 2+ months gets the softer "possible infection" warning.
const INFECTION_DAYS = 60;

// Grace period after a deleted kind:0 event so events published in the same
// client session don't falsely look like a resurrection.
const RESURRECTION_GRACE_SECONDS = 3600;

export type ZombieCategory =
  | "burned"
  | "ancient"
  | "rotting"
  | "fresh"
  | "infected"
  | "active";

export type DeletionState = "current" | "past" | "none";

export interface ZombieCheckResult {
  pubkey: string;
  npub: string;
  name: string | null;
  displayName: string | null;
  picture: string | null;
  nip05: string | null;
  category: ZombieCategory;
  daysSinceActivity: number | null;
  lastActivity: number | null;
  deletion: { state: DeletionState; markedAt: number | null };
  relaysQueried: number;
}

export interface ProfileMeta {
  name: string | null;
  displayName: string | null;
  picture: string | null;
  nip05: string | null;
  deleted: boolean;
  /** Timestamp of the latest deleted=true profile event when currently deleted. */
  markedDeletedAt: number | null;
  /** Whether any profile event in the fetched history ever set deleted=true. */
  everMarkedDeleted: boolean;
  firstMarkedDeletedAt: number | null;
}

export interface LivenessEvent {
  id: string;
  created_at: number;
  kind: number;
  pubkey?: string;
  content?: string;
  sig?: string;
}

export type ZombieCheckProgress = (stage: string) => void;

export interface ZombiePoolLike {
  subscribe: SimplePool["subscribe"];
  querySync: SimplePool["querySync"];
  close: SimplePool["close"];
}

export interface CheckZombieOptions {
  /** Relay hints decoded from an nprofile/nevent/naddr identifier. */
  relayHints?: string[];
  /** Test seam: override pool construction, Primal/Vertex fallbacks, or timeouts. */
  _deps?: {
    createPool?: () => ZombiePoolLike;
    fetchPrimalProfiles?: (pubkey: string) => Promise<NostrEvent[]>;
    fetchVertexProfile?: (pubkey: string) => Promise<NostrEvent | null>;
    verify?: (event: NostrEvent) => boolean;
    relayTimeoutMs?: number;
    profileTimeoutMs?: number;
  };
}

export const relayKey = (url: string): string =>
  String(url || "")
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "");

const relayName = (url: string): string =>
  url.replace(/^wss?:\/\//i, "").replace(/\/+$/, "");

const daysSince = (ts: number): number =>
  Math.floor((Date.now() / 1000 - ts) / 86400);

const newestDays = (events: LivenessEvent[]): number | null => {
  if (!events.length) return null;
  let newest = -Infinity;
  for (const e of events) {
    if (e.created_at > newest) newest = e.created_at;
  }
  return daysSince(newest);
};

const settledAlive = (events: LivenessEvent[]): boolean => {
  const days = newestDays(events);
  return days !== null && days < ALIVE_DAYS;
};

const safeParse = (content: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * Extract valid ws(s):// relay hints from a pasted nprofile, nevent, or naddr
 * string (including nostr: prefixes and URLs containing one). Returns [] for
 * plain npubs, hex pubkeys, or names.
 */
export function extractRelayHints(raw: string): string[] {
  let text = String(raw || "").trim();
  if (!text) return [];
  text = text.replace(/^(?:web\+)?nostr:/i, "").replace(/^@/, "");
  if (/^https?:\/\//i.test(text)) {
    const match = text.match(/(?:nprofile|nevent|naddr)1[02-9ac-hj-np-z]{6,}/i);
    if (!match) return [];
    text = match[0];
  }
  if (!/^(?:nprofile|nevent|naddr)1[02-9ac-hj-np-z]{6,}$/i.test(text)) {
    return [];
  }
  try {
    const decoded = nip19.decode(text.toLowerCase());
    let rawRelays: string[] | undefined;
    if (
      decoded.type === "nprofile" ||
      decoded.type === "nevent" ||
      decoded.type === "naddr"
    ) {
      rawRelays = decoded.data.relays;
    }
    if (!Array.isArray(rawRelays)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of rawRelays) {
      const trimmed = String(r || "").trim();
      if (!/^wss?:\/\//i.test(trimmed)) continue;
      const key = relayKey(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Build prioritized, deduplicated extra relays to scan after Pass 1:
 * nprofile/event relay hints first, then NIP-65 write/both relays from the
 * newest kind:10002 event, then read-only relays, capped at MAX_EXTRA_RELAYS.
 */
export function selectExtraRelays(
  relayHints: string[],
  relayListEvents: NostrEvent[],
  alreadyQueried: Set<string>,
): string[] {
  const candidates: string[] = [...relayHints];

  if (relayListEvents.length > 0) {
    const latest = [...relayListEvents].sort(
      (a, b) => (b.created_at || 0) - (a.created_at || 0),
    )[0];
    const writeOrBoth: string[] = [];
    const readOnly: string[] = [];
    for (const tag of latest.tags || []) {
      if (tag[0] !== "r" || !tag[1]) continue;
      const marker = (tag[2] || "").toLowerCase();
      if (marker === "read") readOnly.push(tag[1]);
      else writeOrBoth.push(tag[1]);
    }
    candidates.push(...writeOrBoth, ...readOnly);
  }

  const picked: string[] = [];
  const seen = new Set<string>(alreadyQueried);
  for (const rawUrl of candidates) {
    const cleaned = String(rawUrl || "").trim();
    if (!/^wss?:\/\//i.test(cleaned)) continue;
    const key = relayKey(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    picked.push(cleaned);
    if (picked.length >= MAX_EXTRA_RELAYS) break;
  }
  return picked;
}

/**
 * Run a single filter against a single relay via subscribe() so we distinguish
 * a relay that actually answered (EOSE or event) from a timeout / connect
 * failure — querySync resolves [] in both cases.
 */
function subscribeSingleRelay(
  pool: ZombiePoolLike,
  url: string,
  filter: Filter,
  timeoutMs: number,
): Promise<{ events: NostrEvent[]; answered: boolean }> {
  return new Promise((resolve) => {
    const collected: NostrEvent[] = [];
    let settled = false;
    let answered = false;
    let sub: { close?: (reason?: string) => void } | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sub?.close?.();
      } catch {
        // Ignore close errors on dead sockets.
      }
      resolve({ events: collected, answered });
    };

    const timer = setTimeout(finish, timeoutMs);

    try {
      sub = pool.subscribe([url], filter, {
        maxWait: timeoutMs,
        onevent(event) {
          answered = true;
          collected.push(event);
        },
        oneose() {
          answered = true;
          finish();
        },
        onclose() {
          finish();
        },
      });
    } catch {
      finish();
    }
  });
}

/**
 * Query each relay independently with BOTH kind-less and explicit
 * LIVENESS_KINDS filters concurrently:
 * - A slow or dead relay cannot stall the check or cut off healthy ones.
 * - Relays that reject kind-less filters (e.g. purplepag.es) still return
 *   their newest events even when an older event was found elsewhere.
 * - Real EOSE-based reachability prevents offline failures from reading as
 *   "Ancient Zombie".
 * - Resolves early as soon as `stopWhen` reports the verdict is settled.
 */
async function scanRelays(
  pool: ZombiePoolLike,
  relays: string[],
  pubkey: string,
  limit: number,
  groupLabel: string,
  timeoutMs: number,
  onProgress: ZombieCheckProgress,
  stopWhen?: (events: NostrEvent[]) => boolean,
): Promise<{ events: NostrEvent[]; reachable: boolean }> {
  const byId = new Map<string, NostrEvent>();
  const foundList = () =>
    [...byId.values()].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

  let completed = 0;
  let reachableCount = 0;
  let resolveEarly: (() => void) | null = null;
  const early = new Promise<void>((resolve) => {
    resolveEarly = resolve;
  });

  const baseFilter: Filter = { authors: [pubkey], limit };
  const kindedFilter: Filter = {
    authors: [pubkey],
    kinds: LIVENESS_KINDS,
    limit,
  };

  const tick = (url: string) => {
    completed++;
    const current = foundList();
    const days = newestDays(current);
    const seen =
      days === null ? "nothing yet" : `newest ${formatGone(days)} ago`;
    onProgress(
      `Searching ${groupLabel} — ${completed}/${relays.length} checked ` +
        `(${relayName(url)}) · ${current.length} event${current.length === 1 ? "" : "s"}, ${seen}`,
    );
    if (stopWhen && stopWhen(current)) {
      resolveEarly?.();
    }
  };

  const all = Promise.all(
    relays.map(async (url) => {
      try {
        const [anyRes, kindedRes] = await Promise.all([
          subscribeSingleRelay(pool, url, baseFilter, timeoutMs),
          subscribeSingleRelay(pool, url, kindedFilter, timeoutMs),
        ]);
        if (anyRes.answered || kindedRes.answered) reachableCount++;
        for (const ev of [...anyRes.events, ...kindedRes.events]) {
          if (ev?.id && !byId.has(ev.id)) byId.set(ev.id, ev);
        }
      } catch {
        // Silence from one relay is not evidence of death.
      } finally {
        tick(url);
      }
    }),
  );

  await Promise.race([all, early]);
  const events = foundList();
  return { events, reachable: reachableCount > 0 || events.length > 0 };
}

/**
 * Bounded querySync helper so a hanging relay can never push a profile or
 * relay-list lookup past its timeout budget.
 */
async function querySyncBounded(
  pool: ZombiePoolLike,
  relays: string[],
  filter: Filter,
  timeoutMs: number,
): Promise<NostrEvent[]> {
  if (relays.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pool.querySync(relays, filter, { maxWait: timeoutMs }).catch(() => []),
      new Promise<NostrEvent[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs + 500);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Profile fallback via Primal's public cache API. Relays prune kind:0 events
 * from inactive accounts — the exact population Zombie Check inspects — so
 * profiles often survive only in cache/indexers. Returned events are verified
 * cryptographically by the caller before use.
 */
function fetchPrimalProfileEvents(pubkey: string): Promise<NostrEvent[]> {
  if (typeof WebSocket === "undefined") return Promise.resolve([]);
  return new Promise((resolve) => {
    let endpointIndex = 0;
    const results: NostrEvent[] = [];

    const tryEndpoint = () => {
      if (endpointIndex >= PRIMAL_CACHE_ENDPOINTS.length) {
        resolve(results);
        return;
      }
      const endpoint = PRIMAL_CACHE_ENDPOINTS[endpointIndex++];
      let ws: WebSocket;
      try {
        ws = new WebSocket(endpoint);
      } catch {
        tryEndpoint();
        return;
      }
      const reqId = `zcp_${Date.now()}_${endpointIndex}`;
      let done = false;
      const settle = () => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          // ignore
        }
        resolve(results);
      };
      const timeout = setTimeout(settle, PRIMAL_TIMEOUT_MS);

      ws.onopen = () => {
        try {
          ws.send(
            JSON.stringify([
              "REQ",
              reqId,
              { cache: ["user_infos", { pubkeys: [pubkey] }] },
            ]),
          );
        } catch {
          settle();
        }
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (
            msg[0] === "EVENT" &&
            msg[2] &&
            msg[2].kind === 0 &&
            msg[2].pubkey === pubkey
          ) {
            results.push(msg[2] as NostrEvent);
          }
          if (msg[0] === "EOSE") settle();
        } catch {
          // ignore malformed cache frame
        }
      };
      ws.onerror = () => {
        if (done) return;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          // ignore
        }
        tryEndpoint();
      };
    };

    tryEndpoint();
  });
}

/**
 * Final profile fallback: the Vertex indexer relay (wss://relay.vertexlab.io),
 * which retains kind:0 profiles long after regular relays prune them.
 */
async function fetchVertexProfile(
  pubkey: string,
  timeoutMs = PROFILE_TIMEOUT_MS,
): Promise<NostrEvent | null> {
  const vertexPool = new SimplePool();
  try {
    const events = await querySyncBounded(
      vertexPool,
      [VERTEX_RELAY],
      { kinds: [0], authors: [pubkey], limit: 5 },
      timeoutMs,
    );
    const valid: NostrEvent[] = [];
    for (const e of events) {
      if (!e || e.kind !== 0 || e.pubkey !== pubkey) continue;
      try {
        if (verifyEvent(e)) valid.push(e);
      } catch {
        // ignore unverified event
      }
    }
    valid.sort((a, b) => b.created_at - a.created_at);
    return valid[0] ?? null;
  } catch {
    return null;
  } finally {
    try {
      vertexPool.close([VERTEX_RELAY]);
    } catch {
      // ignore
    }
  }
}

/**
 * Reconstruct profile metadata and deletion-request history across ALL fetched
 * kind:0 events — not just the latest — so a profile that was marked deleted
 * and later restored still reports its past deletion request.
 */
export function buildProfileMeta(events: NostrEvent[]): ProfileMeta {
  const empty: ProfileMeta = {
    name: null,
    displayName: null,
    picture: null,
    nip05: null,
    deleted: false,
    markedDeletedAt: null,
    everMarkedDeleted: false,
    firstMarkedDeletedAt: null,
  };

  if (events.length === 0) return empty;

  const byId = new Map<string, NostrEvent>();
  for (const e of events) {
    if (e?.id && e.kind === 0 && !byId.has(e.id)) byId.set(e.id, e);
  }
  const sorted = [...byId.values()].sort((a, b) => b.created_at - a.created_at);

  const profiles = sorted
    .map((e) => ({ ts: e.created_at, parsed: safeParse(e.content) }))
    .filter((p): p is { ts: number; parsed: Record<string, unknown> } =>
      Boolean(p.parsed),
    );
  if (profiles.length === 0) return empty;

  const isDeleted = (p: Record<string, unknown>) =>
    p.deleted === true || p.deleted === "true";

  const latest = profiles[0].parsed;
  const deleted = isDeleted(latest);
  const markedDeletedAt = deleted ? profiles[0].ts : null;

  let everMarkedDeleted = deleted;
  let firstMarkedDeletedAt: number | null = deleted ? profiles[0].ts : null;
  for (const p of profiles) {
    if (isDeleted(p.parsed)) {
      everMarkedDeleted = true;
      if (firstMarkedDeletedAt === null || p.ts < firstMarkedDeletedAt) {
        firstMarkedDeletedAt = p.ts;
      }
    }
  }

  return {
    name: typeof latest.name === "string" ? latest.name : null,
    displayName:
      typeof latest.display_name === "string"
        ? latest.display_name
        : typeof latest.displayName === "string"
          ? latest.displayName
          : null,
    picture: typeof latest.picture === "string" ? latest.picture : null,
    nip05: typeof latest.nip05 === "string" ? latest.nip05 : null,
    deleted,
    markedDeletedAt,
    everMarkedDeleted,
    firstMarkedDeletedAt,
  };
}

export function classifyZombie(
  events: LivenessEvent[],
  meta: ProfileMeta,
): { category: ZombieCategory; days: number | null; effectiveDeleted: boolean } {
  const last = events[0]?.created_at ?? null;
  const days = last != null ? daysSince(last) : null;

  // Cross-validate deletion flag against activity (mirrors Plebs vs. Zombies):
  // if the user signed events strictly (> 1 hour) after the deleted profile
  // event and within the 120-day active window, treat them as active/infected,
  // not burned.
  let effectiveDeleted = meta.deleted;
  if (
    effectiveDeleted &&
    last != null &&
    meta.markedDeletedAt != null &&
    last > meta.markedDeletedAt + RESURRECTION_GRACE_SECONDS &&
    days != null &&
    days < ACTIVE_CUTOFF_DAYS
  ) {
    effectiveDeleted = false;
  }

  if (effectiveDeleted) {
    return { category: "burned", days, effectiveDeleted: true };
  }

  if (days === null) {
    return { category: "ancient", days: null, effectiveDeleted: false };
  }

  // Ultra conservative: any activity within 120 days is "active" so no false
  // positives slip into the hunt.
  if (days < ACTIVE_CUTOFF_DAYS) {
    // Display-only refinement: anyone quiet for 2+ months gets the softer
    // "possible infection" warning rather than a clean bill of health.
    return {
      category: days >= INFECTION_DAYS ? "infected" : "active",
      days,
      effectiveDeleted: false,
    };
  }
  if (days >= ANCIENT_DAYS) {
    return { category: "ancient", days, effectiveDeleted: false };
  }
  if (days >= ROTTING_DAYS) {
    return { category: "rotting", days, effectiveDeleted: false };
  }
  if (days >= FRESH_DAYS) {
    return { category: "fresh", days, effectiveDeleted: false };
  }
  return { category: "active", days, effectiveDeleted: false };
}

/** "1 year, 2 months" style duration for the verdict detail line. */
export function formatGone(days: number | null): string | null {
  if (days == null) return null;
  if (days < 1) return "less than a day";
  if (days < 30) return `${days} day${days === 1 ? "" : "s"}`;
  if (days < 365) {
    const months = Math.floor(days / 30);
    return `${months} month${months === 1 ? "" : "s"}`;
  }
  const years = Math.floor(days / 365);
  const remMonths = Math.floor((days % 365) / 30);
  const yearStr = `${years} year${years === 1 ? "" : "s"}`;
  return remMonths > 0
    ? `${yearStr}, ${remMonths} month${remMonths === 1 ? "" : "s"}`
    : yearStr;
}

/**
 * Check whether any Nostr user is a zombie and see how long they've been
 * gone. Accepts an npub, nprofile or hex pubkey; read-only, so it works
 * identically for signed-in and signed-out visitors.
 */
export async function checkZombie(
  identifier: string,
  onProgress: ZombieCheckProgress = () => {},
  options: CheckZombieOptions = {},
): Promise<ZombieCheckResult> {
  const query = identifier.trim();

  let pubkey: string;
  let embeddedHints: string[] = [];
  if (/^[0-9a-f]{64}$/i.test(query)) {
    pubkey = query.toLowerCase();
  } else {
    const decoded = nip19.decode(query);
    if (decoded.type === "npub") {
      pubkey = decoded.data as string;
    } else if (decoded.type === "nprofile") {
      const data = decoded.data as { pubkey: string; relays?: string[] };
      pubkey = data.pubkey;
      embeddedHints = Array.isArray(data.relays) ? data.relays : [];
    } else {
      throw new Error("Not a valid npub or pubkey.");
    }
  }

  const relayHints = [...embeddedHints, ...(options.relayHints ?? [])];
  const deps = options._deps ?? {};
  const relayTimeoutMs = deps.relayTimeoutMs ?? RELAY_TIMEOUT_MS;
  const profileTimeoutMs = deps.profileTimeoutMs ?? PROFILE_TIMEOUT_MS;
  const verify = deps.verify ?? verifyEvent;
  const fetchPrimal = deps.fetchPrimalProfiles ?? fetchPrimalProfileEvents;
  const fetchVertex =
    deps.fetchVertexProfile ?? ((pk: string) => fetchVertexProfile(pk, profileTimeoutMs));

  // Self-contained pool per check so concurrent scans or closed sockets can
  // never collide with Mutable's shared singleton pool.
  const pool: ZombiePoolLike = deps.createPool
    ? deps.createPool()
    : new SimplePool();

  const queriedKeys = new Set<string>();
  const queriedRelays: string[] = [];
  const recordQueried = (urls: string[]) => {
    for (const u of urls) {
      const k = relayKey(u);
      if (k && !queriedKeys.has(k)) {
        queriedKeys.add(k);
        queriedRelays.push(u);
      }
    }
  };

  const byId = new Map<string, NostrEvent>();
  const addEvents = (evs: NostrEvent[]) => {
    for (const e of evs) {
      if (e?.id && !byId.has(e.id)) byId.set(e.id, e);
    }
  };
  const currentEvents = (): NostrEvent[] =>
    [...byId.values()].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

  const profileById = new Map<string, NostrEvent>();
  const addProfileEvents = (evs: NostrEvent[]) => {
    for (const e of evs) {
      if (e?.id && e.kind === 0 && e.pubkey === pubkey && !profileById.has(e.id)) {
        profileById.set(e.id, e);
      }
    }
  };

  try {
    recordQueried(ZOMBIE_CHECK_RELAYS);
    onProgress(`Searching ${ZOMBIE_CHECK_RELAYS.length} default relays…`);

    // Pass 1: curated default relays, kind-less + explicit LIVENESS_KINDS
    // concurrently per relay. Profile (kind:0) and NIP-65 relay list
    // (kind:10002) ride along in parallel so nothing waits on them.
    const [pass1, pass1Profiles, relayListEvents] = await Promise.all([
      scanRelays(
        pool,
        ZOMBIE_CHECK_RELAYS,
        pubkey,
        20,
        "default relays",
        relayTimeoutMs,
        onProgress,
        settledAlive,
      ),
      querySyncBounded(
        pool,
        ZOMBIE_CHECK_RELAYS,
        { kinds: [0], authors: [pubkey], limit: 100 },
        profileTimeoutMs,
      ),
      querySyncBounded(
        pool,
        ZOMBIE_CHECK_RELAYS,
        { kinds: [10002], authors: [pubkey], limit: 5 },
        profileTimeoutMs,
      ),
    ]);

    let anyReachable =
      pass1.reachable || pass1Profiles.length > 0 || relayListEvents.length > 0;
    addEvents(pass1.events);
    addProfileEvents(pass1Profiles);
    addProfileEvents(pass1.events);

    // Profile fallback ladder when regular Pass-1 relays pruned the account's
    // kind:0: Primal cache first, then Vertex indexer relay. Every cached
    // event must pass cryptographic signature verification before use.
    if (profileById.size === 0) {
      onProgress("Checking profile cache…");
      const cached = await fetchPrimal(pubkey).catch(() => []);
      for (const e of cached) {
        try {
          if (e && e.kind === 0 && e.pubkey === pubkey && verify(e)) {
            addProfileEvents([e]);
          }
        } catch {
          // ignore unverified event
        }
      }
    }

    if (profileById.size === 0) {
      onProgress("Checking the Vertex relay…");
      const vertex = await fetchVertex(pubkey).catch(() => null);
      if (vertex && vertex.kind === 0 && vertex.pubkey === pubkey) {
        try {
          if (verify(vertex)) addProfileEvents([vertex]);
        } catch {
          // ignore unverified event
        }
      }
    }

    // Escalate only while the verdict could still change — activity already
    // inside the "Alive" band (< 60 days) cannot be improved on.
    if (!settledAlive(currentEvents())) {
      const extraRelays = selectExtraRelays(
        relayHints,
        relayListEvents,
        queriedKeys,
      );

      if (extraRelays.length > 0) {
        recordQueried(extraRelays);
        onProgress(`Checking ${extraRelays.length} of their own relays…`);
        const own = await scanRelays(
          pool,
          extraRelays,
          pubkey,
          20,
          "their own relays",
          relayTimeoutMs,
          onProgress,
          settledAlive,
        );
        anyReachable = anyReachable || own.reachable;
        addEvents(own.events);
        addProfileEvents(own.events);

        // Their home relays may also be the only ones still holding kind:0.
        if (profileById.size === 0) {
          const ownProfiles = await querySyncBounded(
            pool,
            extraRelays,
            { kinds: [0], authors: [pubkey], limit: 5 },
            profileTimeoutMs,
          );
          addProfileEvents(ownProfiles);
        }
      }

      if (!settledAlive(currentEvents())) {
        const deepRelays = DEEP_SCAN_RELAYS.filter(
          (url) => !queriedKeys.has(relayKey(url)),
        );
        if (deepRelays.length > 0) {
          recordQueried(deepRelays);
          onProgress(
            `Checking ${deepRelays.length} high-retention relay${deepRelays.length === 1 ? "" : "s"}…`,
          );
          const deep = await scanRelays(
            pool,
            deepRelays,
            pubkey,
            20,
            "high-retention relays",
            relayTimeoutMs,
            onProgress,
            settledAlive,
          );
          anyReachable = anyReachable || deep.reachable;
          addEvents(deep.events);
          addProfileEvents(deep.events);

          if (profileById.size === 0) {
            const deepProfiles = await querySyncBounded(
              pool,
              deepRelays,
              { kinds: [0], authors: [pubkey], limit: 5 },
              profileTimeoutMs,
            );
            addProfileEvents(deepProfiles);
          }
        }
      }
    }

    // No relay answered at all — that's a network failure, not a dead account.
    // Reporting a zombie here would be a false positive.
    if (!anyReachable) {
      throw new Error(
        "Could not reach any relay to check this user. Check your connection and try again.",
      );
    }

    // A verified kind:0 profile event (including from Primal cache or Vertex)
    // is itself a signed liveness event; fold it into activity before
    // classifying so an account with a known signed profile never reads as
    // "No activity found on any relay we checked".
    for (const pe of profileById.values()) {
      if (pe?.id && pe.pubkey === pubkey && typeof pe.created_at === "number") {
        addEvents([pe]);
      }
    }

    const sortedEvents = currentEvents();
    const meta = buildProfileMeta([...profileById.values()]);
    const { category, days, effectiveDeleted } = classifyZombie(
      sortedEvents,
      meta,
    );

    let npub: string;
    try {
      npub = nip19.npubEncode(pubkey);
    } catch {
      npub = "";
    }

    return {
      pubkey,
      npub,
      name: meta.name,
      displayName: meta.displayName,
      picture: meta.picture,
      nip05: meta.nip05,
      category,
      daysSinceActivity: days,
      lastActivity: sortedEvents[0]?.created_at ?? null,
      deletion: {
        state: effectiveDeleted
          ? "current"
          : meta.everMarkedDeleted
            ? "past"
            : "none",
        markedAt: effectiveDeleted
          ? meta.markedDeletedAt
          : meta.firstMarkedDeletedAt,
      },
      relaysQueried: queriedKeys.size,
    };
  } finally {
    try {
      if (queriedRelays.length > 0) pool.close(queriedRelays);
    } catch {
      // ignore close errors
    }
  }
}
