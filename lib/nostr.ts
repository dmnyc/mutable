import {
  SimplePool,
  Event,
  EventTemplate,
  VerifiedEvent,
  Filter,
  getPublicKey,
  nip19,
  nip04,
} from "nostr-tools";
import {
  MuteList,
  MuteItem,
  MUTE_LIST_KIND,
  PUBLIC_LIST_KIND,
  Profile,
  PROFILE_KIND,
  FOLLOW_LIST_KIND,
  RELAY_LIST_KIND,
  MutealResult,
  PublicMuteList,
  DomainPurgeResult,
  ReciprocalResult,
  REPORT_KIND,
  ReportResult,
  ReportFiledResult,
  ReportFeedEntry,
  DeletionEntry,
  RecoveredNote,
} from "@/types";
import {
  nextCreatedAt,
  queueListEdit,
  readCurrentList,
  rememberList,
} from "./currentList";
import {
  getMuteListBase,
  mergeMuteEdits,
  setMuteListBase,
} from "./muteListBase";
import { useStore } from "./store";
import { Signer } from "./signers";
import {
  extractTagReason,
  extractTagEventRef,
  extractTagEventRelay,
} from "@/lib/utils/nostrHelpers";
import {
  brainstormCountEvents,
  brainstormMetadata,
  brainstormSearchProfiles,
  type BrainstormProfile,
} from "./brainstorm";
import { dmEventToMeta } from "./dmEnvelopes";
import { filterHealthyRelays, recordRelayScanOutcomes } from "./relayHealth";

// Default relay list - reliable, well-maintained relays
// Based on what works consistently across clients in 2025
// Includes Primal's cache relays for better data coverage
// relay.damus.io is intentionally absent — it is being deprecated.
//
// This list is measured, not guessed. A greedy set-cover run over kind:10000
// "#p" scans for 18 sampled pubkeys (spanning heavily-, moderately- and
// lightly-muted accounts) produced the marginal coverage below:
//
//   nos.lol                 65.8%  (carries the clear majority)
//   nostr21.com            +16.0%
//   relay.mostr.pub         +7.9%
//   nostr.mom               +5.2%
//   theforest.nostr1.com    +2.8%
//   relay.nostrplebs.com    +0.6%
//   nostr.land / nostrelites.org / wellorder / snort   +0.1-0.5% each
//
// The first five reach ~97.7% of all discoverable results; the tail is kept
// for redundancy since each still contributes pairs the others miss. For
// reference, relay.damus.io adds only ~0.7% marginal coverage, so dropping it
// costs essentially nothing.
//
// purplepag.es is retained despite returning no kind:10000 results — it is a
// profile (kind:0) aggregator and is what keeps fetchProfile fresh.
export const DEFAULT_RELAYS = [
  "wss://nos.lol",
  "wss://nostr21.com",
  "wss://relay.mostr.pub",
  "wss://nostr.mom",
  "wss://theforest.nostr1.com",
  "wss://relay.primal.net",
  "wss://relay.nostr.net",
  "wss://relay.snort.social",
  "wss://purplepag.es",
  "wss://nostr.land",
  "wss://relay.nostrplebs.com",
];

// Wider list of known relays for maximum coverage (note nuking, archival, discovery)
export const KNOWN_RELAYS = [
  "wss://nos.lol",
  "wss://relay.snort.social",
  "wss://nostr.wine",
  "wss://relay.primal.net",
  "wss://purplepag.es",
  "wss://offchain.pub",
  "wss://nostr.mom",
  "wss://relay.nostr.net",
  "wss://relay.noswhere.com",
  "wss://relay.0xchat.com",
  // Measured contributors to kind:10000 coverage (see DEFAULT_RELAYS note).
  "wss://nostr21.com",
  "wss://relay.mostr.pub",
  "wss://theforest.nostr1.com",
  "wss://nostr.land",
  "wss://relay.nostrplebs.com",
  "wss://nostrelites.org",
  "wss://nostr-pub.wellorder.net",
  "wss://nostr.bitcoiner.social",
  "wss://eden.nostr.land",
  "wss://cache0.primal.net",
  "wss://cache1.primal.net",
  "wss://cache2.primal.net",
];

export function normalizeRelayUrl(relay: string): string | null {
  if (!relay) return null;
  const trimmed = relay.trim();
  if (!/^wss?:\/\//i.test(trimmed)) return null;
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

export function normalizeRelayList(relays: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  relays.forEach((relay) => {
    const clean = normalizeRelayUrl(relay);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    normalized.push(clean);
  });
  return normalized;
}

export function getComprehensiveRelayList(
  relays: string[],
  extraRelays: string[] = [],
): string[] {
  return normalizeRelayList([
    ...relays,
    ...DEFAULT_RELAYS,
    ...KNOWN_RELAYS,
    ...extraRelays,
  ]);
}

// Get expanded relay list by combining user's relays with defaults
export function getExpandedRelayList(
  userRelays: string[],
  maxRelays: number = 16,
): string[] {
  // Always include the defaults. They are the measured-high-yield relays, and
  // reserving room for them matters: with a cap at or below DEFAULT_RELAYS
  // length, a user with many relays of their own would crowd out every
  // default — including nos.lol, which carries the large majority of
  // kind:10000 results.
  const relaySet = new Set<string>(DEFAULT_RELAYS);

  // Then add the user's own relays, which may hold data the defaults lack.
  for (const relay of userRelays) {
    if (relaySet.size >= maxRelays) break;
    relaySet.add(relay);
  }

  return Array.from(relaySet);
}

// Relay set for network-wide mute/block scans (Mute-o-Scope, Muteuals,
// Dossier's mute card): the expanded list plus the KNOWN_RELAYS archival
// tail. Each tail relay contributes a small measured share of discoverable
// kind:10000 results on its own, and any stale copies it serves are
// filtered out by the unblock-verification pass in searchMutealsNetworkWide,
// so breadth no longer buys false positives.
export function getMuteScanRelayList(userRelays: string[]): string[] {
  // cache0-2.primal.net are Primal's cache tier: they accept subscriptions
  // and answer EOSE but never resolve "#p" tag queries, so in a mute scan
  // they are pure dead weight. They stay in KNOWN_RELAYS for other tools.
  // relay.ditto.pub measured the second-highest kind:10000 "#p" yield of
  // every relay probed (~50 events in ~1s), so it earns a slot.
  const NON_SCAN_RELAYS = new Set([
    "wss://cache0.primal.net",
    "wss://cache1.primal.net",
    "wss://cache2.primal.net",
  ]);
  return normalizeRelayList([
    ...getExpandedRelayList(userRelays),
    ...KNOWN_RELAYS,
    "wss://relay.ditto.pub",
  ]).filter((relay) => !NON_SCAN_RELAYS.has(relay));
}

// Namespace tags for community packs
export const PACK_NAMESPACE = "mutable";
export const PACK_CATEGORY = "community-pack";

// Nostrguard compatibility
export const NOSTRGUARD_NAMESPACE = "nostrguard";
export const NOSTRGUARD_CATEGORY = "scammer-pack";

// Pack categories
export const PACK_CATEGORIES = {
  SPAM: "spam",
  NSFW: "nsfw",
  SCAM: "scam",
  IMPERSONATION: "impersonation",
  BOT: "bot",
  HARASSMENT: "harassment",
  OTHER: "other",
} as const;

export type PackCategory =
  (typeof PACK_CATEGORIES)[keyof typeof PACK_CATEGORIES];

// Nostr pool instance (singleton)
let pool: SimplePool | null = null;

export function getPool(): SimplePool {
  if (!pool) {
    pool = new SimplePool();
  }
  return pool;
}

// NIP-07 interface (browser extension)
interface WindowWithNostr extends Window {
  nostr?: {
    getPublicKey(): Promise<string>;
    signEvent(event: EventTemplate): Promise<Event>;
    getRelays?(): Promise<{ [url: string]: { read: boolean; write: boolean } }>;
    nip04?: {
      encrypt(pubkey: string, plaintext: string): Promise<string>;
      decrypt(pubkey: string, ciphertext: string): Promise<string>;
    };
  };
}

declare const window: WindowWithNostr;

// Check if NIP-07 extension is available
export function hasNip07(): boolean {
  return typeof window !== "undefined" && window.nostr !== undefined;
}

// Get pubkey from NIP-07 extension
export async function getNip07Pubkey(): Promise<string> {
  if (!hasNip07() || !window.nostr) {
    throw new Error("NIP-07 extension not found");
  }
  return await window.nostr.getPublicKey();
}

// Sign event with NIP-07
export async function signWithNip07(event: EventTemplate): Promise<Event> {
  if (!hasNip07() || !window.nostr) {
    throw new Error("NIP-07 extension not found");
  }
  return await window.nostr.signEvent(event);
}

// Get relays from NIP-07
export async function getNip07Relays(): Promise<string[]> {
  if (!hasNip07() || !window.nostr?.getRelays) {
    return DEFAULT_RELAYS;
  }
  try {
    const relayObj = await window.nostr.getRelays();
    const relays = Object.keys(relayObj).filter((url) => relayObj[url].write);
    return relays.length > 0 ? relays : DEFAULT_RELAYS;
  } catch {
    return DEFAULT_RELAYS;
  }
}

// Get the active signer from the store
export function getSigner(): Signer {
  const signer = useStore.getState().signer;
  if (!signer) {
    throw new Error("No signer connected. Please log in first.");
  }
  return signer;
}

// Sign an event using the active signer
export async function signEvent(event: EventTemplate): Promise<VerifiedEvent> {
  const signer = getSigner();
  return await signer.signEvent(event);
}

// Get the user's public key from the active signer
export async function getSignerPubkey(): Promise<string> {
  const signer = getSigner();
  return await signer.getPublicKey();
}

// Fetch user's relay list from Nostr (NIP-65 kind:10002)
// Returns both the write relays and the full metadata
export async function fetchRelayListFromNostr(pubkey: string): Promise<{
  writeRelays: string[];
  metadata: {
    read: string[];
    write: string[];
    both: string[];
    timestamp: number;
  } | null;
}> {
  const pool = getPool();

  try {
    // Query kind:10002 relay list metadata from default relays
    const events = await pool.querySync(DEFAULT_RELAYS, {
      kinds: [RELAY_LIST_KIND],
      authors: [pubkey],
      limit: 1,
    });

    if (events.length === 0) {
      return { writeRelays: [], metadata: null };
    }

    const event = events[0];
    const read: string[] = [];
    const write: string[] = [];
    const both: string[] = [];

    // Parse all relay tags
    event.tags.forEach((tag) => {
      if (tag[0] === "r") {
        const relay = tag[1];
        const permission = tag[2];

        if (!permission) {
          both.push(relay);
        } else if (permission === "read") {
          read.push(relay);
        } else if (permission === "write") {
          write.push(relay);
        }
      }
    });

    // Extract write relays (both + write)
    const writeRelays = [...both, ...write];

    return {
      writeRelays,
      metadata: {
        read,
        write,
        both,
        timestamp: event.created_at,
      },
    };
  } catch (error) {
    console.error("Failed to fetch relay list from Nostr:", error);
    return { writeRelays: [], metadata: null };
  }
}

// Get best relay list - tries Nostr first, falls back to NIP-07, then defaults
// Returns both the relay URLs and the full metadata (if available from NIP-65)
export async function getBestRelayList(pubkey: string): Promise<{
  relays: string[];
  metadata: {
    read: string[];
    write: string[];
    both: string[];
    timestamp: number;
  } | null;
}> {
  // Try fetching from Nostr first (most accurate, matches what clients like Jumble show)
  const result = await fetchRelayListFromNostr(pubkey);
  if (result.writeRelays.length > 0) {
    console.log("Using relay list from Nostr (NIP-65):", result.writeRelays);
    return { relays: result.writeRelays, metadata: result.metadata };
  }

  // Fall back to NIP-07 extension relays
  const nip07Relays = await getNip07Relays();
  if (nip07Relays.length > 0 && nip07Relays !== DEFAULT_RELAYS) {
    console.log("Using relay list from NIP-07 extension:", nip07Relays);
    return { relays: nip07Relays, metadata: null };
  }

  // Last resort: use defaults
  console.log("Using default relay list");
  return { relays: DEFAULT_RELAYS, metadata: null };
}

// Fetch user's mute list (kind:10000)
export async function fetchMuteList(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event | null> {
  const pool = getPool();
  const events = await pool.querySync(relays, {
    kinds: [MUTE_LIST_KIND],
    authors: [pubkey],
    limit: 10,
  });

  if (events.length === 0) return null;

  // Sort by created_at to ensure we get the newest event
  events.sort((a, b) => b.created_at - a.created_at);
  return events[0];
}

// Decrypt private mutes from content field using the active signer
// Per NIP-51: detect NIP-04 vs NIP-44 by checking for "?iv=" in the ciphertext
async function decryptPrivateMutes(
  encryptedContent: string,
  authorPubkey: string,
  onFailure?: () => void,
): Promise<MuteList> {
  const privateMutes: MuteList = {
    pubkeys: [],
    words: [],
    tags: [],
    threads: [],
  };

  if (!encryptedContent || encryptedContent.trim() === "") {
    return privateMutes;
  }

  try {
    // Get the active signer for decryption
    const signer = useStore.getState().signer;
    if (!signer) {
      console.warn("No signer available for decryption");
      onFailure?.();
      return privateMutes;
    }

    // Per NIP-51 spec: detect cipher by searching for "?iv=" in ciphertext.
    // NIP-04 ciphertexts end with "?iv=<base64>", NIP-44 do not.
    const isNip04 = encryptedContent.includes("?iv=");

    let decrypted: string;
    if (isNip04) {
      decrypted = await signer.nip04Decrypt(authorPubkey, encryptedContent);
    } else {
      if (!signer.nip44Decrypt) {
        throw new Error(
          "Private mutes use NIP-44 encryption but your signer doesn't support NIP-44 decryption.",
        );
      }
      decrypted = await signer.nip44Decrypt(authorPubkey, encryptedContent);
    }

    // Guard against signers returning non-string values (e.g. {} from some extensions)
    if (typeof decrypted !== "string" || !decrypted.trim()) {
      onFailure?.();
      return privateMutes;
    }

    let privateTags: string[][];
    try {
      const parsed = JSON.parse(decrypted);
      if (!Array.isArray(parsed)) {
        console.warn("Decrypted private mutes is not an array");
        onFailure?.();
        return privateMutes;
      }
      privateTags = parsed as string[][];
    } catch {
      console.warn("Failed to parse decrypted private mutes");
      onFailure?.();
      return privateMutes;
    }

    for (const tag of privateTags) {
      const [tagType, value, ...rest] = tag;
      const reason = extractTagReason(rest);
      const eventRef = extractTagEventRef(rest);
      const eventRelay = extractTagEventRelay(rest);

      switch (tagType) {
        case "p":
          privateMutes.pubkeys.push({
            type: "pubkey",
            value,
            reason,
            eventRef,
            eventRelay,
            private: true,
          });
          break;
        case "word":
          privateMutes.words.push({
            type: "word",
            value,
            reason,
            eventRef,
            eventRelay,
            private: true,
          });
          break;
        case "t":
          privateMutes.tags.push({
            type: "tag",
            value,
            reason,
            eventRef,
            eventRelay,
            private: true,
          });
          break;
        case "e":
          privateMutes.threads.push({
            type: "thread",
            value,
            reason,
            private: true,
          });
          break;
      }
    }
  } catch (error) {
    console.error("Failed to decrypt private mutes:", error);
    onFailure?.();
  }

  return privateMutes;
}

// Parse mute list event into structured data (handles both public and private mutes)
// If skipCategoryTags is true, 't' tags are skipped (used for kind 30001 public lists where 't' = category, not muted hashtag)
export async function parseMuteListEvent(
  event: Event,
  skipCategoryTags: boolean = false,
  categoriesToSkip: string[] = [],
  onPrivateFailure?: () => void,
): Promise<MuteList> {
  const muteList: MuteList = {
    pubkeys: [],
    words: [],
    tags: [],
    threads: [],
  };

  // Parse public mutes from tags
  for (const tag of event.tags) {
    const [tagType, value, ...rest] = tag;
    const reason = extractTagReason(rest);
    const eventRef = extractTagEventRef(rest);
    const eventRelay = extractTagEventRelay(rest);

    switch (tagType) {
      case "p":
        muteList.pubkeys.push({
          type: "pubkey",
          value,
          reason,
          eventRef,
          eventRelay,
          private: false,
        });
        break;
      case "word":
        muteList.words.push({
          type: "word",
          value,
          reason,
          eventRef,
          eventRelay,
          private: false,
        });
        break;
      case "t":
        // For kind 30001 (public lists), some 't' tags are pack categories, not muted hashtags
        // Skip if it's in the categoriesToSkip array (e.g., "spam", "scam", etc.)
        // This allows us to distinguish between pack categories and actual muted hashtags
        const isCategory =
          categoriesToSkip.length > 0 && categoriesToSkip.includes(value);
        if (!skipCategoryTags && !isCategory) {
          muteList.tags.push({
            type: "tag",
            value,
            reason,
            eventRef,
            eventRelay,
            private: false,
          });
        }
        break;
      case "e":
        muteList.threads.push({
          type: "thread",
          value,
          reason,
          private: false,
        });
        break;
    }
  }

  // Parse private mutes from encrypted content (if any)
  if (event.content && event.content.trim() !== "") {
    try {
      const privateMutes = await decryptPrivateMutes(
        event.content,
        event.pubkey,
        onPrivateFailure,
      );
      muteList.pubkeys.push(...privateMutes.pubkeys);
      muteList.words.push(...privateMutes.words);
      muteList.tags.push(...privateMutes.tags);
      muteList.threads.push(...privateMutes.threads);
    } catch (error) {
      console.error("Failed to parse private mutes:", error);
    }
  }

  return muteList;
}

// Separate mute list into public and private items
function separateMuteList(muteList: MuteList): {
  publicList: MuteList;
  privateList: MuteList;
} {
  const publicList: MuteList = {
    pubkeys: muteList.pubkeys.filter((item) => !item.private),
    words: muteList.words.filter((item) => !item.private),
    tags: muteList.tags.filter((item) => !item.private),
    threads: muteList.threads.filter((item) => !item.private),
  };

  const privateList: MuteList = {
    pubkeys: muteList.pubkeys.filter((item) => item.private),
    words: muteList.words.filter((item) => item.private),
    tags: muteList.tags.filter((item) => item.private),
    threads: muteList.threads.filter((item) => item.private),
  };

  return { publicList, privateList };
}

// Convert mute list to event tags (only public items)
export function muteListToTags(muteList: MuteList): string[][] {
  const tags: string[][] = [];

  muteList.pubkeys.forEach((item) => {
    const tag = ["p", item.value];
    // Add reason (or empty string if eventRef but no reason)
    if (item.reason || item.eventRef) {
      tag.push(item.reason || "");
    }
    // Add eventRef if present
    if (item.eventRef) {
      tag.push(item.eventRef);
      // Keep the relay hint seen with the event, so the reference stays findable
      if (item.eventRelay) {
        tag.push(item.eventRelay);
      }
    }
    tags.push(tag);
  });

  muteList.words.forEach((item) => {
    const tag = ["word", item.value];
    // Add reason (or empty string if eventRef but no reason)
    if (item.reason || item.eventRef) {
      tag.push(item.reason || "");
    }
    // Add eventRef if present
    if (item.eventRef) {
      tag.push(item.eventRef);
      if (item.eventRelay) {
        tag.push(item.eventRelay);
      }
    }
    tags.push(tag);
  });

  muteList.tags.forEach((item) => {
    const tag = ["t", item.value];
    // Add reason (or empty string if eventRef but no reason)
    if (item.reason || item.eventRef) {
      tag.push(item.reason || "");
    }
    // Add eventRef if present
    if (item.eventRef) {
      tag.push(item.eventRef);
      if (item.eventRelay) {
        tag.push(item.eventRelay);
      }
    }
    tags.push(tag);
  });

  muteList.threads.forEach((item) => {
    const tag = ["e", item.value];
    if (item.reason) {
      tag.push(item.reason);
    }
    tags.push(tag);
  });

  return tags;
}

// Encrypt private mutes for content field using the active signer
// Per NIP-51: uses NIP-44 (spec-correct), falls back to NIP-04 if signer lacks NIP-44
async function encryptPrivateMutes(
  privateList: MuteList,
  recipientPubkey: string,
): Promise<string> {
  const privateTags = muteListToTags(privateList);

  if (privateTags.length === 0) {
    return "";
  }

  try {
    const signer = getSigner();
    const plaintext = JSON.stringify(privateTags);

    // NIP-44 preferred (spec-correct per NIP-51)
    if (signer.nip44Encrypt) {
      try {
        const encrypted = await signer.nip44Encrypt(recipientPubkey, plaintext);
        // Guard against extensions returning non-string values
        if (typeof encrypted === "string" && encrypted.length > 0) {
          return encrypted;
        }
        console.warn(
          "NIP-44 encrypt returned invalid result, falling back to NIP-04",
        );
      } catch (error) {
        console.warn("NIP-44 encrypt failed, falling back to NIP-04:", error);
      }
    }

    // Fallback to NIP-04 (legacy, produces ciphertext with "?iv=" for auto-detection)
    const encrypted = await signer.nip04Encrypt(recipientPubkey, plaintext);
    if (typeof encrypted !== "string" || encrypted.length === 0) {
      throw new Error("NIP-04 encrypt returned invalid result");
    }
    return encrypted;
  } catch (error) {
    console.error("Failed to encrypt private mutes:", error);
    throw new Error(
      "Failed to encrypt private mutes: " +
        (error instanceof Error ? error.message : "Unknown error"),
    );
  }
}

// Publish an event to relays with a timeout to prevent indefinite hangs.
// pool.publish() returns promises that may never settle if relay connections
// fail silently, so we race against a timeout.
export async function publishToRelays(
  pool: SimplePool,
  relays: string[],
  event: Event,
  timeoutMs: number = 15000,
): Promise<void> {
  const publishPromise = Promise.any(pool.publish(relays, event));
  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error("Publish timeout: no relay responded in time")),
      timeoutMs,
    ),
  );
  await Promise.race([publishPromise, timeoutPromise]);
}

