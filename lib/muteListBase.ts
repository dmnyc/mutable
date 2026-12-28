import type { MuteList } from "@/types";

// The published version the mute list on screen was loaded from. Publishing
// compares against it to tell the user's own edits from changes made in
// another app since.
export interface MuteListBase {
  pubkey: string;
  /** Null when relays confirmed the user has no mute list yet. */
  eventId: string | null;
  list: MuteList;
  /** False when the private mutes couldn't be decrypted. */
  complete: boolean;
}

let base: MuteListBase | null = null;

export function setMuteListBase(next: MuteListBase | null): void {
  // Copied, since some tools edit the list on screen in place
  base = next && { ...next, list: structuredClone(next.list) };
}

export function getMuteListBase(pubkey: string): MuteListBase | null {
  return base?.pubkey === pubkey ? base : null;
}

const CATEGORIES = ["pubkeys", "words", "tags", "threads"] as const;

/**
 * Apply the edits between `before` and `after` to `current`: items the user
 * added, changed or removed follow `after`, and everything else `current`.
 */
export function mergeMuteEdits(
  before: MuteList,
  after: MuteList,
  current: MuteList,
): MuteList {
  const merged = {} as Record<(typeof CATEGORIES)[number], unknown[]>;
  for (const category of CATEGORIES) {
    const byValue = (items: { value: string }[]) => {
      const groups = new Map<string, { value: string }[]>();
      for (const item of items) {
        groups.set(item.value, [...(groups.get(item.value) ?? []), item]);
      }
      return groups;
    };
    const describe = (items: { value: string }[] = []) =>
      JSON.stringify(
        (
          items as {
            reason?: string;
            eventRef?: string;
            private?: boolean;
          }[]
        ).map((item) => [
          item.reason ?? "",
          item.eventRef ?? "",
          !!item.private,
        ]),
      );
    const old = byValue(before[category]);
    const edited = byValue(after[category]);
    const isEdited = (value: string) =>
      describe(old.get(value)) !== describe(edited.get(value));
    merged[category] = [
      ...current[category].filter((item) => !isEdited(item.value)),
      ...after[category].filter((item) => isEdited(item.value)),
    ];
  }
  return merged as unknown as MuteList;
}
