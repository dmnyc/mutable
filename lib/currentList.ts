import type { Event } from "nostr-tools";
import { readLazarusCurrent } from "./lazarus/relays";

// Follow and mute lists are replaced as a whole, so an edit is only safe when
// it starts from the newest version. Everything that publishes one reads it
// here first.

/** No relay answered, so the user's current list is unknown. */
export class ListUnconfirmedError extends Error {
  constructor() {
    super(
      "Couldn't reach your relays to confirm your current list. Check your connection and try again.",
    );
    this.name = "ListUnconfirmedError";
  }
}

const seen = new Map<string, Event>();
const keyOf = (kind: number, pubkey: string) => `${kind}:${pubkey}`;

function isNewer(a: Event, b: Event): boolean {
  return (
    a.created_at > b.created_at ||
    (a.created_at === b.created_at && a.id < b.id)
  );
}

/** Keep a version this app loaded or published, in case relays lag behind. */
export function rememberList(event: Event): void {
  const key = keyOf(event.kind, event.pubkey);
  const known = seen.get(key);
  if (!known || isNewer(event, known)) seen.set(key, event);
}

/**
 * The newest version of the user's list, or null when relays answered that
 * there is none. Throws ListUnconfirmedError when no relay answered: that is
 * not the same as an empty list.
 */
export async function readCurrentList(
  kind: number,
  pubkey: string,
  relays: string[],
): Promise<Event | null> {
  const answers = await readLazarusCurrent(kind, pubkey, relays);
  if (!answers.some((answer) => answer.answered)) {
    throw new ListUnconfirmedError();
  }
  for (const event of answers.flatMap((answer) => answer.events)) {
    rememberList(event);
  }
  return seen.get(keyOf(kind, pubkey)) ?? null;
}

/** Relays keep the newer version, so an edit is dated after its base. */
export function nextCreatedAt(current: Event | null): number {
  const now = Math.floor(Date.now() / 1000);
  return current ? Math.max(now, current.created_at + 1) : now;
}

const queues = new Map<string, Promise<unknown>>();

/** Run edits to one list in turn, so two quick ones don't share a base. */
export function queueListEdit<T>(
  kind: number,
  pubkey: string,
  edit: () => Promise<T>,
): Promise<T> {
  const key = keyOf(kind, pubkey);
  const run = (queues.get(key) ?? Promise.resolve()).then(edit, edit);
  queues.set(key, run);
  return run;
}