export interface PublishReport {
  accepted: string[];
  rejected: { relay: string; reason: string }[];
  /** Relays that hadn't answered when we stopped waiting. */
  pending: number;
  total: number;
}

/**
 * Like publishToRelays, but reports per-relay outcomes. Resolves once one
 * relay accepts (throws if none does within timeoutMs), then waits a short
 * grace period so the report reflects the other relays too.
 */
export async function publishToRelaysDetailed(
  pool: SimplePool,
  relays: string[],
  event: Event,
  timeoutMs: number = 15000,
  graceMs: number = 3000,
): Promise<PublishReport> {
  const urls = Array.from(new Set(relays));
  const accepted: string[] = [];
  const rejected: { relay: string; reason: string }[] = [];
  const tracked = pool.publish(urls, event).map((attempt, i) =>
    attempt.then(
      () => {
        accepted.push(urls[i]);
      },
      (err: unknown) => {
        rejected.push({
          relay: urls[i],
          reason: err instanceof Error ? err.message : String(err),
        });
      },
    ),
  );

  const firstAccepted = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Publish timeout: no relay responded in time")),
      timeoutMs,
    );
    const check = setInterval(() => {
      if (accepted.length > 0) {
        clearTimeout(timer);
        clearInterval(check);
        resolve();
      } else if (rejected.length === urls.length) {
        clearTimeout(timer);
        clearInterval(check);
        reject(
          new Error(
            `No relay accepted the note (${rejected
              .slice(0, 3)
              .map((r) => r.reason)
              .join("; ")})`,
          ),
        );
      }
    }, 100);
  });
  await firstAccepted;

  await Promise.race([
    Promise.all(tracked),
    new Promise<void>((r) => setTimeout(r, graceMs)),
  ]);

  return {
    accepted,
    rejected,
    pending: urls.length - accepted.length - rejected.length,
    total: urls.length,
  };
}

/**
 * Republish an already-signed event (anyone's) so relays that lack it can
 * serve it. Returns the relays that accepted it; [] when none did.
 */
export async function rebroadcastEvent(
  event: Event,
  relays: string[],
): Promise<string[]> {
  if (relays.length === 0) return [];
  try {
    const report = await publishToRelaysDetailed(
      getPool(),
      relays,
      event,
      10000,
      2000,
    );
    return report.accepted;
  } catch {
    return [];
  }
}

/** The mute list on screen can't be published without losing mutes. */
export class MuteListIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuteListIncompleteError";
  }
}

/**
 * Parse the user's own mute list. `complete` is false when it has private
 * mutes that couldn't be decrypted, so `list` is missing them.
 */
export async function parseOwnMuteList(
  event: Event,
): Promise<{ list: MuteList; complete: boolean }> {
  let complete = true;
  const list = await parseMuteListEvent(event, false, [], () => {
    complete = false;
  });
  return { list, complete };
}

/**
 * Load the user's own mute list, as the base their next edits are compared
 * against. Throws ListUnconfirmedError when no relay answered.
 */
export async function loadOwnMuteList(
  pubkey: string,
  relays: string[],
): Promise<MuteList> {
  const event = await readCurrentList(MUTE_LIST_KIND, pubkey, relays);
  const { list, complete } = event
    ? await parseOwnMuteList(event)
    : {
        list: { pubkeys: [], words: [], tags: [], threads: [] },
        complete: true,
      };
  setMuteListBase({ pubkey, eventId: event?.id ?? null, list, complete });
  return list;
}

// The user's edits, applied to the version now on relays
async function resolveMuteEdits(
  muteList: MuteList,
  pubkey: string,
  current: Event | null,
): Promise<MuteList> {
  if (!current) return muteList;
  const base = getMuteListBase(pubkey);
  if (!base) {
    throw new MuteListIncompleteError(
      "Your mute list hasn't loaded from your relays yet, so nothing was published. Reload and try again.",
    );
  }
  if (base.eventId === current.id && base.complete) return muteList;
  const latest = await parseOwnMuteList(current);
  if (!latest.complete) {
    throw new MuteListIncompleteError(
      "Your private mutes couldn't be decrypted, so nothing was published. Check your signer and try again.",
    );
  }
  return mergeMuteEdits(base.list, muteList, latest.list);
}

const MUTE_TAG_NAMES = ["p", "word", "t", "e"];

/**
 * Publish mute list (handles both public and private mutes). The user's edits
 * are applied to the newest version on their relays, so changes made in other
 * apps are kept. Pass `replace` for a restore the user asked for, which
 * publishes `muteList` exactly as given.
 */
export async function publishMuteList(
  muteList: MuteList,
  relays: string[] = DEFAULT_RELAYS,
  { replace = false }: { replace?: boolean } = {},
): Promise<Event> {
  // Get current user's pubkey for encryption
  const userPubkey = await getSignerPubkey();
  // The caller's list can change on screen while relays and the signer answer
  const submitted = structuredClone(muteList);

  return queueListEdit(MUTE_LIST_KIND, userPubkey, async () => {
    const current = await readCurrentList(MUTE_LIST_KIND, userPubkey, relays);
    const list = replace
      ? submitted
      : await resolveMuteEdits(submitted, userPubkey, current);

    // Separate public and private items
    const { publicList, privateList } = separateMuteList(list);

    // Convert public items to tags, keeping tags Mutable doesn't manage
    const otherTags =
      current?.tags.filter(
        ([name]) => !MUTE_TAG_NAMES.includes(name) && name !== "client",
      ) ?? [];
    const tags = [...otherTags, ...muteListToTags(publicList)];

    // Encrypt private items for content field (NIP-44 per spec, NIP-04 fallback)
    const encryptedContent = await encryptPrivateMutes(privateList, userPubkey);

    const signedEvent = await signEvent({
      kind: MUTE_LIST_KIND,
      tags,
      content: encryptedContent,
      created_at: nextCreatedAt(current),
    });
    await publishToRelays(getPool(), relays, signedEvent);
    rememberList(signedEvent);

    if (list !== submitted) {
      // Show the merged list, keeping any edit made while it was publishing
      const store = useStore.getState();
      if (store.session?.pubkey === userPubkey) {
        store.setMuteList(mergeMuteEdits(submitted, store.muteList, list));
      }
    }
    setMuteListBase({
      pubkey: userPubkey,
      eventId: signedEvent.id,
      list,
      complete: true,
    });

    return signedEvent;
  });
}

/**
 * Replace the follow list (kind:3), for a restore or clone the user asked for.
 * To follow or unfollow someone, edit the current list instead.
 */
export async function publishFollowList(
  followPubkeys: string[],
  relays: string[] = DEFAULT_RELAYS,
  content: string = "",
): Promise<Event> {
  const userPubkey = await getSignerPubkey();
  return queueListEdit(FOLLOW_LIST_KIND, userPubkey, async () => {
    const current = await readCurrentList(FOLLOW_LIST_KIND, userPubkey, relays);
    const signedEvent = await signEvent({
      kind: FOLLOW_LIST_KIND,
      tags: followPubkeys.map((pubkey) => ["p", pubkey]),
      content, // Usually empty or relay metadata JSON
      created_at: nextCreatedAt(current),
    });
    await publishToRelays(getPool(), relays, signedEvent);
    rememberList(signedEvent);
    return signedEvent;
  });
}

// Search for public mute lists by author
export async function searchPublicListsByAuthor(
  authorPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event[]> {
  const pool = getPool();
  // Filter by namespace to only get mute packs (mutable or nostrguard)
  return await pool.querySync(relays, {
    kinds: [PUBLIC_LIST_KIND],
    authors: [authorPubkey],
    "#L": [PACK_NAMESPACE, NOSTRGUARD_NAMESPACE],
  });
}

// Search for public mute lists by name (d tag)
export async function searchPublicListsByName(
  name: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event[]> {
  const pool = getPool();
  return await pool.querySync(relays, {
    kinds: [PUBLIC_LIST_KIND],
    "#d": [name],
  });
}

// Fetch all public community packs with namespace filtering
export async function fetchAllPublicPacks(
  relays: string[] = DEFAULT_RELAYS,
  limit: number = 100,
  category?: PackCategory,
  includeUntagged: boolean = false,
  includeNostrguard: boolean = true, // NEW: Include nostrguard packs by default
): Promise<Event[]> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  // If includeUntagged is true, fetch both namespaced and non-namespaced packs
  if (includeUntagged) {
    const filter: any = {
      kinds: [PUBLIC_LIST_KIND],
      limit,
    };

    // Add category filter if specified
    if (category) {
      filter["#t"] = [category];
    }

    return await pool.querySync(expandedRelays, filter);
  }

  // Fetch packs with namespace filtering
  const namespaces = [PACK_NAMESPACE]; // Always include mutable
  if (includeNostrguard) {
    namespaces.push(NOSTRGUARD_NAMESPACE); // Optionally include nostrguard
  }

  const filter: any = {
    kinds: [PUBLIC_LIST_KIND],
    "#L": namespaces,
    limit,
  };

  // Add category filter if specified
  if (category) {
    filter["#t"] = [category];
  }

  console.log("Fetching community packs with filter:", filter);
  const events = await pool.querySync(expandedRelays, filter);
  console.log(
    `Found ${events.length} community pack events (mutable + nostrguard)`,
  );

  return events;
}

// Parse public list event
// Supports both mutable format (using "name" tag) and nostrguard format (using "title" tag)
export async function parsePublicListEvent(event: Event) {
  const dTag = event.tags.find((tag) => tag[0] === "d")?.[1] || "";

  // Support both "name" (mutable) and "title" (nostrguard) tags for display name
  const nameTag = event.tags.find((tag) => tag[0] === "name")?.[1];
  const titleTag = event.tags.find((tag) => tag[0] === "title")?.[1];
  const displayName = nameTag || titleTag || dTag; // Fallback chain

  const descTag = event.tags.find((tag) => tag[0] === "description")?.[1];

  // Check which namespace this pack belongs to
  const namespaceTag = event.tags.find((tag) => tag[0] === "L")?.[1];
  const isMutablePack = namespaceTag === PACK_NAMESPACE;
  const isNostrguardPack = namespaceTag === NOSTRGUARD_NAMESPACE;

  // Extract category tags (t tags that match known categories)
  const categoryValues = Object.values(PACK_CATEGORIES);
  const categories = event.tags
    .filter((tag) => tag[0] === "t")
    .map((tag) => tag[1])
    .filter((cat) =>
      categoryValues.includes(cat as PackCategory),
    ) as PackCategory[];

  // Parse the mute list - pass the category values so we can skip only those specific tags
  const list = await parseMuteListEvent(event, false, categories);

  return {
    id: event.id,
    dTag,
    name: displayName,
    description: descTag,
    author: event.pubkey,
    createdAt: event.created_at,
    list,
    categories,
    isMutablePack, // Track whether this is a mutable-namespaced pack
    isNostrguardPack, // Track whether this is a nostrguard pack
    namespace: namespaceTag, // Track the actual namespace
  };
}

// Publish public mute list
// Generate URL-safe slug from pack name
function generateSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      // Replace spaces and underscores with hyphens
      .replace(/[\s_]+/g, "-")
      // Remove any characters that aren't alphanumeric, hyphens, or periods
      .replace(/[^a-z0-9-.]/g, "")
      // Replace multiple consecutive hyphens with single hyphen
      .replace(/-+/g, "-")
      // Remove leading/trailing hyphens
      .replace(/^-+|-+$/g, "")
  );
}

export async function publishPublicList(
  name: string,
  description: string,
  muteList: MuteList,
  relays: string[] = DEFAULT_RELAYS,
  categories: PackCategory[] = [],
): Promise<Event> {
  const tags = muteListToTags(muteList);
  const slug = generateSlug(name);
  tags.unshift(["d", slug]);
  tags.push(["name", name]);
  if (description) {
    tags.push(["description", description]);
  }

  // Add namespace tags for community pack discoverability
  tags.push(["L", PACK_NAMESPACE]);
  tags.push(["l", PACK_CATEGORY, PACK_NAMESPACE]);

  // Add category tags
  categories.forEach((category) => {
    tags.push(["t", category]);
  });

  const eventTemplate: EventTemplate = {
    kind: PUBLIC_LIST_KIND,
    tags,
    content: "",
    created_at: Math.floor(Date.now() / 1000),
  };

  const signedEvent = await signEvent(eventTemplate);
  const pool = getPool();

  await publishToRelays(pool, relays, signedEvent);

  return signedEvent;
}

// Update existing public pack (same as publish, but used for clarity)
export async function updatePublicList(
  dTag: string,
  name: string,
  description: string,
  muteList: MuteList,
  relays: string[] = DEFAULT_RELAYS,
  categories: PackCategory[] = [],
): Promise<Event> {
  // Kind 30001 is a parameterized replaceable event
  // Publishing a new event with the same d-tag will replace the old one
  const tags = muteListToTags(muteList);
  tags.unshift(["d", dTag]); // Use the same d-tag to replace
  tags.push(["name", name]);
  if (description) {
    tags.push(["description", description]);
  }

  // Add namespace tags for community pack discoverability
  tags.push(["L", PACK_NAMESPACE]);
  tags.push(["l", PACK_CATEGORY, PACK_NAMESPACE]);

  // Add category tags
  categories.forEach((category) => {
    tags.push(["t", category]);
  });

  const eventTemplate: EventTemplate = {
    kind: PUBLIC_LIST_KIND,
    tags,
    content: "",
    created_at: Math.floor(Date.now() / 1000),
  };

  const signedEvent = await signEvent(eventTemplate);
  const pool = getPool();

  await publishToRelays(pool, relays, signedEvent);

  return signedEvent;
}

// Publish a text note (kind 1) to relays
export async function publishTextNote(
  content: string,
  tags: string[][] = [],
  relays: string[] = DEFAULT_RELAYS,
): Promise<{
  success: boolean;
  event?: Event;
  error?: string;
  report?: PublishReport;
}> {
  try {
    const eventTemplate: EventTemplate = {
      kind: 1, // Text note
      tags,
      content,
      created_at: Math.floor(Date.now() / 1000),
    };

    const signedEvent = await signEvent(eventTemplate);
    const pool = getPool();

    const report = await publishToRelaysDetailed(pool, relays, signedEvent);

    return { success: true, event: signedEvent, report };
  } catch (error) {
    console.error("Failed to publish text note:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to publish note",
    };
  }
}

// Publish user profile metadata (kind:0)
// Merges edited fields on top of existingContent to preserve fields Mutable doesn't manage
export async function publishProfile(
  profileData: {
    name?: string;
    display_name?: string;
    about?: string;
    picture?: string;
    banner?: string;
    nip05?: string;
    lud16?: string;
    website?: string;
    noffer?: string;
    offer?: string;
    clink_offer?: string;
  },
  existingContent?: Record<string, unknown>,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event> {
  const merged = {
    ...(existingContent || {}),
    ...profileData,
  };

  // Remove empty/null/undefined values (Nostr convention: omit empty fields)
  const cleanContent: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== "" && value !== undefined && value !== null) {
      cleanContent[key] = value;
    }
  }

  const eventTemplate: EventTemplate = {
    kind: PROFILE_KIND,
    tags: [],
    content: JSON.stringify(cleanContent),
    created_at: Math.floor(Date.now() / 1000),
  };

  const signedEvent = await signEvent(eventTemplate);
  const pool = getPool();

  await publishToRelays(pool, relays, signedEvent);

  return signedEvent;
}

// Fetch the raw kind:0 event content for a pubkey (preserves all fields)
export async function fetchRawProfileContent(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  timeoutMs: number = 5000,
): Promise<Record<string, unknown> | null> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  try {
    const events = await Promise.race([
      pool.querySync(expandedRelays, {
        kinds: [PROFILE_KIND],
        authors: [pubkey],
        limit: 5,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Profile fetch timeout")), timeoutMs),
      ),
    ]);

    if (events.length === 0) return null;
    events.sort((a, b) => b.created_at - a.created_at);

    const sanitizedContent = events[0].content.replace(
      /[\u0000-\u001F\u007F-\u009F]/g,
      "",
    );
    return JSON.parse(sanitizedContent);
  } catch {
    return null;
  }
}

