// Share-note builder for the Dossier's "first note" repost. Pure so the
// wording, timestamp, and tags can be tested without mounting the component.
//
// Reposting with a caption is a NIP-18 quote: a kind-1 note whose text carries
// a nostr:nevent reference to the original, plus a `q` tag (and a `p` tag for
// its author) so clients render the quoted note inline and thread it.

import { nip19 } from "nostr-tools";

export const FIRST_NOTE_CAPTION = "I found #MyFirstNote with #Mutable.";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * The note's timestamp as plain text, always in UTC so the post reads the
 * same for every viewer, e.g. "March 3, 2021, 4:12 PM UTC".
 */
export function formatFirstNoteTimestamp(createdAt: number): string {
  const d = new Date(createdAt * 1000);
  const hours = d.getUTCHours();
  const minutes = String(d.getUTCMinutes()).padStart(2, "0");
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  const meridiem = hours < 12 ? "AM" : "PM";
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${hour12}:${minutes} ${meridiem} UTC`;
}

export function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * If `now` falls on the anniversary of `createdAt` (using local calendar dates
 * to match the user's clock and Dossier's date display), returns the number of
 * completed years (>= 1); otherwise null. Leap-day notes (Feb 29) celebrate on
 * Feb 28 in non-leap years.
 */
export function getNostrversaryYears(
  createdAt: number,
  now: Date = new Date(),
): number | null {
  const origin = new Date(createdAt * 1000);
  const years = now.getFullYear() - origin.getFullYear();
  if (years < 1) return null;

  const originMonth = origin.getMonth();
  const originDay = origin.getDate();
  const nowMonth = now.getMonth();
  const nowDay = now.getDate();

  if (originMonth === 1 && originDay === 29 && !isLeapYear(now.getFullYear())) {
    return nowMonth === 1 && nowDay === 28 ? years : null;
  }

  return originMonth === nowMonth && originDay === nowDay ? years : null;
}

export function formatNostrversaryLine(years: number): string {
  return `🎉 Today is my ${formatOrdinal(years)} #Nostrversary!`;
}

export interface FirstNoteRef {
  id: string;
  pubkey: string;
  created_at: number;
}

export interface FirstNoteShare {
  content: string;
  tags: string[][];
  nevent: string;
  anniversaryYears: number | null;
}

/**
 * Build the kind-1 content and tags for reposting a first note.
 * `relays` are hints written into the nevent and the `q` tag so clients know
 * where to fetch the quoted note from. When `now` lands on the note's
 * anniversary, adds an anniversary line and `#Nostrversary` tag.
 */
export function buildFirstNoteShare(
  note: FirstNoteRef,
  {
    relays = [],
    now = new Date(),
  }: { relays?: string[]; now?: Date } = {},
): FirstNoteShare {
  const hints = relays.slice(0, 3);
  const nevent = nip19.neventEncode({
    id: note.id,
    relays: hints,
    author: note.pubkey,
    kind: 1,
  });

  const anniversaryYears = getNostrversaryYears(note.created_at, now);
  const details = anniversaryYears
    ? [
        formatNostrversaryLine(anniversaryYears),
        `🐣 ${formatFirstNoteTimestamp(note.created_at)}`,
      ]
    : [`🐣 ${formatFirstNoteTimestamp(note.created_at)}`];

  const content = [
    FIRST_NOTE_CAPTION,
    "",
    ...details,
    "",
    `nostr:${nevent}`,
  ].join("\n");

  const tags: string[][] = [
    ["q", note.id, hints[0] ?? "", note.pubkey],
    ["p", note.pubkey],
    ["t", "MyFirstNote"],
    ["t", "Mutable"],
    ...(anniversaryYears ? [["t", "Nostrversary"]] : []),
    ["client", "Mutable"],
  ];

  return { content, tags, nevent, anniversaryYears };
}
