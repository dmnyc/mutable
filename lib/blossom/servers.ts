import type { Event, Filter } from "nostr-tools";
import { BLOSSOM_SERVERS_ANON, BLOSSOM_SERVERS_AUTHED } from "@/lib/imageUpload";
import { normalizeBlossomServer } from "./client";

// Which Blossom servers to ask about a user: their kind 10063 list (BUD-03),
// any custom servers they configure in Bloom Reaper, the built-in defaults
// (Mutable's upload servers plus widely used public servers like Primal),
// and the hosts their posts link.

export const BLOSSOM_SERVER_LIST_KIND = 10063;
export const CUSTOM_SERVERS_STORAGE_PREFIX = "bloom-reaper-custom-servers-";

export type RelayQuery = (filter: Filter) => Promise<Event[]>;

function uniqueServers(servers: Array<string | null>): string[] {
  const result: string[] = [];
  for (const server of servers) {
    if (server && !result.includes(server)) result.push(server);
  }
  return result;
}

// Widely used public Blossom servers that users often upload to from other
// clients without publishing them in a kind 10063 server list.
export const KNOWN_BLOSSOM_SERVERS: string[] = uniqueServers(
  ["https://blossom.primal.net"].map(normalizeBlossomServer),
);

// Mutable uploaded here before it read server lists, plus widely used public
// servers like Primal, so these are searched even when the user's list
// doesn't name them.
export const MUTABLE_BLOSSOM_SERVERS: string[] = uniqueServers(
  [
    ...BLOSSOM_SERVERS_AUTHED,
    ...BLOSSOM_SERVERS_ANON,
    ...KNOWN_BLOSSOM_SERVERS,
  ].map(normalizeBlossomServer),
);

// Same-second versions: the lowest id wins, as relays apply it (NIP-01).
export function newestReplaceable(
  events: Event[],
  kind: number,
  pubkey: string,
): Event | undefined {
  return events
    .filter((event) => event.kind === kind && event.pubkey === pubkey)
    .sort(
      (a, b) =>
        b.created_at - a.created_at || (a.id < b.id ? -1 : 1),
    )[0];
}

// Server order is meaningful: the first is where clients must upload.
export function parseBlossomServerList(event: Event | undefined): string[] {
  if (!event) return [];
  return uniqueServers(
    event.tags
      .filter((tag) => tag[0] === "server" && typeof tag[1] === "string")
      .map((tag) => normalizeBlossomServer(tag[1])),
  );
}

export interface BlossomServerList {
  event?: Event;
  servers: string[];
}

export async function fetchBlossomServerList(
  pubkey: string,
  query: RelayQuery,
): Promise<BlossomServerList> {
  const events = await query({
    kinds: [BLOSSOM_SERVER_LIST_KIND],
    authors: [pubkey],
  });
  const event = newestReplaceable(events, BLOSSOM_SERVER_LIST_KIND, pubkey);
  return { event, servers: parseBlossomServerList(event) };
}

export type BlossomServerOrigin = "list" | "custom" | "mutable" | "referenced";

export interface BlossomServerEntry {
  server: string;
  origins: BlossomServerOrigin[];
}

export function mergeBlossomServers(
  listServers: string[],
  referencedServers: string[],
  defaults: string[] = MUTABLE_BLOSSOM_SERVERS,
  customServers: string[] = [],
): BlossomServerEntry[] {
  const entries = new Map<string, BlossomServerEntry>();
  const add = (server: string, origin: BlossomServerOrigin) => {
    const normalized = normalizeBlossomServer(server);
    if (!normalized) return;
    const existing = entries.get(normalized);
    if (existing) {
      if (!existing.origins.includes(origin)) existing.origins.push(origin);
      return;
    }
    entries.set(normalized, { server: normalized, origins: [origin] });
  };
  for (const server of listServers) add(server, "list");
  for (const server of customServers) add(server, "custom");
  for (const server of defaults) add(server, "mutable");
  for (const server of referencedServers) add(server, "referenced");
  return Array.from(entries.values());
}

export function customServersStorageKey(pubkey: string): string {
  return `${CUSTOM_SERVERS_STORAGE_PREFIX}${pubkey}`;
}

export function loadCustomBlossomServers(
  pubkey: string,
  storage?: Pick<Storage, "getItem">,
): string[] {
  const store =
    storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return [];
  try {
    const raw = store.getItem(customServersStorageKey(pubkey));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return uniqueServers(
      parsed.map((entry) =>
        typeof entry === "string" ? normalizeBlossomServer(entry) : null,
      ),
    );
  } catch {
    return [];
  }
}

export function saveCustomBlossomServers(
  pubkey: string,
  servers: string[],
  storage?: Pick<Storage, "setItem">,
  onError?: () => void,
): string[] {
  const cleaned = uniqueServers(servers.map(normalizeBlossomServer));
  const store =
    storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (store) {
    try {
      store.setItem(customServersStorageKey(pubkey), JSON.stringify(cleaned));
    } catch {
      // Storage unavailable: keep the change for this session.
      onError?.();
    }
  } else {
    onError?.();
  }
  return cleaned;
}

export interface AddCustomServerResult {
  servers: string[];
  added?: string;
  error?: string;
}

function isPlausibleServerHost(normalizedUrl: string): boolean {
  try {
    const { hostname } = new URL(normalizedUrl);
    return (
      hostname.includes(".") ||
      hostname === "localhost" ||
      hostname.startsWith("[")
    );
  } catch {
    return false;
  }
}

export function addCustomBlossomServer(
  existing: string[],
  rawInput: string,
  defaults: string[] = MUTABLE_BLOSSOM_SERVERS,
): AddCustomServerResult {
  const normalized = normalizeBlossomServer(rawInput);
  if (!normalized || !isPlausibleServerHost(normalized)) {
    return {
      servers: existing,
      error: "Enter a valid http(s) Blossom server URL, e.g. blossom.example.com.",
    };
  }
  const cleanedExisting = uniqueServers(existing.map(normalizeBlossomServer));
  if (cleanedExisting.includes(normalized)) {
    return {
      servers: cleanedExisting,
      error: "That server is already in your custom list.",
    };
  }
  const cleanedDefaults = uniqueServers(defaults.map(normalizeBlossomServer));
  if (cleanedDefaults.includes(normalized)) {
    return {
      servers: cleanedExisting,
      error: "Already checked by default.",
    };
  }
  return {
    servers: [...cleanedExisting, normalized],
    added: normalized,
  };
}

export function removeCustomBlossomServer(
  existing: string[],
  target: string,
): string[] {
  const normalized = normalizeBlossomServer(target) ?? target;
  return existing.filter(
    (entry) => (normalizeBlossomServer(entry) ?? entry) !== normalized,
  );
}