// Delete a public pack (publish kind 5 deletion event)
export async function deletePublicList(
  packEventId: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event> {
  const eventTemplate: EventTemplate = {
    kind: 5, // Deletion event
    tags: [
      ["e", packEventId], // Reference the event to delete
      ["client", "Mutable"], // Attribution for the deletion request
    ],
    content: "Deleted pack",
    created_at: Math.floor(Date.now() / 1000),
  };

  const signedEvent = await signEvent(eventTemplate);
  const pool = getPool();

  await publishToRelays(pool, relays, signedEvent);

  return signedEvent;
}

// Fetch user's own public packs
export async function fetchUserPublicPacks(
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event[]> {
  const pool = getPool();
  return await pool.querySync(relays, {
    kinds: [PUBLIC_LIST_KIND],
    authors: [userPubkey],
    "#L": [PACK_NAMESPACE], // Only fetch mutable-namespaced packs
  });
}

// Fetch a single public pack by event ID
export async function fetchPublicListByEventId(
  eventId: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<PublicMuteList | null> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  console.log("Querying relays for event:", eventId);
  console.log("Using relays:", expandedRelays);
  console.log("Query filter:", { kinds: [PUBLIC_LIST_KIND], ids: [eventId] });

  const events = await pool.querySync(expandedRelays, {
    kinds: [PUBLIC_LIST_KIND],
    ids: [eventId],
  });

  console.log("Events found:", events.length);

  if (events.length === 0) {
    console.log("No events found on relays");
    return null;
  }

  const event = events[0];
  console.log("Event found:", event);

  const parsed = await parsePublicListEvent(event);

  console.log("Parsed event:", parsed);

  if (!parsed) {
    console.log("Failed to parse event");
    return null;
  }

  return parsed;
}

// Fetch the latest version of a public pack by author pubkey and d-tag
export async function fetchPublicListByDTag(
  authorPubkey: string,
  dTag: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<PublicMuteList | null> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  console.log("Querying relays for pack by author and d-tag");
  console.log("Author:", authorPubkey);
  console.log("d-tag:", dTag);
  console.log("Using relays:", expandedRelays);

  // For parameterized replaceable events, we query by author and d-tag
  const events = await pool.querySync(expandedRelays, {
    kinds: [PUBLIC_LIST_KIND],
    authors: [authorPubkey],
    "#d": [dTag],
  });

  console.log("Events found:", events.length);

  if (events.length === 0) {
    console.log("No events found on relays");
    return null;
  }

  // For replaceable events, relays should return only the latest version
  // But just in case, we sort by created_at and take the most recent
  const sortedEvents = events.sort((a, b) => b.created_at - a.created_at);
  const event = sortedEvents[0];
  console.log("Latest event found:", event);

  const parsed = await parsePublicListEvent(event);

  console.log("Parsed event:", parsed);

  if (!parsed) {
    console.log("Failed to parse event");
    return null;
  }

  return parsed;
}

// Convert npub or nprofile to hex
export function npubToHex(npub: string): string {
  try {
    const decoded = nip19.decode(npub);
    if (decoded.type === "npub") {
      return decoded.data;
    }
    if (decoded.type === "nprofile") {
      return decoded.data.pubkey;
    }
    throw new Error("Invalid npub/nprofile format");
  } catch (error) {
    throw new Error("Failed to decode npub/nprofile");
  }
}

// Convert hex to npub
export function hexToNpub(hex: string): string {
  try {
    return nip19.npubEncode(hex);
  } catch (error) {
    throw new Error("Failed to encode npub");
  }
}

// Convert hex event ID to nevent bech32 format. The optional kind lets
// clients (Jumble, njump) resolve kind 0/1063 references, not just notes.
export function hexToNevent(hex: string, kind?: number): string {
  try {
    return nip19.neventEncode(kind !== undefined ? { id: hex, kind } : { id: hex });
  } catch (error) {
    // Fallback to note format if nevent fails
    try {
      return nip19.noteEncode(hex);
    } catch {
      throw new Error("Failed to encode event ID");
    }
  }
}

const EVENT_REFERENCE_REGEX =
  /(?:nostr:)?(note1[0-9a-z]+|nevent1[0-9a-z]+|naddr1[0-9a-z]+|[0-9a-f]{64})/i;

function extractEventReference(input: string): string | null {
  if (!input || !input.trim()) return null;
  const match = input.trim().match(EVENT_REFERENCE_REGEX);
  if (!match) return null;
  return match[1];
}

export type EventAddress = {
  kind: number;
  pubkey: string;
  identifier: string;
};

export function parseEventAddress(address: string): EventAddress | null {
  if (!address) return null;
  const firstColon = address.indexOf(":");
  if (firstColon === -1) return null;
  const secondColon = address.indexOf(":", firstColon + 1);
  if (secondColon === -1) return null;
  const kindRaw = address.slice(0, firstColon);
  const pubkey = address.slice(firstColon + 1, secondColon);
  const identifier = address.slice(secondColon + 1);
  const kind = Number(kindRaw);
  if (!Number.isFinite(kind) || kind <= 0) return null;
  if (!/^[0-9a-f]{64}$/i.test(pubkey)) return null;
  return { kind, pubkey: pubkey.toLowerCase(), identifier };
}

export type ParsedEventTarget = {
  eventId: string | null;
  address: string | null;
  reference: string | null;
};

export function parseEventTarget(input: string): ParsedEventTarget {
  const reference = extractEventReference(input);
  if (!reference) {
    return { eventId: null, address: null, reference: null };
  }

  if (reference.match(/^[0-9a-f]{64}$/i)) {
    return {
      eventId: reference.toLowerCase(),
      address: null,
      reference: reference.toLowerCase(),
    };
  }

  try {
    const decoded = nip19.decode(reference.toLowerCase());
    if (decoded.type === "nevent") {
      return { eventId: decoded.data.id, address: null, reference };
    }
    if (decoded.type === "note") {
      return { eventId: decoded.data, address: null, reference };
    }
    if (decoded.type === "naddr") {
      const identifier = decoded.data.identifier ?? "";
      const address = `${decoded.data.kind}:${decoded.data.pubkey}:${identifier}`;
      return { eventId: null, address, reference };
    }
  } catch (error) {
    console.error("Failed to parse event target:", error);
  }

  return { eventId: null, address: null, reference };
}

// Validate and convert event reference (nevent/note) to hex event ID
export function parseEventReference(input: string): string | null {
  const cleaned = extractEventReference(input);
  if (!cleaned) return null;

  // If already hex, validate and return
  if (cleaned.match(/^[0-9a-f]{64}$/i)) {
    return cleaned.toLowerCase();
  }

  try {
    // Decode using nip19
    const decoded = nip19.decode(cleaned.toLowerCase());

    // Handle nevent (contains event ID + optional relays)
    if (decoded.type === "nevent") {
      return decoded.data.id;
    }

    // Handle note (just event ID)
    if (decoded.type === "note") {
      return decoded.data;
    }

    return null;
  } catch (error) {
    console.error("Failed to parse event reference:", error);
    return null;
  }
}

export async function fetchEventByAddress(
  address: string,
  relays: string[] = DEFAULT_RELAYS,
  timeoutMs: number = 8000,
): Promise<Event | null> {
  const parsed = parseEventAddress(address);
  if (!parsed) return null;
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  try {
    const events = await Promise.race([
      pool.querySync(expandedRelays, {
        kinds: [parsed.kind],
        authors: [parsed.pubkey],
        "#d": [parsed.identifier],
        limit: 3,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Event fetch timeout")), timeoutMs),
      ),
    ]);

    if (events.length === 0) return null;
    events.sort((a, b) => b.created_at - a.created_at);
    return events[0];
  } catch (error) {
    console.error("Failed to fetch event by address:", error);
    return null;
  }
}

// Convert hex event ID to note1... format for display
export function hexToNote(eventId: string): string {
  try {
    return nip19.noteEncode(eventId);
  } catch (error) {
    throw new Error("Failed to encode note");
  }
}

// Fetch a single event by ID from relays
export async function fetchEventById(
  eventId: string,
  relays: string[] = DEFAULT_RELAYS,
  timeoutMs: number = 8000,
): Promise<Event | null> {
  const pool = getPool();
  // Use expanded relay list to maximize chances of finding the event
  const expandedRelays = getExpandedRelayList(relays);

  try {
    const events = await Promise.race([
      pool.querySync(expandedRelays, {
        ids: [eventId],
        limit: 3,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Event fetch timeout")), timeoutMs),
      ),
    ]);

    if (events.length === 0) return null;
    events.sort((a, b) => b.created_at - a.created_at);
    return events[0];
  } catch (error) {
    console.error("Failed to fetch event by ID:", error);
    return null;
  }
}

export type RelayPublishStatus = "success" | "error" | "timeout" | "rejected";

export async function publishEventToRelay(
  relayUrl: string,
  event: Event,
  timeoutMs: number = 10000,
): Promise<{ status: RelayPublishStatus; message?: string }> {
  return await new Promise((resolve) => {
    const normalized = normalizeRelayUrl(relayUrl);
    if (!normalized) {
      resolve({ status: "error", message: "Invalid relay URL" });
      return;
    }

    let settled = false;
    const ws = new WebSocket(normalized);
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // Ignore
      }
      resolve({ status: "timeout" });
    }, timeoutMs);

    const finalize = (status: RelayPublishStatus, message?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        ws.close();
      } catch {
        // Ignore
      }
      resolve({ status, message });
    };

    ws.onopen = () => {
      ws.send(JSON.stringify(["EVENT", event]));
    };

    ws.onmessage = (msg) => {
      try {
        const response = JSON.parse(msg.data);
        if (response[0] !== "OK") return;
        if (response[2] === true) {
          finalize("success");
        } else {
          finalize(
            "rejected",
            typeof response[3] === "string" ? response[3] : undefined,
          );
        }
      } catch (error) {
        finalize("error");
      }
    };

    ws.onerror = () => {
      finalize("error");
    };

    ws.onclose = () => {
      finalize("error");
    };
  });
}

// Check if string is a valid hex event ID
function isEventId(str: string): boolean {
  return /^[0-9a-f]{64}$/i.test(str);
}

// Fetch profile metadata for a specific pubkey
export async function fetchProfile(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  timeoutMs: number = 5000, // 5 second timeout for mobile
): Promise<Profile | null> {
  const pool = getPool();

  // Profile-optimized relay set. DEFAULT_RELAYS (which includes the
  // purplepag.es profile aggregator + other high-coverage relays) is listed
  // FIRST so it is never dropped when the caller already has many relays of its
  // own — this is what keeps kind:0 fresh. The caller's relays are appended for
  // extra coverage of accounts that only publish to niche relays. This replaces
  // getExpandedRelayList(), which prioritized the *viewer's* relays and could
  // therefore return a stale (or missing) profile for a contact.
  const expandedRelays = Array.from(
    new Set([...DEFAULT_RELAYS, ...relays]),
  ).slice(0, 10);

  try {
    // Collect kind:0 events via a live subscription so that, if the timeout
    // fires, we still return the newest event received SO FAR instead of
    // discarding partial results (the old Promise.race rejected on timeout and
    // lost everything). Finishes early once a majority of relays have sent EOSE.
    const events = await new Promise<Event[]>((resolve) => {
      const collected: Event[] = [];
      let eoseCount = 0;
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      let sub: { close: () => void } | null = null;

      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (graceTimer) clearTimeout(graceTimer);
        try {
          sub?.close();
        } catch {
          // ignore
        }
        resolve(collected);
      };

      const hardTimer = setTimeout(() => {
        console.warn(`Profile fetch timeout for ${pubkey.substring(0, 8)}`);
        done();
      }, timeoutMs);

      sub = pool.subscribeMany(
        expandedRelays,
        { kinds: [PROFILE_KIND], authors: [pubkey], limit: 3 },
        {
          onevent(event) {
            collected.push(event);
          },
          oneose() {
            eoseCount++;
            // After a majority report, allow a short grace for a slower relay
            // that may hold a newer copy, then finish.
            const threshold = Math.max(
              1,
              Math.ceil(expandedRelays.length * 0.6),
            );
            if (eoseCount >= threshold && !graceTimer) {
              graceTimer = setTimeout(done, 600);
            }
          },
        },
      );
    });

    if (events.length === 0) return null;

    // Sort by created_at descending to get the most recent profile
    events.sort((a, b) => b.created_at - a.created_at);
    const newestEvent = events[0];

    try {
      // Sanitize content by removing control characters before parsing
      // Control characters (ASCII 0-31 and 127-159) can break JSON.parse()
      const sanitizedContent = newestEvent.content.replace(
        /[\u0000-\u001F\u007F-\u009F]/g,
        "",
      );
      const metadata = JSON.parse(sanitizedContent);
      return {
        pubkey,
        name: metadata.name || "",
        display_name: metadata.display_name || "",
        about: metadata.about || "",
        picture: metadata.picture || "",
        banner: metadata.banner || "",
        nip05: metadata.nip05 || "",
        lud16: metadata.lud16 || "",
        website: metadata.website || "",
      };
    } catch (error) {
      console.error(
        `Failed to parse profile for ${pubkey.substring(0, 8)}:`,
        error,
      );
      return null;
    }
  } catch (error) {
    // Timeout or fetch error - return null gracefully
    if (error instanceof Error && error.message === "Profile fetch timeout") {
      console.warn(`Profile fetch timeout for ${pubkey.substring(0, 8)}`);
    } else {
      console.error(
        `Failed to fetch profile for ${pubkey.substring(0, 8)}:`,
        error,
      );
    }
    return null;
  }
}

// Primal cache event kinds worth keeping: profiles, and its pubkey →
// follower-count maps (10000108 alongside user_search results, 10000133 from
// user_infos). Everything else it sends (media metadata, badges) is dropped.
const PRIMAL_FOLLOWER_KINDS = new Set([10000108, 10000133]);
const PRIMAL_KEPT_KINDS = new Set([0, ...PRIMAL_FOLLOWER_KINDS]);

// Primal cache WebSocket connection
let primalWs: WebSocket | null = null;
let primalConnected = false;
let primalConnecting = false;
const primalPendingRequests = new Map<
  string,
  {
    resolve: (value: any[]) => void;
    reject: (reason?: any) => void;
    timeout: NodeJS.Timeout;
    results: any[];
  }
>();

// Connect to Primal cache
async function connectToPrimal(): Promise<boolean> {
  if (primalConnected) {
    return true;
  }

  if (primalConnecting) {
    // Wait for existing connection attempt
    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (primalConnected || !primalConnecting) {
          clearInterval(checkInterval);
          resolve(primalConnected);
        }
      }, 100);

      setTimeout(() => {
        clearInterval(checkInterval);
        resolve(false);
      }, 5000);
    });
  }

  primalConnecting = true;

  try {
    const endpoint = "wss://cache2.primal.net/v1";
    console.log(`🔍 Connecting to Primal cache: ${endpoint}`);

    return await new Promise((resolve, reject) => {
      primalWs = new WebSocket(endpoint);

      const connectionTimeout = setTimeout(() => {
        if (!primalConnected) {
          primalWs?.close();
          reject(new Error("Connection timeout"));
        }
      }, 5000);

      primalWs.onopen = () => {
        clearTimeout(connectionTimeout);
        primalConnected = true;
        primalConnecting = false;
        console.log("✅ Connected to Primal cache");
        resolve(true);
      };

      primalWs.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          const [type, requestId, payload] = message;

          if (type === "EVENT" && primalPendingRequests.has(requestId)) {
            const request = primalPendingRequests.get(requestId)!;
            if (payload && PRIMAL_KEPT_KINDS.has(payload.kind)) {
              request.results.push(payload);
            }
          }

          if (type === "EOSE" && primalPendingRequests.has(requestId)) {
            const request = primalPendingRequests.get(requestId)!;
            clearTimeout(request.timeout);
            request.resolve(request.results);
            primalPendingRequests.delete(requestId);
          }

          if (type === "NOTICE" && primalPendingRequests.has(requestId)) {
            const request = primalPendingRequests.get(requestId)!;
            clearTimeout(request.timeout);
            request.reject(new Error(`Primal cache error: ${payload}`));
            primalPendingRequests.delete(requestId);
          }
        } catch (error) {
          console.error("Failed to parse Primal cache message:", error);
        }
      };

      primalWs.onerror = (error) => {
        clearTimeout(connectionTimeout);
        // Silently fail - we have relay fallback
        primalConnected = false;
        primalConnecting = false;
        reject(error);
      };

      primalWs.onclose = () => {
        console.log("🔌 Primal cache connection closed");
        primalConnected = false;
        primalConnecting = false;
      };
    });
  } catch (error) {
    primalConnecting = false;
    return false;
  }
}

