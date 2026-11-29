import { nip19 } from "nostr-tools";
import { hexToNote } from "@/lib/nostr";

// Jumble is Mutable's viewer for profiles and notes. It has no page for
// other event kinds (reports, deletions), so those still go to njump.
const JUMBLE = "https://jumble.social";
const HEX64 = /^[0-9a-f]{64}$/i;

/** A hex event id from hex, note1, or nevent1, or null. */
function eventHex(ref: string): string | null {
  const trimmed = ref.trim();
  if (HEX64.test(trimmed)) return trimmed.toLowerCase();
  try {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === "note") return decoded.data;
    if (decoded.type === "nevent") return decoded.data.id;
  } catch {
    // not bech32
  }
  return null;
}

/** Generate a link to view a note on Jumble. */
export function getEventLink(eventId: string): string {
  const id = eventHex(eventId);
  return id ? `${JUMBLE}/notes/${nip19.noteEncode(id)}` : "#";
}

/**
 * A link to a note this app just published, on Jumble. A brand-new note may
 * not be indexed anywhere yet, so the link is an nevent carrying the relays
 * it went to (and its author) for the client to fetch it from.
 */
export function getPostedNoteLink(
  eventId: string,
  hints: { relays?: string[]; author?: string; kind?: number } = {},
): string {
  const nevent = getPostedNevent(eventId, hints);
  return nevent ? `https://jumble.social/notes/${nevent}` : "#";
}

/** The nevent behind getPostedNoteLink: the id plus relay and author hints. */
export function getPostedNevent(
  eventId: string,
  hints: { relays?: string[]; author?: string; kind?: number } = {},
): string {
  try {
    return nip19.neventEncode({
      id: eventId,
      relays: hints.relays?.slice(0, 3),
      author: hints.author,
      kind: hints.kind,
    });
  } catch {
    return "";
  }
}

/**
 * The nevent for a muted note. A mute's `p` entry names the note's author,
 * and a relay hint may sit after the note id in the tag, so the nevent
 * carries both and a client can find the note even when it lives on a
 * stream's relays instead of general ones.
 */
export function getMutedNevent(
  eventId: string,
  hints: { author?: string; relay?: string } = {},
): string {
  return getPostedNevent(eventId, {
    author: hints.author,
    relays: hints.relay ? [hints.relay] : undefined,
  });
}

/** Link to a muted note on Jumble, with its author and relay hints. */
export function getMutedEventLink(
  eventId: string,
  hints: { author?: string; relay?: string } = {},
): string {
  const nevent = getMutedNevent(eventId, hints);
  return nevent ? `${JUMBLE}/notes/${nevent}` : "#";
}

/**
 * Generate a link to view a NIP-56 report event on njump. Jumble has no
 * view for kind:1984 events, so report links need a viewer that renders
 * arbitrary event kinds.
 */
export function getReportEventLink(eventId: string): string {
  try {
    const note = hexToNote(eventId);
    return `https://njump.me/${note}`;
  } catch {
    return "#";
  }
}

/**
 * Generate a link to view a NIP-09 deletion request — or a note it targets —
 * on njump, which renders arbitrary event kinds.
 */
export function getDeletionEventLink(eventId: string): string {
  try {
    const note = hexToNote(eventId);
    return `https://njump.me/${note}`;
  } catch {
    return "#";
  }
}

/** Link to an addressable event (a-tag coordinate) on njump via naddr. */
export function getAddressLink(coord: string): string {
  try {
    const [kind, pubkey, identifier = ""] = coord.split(":");
    const naddr = nip19.naddrEncode({
      kind: Number(kind),
      pubkey,
      identifier,
    });
    return `https://njump.me/${naddr}`;
  } catch {
    return "#";
  }
}

/** Generate a link to view a Nostr profile on Jumble. */
export function getProfileLink(pubkey: string): string {
  return getJumbleProfileLink(pubkey);
}

/** Generate a link to view a Nostr profile in Jumble. */
export function getJumbleProfileLink(pubkey: string): string {
  const trimmed = pubkey.trim();
  try {
    if (HEX64.test(trimmed))
      return `${JUMBLE}/users/${nip19.npubEncode(trimmed.toLowerCase())}`;
    const decoded = nip19.decode(trimmed);
    if (decoded.type === "npub")
      return `${JUMBLE}/users/${nip19.npubEncode(decoded.data)}`;
    if (decoded.type === "nprofile") {
      return `${JUMBLE}/users/${nip19.npubEncode(decoded.data.pubkey)}`;
    }
  } catch {
    // not bech32
  }
  return "#";
}