// One request to the Primal cache, resolved at EOSE.
async function primalCacheRequest(
  cache: [string, Record<string, unknown>],
  timeoutMs: number = 5000,
): Promise<any[]> {
  const connected = await connectToPrimal();
  if (!connected) {
    throw new Error("Failed to connect to Primal cache");
  }

  const requestId = `primal_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      primalPendingRequests.delete(requestId);
      reject(new Error("Primal cache timeout"));
    }, timeoutMs);

    primalPendingRequests.set(requestId, {
      resolve,
      reject,
      timeout,
      results: [],
    });

    primalWs!.send(JSON.stringify(["REQ", requestId, { cache }]));
  });
}

/** Merge Primal's pubkey → follower-count events into one map. */
function primalFollowerCounts(events: any[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (!PRIMAL_FOLLOWER_KINDS.has(event?.kind)) continue;
    try {
      const parsed = JSON.parse(event.content);
      for (const [pubkey, count] of Object.entries(parsed ?? {})) {
        if (typeof count === "number") counts.set(pubkey.toLowerCase(), count);
      }
    } catch {
      // skip malformed content
    }
  }
  return counts;
}

// Search Primal cache: kind:0 matches plus follower counts for them.
async function searchPrimalCache(query: string, limit: number): Promise<any[]> {
  return primalCacheRequest(["user_search", { query, limit }]);
}

/** Follower counts from Primal for the given pubkeys. Empty on any failure. */
async function fetchPrimalFollowerCounts(
  pubkeys: string[],
  timeoutMs: number = 2500,
): Promise<Map<string, number>> {
  if (pubkeys.length === 0) return new Map();
  try {
    const events = await primalCacheRequest(
      ["user_infos", { pubkeys }],
      timeoutMs,
    );
    return primalFollowerCounts(events);
  } catch {
    return new Map();
  }
}

function profileFromBrainstorm(p: BrainstormProfile): Profile {
  return {
    pubkey: p.pubkey,
    name: p.name,
    display_name: p.display_name,
    about: p.about,
    picture: p.picture,
    nip05: p.nip05,
    lud16: p.lud16,
  };
}

const isBridged = (nip05?: string) => !!nip05 && nip05.includes("mostr.pub");

// Search profiles by query string (searches name, display_name, nip05)
export async function searchProfiles(
  query: string,
  relays: string[] = DEFAULT_RELAYS,
  limit: number = 20,
): Promise<Profile[]> {
  // First, check if query is a pubkey, npub, or nprofile
  let searchPubkey: string | null = null;
  try {
    if (query.startsWith("npub") || query.startsWith("nprofile")) {
      searchPubkey = npubToHex(query);
    } else if (query.match(/^[0-9a-f]{64}$/i)) {
      searchPubkey = query.toLowerCase();
    }
  } catch (error) {
    // Not a valid pubkey format
  }

  // If it's a direct pubkey lookup, fetch that profile
  if (searchPubkey) {
    const profile = await fetchProfile(searchPubkey, relays);
    return profile ? [profile] : [];
  }

  // Signed in: Brainstorm ranks matches through the viewer's web of trust,
  // which puts the real account above impostors sharing its name. Primal's
  // follower counts are added after. Signed out there's no one to rank by,
  // and unranked Brainstorm results lead with impostors, so Primal goes first.
  const viewer = useStore.getState().session?.pubkey;
  if (viewer) {
    try {
      const ranked = (await brainstormSearchProfiles(query, limit, viewer))
        .filter((p) => !isBridged(p.nip05))
        .slice(0, limit);
      if (ranked.length > 0) {
        console.log(`✅ Brainstorm returned ${ranked.length} results`);
        const counts = await fetchPrimalFollowerCounts(
          ranked.map((p) => p.pubkey),
        );
        return ranked.map((p) => ({
          ...profileFromBrainstorm(p),
          follower_count: counts.get(p.pubkey),
        }));
      }
    } catch (error) {
      console.warn("Brainstorm search failed, falling back:", error);
    }
  }

  // Try Primal cache next for comprehensive search results
  try {
    console.log(`🔍 Searching Primal cache for "${query}"...`);
    const primalResults = await searchPrimalCache(query, limit);

    if (primalResults && primalResults.length > 0) {
      console.log(`✅ Primal cache returned ${primalResults.length} results`);

      const counts = primalFollowerCounts(primalResults);
      const profiles: Profile[] = [];
      for (const event of primalResults) {
        if (event.kind !== 0) continue;
        try {
          const metadata = JSON.parse(event.content);

          // Filter out mostr.pub bridged profiles
          if (isBridged(metadata.nip05)) {
            continue;
          }

          const profile: Profile = {
            pubkey: event.pubkey,
            name: metadata.name,
            display_name: metadata.display_name,
            about: metadata.about,
            picture: metadata.picture,
            nip05: metadata.nip05,
            lud16: metadata.lud16,
            follower_count: counts.get(String(event.pubkey).toLowerCase()),
          };

          profiles.push(profile);
        } catch (error) {
          continue;
        }
      }

      if (profiles.length > 0) return profiles;
    }
  } catch (error) {
    console.warn(
      "⚠️ Primal cache search failed, falling back to relay search:",
      error,
    );
  }

  // Signed out and Primal came up empty: unranked Brainstorm still beats
  // scanning recent profiles on a few relays.
  if (!viewer) {
    try {
      const unranked = (await brainstormSearchProfiles(query, limit))
        .filter((p) => !isBridged(p.nip05))
        .slice(0, limit);
      if (unranked.length > 0) return unranked.map(profileFromBrainstorm);
    } catch (error) {
      console.warn("Brainstorm search failed, falling back:", error);
    }
  }

  // Fallback: fetch recent profiles from relays and filter by query
  const pool = getPool();
  const events = await pool.querySync(relays, {
    kinds: [PROFILE_KIND],
    limit: 1000,
  });

  const profiles: Profile[] = [];
  const queryLower = query.toLowerCase();
  const queryWords = queryLower.split(/\s+/);

  for (const event of events) {
    try {
      const metadata = JSON.parse(event.content);

      const name = (metadata.name || "").toLowerCase();
      const displayName = (metadata.display_name || "").toLowerCase();
      const nip05 = (metadata.nip05 || "").toLowerCase();

      if (nip05.includes("mostr.pub")) {
        continue;
      }

      const profile: Profile = {
        pubkey: event.pubkey,
        name: metadata.name,
        display_name: metadata.display_name,
        about: metadata.about,
        picture: metadata.picture,
        nip05: metadata.nip05,
        lud16: metadata.lud16,
      };

      const nameWords = name.split(/\s+/);
      const displayNameWords = displayName.split(/\s+/);

      const hasDirectMatch =
        name.includes(queryLower) ||
        displayName.includes(queryLower) ||
        nip05.includes(queryLower);

      const hasWordMatch = queryWords.every(
        (qWord: string) =>
          nameWords.some((nWord: string) => nWord.includes(qWord)) ||
          displayNameWords.some((dWord: string) => dWord.includes(qWord)),
      );

      const hasStartMatch = queryWords.every(
        (qWord: string) =>
          nameWords.some((nWord: string) => nWord.startsWith(qWord)) ||
          displayNameWords.some((dWord: string) => dWord.startsWith(qWord)),
      );

      if (hasDirectMatch || hasWordMatch || hasStartMatch) {
        profiles.push(profile);
      }

      if (profiles.length >= limit) break;
    } catch (error) {
      continue;
    }
  }

  return profiles;
}

// Fetch user's follow list (kind:3)
export async function fetchFollowList(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  retries: number = 0,
): Promise<Event | null> {
  const pool = getPool();

  // Use only the user's configured relays (not expanded with defaults)
  // This ensures we query their actual relays where their follow list is stored

  // Wait a moment for relay connections to stabilize before querying
  if (retries === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  // Query with higher limit to get multiple events, then pick the newest
  // This ensures we don't get a stale event from a slow/outdated relay
  const events = await pool.querySync(relays, {
    kinds: [FOLLOW_LIST_KIND],
    authors: [pubkey],
    limit: 10, // Get multiple events to ensure we get the newest one
  });

  // If no events found and retries remaining, wait and try again
  if (events.length === 0 && retries > 0) {
    await new Promise((resolve) => setTimeout(resolve, 1000)); // Wait 1 second
    return fetchFollowList(pubkey, relays, retries - 1);
  }

  // Sort by created_at descending to get the most recent event
  if (events.length > 0) {
    events.sort((a, b) => b.created_at - a.created_at);
    return events[0];
  }

  return null;
}

/**
 * The user's follows, confirmed by their relays, for a backup before an edit.
 * Throws rather than returning an empty list that only means "not loaded".
 */
export async function getConfirmedFollows(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<string[]> {
  const current = await readCurrentList(FOLLOW_LIST_KIND, pubkey, relays);
  if (!current) throw new FollowListUnavailableError();
  return current.tags
    .filter((tag) => tag[0] === "p" && tag[1])
    .map((tag) => tag[1]);
}

// Remove a user from follow list
export async function unfollowUser(
  targetPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event> {
  return unfollowMultipleUsers([targetPubkey], relays);
}

/**
 * Remove multiple users from follow list (optimized - publishes once). Never
 * publishes unless the current list was found: starting from nothing would
 * unfollow everyone.
 */
export async function unfollowMultipleUsers(
  targetPubkeys: string[],
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event> {
  const userPubkey = await getSignerPubkey();
  return queueListEdit(FOLLOW_LIST_KIND, userPubkey, async () => {
    const current = await readCurrentList(FOLLOW_LIST_KIND, userPubkey, relays);
    if (!current) throw new FollowListUnavailableError();

    // Remove only the targets, keeping every other tag
    const targetSet = new Set(targetPubkeys);
    const tags = current.tags.filter(
      (tag) => tag[0] !== "p" || !targetSet.has(tag[1]),
    );
    if (tags.length === current.tags.length) return current;

    const signedEvent = await signEvent({
      kind: FOLLOW_LIST_KIND,
      tags,
      content: current.content,
      created_at: nextCreatedAt(current),
    });
    await publishToRelays(getPool(), relays, signedEvent);
    rememberList(signedEvent);
    return signedEvent;
  });
}

// Check if a user is in the follow list
export async function isFollowing(
  targetPubkey: string,
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<boolean> {
  const followList = await fetchFollowList(userPubkey, relays);
  if (!followList) return false;

  return followList.tags.some(
    (tag) => tag[0] === "p" && tag[1] === targetPubkey,
  );
}

// ============================================================================
// MUTEUALS DISCOVERY FUNCTIONS
// ============================================================================

// Fetch all public mute lists from a specific author
export async function fetchPublicMuteLists(
  authorPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<Event[]> {
  const pool = getPool();
  return await pool.querySync(relays, {
    kinds: [PUBLIC_LIST_KIND],
    authors: [authorPubkey],
  });
}

// Search for muteuals within your follow list
export async function searchMutealsFromFollows(
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<MutealResult[]> {
  const pool = getPool();
  const muteuals: MutealResult[] = [];

  // Step 1: Fetch user's follow list
  const followListEvent = await fetchFollowList(userPubkey, relays);
  if (!followListEvent) {
    return muteuals;
  }

  // Extract pubkeys from follow list
  const followedPubkeys = followListEvent.tags
    .filter((tag) => tag[0] === "p")
    .map((tag) => tag[1]);

  if (followedPubkeys.length === 0) {
    return muteuals;
  }

  console.log(
    `Checking ${followedPubkeys.length} follows for kind:10000 mute lists`,
  );

  // Step 2: Fetch ALL kind:10000 mute lists from followed users in one query
  console.log("Fetching all kind:10000 events from your follows...");
  const allMuteListEvents = await pool.querySync(relays, {
    kinds: [MUTE_LIST_KIND], // kind 10000
    authors: followedPubkeys,
  });

  console.log(
    `Found ${allMuteListEvents.length} kind:10000 events from your follows`,
  );

  // Group by author and keep only the latest per author
  const latestByAuthor = new Map<string, Event>();
  for (const event of allMuteListEvents) {
    const existing = latestByAuthor.get(event.pubkey);
    if (!existing || event.created_at > existing.created_at) {
      latestByAuthor.set(event.pubkey, event);
    }
  }

  console.log(
    `After deduplication: ${latestByAuthor.size} unique authors with mute lists`,
  );

  // Step 3: Check each follow's latest mute list
  let checked = 0;
  for (const followedPubkey of followedPubkeys) {
    // Check if scan was aborted
    if (abortSignal?.aborted) {
      console.log(
        `Scan aborted after checking ${checked}/${followedPubkeys.length} follows`,
      );
      break;
    }

    checked++;
    if (onProgress) {
      onProgress(checked, followedPubkeys.length);
    }

    const muteListEvent = latestByAuthor.get(followedPubkey);
    if (!muteListEvent) {
      continue; // This follow doesn't have a kind:10000 mute list
    }

    // Check if it contains the user's pubkey
    const hasMuted = muteListEvent.tags.some(
      (tag) => tag[0] === "p" && tag[1] === userPubkey,
    );

    if (hasMuted) {
      console.log(
        `MUTEUAL FOUND: ${followedPubkey} has you in their mute list`,
      );

      muteuals.push({
        mutedBy: followedPubkey,
        listName: "Public Mute List",
        listDescription: undefined,
        mutedAt: muteListEvent.created_at,
        isFollowing: true,
        eventId: muteListEvent.id,
      });
    }
  }

  console.log(
    `Follows scan complete: Found ${muteuals.length} Muteuals out of ${followedPubkeys.length} follows`,
  );
  return muteuals;
}

export interface NoteCountResult {
  /** Best available note count across relays. */
  count: number;
  /**
   * True when every relay hit the fetch cap, so `count` is a floor rather than
   * a real total (display as "500+"). Never set when a COUNT succeeded.
   */
  isCapped: boolean;
  /** How the number was obtained, for UI wording and debugging. */
  method: "count" | "archive" | "fetch" | "none";
}

const NOTE_FETCH_CAP = 1000;

/**
 * Ask a single relay for a NIP-45 COUNT of the author's kind:1 notes.
 * Resolves null when the relay doesn't support COUNT, errors, or times out.
 */
function countNotesViaNip45(
  relayUrl: string,
  pubkey: string,
  timeoutMs = 5000,
): Promise<number | null> {
  return new Promise((resolve) => {
    const normalized = normalizeRelayUrl(relayUrl);
    if (!normalized || typeof WebSocket === "undefined") return resolve(null);

    let settled = false;
    let ws: WebSocket;
    const subId = `mutable-count-${Math.random().toString(36).slice(2, 10)}`;

    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    try {
      ws = new WebSocket(normalized);
    } catch {
      return finish(null);
    }

    ws.onopen = () => {
      ws.send(
        JSON.stringify(["COUNT", subId, { kinds: [1], authors: [pubkey] }]),
      );
    };

    ws.onmessage = (event) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String((event as MessageEvent).data));
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;

      // ["COUNT", <subId>, {count: n}]
      if (msg[0] === "COUNT" && msg[1] === subId) {
        const n = (msg[2] as { count?: number })?.count;
        finish(typeof n === "number" && n >= 0 ? n : null);
        return;
      }
      // Relays without NIP-45 answer with NOTICE or CLOSED.
      if (msg[0] === "NOTICE" || (msg[0] === "CLOSED" && msg[1] === subId)) {
        finish(null);
      }
    };

    ws.onerror = () => finish(null);
  });
}

/**
 * Fetch a pubkey's total kind:1 note count, for the mute ratio.
 *
 * Prefers NIP-45 COUNT, which returns a true total rather than a page of
 * events — important because prolific posters otherwise saturate any fetch
 * limit and make the ratio meaningless. Relay support is partial (nos.lol
 * answers COUNT; primal, purplepag.es and snort do not), and counts differ
 * per relay since each only holds what it received, so we take the highest
 * value returned.
 *
 * When no relay supports COUNT we fall back to fetching events and counting
 * unique ids, flagging `isCapped` if we hit the cap.
 */
export async function fetchNoteCount(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<NoteCountResult> {
  const expandedRelays = getExpandedRelayList(relays);

  // 1. Try NIP-45 COUNT across relays in parallel; take the max.
  try {
    const counts = await Promise.all(
      expandedRelays.map((relay) => countNotesViaNip45(relay, pubkey)),
    );
    const valid = counts.filter((c): c is number => c !== null);
    if (valid.length > 0) {
      const best = Math.max(...valid);
      // A relay can legitimately answer 0; only trust that if it's all we have.
      if (best > 0) return { count: best, isCapped: false, method: "count" };
    }
  } catch (error) {
    console.warn("NIP-45 COUNT failed, falling back to fetch:", error);
  }

  // 2. Ask the Brainstorm archive for an exact NIP-45 count. Few general
  // relays implement COUNT, so without this most users would fall through to
  // the capped relay scan below.
  try {
    const archived = await brainstormCountEvents(pubkey, 1);
    if (archived !== null && archived > 0) {
      return { count: archived, isCapped: false, method: "archive" };
    }
  } catch (error) {
    console.warn("Brainstorm count failed, falling back to fetch:", error);
  }

  // 3. Fall back to fetching and counting unique events.
  try {
    const pool = getPool();
    const events = await pool.querySync(expandedRelays, {
      kinds: [1],
      authors: [pubkey],
      limit: NOTE_FETCH_CAP,
    });
    const unique = new Set(events.map((e) => e.id));
    return {
      count: unique.size,
      isCapped: unique.size >= NOTE_FETCH_CAP,
      method: "fetch",
    };
  } catch (error) {
    console.error("Failed to fetch note count:", error);
    return { count: 0, isCapped: false, method: "none" };
  }
}

// Search for muteuals network-wide
/** A single diagnostic line surfaced in the UI, so users can report scan
 *  problems without opening a browser console. */
export interface ScanDiagnostic {
  label: string;
  detail: string;
}

/** Per-relay outcome for one scan, used to render relay pills. */
export interface RelayScanStat {
  url: string;
  /** Distinct events attributed to this relay via the pool's seenOn map. */
  events: number;
  /**
   * False when the socket never opened — a genuinely unreachable relay.
   * Note nostr-tools' oneose() carries no relay identity, so per-relay EOSE
   * cannot be attributed; only the aggregate count is available.
   */
  connected: boolean;
}

/** Structured summary of a scan, for a dashboard-style diagnostics view. */
export interface ScanSummary {
  targetPubkey: string;
  targetNpub: string;
  relayStats: RelayScanStat[];
  rawEvents: number;
  uniqueAuthors: number;
  confirmedMatches: number;
  eoseCount: number;
  durationMs: number;
  resolveReason: string;
  /** Set when relays returned lists but none matched — signals a real fault. */
  warning?: string;
  /** True for live updates emitted while the scan is still collecting. */
  inProgress?: boolean;
}

// Minimum time to keep listening before an empty relay scan is trusted,
// unless every relay has already answered.
const EMPTY_SCAN_MIN_MS = 15000;

// Per-batch ceiling for the unblock-verification pass below. Relays answer
// author queries quickly, so this only binds on stalled connections.
const VERIFY_MAX_WAIT_MS = 10000;

export async function searchMutealsNetworkWide(
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (count: number) => void,
  abortSignal?: AbortSignal,
  onResultFound?: (result: MutealResult) => void,
  onDiagnostic?: (entry: ScanDiagnostic) => void,
  onSummary?: (summary: ScanSummary) => void,
): Promise<MutealResult[]> {
  const diag = (label: string, detail: string) =>
    onDiagnostic?.({ label, detail });
  const pool = getPool();
  // Needed to attribute events back to individual relays via pool.seenOn,
  // which powers the per-relay breakdown in the scan diagnostics.
  pool.trackRelays = true;
  const muteuals: MutealResult[] = [];
  const seenPubkeys = new Set<string>();

  // Prune relays that have failed the last few scans (see lib/relayHealth.ts;
  // the outcomes this scan records below feed the same store). Reassigning
  // the parameter keeps the subscription, EOSE quorum, verification batches
  // and the follow-list fetch all on the same pruned set.
  const healthyRelays = filterHealthyRelays(relays);
  if (healthyRelays.length < relays.length) {
    const skipped = relays.filter((relay) => !healthyRelays.includes(relay));
    console.log(
      `🔌 Skipping ${skipped.length} relay(s) with repeated scan failures: ${skipped.join(", ")}`,
    );
    diag(
      "Skipped relays",
      `${skipped.length} of ${relays.length} skipped after repeated failures: ${skipped.join(", ")}`,
    );
    relays = healthyRelays;
  }

  // Query all mute lists (kind 10000) that contain the user's pubkey in PUBLIC tags
  // Per NIP-51, kind 10000 mute lists have:
  // - PUBLIC mutes in the 'tags' array (what we search)
  // - PRIVATE mutes encrypted in the 'content' field (which we cannot see)
  // NOTE: Kind 10000 is a REPLACEABLE event, so each RELAY returns at most
  // one (its latest) version per author — but different relays can hold
  // different versions, and the #p filter can only surface the ones that
  // still contain the user. The verification pass below deals with that.

  console.log(
    `🔍 Searching ${relays.length} relays for mute lists containing ${userPubkey.substring(0, 8)}...`,
  );
  console.log(`📡 Relays being queried:`, relays);
  diag("Scanning for", `${userPubkey} (${hexToNpub(userPubkey)})`);
  diag("Relays queried", `${relays.length}: ${relays.join(", ")}`);

  // Use subscription-based approach for better mobile reliability
  // This allows us to collect events as they stream in rather than waiting for all relays
  let events: Event[] = [];
  // Captured for diagnostics so scan stalls are diagnosable from the UI.
  const scanStartedAt = Date.now();
  let eoseReported = 0;
  let resolveReason = "unknown";
  let lastSummaryAt = 0;

  /**
   * Build a snapshot of scan state. Called repeatedly while events stream in
   * so the diagnostics dashboard fills in live, then once more at the end with
   * the final tallies.
   */
  const buildSummary = (
    collected: Event[],
    counts: {
      uniqueAuthors: number;
      confirmedMatches: number;
      warning?: string;
      inProgress?: boolean;
    },
  ): ScanSummary => {
    // Attribute each collected event back to the relays that served it.
    const eventsPerRelay = new Map<string, number>();
    for (const event of collected) {
      const servedBy = pool.seenOn.get(event.id);
      if (!servedBy) continue;
      for (const relay of servedBy) {
        const url = normalizeRelayUrl(relay.url) || relay.url;
        eventsPerRelay.set(url, (eventsPerRelay.get(url) ?? 0) + 1);
      }
    }

    // Connection status keys carry a trailing slash; normalize to compare.
    const connected = new Set<string>();
    try {
      for (const [url, isOpen] of pool.listConnectionStatus()) {
        if (isOpen) connected.add(normalizeRelayUrl(url) || url);
      }
    } catch {
      // Status is best-effort; absence just means we can't mark relays down.
    }

    return {
      targetPubkey: userPubkey,
      targetNpub: hexToNpub(userPubkey),
      relayStats: relays.map((relay) => {
        const url = normalizeRelayUrl(relay) || relay;
        return {
          url,
          events: eventsPerRelay.get(url) ?? 0,
          connected: connected.has(url),
        };
      }),
      rawEvents: collected.length,
      uniqueAuthors: counts.uniqueAuthors,
      confirmedMatches: counts.confirmedMatches,
      eoseCount: eoseReported,
      durationMs: Date.now() - scanStartedAt,
      resolveReason: counts.inProgress ? "scanning…" : resolveReason,
      warning: counts.warning,
      inProgress: counts.inProgress,
    };
  };

  try {
    events = await new Promise<Event[]>((resolve, reject) => {
      const collectedEvents: Event[] = [];
      const seenEventIds = new Set<string>();
      let timeout: NodeJS.Timeout;
      let checkInterval: NodeJS.Timeout;
      let eoseCount = 0; // Track EOSE from each relay
      let lastEventTime = Date.now();
      let resolved = false; // Guard against multiple resolutions

      const sub = pool.subscribeMany(
        relays,
        {
          kinds: [MUTE_LIST_KIND],
          "#p": [userPubkey],
          limit: 5000, // High limit to ensure we get all results
        } as any, // Type assertion needed for tag filter
        {
          onevent(event) {
            // Deduplicate events by ID (same event from multiple relays)
            if (!seenEventIds.has(event.id)) {
              seenEventIds.add(event.id);
              collectedEvents.push(event);

              // Update last event time when we receive a NEW event
              lastEventTime = Date.now();

              // Update progress as events come in
              if (onProgress && collectedEvents.length % 10 === 0) {
                onProgress(collectedEvents.length);
              }

              // Feed the live diagnostics dashboard. Throttled to at most
              // every 400ms so a burst of events doesn't thrash React.
              if (onSummary && Date.now() - lastSummaryAt > 400) {
                lastSummaryAt = Date.now();
                const authorsSoFar = new Set(
                  collectedEvents.map((e) => e.pubkey),
                ).size;
                onSummary(
                  buildSummary(collectedEvents, {
                    uniqueAuthors: authorsSoFar,
                    confirmedMatches: 0,
                    inProgress: true,
                  }),
                );
              }
            }
          },
          oneose() {
            // EOSE (End of Stored Events) received from a relay
            eoseCount++;

            eoseReported = eoseCount;
            console.log(
              `Received EOSE ${eoseCount}/${relays.length}, collected ${collectedEvents.length} events so far`,
            );

            // Refresh the dashboard so the EOSE tally advances even during a
            // lull in incoming events.
            if (onSummary) {
              lastSummaryAt = Date.now();
              onSummary(
                buildSummary(collectedEvents, {
                  uniqueAuthors: new Set(collectedEvents.map((e) => e.pubkey))
                    .size,
                  confirmedMatches: 0,
                  inProgress: true,
                }),
              );
            }

            // Resolve once a useful share of relays has reported. Many relays
            // never send EOSE at all (paid/auth-gated ones in particular), so
            // an 80%-of-all-relays quorum is unreachable on a wide relay list
            // and the scan would stall until the inactivity/hard timeout.
            // Cap the target so adding relays never makes the scan slower.
            const targetEoseCount = Math.min(
              4,
              Math.max(1, Math.ceil(relays.length * 0.5)),
            );

            // If we've received EOSE from 80% of relays (or all), wait a bit for any in-flight events
            if (eoseCount >= targetEoseCount) {
              const eventCountBeforeWait = collectedEvents.length;
              const receivedFromAll = eoseCount >= relays.length;
              console.log(
                `⏳ Received EOSE from ${eoseCount}/${relays.length} relays (target: ${targetEoseCount}) at ${eventCountBeforeWait} events, waiting ${receivedFromAll ? "5s" : "3s"} for in-flight events...`,
              );
              // Give a grace period for any events still in transit (especially on mobile)
              // Shorter wait if not all relays responded, to avoid excessive delays
              let waitTime = receivedFromAll ? 5000 : 3000;
              // A fast quorum that found nothing is the case most likely to
              // be wrong; give slower relays a floor before concluding "none".
              if (collectedEvents.length === 0 && !receivedFromAll) {
                waitTime = Math.max(
                  waitTime,
                  EMPTY_SCAN_MIN_MS - (Date.now() - scanStartedAt),
                );
              }
              setTimeout(() => {
                if (resolved) return;
                resolved = true;
                const additionalEvents =
                  collectedEvents.length - eventCountBeforeWait;
                resolveReason = "relay responses";
                console.log(
                  `✅ Grace period complete! Started with ${eventCountBeforeWait}, received ${additionalEvents} more during wait, closing with ${collectedEvents.length} total events`,
                );
                clearInterval(checkInterval);
                clearTimeout(timeout);
                sub.close();
                resolve(collectedEvents);
              }, waitTime);
            }
          },
        },
      );

      // Set timeout - very long to ensure all relays respond, especially on mobile
      // For users with many mute lists (600+), we need sufficient time
      timeout = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        resolveReason = "60s timeout";
        console.log(
          `Query timeout reached after 60s, collected ${collectedEvents.length} events from ${eoseCount}/${relays.length} relays`,
        );
        sub.close();
        resolve(collectedEvents);
      }, 60000); // 60 second timeout

      // Fallback: Also resolve if events stop coming in AND we've waited long enough for EOSE
      // This is only a safety net - we should normally close via EOSE callback above
      checkInterval = setInterval(() => {
        const timeSinceLastEvent = Date.now() - lastEventTime;

        // Resolve when the stream has clearly settled. Requires that we've
        // actually received something (events or an EOSE), so a genuinely slow
        // start isn't cut short. 6s of silence after the last event is well
        // past the ~5s it takes even slow relays to deliver.
        const heardSomething = eoseCount > 0 || collectedEvents.length > 0;
        const emptyTooSoon =
          collectedEvents.length === 0 &&
          eoseCount < relays.length &&
          Date.now() - scanStartedAt < EMPTY_SCAN_MIN_MS;
        if (heardSomething && !emptyTooSoon && timeSinceLastEvent > 6000) {
          if (resolved) return;
          resolved = true;
          resolveReason = "stream settled";
          console.log(
            `Stream settled after ${eoseCount}/${relays.length} EOSE, closing with ${collectedEvents.length} events`,
          );
          clearInterval(checkInterval);
          clearTimeout(timeout);
          sub.close();
          resolve(collectedEvents);
        }
      }, 1000);
    });

    console.log(`Initial query returned ${events.length} events`);
    diag("Events received", `${events.length} raw kind:10000 events`);
    diag(
      "Relay responses",
      `${eoseReported}/${relays.length} relays sent EOSE · finished in ${
        Math.round((Date.now() - scanStartedAt) / 100) / 10
      }s via ${resolveReason}`,
    );
  } catch (error) {
    console.error("⚠️ Initial query failed:", error);
    console.error(
      "This may indicate slow relay connections. Try again or check your connection.",
    );
    diag(
      "Query FAILED",
      error instanceof Error ? error.message : String(error),
    );
    // Not an empty result: callers must not read a failed check as "clean".
    throw error instanceof Error ? error : new Error(String(error));
  }

  // Group events by author to find the LATEST one per author
  // Kind 10000 is REPLACEABLE, so we should only use the newest event per author
  const eventsByAuthor = new Map<string, Event>();
  for (const event of events) {
    const existing = eventsByAuthor.get(event.pubkey);
    if (!existing || event.created_at > existing.created_at) {
      eventsByAuthor.set(event.pubkey, event);
    } else {
      console.log(
        `⏭️  Skipping older event from ${event.pubkey.substring(0, 8)}: ${new Date(event.created_at * 1000).toISOString()} (newer: ${new Date(existing.created_at * 1000).toISOString()})`,
      );
    }
  }

  console.log(
    `🔄 After deduplication: ${eventsByAuthor.size} unique authors (removed ${events.length - eventsByAuthor.size} duplicate/stale events from total ${events.length})`,
  );
  diag(
    "Unique authors",
    `${eventsByAuthor.size} after dedup (${events.length - eventsByAuthor.size} duplicate/stale removed)`,
  );

  // Verification pass. The claim that used to live here — no re-check
  // needed because kind:10000 is replaceable and "relays automatically
  // return only the latest version" — is true per relay but false across
  // them. The #p filter guarantees we only ever receive lists that DO
  // contain the user: when someone unblocks and republishes without the
  // p tag, that newest list no longer matches the filter, while relays
  // that never saw it keep serving the old copy. The dedup above cannot
  // help — the fresh event is invisible to this scan. Measured on a
  // user-reported case, 7 of 51 reported blockers had unblocked, some over
  // a year earlier. So: re-fetch each candidate author's latest
  // kind:10000 with no #p filter (batched, so this costs a few extra
  // queries, not one per blocker) and drop anyone whose newest list omits
  // the user. Authors we can't get fresher data for keep their scan
  // result — dropping them would trade false positives for false
  // negatives on flaky relays.
  const candidateAuthors = [...eventsByAuthor.keys()];
  const latestByAuthor = new Map<string, Event>();
  let unblockedCount = 0;
  let unverifiedCount = 0;

  if (candidateAuthors.length > 0) {
    diag(
      "Verifying candidates",
      `Re-checking ${candidateAuthors.length} candidate${candidateAuthors.length === 1 ? "" : "s"} against their newest mute lists...`,
    );
    const verifiedLatest = new Map<string, Event>();
    const VERIFY_BATCH_SIZE = 100;
    for (let i = 0; i < candidateAuthors.length; i += VERIFY_BATCH_SIZE) {
      if (abortSignal?.aborted) break;
      const batch = candidateAuthors.slice(i, i + VERIFY_BATCH_SIZE);
      try {
        const batchEvents = await pool.querySync(
          relays,
          { kinds: [MUTE_LIST_KIND], authors: batch },
          { maxWait: VERIFY_MAX_WAIT_MS },
        );
        for (const ev of batchEvents) {
          const cur = verifiedLatest.get(ev.pubkey);
          if (!cur || ev.created_at > cur.created_at) {
            verifiedLatest.set(ev.pubkey, ev);
          }
        }
      } catch (error) {
        console.warn(
          `Verification batch ${Math.floor(i / VERIFY_BATCH_SIZE) + 1} failed; keeping scan results for those authors:`,
          error,
        );
      }
    }

    for (const [author, scanEvent] of eventsByAuthor) {
      const fresher = verifiedLatest.get(author);
      if (!fresher) {
        unverifiedCount++;
        latestByAuthor.set(author, scanEvent);
        continue;
      }
      // The verification query subsumes the scan (same relays, no #p
      // filter), so its newest event per author is the newest we know of.
      // Equal timestamps with a different id mean a client republished
      // without bumping created_at; trust the version without the user,
      // since a false "this person blocks you" does real harm.
      const fresherIsNewest = fresher.created_at >= scanEvent.created_at;
      const stillMutes = fresher.tags.some(
        (tag) => tag[0] === "p" && tag[1] === userPubkey,
      );
      if (fresherIsNewest && !stillMutes) {
        unblockedCount++;
        console.log(
          `↩️  ${author.substring(0, 8)} no longer mutes this pubkey (list from ${new Date(fresher.created_at * 1000).toISOString()}); dropped`,
        );
        continue;
      }
      latestByAuthor.set(author, fresherIsNewest ? fresher : scanEvent);
    }

    diag(
      "Unblock check",
      unblockedCount > 0
        ? `${unblockedCount} of ${candidateAuthors.length} no longer list this pubkey and were removed (${unverifiedCount} couldn't be re-checked, kept)`
        : `All ${candidateAuthors.length} candidates still list this pubkey in their newest mute list`,
    );
  }

  // Get user's follow list to check if they're following the muteals
  const followListEvent = await fetchFollowList(userPubkey, relays);
  const followedPubkeys = new Set(
    followListEvent?.tags
      .filter((tag) => tag[0] === "p")
      .map((tag) => tag[1]) || [],
  );

  // Now iterate through only the VERIFIED LATEST event per author
  for (const event of latestByAuthor.values()) {
    // Check if scan was aborted
    if (abortSignal?.aborted) {
      console.log(`Scan aborted after checking ${seenPubkeys.size} authors`);
      break;
    }

    const pTags = event.tags.filter((t) => t[0] === "p");
    const allTagTypes = [...new Set(event.tags.map((t) => t[0]))];

    console.log("Analyzing kind:10000 event:", {
      id: event.id,
      author: event.pubkey,
      created_at: new Date(event.created_at * 1000).toISOString(),
      totalTags: event.tags.length,
      tagTypes: allTagTypes,
      pTagCount: pTags.length,
      pTags: pTags.map((t) => ({ pubkey: t[1], relay: t[2] })),
      content: event.content.substring(0, 100),
    });

    // Kind 10000 is the standard public mute list, so no need to check d-tag
    // Just verify the event actually contains the user's pubkey in a 'p' tag
    const hasMuted = event.tags.some(
      (tag) => tag[0] === "p" && tag[1] === userPubkey,
    );

    if (hasMuted) {
      seenPubkeys.add(event.pubkey);

      const result: MutealResult = {
        mutedBy: event.pubkey,
        listName: "Public Mute List",
        listDescription: undefined,
        mutedAt: event.created_at,
        isFollowing: followedPubkeys.has(event.pubkey),
        eventId: event.id,
      };

      muteuals.push(result);

      // Call streaming callback immediately when result is found
      if (onResultFound) {
        onResultFound(result);
      }

      if (onProgress) {
        onProgress(muteuals.length);
      }
    }
  }

  diag(
    "Confirmed matches",
    `${muteuals.length} of ${latestByAuthor.size} verified authors list this pubkey in a p-tag`,
  );
  const mismatchWarning =
    latestByAuthor.size > 0 && muteuals.length === 0
      ? `Relays returned ${latestByAuthor.size} lists but none contained this exact pubkey.`
      : undefined;

  if (mismatchWarning) {
    // Relays returned mute lists but none matched — almost always a pubkey
    // mismatch (e.g. casing) rather than a genuine "nobody mutes you".
    diag("⚠️ Mismatch", `${mismatchWarning} Check the pubkey above.`);
  }

  const finalSummary = buildSummary(events, {
    uniqueAuthors: latestByAuthor.size,
    confirmedMatches: muteuals.length,
    warning: mismatchWarning,
  });
  // Feed this scan's per-relay connectivity back into the health store so
  // the next scan can skip whatever just failed.
  recordRelayScanOutcomes(finalSummary.relayStats);
  onSummary?.(finalSummary);

  return muteuals;
}

// Fetch profiles for muteuals results
export async function enrichMutealsWithProfiles(
  muteuals: MutealResult[],
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
  batchSize: number = 5, // Fetch 5 profiles in parallel
): Promise<MutealResult[]> {
  // Process in batches for better performance on mobile
  const batches: MutealResult[][] = [];
  for (let i = 0; i < muteuals.length; i += batchSize) {
    batches.push(muteuals.slice(i, i + batchSize));
  }

  const enriched: MutealResult[] = [];
  let processedCount = 0;

  for (const batch of batches) {
    try {
      // Check if enrichment was aborted
      if (abortSignal?.aborted) {
        console.log(
          `Profile enrichment aborted after ${processedCount}/${muteuals.length} profiles`,
        );
        // Return what we have so far with remaining items without profiles
        const remainingIndex = processedCount;
        return [...enriched, ...muteuals.slice(remainingIndex)];
      }

      // Fetch all profiles in this batch in parallel with Promise.allSettled
      // This ensures one timeout doesn't block others
      const profilePromises = batch.map((muteal) =>
        fetchProfile(muteal.mutedBy, relays)
          .then((profile) => ({ muteal, profile }))
          .catch((error) => {
            console.error(
              `Failed to fetch profile for ${muteal.mutedBy}:`,
              error,
            );
            return { muteal, profile: null };
          }),
      );

      const results = await Promise.allSettled(profilePromises);

      // Process results
      results.forEach((result) => {
        if (result.status === "fulfilled") {
          enriched.push({
            ...result.value.muteal,
            profile: result.value.profile || undefined,
          });
        } else {
          // This shouldn't happen since we catch errors above, but just in case
          console.error("Unexpected rejection in batch:", result.reason);
        }
      });

      processedCount += batch.length;
      if (onProgress) {
        onProgress(processedCount, muteuals.length);
      }

      // Small delay between batches to let relay connections recover
      if (processedCount < muteuals.length) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } catch (batchError) {
      // If entire batch fails, log it and continue with next batch
      console.error(
        `Batch processing error, continuing with next batch:`,
        batchError,
      );
      // Add the batch items without profiles so they still appear
      batch.forEach((muteal) => {
        enriched.push({
          ...muteal,
          profile: undefined,
        });
      });
      processedCount += batch.length;
    }
  }

  return enriched;
}

// ============================================================================
// REPORTABLE - NIP-56 REPORT FUNCTIONS
// ============================================================================

// Extract the report type for a target pubkey from a kind:1984 event's tags.
// Per NIP-56 the reason lives as the 3rd element of the matching
// ["p", <pubkey>, <type>] tag.
function extractReportType(
  event: Event,
  targetPubkey?: string,
): string | undefined {
  const pTags = event.tags.filter((t) => t[0] === "p");
  const matching = targetPubkey
    ? pTags.find((t) => t[1] === targetPubkey)
    : pTags[0];
  if (matching?.[2]) return matching[2];

  // Fall back to an e-tag reason (note reports carry the type on the e tag)
  const eTag = event.tags.find((t) => t[0] === "e" && t[2]);
  if (eTag?.[2]) return eTag[2];

  return undefined;
}

// Search the network for all public reports (kind 1984) filed against a
// pubkey. Mirrors searchMutealsNetworkWide's scan mechanics — capped EOSE
// quorum, 6s settle, 60s ceiling, live diagnostics — so wide relay lists
// with auth-gated members can't stall the scan.
export async function searchReportsNetworkWide(
  targetPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (count: number) => void,
  abortSignal?: AbortSignal,
  onResultFound?: (result: ReportResult) => void,
  onDiagnostic?: (entry: ScanDiagnostic) => void,
  onSummary?: (summary: ScanSummary) => void,
): Promise<ReportResult[]> {
  const diag = (label: string, detail: string) =>
    onDiagnostic?.({ label, detail });
  const pool = getPool();
  pool.trackRelays = true;

  console.log(
    `🔍 Searching ${relays.length} relays for reports against ${targetPubkey.substring(0, 8)}...`,
  );
  diag("Scanning for", `${targetPubkey} (${hexToNpub(targetPubkey)})`);
  diag("Relays queried", `${relays.length}: ${relays.join(", ")}`);

  const scanStartedAt = Date.now();
  let eoseReported = 0;
  let resolveReason = "unknown";
  let lastSummaryAt = 0;

  const buildSummary = (
    collected: Event[],
    counts: {
      uniqueReporters: number;
      confirmedMatches: number;
      warning?: string;
      inProgress?: boolean;
    },
  ): ScanSummary => {
    const eventsPerRelay = new Map<string, number>();
    for (const event of collected) {
      const servedBy = pool.seenOn.get(event.id);
      if (!servedBy) continue;
      for (const relay of servedBy) {
        const url = normalizeRelayUrl(relay.url) || relay.url;
        eventsPerRelay.set(url, (eventsPerRelay.get(url) ?? 0) + 1);
      }
    }

    const connected = new Set<string>();
    try {
      for (const [url, isOpen] of pool.listConnectionStatus()) {
        if (isOpen) connected.add(normalizeRelayUrl(url) || url);
      }
    } catch {
      // Best-effort; absence just means we can't mark relays down.
    }

    return {
      targetPubkey,
      targetNpub: hexToNpub(targetPubkey),
      relayStats: relays.map((relay) => {
        const url = normalizeRelayUrl(relay) || relay;
        return {
          url,
          events: eventsPerRelay.get(url) ?? 0,
          connected: connected.has(url),
        };
      }),
      rawEvents: collected.length,
      uniqueAuthors: counts.uniqueReporters,
      confirmedMatches: counts.confirmedMatches,
      eoseCount: eoseReported,
      durationMs: Date.now() - scanStartedAt,
      resolveReason: counts.inProgress ? "scanning…" : resolveReason,
      warning: counts.warning,
      inProgress: counts.inProgress,
    };
  };

  let events: Event[] = [];
  try {
    events = await new Promise<Event[]>((resolve) => {
      const collectedEvents: Event[] = [];
      const seenEventIds = new Set<string>();
      let timeout: NodeJS.Timeout;
      let checkInterval: NodeJS.Timeout;
      let eoseCount = 0;
      let lastEventTime = Date.now();
      let resolved = false;

      const sub = pool.subscribeMany(
        relays,
        {
          kinds: [REPORT_KIND],
          "#p": [targetPubkey],
          limit: 5000,
        } as any,
        {
          onevent(event) {
            if (!seenEventIds.has(event.id)) {
              seenEventIds.add(event.id);
              collectedEvents.push(event);
              lastEventTime = Date.now();

              if (onProgress && collectedEvents.length % 10 === 0) {
                onProgress(collectedEvents.length);
              }

              if (onSummary && Date.now() - lastSummaryAt > 400) {
                lastSummaryAt = Date.now();
                onSummary(
                  buildSummary(collectedEvents, {
                    uniqueReporters: new Set(
                      collectedEvents.map((e) => e.pubkey),
                    ).size,
                    confirmedMatches: 0,
                    inProgress: true,
                  }),
                );
              }
            }
          },
          oneose() {
            eoseCount++;
            eoseReported = eoseCount;

            if (onSummary) {
              lastSummaryAt = Date.now();
              onSummary(
                buildSummary(collectedEvents, {
                  uniqueReporters: new Set(collectedEvents.map((e) => e.pubkey))
                    .size,
                  confirmedMatches: 0,
                  inProgress: true,
                }),
              );
            }

            // Same capped quorum as the mute scan: auth-gated and paid
            // relays never send EOSE, so an uncapped target would stall.
            const targetEoseCount = Math.min(
              4,
              Math.max(1, Math.ceil(relays.length * 0.5)),
            );

            if (eoseCount >= targetEoseCount) {
              const receivedFromAll = eoseCount >= relays.length;
              let waitTime = receivedFromAll ? 5000 : 3000;
              // A fast quorum that found nothing is the case most likely to
              // be wrong: the relays that hold the reports may simply be
              // slower. Give stragglers a floor before concluding "none".
              if (collectedEvents.length === 0 && !receivedFromAll) {
                waitTime = Math.max(
                  waitTime,
                  EMPTY_SCAN_MIN_MS - (Date.now() - scanStartedAt),
                );
              }
              setTimeout(() => {
                if (resolved) return;
                resolved = true;
                resolveReason = "relay responses";
                clearInterval(checkInterval);
                clearTimeout(timeout);
                sub.close();
                resolve(collectedEvents);
              }, waitTime);
            }
          },
        },
      );

      timeout = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        resolveReason = "60s timeout";
        sub.close();
        resolve(collectedEvents);
      }, 60000);

      checkInterval = setInterval(() => {
        const timeSinceLastEvent = Date.now() - lastEventTime;
        const heardSomething = eoseCount > 0 || collectedEvents.length > 0;
        const emptyTooSoon =
          collectedEvents.length === 0 &&
          eoseCount < relays.length &&
          Date.now() - scanStartedAt < EMPTY_SCAN_MIN_MS;
        if (heardSomething && !emptyTooSoon && timeSinceLastEvent > 6000) {
          if (resolved) return;
          resolved = true;
          resolveReason = "stream settled";
          clearInterval(checkInterval);
          clearTimeout(timeout);
          sub.close();
          resolve(collectedEvents);
        }
      }, 1000);
    });

    diag("Events received", `${events.length} raw kind:1984 events`);
    diag(
      "Relay responses",
      `${eoseReported}/${relays.length} relays sent EOSE · finished in ${
        Math.round((Date.now() - scanStartedAt) / 100) / 10
      }s via ${resolveReason}`,
    );
  } catch (error) {
    console.error("⚠️ Report query failed:", error);
    diag(
      "Query FAILED",
      error instanceof Error ? error.message : String(error),
    );
    // Not an empty result: callers must not read a failed check as "clean".
    throw error instanceof Error ? error : new Error(String(error));
  }

  const reports: ReportResult[] = [];

  for (const event of events) {
    if (abortSignal?.aborted) break;

    const hasReported = event.tags.some(
      (tag) => tag[0] === "p" && tag[1] === targetPubkey,
    );
    if (!hasReported) continue;

    const eTag = event.tags.find((t) => t[0] === "e");

    const result: ReportResult = {
      reportedBy: event.pubkey,
      reportType: extractReportType(event, targetPubkey),
      reportedEventId: eTag?.[1],
      content: event.content || undefined,
      reportedAt: event.created_at,
      eventId: event.id,
      rawEvent: event,
    };

    reports.push(result);

    if (onResultFound) onResultFound(result);
  }

  // Most recent first
  reports.sort((a, b) => b.reportedAt - a.reportedAt);

  const uniqueReporters = new Set(reports.map((r) => r.reportedBy)).size;
  onSummary?.(
    buildSummary(events, {
      uniqueReporters,
      confirmedMatches: reports.length,
      warning:
        events.length > 0 && reports.length === 0
          ? "Relays returned report events, but none named this pubkey — possibly stale indexes."
          : undefined,
    }),
  );

  if (onProgress) onProgress(reports.length);

  return reports;
}

// Bulk profile lookup: the Brainstorm archive first (500 pubkeys per filter),
// then relay fetchProfile for whoever the archive missed. Used by Reportable
// so enrichment doesn't crawl one profile per batch.
export async function fetchProfilesBulk(
  pubkeys: string[],
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
): Promise<Map<string, Profile>> {
  const map = new Map<string, Profile>();
  const wanted = [
    ...new Set(pubkeys.filter((p) => p.match(/^[0-9a-f]{64}$/i))),
  ];
  if (wanted.length === 0) return map;

  // Stage 1: archive bulk lookup
  const archived = await brainstormMetadata(wanted);
  for (const p of archived) {
    map.set(p.pubkey, profileFromBrainstorm(p));
  }
  onProgress?.(map.size, wanted.length);

  // Stage 2: relays for the rest, in small parallel batches
  const missing = wanted.filter((p) => !map.has(p));
  const BATCH = 5;
  let done = map.size;
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      batch.map((pk) => fetchProfile(pk, relays)),
    );
    results.forEach((result, idx) => {
      if (result.status === "fulfilled" && result.value) {
        map.set(batch[idx], result.value);
      }
    });
    done += batch.length;
    onProgress?.(done, wanted.length);
    if (i + BATCH < missing.length) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return map;
}

// Fetch profiles for report results (mirrors enrichMutealsWithProfiles)
export async function enrichReportsWithProfiles(
  reports: ReportResult[],
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<ReportResult[]> {
  const profiles = await fetchProfilesBulk(
    reports.map((r) => r.reportedBy),
    relays,
    onProgress,
  );
  if (abortSignal?.aborted) return reports;

  return reports.map((report) => ({
    ...report,
    profile: profiles.get(report.reportedBy),
  }));
}

// Search for reports a pubkey has FILED against others (kind 1984 with the
// user as author). The inverse of searchReportsNetworkWide: one author's
// volume is bounded, so a maxWait-capped querySync is enough — no
// quorum/settle machinery needed.
export async function searchReportsFiledBy(
  reporterPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (count: number) => void,
  abortSignal?: AbortSignal,
  onResultFound?: (result: ReportFiledResult) => void,
): Promise<ReportFiledResult[]> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  console.log(
    `🔍 Searching ${expandedRelays.length} relays for reports filed by ${reporterPubkey.substring(0, 8)}...`,
  );

  const seenEventIds = new Set<string>();
  const results: ReportFiledResult[] = [];

  const parseEvent = (event: Event) => {
    if (seenEventIds.has(event.id)) return;
    seenEventIds.add(event.id);

    const reportedPubkeys = event.tags
      .filter((t) => t[0] === "p" && t[1])
      .map((t) => t[1]);

    // Self-reports (reporting yourself) don't count as filed-by activity.
    const targets = reportedPubkeys.filter((pk) => pk !== reporterPubkey);
    if (targets.length === 0) return;

    const eTag = event.tags.find((t) => t[0] === "e");

    const result: ReportFiledResult = {
      reportedBy: reporterPubkey,
      reportedPubkeys: targets,
      reportType: extractReportType(event, targets[0]),
      reportedEventId: eTag?.[1],
      content: event.content || undefined,
      reportedAt: event.created_at,
      eventId: event.id,
      rawEvent: event,
    };
    results.push(result);
    onResultFound?.(result);
    if (onProgress && results.length % 10 === 0) onProgress(results.length);
  };

  // Same subscribe-and-collect pattern as the received scan: results stream
  // out as they arrive, and the query closes on relay quorum or idle —
  // querySync here would hide everything until the slowest relay's EOSE.
  try {
    await new Promise<void>((resolve) => {
      let timeout: NodeJS.Timeout;
      let checkInterval: NodeJS.Timeout;
      let eoseCount = 0;
      let lastEventTime = Date.now();
      let resolved = false;

      const finish = () => {
        if (resolved) return;
        resolved = true;
        clearInterval(checkInterval);
        clearTimeout(timeout);
        sub.close();
        resolve();
      };

      const sub = pool.subscribeMany(
        expandedRelays,
        {
          kinds: [REPORT_KIND],
          authors: [reporterPubkey],
          limit: 2000,
        } as any,
        {
          onevent(event) {
            lastEventTime = Date.now();
            parseEvent(event);
          },
          oneose() {
            eoseCount++;
            // Auth-gated and paid relays never send EOSE, so close on a
            // quorum rather than waiting for every relay.
            const targetEoseCount = Math.min(
              4,
              Math.max(1, Math.ceil(expandedRelays.length * 0.5)),
            );
            if (eoseCount >= targetEoseCount) {
              const receivedFromAll = eoseCount >= expandedRelays.length;
              setTimeout(finish, receivedFromAll ? 5000 : 3000);
            }
          },
        },
      );

      // Hard cap for silent-relay stalls; the stream usually settles sooner.
      timeout = setTimeout(finish, 15000);

      checkInterval = setInterval(() => {
        const timeSinceLastEvent = Date.now() - lastEventTime;
        const heardSomething = eoseCount > 0 || results.length > 0;
        if (heardSomething && timeSinceLastEvent > 6000) finish();
      }, 1000);
    });
  } catch (error) {
    console.error("⚠️ Filed-reports query failed:", error);
  }

  if (abortSignal?.aborted) return [];

  // Most recent first
  results.sort((a, b) => b.reportedAt - a.reportedAt);
  onProgress?.(results.length);

  return results;
}

// Fetch target profiles for filed reports (mirrors enrichReportsWithProfiles)
export async function enrichReportsFiledWithProfiles(
  results: ReportFiledResult[],
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<ReportFiledResult[]> {
  const pubkeys = new Set<string>();
  for (const result of results) {
    for (const reported of result.reportedPubkeys) pubkeys.add(reported);
  }

  const profiles = await fetchProfilesBulk(
    Array.from(pubkeys),
    relays,
    onProgress,
  );
  if (abortSignal?.aborted) return results;

  return results.map((result) => ({
    ...result,
    // Index-aligned with reportedPubkeys (see ReportFiledResult).
    targetProfiles: result.reportedPubkeys.map((pk) => profiles.get(pk)),
  }));
}

// Fetch a network-wide feed of recent public reports (not scoped to one
// target). The component renders these immediately and patches profiles in
// afterwards — see fetchProfilesBulk.
export async function fetchRecentReportsFeed(
  relays: string[] = DEFAULT_RELAYS,
  limit: number = 100,
  sinceDays: number = 30,
): Promise<ReportFeedEntry[]> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);
  const since = Math.floor(Date.now() / 1000) - sinceDays * 86400;

  let events: Event[] = [];
  try {
    events = await pool.querySync(expandedRelays, {
      kinds: [REPORT_KIND],
      since,
      limit,
    });
  } catch (error) {
    console.error("Failed to fetch reports feed:", error);
    return [];
  }

  const seenEventIds = new Set<string>();
  const entries: ReportFeedEntry[] = [];

  for (const event of events) {
    if (seenEventIds.has(event.id)) continue;
    seenEventIds.add(event.id);

    const reportedPubkeys = event.tags
      .filter((t) => t[0] === "p" && t[1])
      .map((t) => t[1]);

    if (reportedPubkeys.length === 0) continue;

    entries.push({
      reportedBy: event.pubkey,
      reportedPubkeys,
      reportType: extractReportType(event),
      content: event.content || undefined,
      reportedAt: event.created_at,
      eventId: event.id,
      rawEvent: event,
    });
  }

  entries.sort((a, b) => b.reportedAt - a.reportedAt);

  return entries.slice(0, limit);
}

// Attach reporter and target profiles to feed entries. Non-blocking by
// design: callers should render entries immediately and enrich in a second
// pass so a slow archive lookup can't blank the whole feed.
export async function enrichReportsFeedWithProfiles(
  entries: ReportFeedEntry[],
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<ReportFeedEntry[]> {
  const pubkeys = new Set<string>();
  for (const entry of entries) {
    pubkeys.add(entry.reportedBy);
    for (const reported of entry.reportedPubkeys) pubkeys.add(reported);
  }

  const profiles = await fetchProfilesBulk(
    Array.from(pubkeys),
    relays,
    onProgress,
  );
  if (abortSignal?.aborted) return entries;

  return entries.map((entry) => ({
    ...entry,
    reporterProfile: profiles.get(entry.reportedBy),
    // Index-aligned with reportedPubkeys (see ReportFeedEntry).
    targetProfiles: entry.reportedPubkeys.map((pk) => profiles.get(pk)),
  }));
}

// ============================================================================
// REDACTABLE - NIP-09 DELETION REQUEST FUNCTIONS
// ============================================================================

const DELETION_KIND = 5;

// The kinds Redactable treats as real user posts — text notes, replies,
// comments, media, long-form. These are the only deletion targets worth
// surfacing: everything else a kind:5 can name (drafts, reactions,
// reposts, lists, wallet backups, app settings) is bookkeeping metadata,
// not a post, and never counts, renders, or factors into a check.
const POST_KINDS = new Set([1, 20, 21, 42, 1068, 1111, 30023]);

/** True when a kind is a user-authored post (note, reply, media, article). */
export function isPostKind(kind: number): boolean {
  return POST_KINDS.has(kind);
}

// Parse a kind:5 event into a DeletionEntry. Events that name nothing
// deletable (no e or a tags, or only non-post targets) are noise, not
// deletion requests — null them.
function parseDeletionEvent(event: Event): DeletionEntry | null {
  const deletedEventIds = event.tags
    .filter((t) => t[0] === "e" && t[1])
    .map((t) => t[1]);
  const deletedAddresses = event.tags
    .filter((t) => t[0] === "a" && t[1])
    .map((t) => t[1])
    .filter((coord) => {
      const parsed = parseCoordinate(coord);
      return parsed !== null && isPostKind(parsed.kind);
    });
  if (deletedEventIds.length === 0 && deletedAddresses.length === 0)
    return null;

  return {
    deletedBy: event.pubkey,
    deletedEventIds,
    deletedAddresses,
    content: event.content || undefined,
    requestedAt: event.created_at,
    eventId: event.id,
    rawEvent: event,
  };
}

// Search for every deletion request (kind:5) a pubkey has published. An
// author's deletion volume is bounded, so this mirrors searchReportsFiledBy's
// subscribe-and-collect mechanics: results stream out as they arrive and the
// query closes on relay quorum or idle — querySync would hide everything
// until the slowest relay's EOSE.
export async function searchDeletionsBy(
  deleterPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (count: number) => void,
  abortSignal?: AbortSignal,
): Promise<DeletionEntry[]> {
  const pool = getPool();
  // The caller owns relay breadth here: Redactable builds a wide set
  // (defaults + archival + the user's NIP-65 relays), so no capping or
  // default-first expansion — normalize only.
  const expandedRelays = normalizeRelayList(relays);

  console.log(
    `🔍 Searching ${expandedRelays.length} relays for deletions by ${deleterPubkey.substring(0, 8)}...`,
  );

  const seenEventIds = new Set<string>();
  const results: DeletionEntry[] = [];

  const parseEvent = (event: Event) => {
    if (seenEventIds.has(event.id)) return;
    seenEventIds.add(event.id);
    const entry = parseDeletionEvent(event);
    if (!entry) return;
    results.push(entry);
    if (results.length % 10 === 0) onProgress?.(results.length);
  };

  try {
    await new Promise<void>((resolve) => {
      let timeout: NodeJS.Timeout;
      let checkInterval: NodeJS.Timeout;
      let eoseCount = 0;
      let lastEventTime = Date.now();
      let resolved = false;

      const finish = () => {
        if (resolved) return;
        resolved = true;
        clearInterval(checkInterval);
        clearTimeout(timeout);
        sub.close();
        resolve();
      };

      const sub = pool.subscribeMany(
        expandedRelays,
        {
          kinds: [DELETION_KIND],
          authors: [deleterPubkey],
          limit: 2000,
        } as any,
        {
          onevent(event) {
            lastEventTime = Date.now();
            parseEvent(event);
          },
          oneose() {
            eoseCount++;
            // Auth-gated and paid relays never send EOSE, so close on a
            // quorum rather than waiting for every relay.
            const targetEoseCount = Math.min(
              4,
              Math.max(1, Math.ceil(expandedRelays.length * 0.5)),
            );
            if (eoseCount >= targetEoseCount) {
              const receivedFromAll = eoseCount >= expandedRelays.length;
              setTimeout(finish, receivedFromAll ? 5000 : 3000);
            }
          },
        },
      );

      // Hard cap for silent-relay stalls; the stream usually settles sooner.
      timeout = setTimeout(finish, 15000);

      checkInterval = setInterval(() => {
        const timeSinceLastEvent = Date.now() - lastEventTime;
        const heardSomething = eoseCount > 0 || results.length > 0;
        if (heardSomething && timeSinceLastEvent > 6000) finish();
      }, 1000);
    });
  } catch (error) {
    console.error("⚠️ Deletions query failed:", error);
  }

  if (abortSignal?.aborted) return [];

  // Most recent first
  results.sort((a, b) => b.requestedAt - a.requestedAt);
  onProgress?.(results.length);

  return results;
}

// Recent deletion requests across the network (kind:5), newest first. The
// live feed's data source — mirrors fetchRecentReportsFeed.
export async function fetchRecentDeletionsFeed(
  relays: string[] = DEFAULT_RELAYS,
  limit: number = 100,
  sinceDays: number = 30,
  maxPerAuthor: number = 0,
  maxWaitMs: number = 10000,
): Promise<DeletionEntry[]> {
  const pool = getPool();
  // Same as searchDeletionsBy: the caller owns relay breadth, normalize only.
  const expandedRelays = normalizeRelayList(relays);
  const since = Math.floor(Date.now() / 1000) - sinceDays * 86400;

  // Errors propagate to the caller: a failed relay round must surface as
  // an error, not as an empty feed pretending no deletion requests exist.
  const events = await pool.querySync(
    expandedRelays,
    { kinds: [DELETION_KIND], since, limit },
    { maxWait: maxWaitMs },
  );

  const seenEventIds = new Set<string>();
  const entries: DeletionEntry[] = [];

  for (const event of events) {
    if (seenEventIds.has(event.id)) continue;
    seenEventIds.add(event.id);
    const entry = parseDeletionEvent(event);
    if (entry) entries.push(entry);
  }

  entries.sort((a, b) => b.requestedAt - a.requestedAt);

  // Cap entries per author so prolific spam accounts can't crowd everyone
  // else out of the window — a single bot files thousands of void requests
  // a month, and without a cap it fills the entire "recent" feed. 0
  // disables the cap.
  if (maxPerAuthor > 0) {
    const perAuthor = new Map<string, number>();
    const capped: DeletionEntry[] = [];
    for (const entry of entries) {
      const count = perAuthor.get(entry.deletedBy) ?? 0;
      if (count >= maxPerAuthor) continue;
      perAuthor.set(entry.deletedBy, count + 1);
      capped.push(entry);
      if (capped.length >= limit) break;
    }
    return capped;
  }

  return entries.slice(0, limit);
}

// Attach the requester's profile to deletion entries. Non-blocking by
// design: callers render entries immediately and enrich in a second pass.
export async function enrichDeletionsWithProfiles(
  entries: DeletionEntry[],
  relays: string[] = DEFAULT_RELAYS,
): Promise<DeletionEntry[]> {
  const profiles = await fetchProfilesBulk(
    entries.map((e) => e.deletedBy),
    relays,
  );
  return entries.map((entry) => ({
    ...entry,
    profile: profiles.get(entry.deletedBy),
  }));
}

// Fetch notes by id, chunked — relays cap the ids a single filter accepts.
// Only ids some scanned relay still serves come back: a missing id means
// every relay already dropped (or never saw) the note, which for a
// deletion-request target means the request was honored there.
export async function fetchNotesByIds(
  ids: string[],
  relays: string[] = DEFAULT_RELAYS,
  maxWaitMs: number = 6000,
): Promise<Map<string, Event>> {
  const found = new Map<string, Event>();
  const unique = [...new Set(ids.filter((id) => id.match(/^[0-9a-f]{64}$/i)))];
  if (unique.length === 0) return found;

  const CHUNK = 50;
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    chunks.push(unique.slice(i, i + CHUNK));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const events = await getPool().querySync(
          normalizeRelayList(relays),
          { ids: chunk },
          { maxWait: maxWaitMs },
        );
        for (const event of events) {
          if (!found.has(event.id)) found.set(event.id, event);
        }
      } catch (error) {
        console.error("Failed to fetch notes by ids:", error);
      }
    }),
  );

  return found;
}

// Turn recovered target events into display records, resolving every
// author's profile in one bulk pass. All kinds are returned: honored and
// third-party classification need every recovered event's author, while
// display-side filtering (only user posts surface) happens in the
// component via isPostKind.
export async function buildRecoveredNotes(
  events: Event[],
  relays: string[] = DEFAULT_RELAYS,
): Promise<Map<string, RecoveredNote>> {
  const profiles = await fetchProfilesBulk(
    events.map((e) => e.pubkey),
    relays,
  );
  const notes = new Map<string, RecoveredNote>();
  for (const event of events) {
    notes.set(event.id, {
      id: event.id,
      author: event.pubkey,
      kind: event.kind,
      content: event.content,
      createdAt: event.created_at,
      profile: profiles.get(event.pubkey),
    });
  }
  return notes;
}

/** Parse an a-tag coordinate ("kind:pubkey:dtag") from a kind:5 request. */
export function parseCoordinate(
  coord: string,
): { kind: number; pubkey: string; dtag: string } | null {
  const parts = coord.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  const kind = Number(parts[0]);
  const pubkey = parts[1];
  const dtag = parts[2] ?? "";
  if (!Number.isInteger(kind) || !/^[0-9a-f]{64}$/i.test(pubkey)) return null;
  return { kind, pubkey, dtag };
}

/**
 * Fetch addressable events (the a-tag targets of kind:5 requests) by
 * coordinate. Coordinates sharing kind+pubkey collapse into one filter with
 * a merged #d list, so a user's list cleanups cost one query per kind
 * instead of one per list. Keyed by coordinate string, so callers can look
 * results up without knowing the event id.
 */
export async function fetchAddressableEvents(
  coordinates: string[],
  relays: string[] = DEFAULT_RELAYS,
  maxWaitMs: number = 6000,
): Promise<Map<string, Event>> {
  const found = new Map<string, Event>();
  const groups = new Map<string, string[]>();
  for (const coord of [...new Set(coordinates)]) {
    const parsed = parseCoordinate(coord);
    if (!parsed || !isPostKind(parsed.kind)) continue;
    const key = `${parsed.kind}:${parsed.pubkey}`;
    const list = groups.get(key) ?? [];
    if (!list.includes(parsed.dtag)) list.push(parsed.dtag);
    groups.set(key, list);
  }
  if (groups.size === 0) return found;

  // Cap #d values per query so filters stay relay-friendly.
  const D_CHUNK = 64;
  const queries: {
    filter: { kinds: number[]; authors: string[]; "#d": string[] };
  }[] = [];
  for (const [key, dtags] of groups) {
    for (let i = 0; i < dtags.length; i += D_CHUNK) {
      const [kind, pubkey] = key.split(":");
      queries.push({
        filter: {
          kinds: [Number(kind)],
          authors: [pubkey],
          "#d": dtags.slice(i, i + D_CHUNK),
        },
      });
    }
  }

  await Promise.all(
    queries.map(async ({ filter }) => {
      try {
        const events = await getPool().querySync(
          normalizeRelayList(relays),
          filter,
          { maxWait: maxWaitMs },
        );
        for (const event of events) {
          const d = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
          found.set(`${event.kind}:${event.pubkey}:${d}`, event);
        }
      } catch (error) {
        console.error("Failed to fetch addressable events:", error);
      }
    }),
  );

  return found;
}

/**
 * Same as buildRecoveredNotes, but keyed by a-tag coordinate for
 * addressable targets.
 */
export async function buildRecoveredAddressables(
  events: Event[],
  relays: string[] = DEFAULT_RELAYS,
): Promise<Map<string, RecoveredNote>> {
  const notes = await buildRecoveredNotes(events, relays);
  const keyed = new Map<string, RecoveredNote>();
  for (const event of events) {
    const note = notes.get(event.id);
    if (!note) continue;
    const d = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    keyed.set(`${event.kind}:${event.pubkey}:${d}`, note);
  }
  return keyed;
}

// Get follow list as array of pubkeys
export async function getFollowListPubkeys(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  retries: number = 2,
): Promise<string[]> {
  const followListEvent = await fetchFollowList(pubkey, relays, retries);
  if (!followListEvent) return [];

  // Extract pubkeys from p tags
  return followListEvent.tags
    .filter((tag) => tag[0] === "p" && tag[1])
    .map((tag) => tag[1]);
}

// ============================================================================
// LIST CLEANER - ACCOUNT ACTIVITY FUNCTIONS
// ============================================================================

/**
 * Check profile activity status for a single pubkey
 * Queries multiple event kinds to determine if profile is active or abandoned
 * Uses aggressive retry strategy similar to plebs-vs-zombies
 *
 * @param pubkey - Hex pubkey to check
 * @param relays - Relays to query
 * @param inactivityThresholdDays - Number of days to consider as inactive (default: 180)
 * @returns AccountActivityStatus object with activity details
 */
export async function checkAccountActivity(
  pubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  inactivityThresholdDays: number = 180,
): Promise<import("@/types").AccountActivityStatus> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);

  let events: any[] = [];

  try {
    // STRATEGY 1: Comprehensive search across all event kinds
    // Query for recent events across MANY kinds to determine activity (comprehensive like plebs-vs-zombies)
    // This includes: profiles, notes, channels, DMs, reactions, reposts, zaps, lists, long-form content, etc.
    console.log(
      `🔍 Strategy 1: Comprehensive search for ${pubkey.substring(0, 8)}... across ${expandedRelays.length} relays`,
    );

    events = await pool.querySync(expandedRelays, {
      kinds: [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 40, 41, 42, 43, 44, 1063,
        1311, 1984, 1985, 9734, 9735, 10000, 10001, 10002, 30000, 30001, 30008,
        30009, 30017, 30018, 30023, 30024, 31890, 31922, 31923, 31924, 31925,
        31989, 31990, 34550,
      ],
      authors: [pubkey],
      limit: 500, // Higher limit to catch more events
      // No 'since' filter - we want to find the MOST RECENT activity regardless of when it was
    });

    console.log(
      `   ✓ Strategy 1: Found ${events.length} events for ${pubkey.substring(0, 8)}...`,
    );

    // STRATEGY 2: If we found less than 5 events, try a more focused search for common activity
    // Sometimes comprehensive searches miss things, so try specific kinds separately
    if (events.length < 5) {
      console.log(
        `🔍 Strategy 2: Focused search for ${pubkey.substring(0, 8)}... (found only ${events.length} so far)`,
      );

      // Try kind 1 (notes) separately - most common activity
      const noteEvents = await pool.querySync(expandedRelays, {
        kinds: [1],
        authors: [pubkey],
        limit: 100,
      });
      console.log(`   ✓ Strategy 2a: Found ${noteEvents.length} notes`);

      // Try kind 6 (reposts) separately
      const repostEvents = await pool.querySync(expandedRelays, {
        kinds: [6],
        authors: [pubkey],
        limit: 100,
      });
      console.log(`   ✓ Strategy 2b: Found ${repostEvents.length} reposts`);

      // Try kind 7 (reactions) separately
      const reactionEvents = await pool.querySync(expandedRelays, {
        kinds: [7],
        authors: [pubkey],
        limit: 100,
      });
      console.log(`   ✓ Strategy 2c: Found ${reactionEvents.length} reactions`);

      // Combine all results
      const allEvents = [
        ...events,
        ...noteEvents,
        ...repostEvents,
        ...reactionEvents,
      ];
      // Deduplicate by event id
      const uniqueEvents = Array.from(
        new Map(allEvents.map((e) => [e.id, e])).values(),
      );
      events = uniqueEvents;
      console.log(
        `   ✓ Strategy 2: Combined total ${events.length} unique events`,
      );
    }

    // STRATEGY 3: If still nothing, try JUST profile with no limit
    if (events.length === 0) {
      console.log(
        `🔍 Strategy 3: Last resort profile search for ${pubkey.substring(0, 8)}...`,
      );
      events = await pool.querySync(expandedRelays, {
        kinds: [0], // Just profiles
        authors: [pubkey],
        // No limit - get everything
      });
      console.log(`   ✓ Strategy 3: Found ${events.length} profile events`);
    }

    if (events.length === 0) {
      // No events found after all strategies - likely deleted or never existed
      console.log(
        `❌ No events found for ${pubkey.substring(0, 8)}... after all strategies`,
      );
      return {
        pubkey,
        lastActivityTimestamp: null,
        lastActivityType: null,
        daysInactive: null,
        hasProfile: false,
        isLikelyAbandoned: true,
      };
    }

    // Find the most recent event
    const sortedEvents = events.sort((a, b) => b.created_at - a.created_at);
    const latestEvent = sortedEvents[0];
    const lastActivityTimestamp = latestEvent.created_at;

    console.log(
      `✅ Found activity for ${pubkey.substring(0, 8)}...: ${events.length} events, most recent ${Math.floor((Date.now() / 1000 - lastActivityTimestamp) / 86400)} days ago (kind ${latestEvent.kind})`,
    );

    // Determine event type (comprehensive mapping)
    const kindToType: Record<number, string> = {
      0: "profile",
      1: "note",
      2: "recommend_relay",
      3: "follows",
      4: "encrypted_dm",
      5: "event_deletion",
      6: "repost",
      7: "reaction",
      8: "badge_award",
      9: "group_chat_message",
      10: "group_chat_threaded_reply",
      11: "group_thread",
      12: "group_thread_reply",
      40: "channel_create",
      41: "channel_metadata",
      42: "channel_message",
      43: "channel_hide_message",
      44: "channel_mute_user",
      1063: "file_metadata",
      1311: "live_chat_message",
      1984: "reporting",
      1985: "label",
      9734: "zap_request",
      9735: "zap",
      10000: "mute_list",
      10001: "pin_list",
      10002: "relay_list",
      30000: "categorized_people",
      30001: "categorized_bookmarks",
      30008: "profile_badges",
      30009: "badge_definition",
      30017: "create_or_update_stall",
      30018: "create_or_update_product",
      30023: "long_form_content",
      30024: "draft_long_form_content",
      31890: "feed",
      31922: "date_based_calendar_event",
      31923: "time_based_calendar_event",
      31924: "calendar",
      31925: "calendar_event_rsvp",
      31989: "handler_recommendation",
      31990: "handler_information",
      34550: "community_post_approval",
    };
    const lastActivityType =
      kindToType[latestEvent.kind] || `kind_${latestEvent.kind}`;

    // Check if they have a profile
    const hasProfile = events.some((e) => e.kind === 0);

    // Calculate days inactive
    const nowSeconds = Math.floor(Date.now() / 1000);
    const secondsInactive = nowSeconds - lastActivityTimestamp;
    const daysInactive = Math.floor(secondsInactive / 86400);

    // Determine if likely abandoned
    const isLikelyAbandoned = daysInactive >= inactivityThresholdDays;

    return {
      pubkey,
      lastActivityTimestamp,
      lastActivityType,
      daysInactive,
      hasProfile,
      isLikelyAbandoned,
    };
  } catch (error) {
    console.error(`Failed to check activity for ${pubkey}:`, error);
    // On error, assume account exists but we couldn't verify
    return {
      pubkey,
      lastActivityTimestamp: null,
      lastActivityType: null,
      daysInactive: null,
      hasProfile: false,
      isLikelyAbandoned: false, // Don't mark as abandoned if we had an error
    };
  }
}

/**
 * Batch check profile activity for multiple pubkeys
 * Processes in batches with progress tracking and abort capability
 *
 * @param pubkeys - Array of hex pubkeys to check
 * @param relays - Relays to query
 * @param inactivityThresholdDays - Number of days to consider as inactive (default: 180)
 * @param onProgress - Optional callback for progress updates (current, total)
 * @param abortSignal - Optional AbortSignal to cancel operation
 * @returns Array of AccountActivityStatus objects
 */
export async function batchCheckAccountActivity(
  pubkeys: string[],
  relays: string[] = DEFAULT_RELAYS,
  inactivityThresholdDays: number = 180,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<import("@/types").AccountActivityStatus[]> {
  const results: import("@/types").AccountActivityStatus[] = [];
  const BATCH_SIZE = 5; // Process only 5 accounts at a time to avoid overwhelming relays

  console.log(
    `🚀 Starting batch account activity check for ${pubkeys.length} accounts`,
  );
  console.log(`   Inactivity threshold: ${inactivityThresholdDays} days`);
  console.log(`   Batch size: ${BATCH_SIZE} accounts per batch`);
  console.log(`   Relays: ${relays.length} relays will be queried`);

  for (let i = 0; i < pubkeys.length; i += BATCH_SIZE) {
    // Check if operation was aborted
    if (abortSignal?.aborted) {
      console.log(
        `⏸️  Batch check aborted after processing ${results.length}/${pubkeys.length} accounts`,
      );
      break;
    }

    const batch = pubkeys.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(pubkeys.length / BATCH_SIZE);

    console.log(
      `\n📦 Batch ${batchNum}/${totalBatches}: Processing ${batch.length} accounts...`,
    );

    // Process batch in parallel using Promise.allSettled for error tolerance
    const batchPromises = batch.map((pubkey) =>
      checkAccountActivity(pubkey, relays, inactivityThresholdDays),
    );

    const batchResults = await Promise.allSettled(batchPromises);

    // Extract successful results
    for (const result of batchResults) {
      if (result.status === "fulfilled") {
        results.push(result.value);
      } else {
        console.error("❌ Failed to check account:", result.reason);
      }
    }

    // Report progress
    if (onProgress) {
      onProgress(results.length, pubkeys.length);
    }

    console.log(
      `✅ Batch ${batchNum} complete: ${results.length}/${pubkeys.length} total accounts processed`,
    );

    // Longer delay between batches to avoid overwhelming relays
    if (i + BATCH_SIZE < pubkeys.length && !abortSignal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 2000)); // 2 second delay
    }
  }

  console.log(
    `Batch check complete: Processed ${results.length}/${pubkeys.length} accounts`,
  );

  // Summary statistics
  const abandoned = results.filter((r) => r.isLikelyAbandoned).length;
  const noProfile = results.filter((r) => !r.hasProfile).length;
  console.log(
    `Summary: ${abandoned} likely abandoned, ${noProfile} without profiles`,
  );

  return results;
}

// ============================================================================
// DOMAIN PURGE FUNCTIONS
// ============================================================================

/**
 * Search for all users in follow list with a specific NIP-05 domain
 * @param domain - The domain to search for (e.g., "example.com")
 * @param userPubkey - The user's pubkey
 * @param relays - Relays to query
 * @param onProgress - Progress callback (current, total)
 * @param abortSignal - AbortSignal to cancel the operation
 * @returns Array of users with matching domain
 */
export async function searchFollowsByNip05Domain(
  domain: string,
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<DomainPurgeResult[]> {
  console.log(`🔍 Searching for follows with NIP-05 domain: ${domain}`);

  // Normalize domain (remove @ prefix if present, convert to lowercase)
  const normalizedDomain = domain.replace(/^@/, "").toLowerCase().trim();

  if (!normalizedDomain) {
    throw new Error("Domain cannot be empty");
  }

  // Fetch user's follow list
  const followPubkeys = await getFollowListPubkeys(userPubkey, relays);

  if (followPubkeys.length === 0) {
    console.log("No follows found");
    return [];
  }

  console.log(`Found ${followPubkeys.length} follows to check`);

  const results: DomainPurgeResult[] = [];
  const BATCH_SIZE = 10; // Process profiles in batches

  // Process follows in batches
  for (let i = 0; i < followPubkeys.length; i += BATCH_SIZE) {
    if (abortSignal?.aborted) {
      throw new Error("Search cancelled");
    }

    const batch = followPubkeys.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(followPubkeys.length / BATCH_SIZE);

    console.log(`Processing batch ${batchNum}/${totalBatches}`);

    // Fetch profiles for this batch
    const profilePromises = batch.map(async (pubkey) => {
      try {
        const profile = await fetchProfile(pubkey, relays);
        return { pubkey, profile };
      } catch (err) {
        console.error(`Failed to fetch profile for ${pubkey}:`, err);
        return { pubkey, profile: null };
      }
    });

    const batchResults = await Promise.allSettled(profilePromises);

    // Check each profile for matching NIP-05 domain
    for (const result of batchResults) {
      if (result.status === "fulfilled" && result.value.profile?.nip05) {
        const nip05 = result.value.profile.nip05.toLowerCase();

        // Check if NIP-05 ends with the domain (handles both "user@domain.com" and "domain.com")
        if (
          nip05.endsWith(`@${normalizedDomain}`) ||
          nip05 === normalizedDomain
        ) {
          results.push({
            pubkey: result.value.pubkey,
            profile: result.value.profile,
            nip05: result.value.profile.nip05,
            isFollowing: true, // They're in the follow list, so we know this is true
          });

          console.log(`✅ Found match: ${result.value.profile.nip05}`);
        }
      }
    }

    // Report progress
    if (onProgress) {
      const processed = Math.min(i + BATCH_SIZE, followPubkeys.length);
      onProgress(processed, followPubkeys.length);
    }

    // Small delay between batches
    if (i + BATCH_SIZE < followPubkeys.length && !abortSignal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  console.log(
    `✅ Domain search complete: Found ${results.length} matches for domain "${normalizedDomain}"`,
  );

  return results;
}

/**
 * Mass mute and unfollow users from domain purge results
 * @param pubkeys - Array of pubkeys to mute and unfollow
 * @param userPubkey - The user's pubkey
 * @param relays - Relays to use
 * @param currentMuteList - Current mute list to update
 * @param reason - Optional reason for muting
 * @returns Updated mute list event and follow list event
 */
export async function massMuteAndUnfollowDomain(
  pubkeys: string[],
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  currentMuteList: MuteList,
  reason: string = "Domain purge",
): Promise<{ muteEvent: Event; followEvent: Event }> {
  console.log(`🚫 Mass muting and unfollowing ${pubkeys.length} users`);

  // Don't mute anyone if the unfollow can't go ahead
  await getConfirmedFollows(userPubkey, relays);

  // 1. Add all pubkeys to mute list (if not already muted)
  const updatedMuteList = {
    ...currentMuteList,
    pubkeys: [...currentMuteList.pubkeys],
  };

  for (const pubkey of pubkeys) {
    const alreadyMuted = updatedMuteList.pubkeys.some(
      (m) => m.value === pubkey,
    );
    if (!alreadyMuted) {
      updatedMuteList.pubkeys.push({
        type: "pubkey",
        value: pubkey,
        reason,
        private: false, // Public mutes by default
      });
    }
  }

  // 2. Publish updated mute list
  const muteEvent = await publishMuteList(updatedMuteList, relays);
  console.log("✅ Mute list published");

  // 3. Update follow list to remove all these pubkeys
  const followEvent = await unfollowMultipleUsers(pubkeys, relays);

  console.log("✅ Follow list updated");

  return { muteEvent, followEvent };
}

/** The user's own follow list couldn't be found on any relay we asked. */
export class FollowListUnavailableError extends Error {
  constructor() {
    super(
      "Couldn't load your follow list from your relays. Check your connection and try again.",
    );
    this.name = "FollowListUnavailableError";
  }
}

// Check reciprocal follows - find users you follow who don't follow you back.
// Returns who doesn't follow back and how many people the user follows, so
// "everyone follows you back" and "you follow nobody" can't be confused with a
// follow list that never loaded (that throws FollowListUnavailableError).
export async function checkReciprocalFollows(
  userPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
): Promise<{ nonReciprocal: string[]; followCount: number }> {
  const pool = getPool();

  // Step 1: Get the user's follow list (who they follow). Ask their relays
  // plus Mutable's defaults, with a retry: their own relays alone can all
  // miss it, and an empty answer must not read as "everyone follows back".
  const userFollowList = await fetchFollowList(
    userPubkey,
    getExpandedRelayList(relays),
    1,
  );

  if (!userFollowList) {
    throw new FollowListUnavailableError();
  }

  // Extract all followed pubkeys
  const followedPubkeys = userFollowList.tags
    .filter((tag) => tag[0] === "p" && tag[1])
    .map((tag) => tag[1]);

  const followCount = new Set(followedPubkeys).size;
  if (followedPubkeys.length === 0) {
    return { nonReciprocal: [], followCount: 0 }; // User follows nobody
  }

  const totalToCheck = followedPubkeys.length;

  // Step 2: Query followed users' follow lists in chunks to avoid relay limits
  // Most relays reject queries with too many authors (>100-500)
  const expandedRelays = getExpandedRelayList(relays);
  const CHUNK_SIZE = 100; // Query 100 authors at a time
  const allFollowListEvents: Event[] = [];

  for (let i = 0; i < followedPubkeys.length; i += CHUNK_SIZE) {
    // Check for abort
    if (abortSignal?.aborted) {
      return { nonReciprocal: [], followCount };
    }

    const chunk = followedPubkeys.slice(i, i + CHUNK_SIZE);
    const chunkNum = Math.floor(i / CHUNK_SIZE) + 1;
    const totalChunks = Math.ceil(followedPubkeys.length / CHUNK_SIZE);

    if (onProgress) {
      onProgress(i, totalToCheck);
    }

    try {
      const events = await pool.querySync(expandedRelays, {
        kinds: [FOLLOW_LIST_KIND],
        authors: chunk,
      });

      allFollowListEvents.push(...events);
    } catch (err) {
      console.error(
        `Reciprocals check: Error fetching chunk ${chunkNum}:`,
        err,
      );
    }

    // Small delay between chunks to avoid overwhelming relays
    if (i + CHUNK_SIZE < followedPubkeys.length) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // Check for abort
  if (abortSignal?.aborted) {
    return { nonReciprocal: [], followCount };
  }

  // Step 3: Deduplicate events - keep only the newest event per author
  const followListsByAuthor = new Map<string, Event>();

  for (const event of allFollowListEvents) {
    const existing = followListsByAuthor.get(event.pubkey);

    // Keep the newer event (higher created_at timestamp)
    if (!existing || event.created_at > existing.created_at) {
      followListsByAuthor.set(event.pubkey, event);
    }
  }

  // Log summary of results
  const missingCount = followedPubkeys.length - followListsByAuthor.size;
  if (missingCount > 0) {
    console.log(
      `Reciprocals: Successfully fetched ${followListsByAuthor.size}/${followedPubkeys.length} follow lists (${missingCount} missing - may show as non-reciprocal)`,
    );
  }

  // Step 4: Check each followed user to see if they follow back
  const nonReciprocalFollows: string[] = [];
  const missingFollowLists: string[] = [];
  let checked = 0;

  for (const followedPubkey of followedPubkeys) {
    // Check for abort
    if (abortSignal?.aborted) {
      break;
    }

    const theirFollowList = followListsByAuthor.get(followedPubkey);

    if (!theirFollowList) {
      // Couldn't fetch their follow list - mark as non-reciprocal but track separately
      nonReciprocalFollows.push(followedPubkey);
      missingFollowLists.push(followedPubkey);
    } else {
      // We have their follow list - check if they follow back
      const followsBack = theirFollowList.tags.some(
        (tag) => tag[0] === "p" && tag[1] === userPubkey,
      );

      if (!followsBack) {
        nonReciprocalFollows.push(followedPubkey);
      }
    }

    checked++;

    // Report progress every 10 users
    if (onProgress && checked % 10 === 0) {
      onProgress(checked, totalToCheck);
    }
  }

  // Step 5: Second pass - try to fetch missing follow lists from users' preferred relays (NIP-65)
  if (missingFollowLists.length > 0 && !abortSignal?.aborted) {
    console.log(
      `Reciprocals: ${missingFollowLists.length} follow lists missing. Starting second pass with NIP-65 relay discovery...`,
    );

    if (onProgress) {
      onProgress(0, missingFollowLists.length);
    }

    const SECOND_PASS_CHUNK_SIZE = 20; // Smaller chunks for second pass
    let recoveredCount = 0;

    for (
      let i = 0;
      i < missingFollowLists.length;
      i += SECOND_PASS_CHUNK_SIZE
    ) {
      if (abortSignal?.aborted) break;

      const chunk = missingFollowLists.slice(i, i + SECOND_PASS_CHUNK_SIZE);

      if (onProgress) {
        onProgress(i, missingFollowLists.length);
      }

      // Fetch relay lists for this chunk
      const relayListPromises = chunk.map((pubkey) =>
        fetchRelayListFromNostr(pubkey).catch(() => ({
          writeRelays: [],
          metadata: null,
        })),
      );
      const relayLists = await Promise.all(relayListPromises);

      // For each user, try their preferred relays
      for (let j = 0; j < chunk.length; j++) {
        if (abortSignal?.aborted) break;

        const pubkey = chunk[j];
        const { writeRelays } = relayLists[j];

        if (writeRelays.length === 0) continue;

        try {
          // Query this user's preferred relays for their follow list
          const events = await pool.querySync(writeRelays, {
            kinds: [FOLLOW_LIST_KIND],
            authors: [pubkey],
            limit: 1,
          });

          if (events.length > 0) {
            const followList = events[0];
            const followsBack = followList.tags.some(
              (tag) => tag[0] === "p" && tag[1] === userPubkey,
            );

            // Remove from non-reciprocal list if they actually follow back
            if (followsBack) {
              const index = nonReciprocalFollows.indexOf(pubkey);
              if (index !== -1) {
                nonReciprocalFollows.splice(index, 1);
                recoveredCount++;
              }
            }
          }
        } catch (err) {
          // Relay query failed, keep as non-reciprocal
        }
      }

      // Small delay between chunks
      if (i + SECOND_PASS_CHUNK_SIZE < missingFollowLists.length) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    if (recoveredCount > 0) {
      console.log(
        `Reciprocals: Second pass recovered ${recoveredCount} follow lists, reducing false positives from ${missingFollowLists.length} to ${missingFollowLists.length - recoveredCount}`,
      );
    } else {
      console.log(
        `Reciprocals: Second pass completed, but couldn't recover any follow lists. ${missingFollowLists.length} users still marked as non-reciprocal (possible false positives)`,
      );
    }
  }

  // Final progress report
  if (onProgress && checked > 0) {
    onProgress(checked, totalToCheck);
  }

  return { nonReciprocal: nonReciprocalFollows, followCount };
}

// Check if a specific user follows you back
export async function checkSpecificUserReciprocal(
  userPubkey: string,
  targetPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
): Promise<{ followsBack: boolean; isFollowing: boolean }> {
  const pool = getPool();

  // Check if user follows the target
  const userFollowList = await fetchFollowList(userPubkey, relays);
  const isFollowing =
    userFollowList?.tags.some(
      (tag) => tag[0] === "p" && tag[1] === targetPubkey,
    ) || false;

  // If user doesn't follow target, reciprocity doesn't apply
  if (!isFollowing) {
    return { followsBack: false, isFollowing: false };
  }

  // Check if target follows user back
  const targetFollowList = await fetchFollowList(targetPubkey, relays);
  const followsBack =
    targetFollowList?.tags.some(
      (tag) => tag[0] === "p" && tag[1] === userPubkey,
    ) || false;

  return { followsBack, isFollowing: true };
}

// ============================================================================
// PURGATORY - CLIENT TAG FILTERING
// ============================================================================

/**
 * Find follows who are publishing events with a specific client tag
 * Searches recent events from each followed user for matching client tags
 *
 * @param userPubkey - The user's pubkey to get follow list from
 * @param clientString - The client string to search for (case-insensitive contains match)
 * @param relays - Relays to query
 * @param onProgress - Progress callback (current, total)
 * @param abortSignal - Optional abort signal to cancel the operation
 * @returns Array of ClientFilterResult for users with matching client tags
 */
export async function findFollowsUsingClient(
  userPubkey: string,
  clientString: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
  onResult?: (result: import("@/types").ClientFilterResult) => void,
): Promise<import("@/types").ClientFilterResult[]> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);
  const results: import("@/types").ClientFilterResult[] = [];

  // Get follow list
  const followPubkeys = await getFollowListPubkeys(userPubkey, relays);
  if (followPubkeys.length === 0) {
    return [];
  }

  const total = followPubkeys.length;
  const normalizedClientString = clientString.toLowerCase();
  const BATCH_SIZE = 5;

  // Cache for user relay lists (NIP-65)
  const userRelayCache = new Map<string, string[]>();

  // Process in batches
  for (let i = 0; i < followPubkeys.length; i += BATCH_SIZE) {
    if (abortSignal?.aborted) {
      break;
    }

    const batch = followPubkeys.slice(i, i + BATCH_SIZE);

    const batchPromises = batch.map(async (pubkey) => {
      try {
        // Try to get user's preferred relays via NIP-65
        let userRelays = userRelayCache.get(pubkey);
        if (!userRelays) {
          try {
            const relayResult = await Promise.race([
              fetchRelayListFromNostr(pubkey),
              new Promise<{ writeRelays: string[] }>((resolve) =>
                setTimeout(() => resolve({ writeRelays: [] }), 3000),
              ),
            ]);
            userRelays =
              relayResult.writeRelays.length > 0
                ? relayResult.writeRelays.slice(0, 5) // Limit to 5 relays per user
                : [];
            userRelayCache.set(pubkey, userRelays);
          } catch {
            userRelays = [];
          }
        }

        // Combine user's relays with default expanded relays (user's first for priority)
        const queryRelays = [
          ...new Set([...userRelays, ...expandedRelays.slice(0, 8)]),
        ].slice(0, 10);

        // Query recent events from this user
        const events = await Promise.race([
          pool.querySync(queryRelays, {
            kinds: [0, 1, 6, 7, 30023], // Profile, notes, reposts, reactions, long-form
            authors: [pubkey],
            limit: 50, // Check last 50 events
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Query timeout")), 8000),
          ),
        ]);

        // Find events with matching client tag
        const matchingEvents = events.filter((event) => {
          const clientTag = event.tags.find((tag) => tag[0] === "client");
          if (!clientTag || !clientTag[1]) return false;
          return clientTag[1].toLowerCase().includes(normalizedClientString);
        });

        if (matchingEvents.length > 0) {
          // Get the actual client tag value from the first match
          const clientTag = matchingEvents[0].tags.find(
            (tag) => tag[0] === "client",
          );
          const clientValue = clientTag ? clientTag[1] : clientString;

          // Find most recent event
          const mostRecent = matchingEvents.reduce((latest, event) =>
            event.created_at > latest.created_at ? event : latest,
          );

          // Fetch profile for this user
          const profile = await fetchProfile(pubkey, relays);

          return {
            pubkey,
            profile: profile || undefined,
            clientTag: clientValue,
            eventCount: matchingEvents.length,
            lastSeen: mostRecent.created_at,
          };
        }
        return null;
      } catch (error) {
        console.error(
          `Failed to check client for ${pubkey.substring(0, 8)}:`,
          error,
        );
        return null;
      }
    });

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === "fulfilled" && result.value) {
        results.push(result.value);
        // Immediately notify of new result for real-time UI updates
        onResult?.(result.value);
      }
    }

    // Update progress
    const processed = Math.min(i + BATCH_SIZE, total);
    onProgress?.(processed, total);

    // Small delay between batches to avoid overwhelming relays
    if (i + BATCH_SIZE < followPubkeys.length) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Sort by most recently seen
  results.sort((a, b) => b.lastSeen - a.lastSeen);

  return results;
}

// Find follows who have posted hellthreads (top-level notes with excessive p tags)
export async function findFollowsPostingHellthreads(
  userPubkey: string,
  threshold: number,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (current: number, total: number) => void,
  abortSignal?: AbortSignal,
  onResult?: (result: import("@/types").HellthreadResult) => void,
): Promise<import("@/types").HellthreadResult[]> {
  const pool = getPool();
  const expandedRelays = getExpandedRelayList(relays);
  const results: import("@/types").HellthreadResult[] = [];

  // Get follow list
  const followPubkeys = await getFollowListPubkeys(userPubkey, relays);
  if (followPubkeys.length === 0) {
    return [];
  }

  const total = followPubkeys.length;
  const BATCH_SIZE = 5;

  // Cache for user relay lists (NIP-65)
  const userRelayCache = new Map<string, string[]>();

  // Process in batches
  for (let i = 0; i < followPubkeys.length; i += BATCH_SIZE) {
    if (abortSignal?.aborted) {
      break;
    }

    const batch = followPubkeys.slice(i, i + BATCH_SIZE);

    const batchPromises = batch.map(async (pubkey) => {
      try {
        // Try to get user's preferred relays via NIP-65
        let userRelays = userRelayCache.get(pubkey);
        if (!userRelays) {
          try {
            const relayResult = await Promise.race([
              fetchRelayListFromNostr(pubkey),
              new Promise<{ writeRelays: string[] }>((resolve) =>
                setTimeout(() => resolve({ writeRelays: [] }), 3000),
              ),
            ]);
            userRelays =
              relayResult.writeRelays.length > 0
                ? relayResult.writeRelays.slice(0, 5)
                : [];
            userRelayCache.set(pubkey, userRelays);
          } catch {
            userRelays = [];
          }
        }

        // Combine user's relays with default expanded relays
        const queryRelays = [
          ...new Set([...userRelays, ...expandedRelays.slice(0, 8)]),
        ].slice(0, 10);

        // Query kind:1 notes only - we need to check for hellthreads
        const events = await Promise.race([
          pool.querySync(queryRelays, {
            kinds: [1], // Text notes only
            authors: [pubkey],
            limit: 100, // Check more events for hellthread detection
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Query timeout")), 10000),
          ),
        ]);

        // Find hellthreads: top-level posts (no 'e' tag) with p-tag count >= threshold
        const hellthreadEvents = events.filter((event) => {
          // Check if it's a top-level post (no 'e' tag = not a reply)
          const hasReplyTag = event.tags.some((tag) => tag[0] === "e");
          if (hasReplyTag) return false;

          // Count unique p tags
          const pTags = event.tags.filter((tag) => tag[0] === "p");
          const uniquePubkeys = new Set(pTags.map((tag) => tag[1]));

          return uniquePubkeys.size >= threshold;
        });

        if (hellthreadEvents.length > 0) {
          // Find the worst offender (most p tags)
          let worstEvent = hellthreadEvents[0];
          let maxTagCount = 0;

          for (const event of hellthreadEvents) {
            const pTags = event.tags.filter((tag) => tag[0] === "p");
            const uniqueCount = new Set(pTags.map((tag) => tag[1])).size;
            if (uniqueCount > maxTagCount) {
              maxTagCount = uniqueCount;
              worstEvent = event;
            }
          }

          // Find most recent hellthread
          const mostRecent = hellthreadEvents.reduce((latest, event) =>
            event.created_at > latest.created_at ? event : latest,
          );

          // Fetch profile for this user
          const profile = await fetchProfile(pubkey, relays);

          return {
            pubkey,
            profile: profile || undefined,
            hellthreadCount: hellthreadEvents.length,
            maxTagCount,
            worstEventId: worstEvent.id,
            lastSeen: mostRecent.created_at,
          };
        }
        return null;
      } catch (error) {
        console.error(
          `Failed to check hellthreads for ${pubkey.substring(0, 8)}:`,
          error,
        );
        return null;
      }
    });

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === "fulfilled" && result.value) {
        results.push(result.value);
        // Immediately notify of new result for real-time UI updates
        onResult?.(result.value);
      }
    }

    // Update progress
    const processed = Math.min(i + BATCH_SIZE, total);
    onProgress?.(processed, total);

    // Small delay between batches to avoid overwhelming relays
    if (i + BATCH_SIZE < followPubkeys.length) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Sort by worst offender (most tags) descending
  results.sort((a, b) => b.maxTagCount - a.maxTagCount);

  return results;
}

// ============================================================================
// SNOOPABLE - DM METADATA ANALYSIS (NIP-04)
// ============================================================================

// DM event kind (NIP-04 encrypted direct messages)
const DM_KIND = 4;

/**
 * Assign a fun title based on DM exchange patterns
 */
function assignDMTitle(data: {
  sentCount: number;
  receivedCount: number;
  firstExchange: number;
  lastExchange: number;
}): string {
  const total = data.sentCount + data.receivedCount;
  const ratio =
    data.receivedCount > 0
      ? data.sentCount / data.receivedCount
      : data.sentCount > 0
        ? Infinity
        : 1;

  // Check recency first
  const daysSinceLastDM = (Date.now() / 1000 - data.lastExchange) / 86400;

  // Ghost detection - no activity in 180+ days with significant history
  if (daysSinceLastDM > 180 && total >= 5) return "Ghost";

  // Hot connection - recent activity
  if (daysSinceLastDM < 7 && total >= 3) return "Hot";

  // Volume-based titles
  if (total >= 100) return "BFF";
  if (total >= 50) return "Inner Circle";
  if (total >= 20) return "Frequent Flyer";

  // Ratio-based titles - one-sided conversations
  if (ratio > 5 && data.sentCount >= 10) return "Left on Read";
  if (ratio < 0.2 && data.receivedCount >= 10) return "Popular";

  // Small exchanges
  if (total === 1) return "One-Timer";
  if (total <= 3) return "Acquaintance";

  return "Regular";
}

/**
 * Generate heatmap data from DM events
 */
function generateDMHeatmapData(
  sentEvents: Event[],
  receivedEvents: Event[],
): import("@/types").DMActivityDay[] {
  const dayMap = new Map<
    string,
    {
      sent: number;
      received: number;
      messages: import("@/types").DMMessageMeta[];
    }
  >();

  // Capture the envelope metadata that is public even though the body is
  // encrypted — this is what powers the heatmap day drill-down.
  const toMeta = (event: Event, direction: "sent" | "received") =>
    dmEventToMeta(event, direction);

  const record = (event: Event, direction: "sent" | "received") => {
    const date = new Date(event.created_at * 1000).toISOString().split("T")[0];
    const existing = dayMap.get(date) || {
      sent: 0,
      received: 0,
      messages: [],
    };
    if (direction === "sent") existing.sent++;
    else existing.received++;
    existing.messages.push(toMeta(event, direction));
    dayMap.set(date, existing);
  };

  for (const event of sentEvents) record(event, "sent");
  for (const event of receivedEvents) record(event, "received");

  // Convert to array and sort by date
  return Array.from(dayMap.entries())
    .map(([date, data]) => ({
      date,
      count: data.sent + data.received,
      sentCount: data.sent,
      receivedCount: data.received,
      // Chronological within the day so the drill-down reads as a timeline.
      messages: data.messages.sort((a, b) => a.createdAt - b.createdAt),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Fetch DM metadata for a pubkey (envelope data only - no decryption)
 * Queries kind:4 events by author (sent) and #p tag (received)
 *
 * @param targetPubkey - The pubkey to analyze
 * @param relays - Relays to query
 * @param onProgress - Progress callback with phase and count
 * @param abortSignal - Optional abort signal
 * @param limit - Max events to fetch per direction (default 500)
 * @returns Object with sent and received DM events
 */
export async function fetchDMMetadata(
  targetPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (phase: string, count: number) => void,
  abortSignal?: AbortSignal,
  limit: number = 500,
  options?: {
    relayBatchSize?: number;
    maxRelays?: number;
    batchDelayMs?: number;
  },
): Promise<{ sent: Event[]; received: Event[] }> {
  const pool = getPool();

  onProgress?.("Discovering target's relays...", 0);

  // Fetch target user's NIP-65 relay list for better coverage
  let targetRelays: string[] = [];
  try {
    const { writeRelays, metadata } =
      await fetchRelayListFromNostr(targetPubkey);
    if (writeRelays.length > 0) {
      targetRelays = writeRelays;
      console.log(
        `📡 Found ${writeRelays.length} relays for target user (NIP-65)`,
      );
    }
    // Also include read relays - DMs could be on either
    if (metadata?.read) {
      targetRelays = [...new Set([...targetRelays, ...metadata.read])];
    }
    if (metadata?.both) {
      targetRelays = [...new Set([...targetRelays, ...metadata.both])];
    }
  } catch (err) {
    console.log("Could not fetch target's relay list, using defaults");
  }

  if (abortSignal?.aborted) throw new Error("Aborted");

  // Combine: target's relays + provided relays + defaults for maximum coverage
  const allRelays = [
    ...new Set([...targetRelays, ...relays, ...DEFAULT_RELAYS]),
  ];

  // Filter out known-bad relays and expand the list
  const filteredRelays = allRelays.filter(
    (r) => !r.includes("garden.zap.cooking"),
  );
  const expandedRelays = getExpandedRelayList(
    filteredRelays,
    options?.maxRelays ?? 8,
  );

  console.log(
    `📡 Snoopable: Querying ${expandedRelays.length} relays (${targetRelays.length} from target's NIP-65)`,
  );

  onProgress?.("Intercepting transmissions...", 0);

  // Helper to deduplicate events by ID
  const dedupeEvents = (events: Event[]): Event[] => {
    const seen = new Set<string>();
    return events.filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    });
  };

  const relayBatchSize =
    options?.relayBatchSize && options.relayBatchSize > 0
      ? options.relayBatchSize
      : expandedRelays.length;
  const relayBatchDelay = options?.batchDelayMs ?? 150;
  const relayBatches: string[][] = [];

  for (let i = 0; i < expandedRelays.length; i += relayBatchSize) {
    relayBatches.push(expandedRelays.slice(i, i + relayBatchSize));
  }

  const queryRelays = async (filter: Filter): Promise<Event[]> => {
    const results: Event[] = [];
    for (let i = 0; i < relayBatches.length; i++) {
      if (abortSignal?.aborted) throw new Error("Aborted");
      const batch = relayBatches[i];
      const batchResults = await pool.querySync(batch, filter);
      results.push(...batchResults);
      if (i < relayBatches.length - 1 && relayBatchDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, relayBatchDelay));
      }
    }
    return results;
  };

  // Query with a small delay between to avoid overwhelming relays
  // Run query twice and merge results for more consistent data
  const sentDMs1 = await queryRelays({
    kinds: [DM_KIND],
    authors: [targetPubkey],
    limit,
  });

  if (abortSignal?.aborted) throw new Error("Aborted");

  // Small delay before second query
  await new Promise((resolve) => setTimeout(resolve, 500));

  const sentDMs2 = await queryRelays({
    kinds: [DM_KIND],
    authors: [targetPubkey],
    limit,
  });

  const sentDMs = dedupeEvents([...sentDMs1, ...sentDMs2]);

  if (abortSignal?.aborted) throw new Error("Aborted");

  onProgress?.("Surveilling the targets...", sentDMs.length);

  // Query DMs received BY the target (they are in #p tag)
  const receivedDMs1 = await queryRelays({
    kinds: [DM_KIND],
    "#p": [targetPubkey],
    limit,
  });

  if (abortSignal?.aborted) throw new Error("Aborted");

  await new Promise((resolve) => setTimeout(resolve, 500));

  const receivedDMs2 = await queryRelays({
    kinds: [DM_KIND],
    "#p": [targetPubkey],
    limit,
  });

  const receivedDMs = dedupeEvents([...receivedDMs1, ...receivedDMs2]);

  if (abortSignal?.aborted) throw new Error("Aborted");

  // Update progress with total
  onProgress?.(
    "Dusting for fingerprints...",
    sentDMs.length + receivedDMs.length,
  );

  return { sent: sentDMs, received: receivedDMs };
}

/**
 * Deep-fetch one conversation: all kind:4 events between the target and a
 * single counterparty, both directions. The global scan caps at the newest
 * `limit` events per direction, which can drop older conversations entirely —
 * this targeted query narrows the filter to one counterparty so relays
 * return the full history.
 */
export async function fetchConversationEvents(
  targetPubkey: string,
  counterpartyPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  limit: number = 250,
  abortSignal?: AbortSignal,
): Promise<{ sent: Event[]; received: Event[] }> {
  const pool = getPool();

  let targetRelays: string[] = [];
  try {
    const { writeRelays, metadata } = await fetchRelayListFromNostr(
      targetPubkey,
    );
    targetRelays = [
      ...new Set([
        ...writeRelays,
        ...(metadata?.read ?? []),
        ...(metadata?.both ?? []),
      ]),
    ];
  } catch {
    // Fall back to the caller's relays plus defaults.
  }

  const allRelays = [
    ...new Set([...targetRelays, ...relays, ...DEFAULT_RELAYS]),
  ].filter((r) => !r.includes("garden.zap.cooking"));
  const expandedRelays = getExpandedRelayList(allRelays, 8);

  const seen = new Set<string>();
  const sent: Event[] = [];
  const received: Event[] = [];

  const runFilter = async (filter: Filter, direction: "sent" | "received") => {
    const events = await pool.querySync(expandedRelays, {
      ...filter,
      limit,
    });
    for (const event of events) {
      if (seen.has(event.id) || abortSignal?.aborted) continue;
      seen.add(event.id);
      if (direction === "sent") sent.push(event);
      else received.push(event);
    }
  };

  await runFilter(
    { kinds: [DM_KIND], authors: [targetPubkey], "#p": [counterpartyPubkey] },
    "sent",
  );
  if (abortSignal?.aborted) throw new Error("Aborted");
  await runFilter(
    {
      kinds: [DM_KIND],
      authors: [counterpartyPubkey],
      "#p": [targetPubkey],
    },
    "received",
  );

  return { sent, received };
}

/**
 * Calculate a recency-weighted score for contact ranking
 * Uses exponential decay so recent messages count more than old ones
 * @param timestamps - Array of unix timestamps for all exchanges
 * @param decayFactor - Decay rate per day (default 0.99 = 1% decay per day)
 * @returns Weighted score where recent messages contribute more
 */
function calculateRecencyScore(
  timestamps: number[],
  decayFactor = 0.99,
): number {
  const now = Math.floor(Date.now() / 1000);
  const secondsPerDay = 86400;

  return timestamps.reduce((score, ts) => {
    const daysAgo = Math.max(0, (now - ts) / secondsPerDay);
    return score + Math.pow(decayFactor, daysAgo);
  }, 0);
}

/**
 * Analyze DM metadata and generate statistics
 * This only reads PUBLIC envelope data - no decryption of message content
 *
 * @param targetPubkey - The pubkey to analyze
 * @param relays - Relays to query
 * @param onProgress - Progress callback (phase, current, total)
 * @param abortSignal - Optional abort signal
 * @returns DMAnalysis object with contacts, stats, and heatmap data
 */
export async function analyzeDMMetadata(
  targetPubkey: string,
  relays: string[] = DEFAULT_RELAYS,
  onProgress?: (phase: string, current: number, total?: number) => void,
  abortSignal?: AbortSignal,
  options?: {
    relayBatchSize?: number;
    maxRelays?: number;
    batchDelayMs?: number;
    retryOnZero?: boolean;
    retryBatchSize?: number;
    retryMaxRelays?: number;
  },
): Promise<import("@/types").DMAnalysis> {
  // 1. Fetch raw DM events
  let { sent, received } = await fetchDMMetadata(
    targetPubkey,
    relays,
    (phase, count) => onProgress?.(phase, count),
    abortSignal,
    500,
    {
      relayBatchSize: options?.relayBatchSize,
      maxRelays: options?.maxRelays,
      batchDelayMs: options?.batchDelayMs,
    },
  );

  if (
    options?.retryOnZero &&
    sent.length + received.length === 0 &&
    !abortSignal?.aborted
  ) {
    onProgress?.("Retrying in mobile-safe mode...", 0);
    const retry = await fetchDMMetadata(
      targetPubkey,
      relays,
      (phase, count) => onProgress?.(phase, count),
      abortSignal,
      500,
      {
        relayBatchSize: options?.retryBatchSize ?? 1,
        maxRelays: options?.retryMaxRelays ?? options?.maxRelays ?? 6,
        batchDelayMs: options?.batchDelayMs ?? 200,
      },
    );
    sent = retry.sent;
    received = retry.received;
  }

  if (abortSignal?.aborted) throw new Error("Aborted");

  onProgress?.("Casing the joint...", sent.length + received.length);

  // 2. Aggregate by counterparty
  const contactMap = new Map<
    string,
    {
      sentCount: number;
      receivedCount: number;
      timestamps: number[];
    }
  >();

  // Process sent DMs - extract recipient from p-tag
  for (const event of sent) {
    const recipientTag = event.tags.find((t) => t[0] === "p");
    if (!recipientTag?.[1]) continue;
    const recipientPubkey = recipientTag[1];

    const existing = contactMap.get(recipientPubkey) || {
      sentCount: 0,
      receivedCount: 0,
      timestamps: [],
    };
    existing.sentCount++;
    existing.timestamps.push(event.created_at);
    contactMap.set(recipientPubkey, existing);
  }

  // Process received DMs - sender is event.pubkey
  for (const event of received) {
    const senderPubkey = event.pubkey;

    const existing = contactMap.get(senderPubkey) || {
      sentCount: 0,
      receivedCount: 0,
      timestamps: [],
    };
    existing.receivedCount++;
    existing.timestamps.push(event.created_at);
    contactMap.set(senderPubkey, existing);
  }

  if (abortSignal?.aborted) throw new Error("Aborted");

  onProgress?.("Dusting for fingerprints...", contactMap.size);

  // 3. Build contacts array with titles
  const contacts: import("@/types").DMContact[] = [];
  for (const [pubkey, data] of contactMap) {
    const timestamps = data.timestamps.sort((a, b) => a - b);
    const firstExchange = timestamps[0];
    const lastExchange = timestamps[timestamps.length - 1];

    contacts.push({
      pubkey,
      sentCount: data.sentCount,
      receivedCount: data.receivedCount,
      totalCount: data.sentCount + data.receivedCount,
      firstExchange,
      lastExchange,
      recencyScore: calculateRecencyScore(data.timestamps),
      title: assignDMTitle({
        sentCount: data.sentCount,
        receivedCount: data.receivedCount,
        firstExchange,
        lastExchange,
      }),
    });
  }

  // Everyone counts as a contact, including people who only wrote and never
  // got a reply — those relationships ("Left on Read", "Ghost") are exactly
  // what the titles exist to label. Sorted by recency-weighted score so
  // recent activity ranks higher.
  contacts.sort((a, b) => (b.recencyScore || 0) - (a.recencyScore || 0));

  if (abortSignal?.aborted) throw new Error("Aborted");

  // 4. Generate heatmap data
  const heatmapData = generateDMHeatmapData(sent, received);

  // 5. Profiles in two stages: bulk archive lookup covers every contact
  // cheaply, then the top 50 are re-fetched fresh from relays — the archive
  // can lag by months, and stale picture URLs 404 and blank out the circle
  // with fallback bots. Fresh wins where they overlap; archive covers the
  // long tail.
  onProgress?.("Ranking the suspects...", 0, contacts.length);

  const profilesByPubkey = await fetchProfilesBulk(
    contacts.map((contact) => contact.pubkey),
    relays,
    (current, total) => onProgress?.("Ranking the suspects...", current, total),
  );

  for (const contact of contacts) {
    contact.profile = profilesByPubkey.get(contact.pubkey) || contact.profile;
  }

  const FRESH_PROFILE_COUNT = 50;
  const FRESH_PROFILE_BATCH = 5;
  const topContacts = contacts.slice(0, FRESH_PROFILE_COUNT);

  for (let i = 0; i < topContacts.length; i += FRESH_PROFILE_BATCH) {
    if (abortSignal?.aborted) throw new Error("Aborted");

    const batch = topContacts.slice(i, i + FRESH_PROFILE_BATCH);
    const freshProfiles = await Promise.all(
      batch.map((contact) =>
        fetchProfile(contact.pubkey, relays).catch(() => null),
      ),
    );

    for (let j = 0; j < batch.length; j++) {
      if (freshProfiles[j]) {
        batch[j].profile = freshProfiles[j] || undefined;
      }
    }

    onProgress?.(
      "Ranking the suspects...",
      Math.min(i + FRESH_PROFILE_BATCH, topContacts.length),
      FRESH_PROFILE_COUNT,
    );
  }

  // 6. Fetch target's profile
  const targetProfile = await fetchProfile(targetPubkey, relays).catch(
    () => null,
  );

  // Calculate overall stats
  const allTimestamps = [...sent, ...received].map((e) => e.created_at);
  const oldestDM =
    allTimestamps.length > 0 ? Math.min(...allTimestamps) : undefined;
  const newestDM =
    allTimestamps.length > 0 ? Math.max(...allTimestamps) : undefined;

  onProgress?.(
    "Snooping intensifies...",
    contacts.length,
    contacts.length,
  );

  return {
    targetPubkey,
    targetProfile: targetProfile || undefined,
    contacts: contacts,
    totalSent: sent.length,
    totalReceived: received.length,
    heatmapData,
    scanTimestamp: Date.now(),
    oldestDM,
    newestDM,
  };
}
