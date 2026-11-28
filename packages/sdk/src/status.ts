// SDK 0.21.0: the room details a game may add to its status (the Next button's label, the
// round, spectators, a review list). One place that says what's well-formed: the box uses
// roomExtras() before showing them to staff, and `bargames check` uses roomExtrasProblems().

import type { ReviewItem, RoomSummary } from "./protocol.js";

export type RoomExtras = Pick<RoomSummary, "next" | "spectators" | "round" | "rounds" | "phaseLabel" | "review">;

const MAX_LABEL = 28;
const MAX_REVIEW = 20;
const MAX_TEXT = 200;

const count = (v: unknown, max: number): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  // One line, no control characters.
  const t = v.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return t ? t.slice(0, max) : undefined;
};

/** The well-formed part of a room's 0.21.0 details; anything malformed is left out. */
export function roomExtras(room: unknown): RoomExtras {
  const r = (typeof room === "object" && room !== null ? room : {}) as Record<string, unknown>;
  const out: RoomExtras = {};
  const label = text((r.next as { label?: unknown } | undefined)?.label, MAX_LABEL);
  if (label) out.next = { label };
  const spectators = count(r.spectators, 100_000);
  if (spectators !== undefined) out.spectators = spectators;
  const round = count(r.round, 10_000);
  if (round !== undefined && round >= 1) out.round = round;
  const rounds = count(r.rounds, 10_000);
  if (rounds !== undefined && out.round !== undefined && rounds >= out.round) out.rounds = rounds;
  const phaseLabel = text(r.phaseLabel, 40);
  if (phaseLabel) out.phaseLabel = phaseLabel;
  if (Array.isArray(r.review)) {
    const items: ReviewItem[] = [];
    for (const x of r.review.slice(0, MAX_REVIEW) as Record<string, unknown>[]) {
      const id = typeof x?.id === "string" && x.id && x.id.length <= 64 ? x.id : undefined;
      const body = text(x?.text, MAX_TEXT);
      if (!id || !body) continue;
      const author = text(x.author, 40);
      items.push({ id, text: body, ...(author ? { author } : {}), ...(typeof x.at === "string" && !Number.isNaN(Date.parse(x.at)) ? { at: x.at } : {}) });
    }
    if (items.length) out.review = items;
  }
  return out;
}

/** What's wrong with a room's 0.21.0 details, in words for the game's developer. [] = fine. */
export function roomExtrasProblems(room: unknown): string[] {
  const r = (typeof room === "object" && room !== null ? room : {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (r.next !== undefined) {
    const label = (r.next as { label?: unknown } | null)?.label;
    if (typeof label !== "string" || !label.trim()) problems.push('next must be { label: "…" }');
    else if (label.trim().length > MAX_LABEL) problems.push(`next.label is cut at ${MAX_LABEL} characters`);
  }
  for (const k of ["spectators", "round", "rounds"] as const) {
    if (r[k] !== undefined && count(r[k], 100_000) === undefined) problems.push(`${k} must be a whole number, 0 or more`);
  }
  if (r.round === 0) problems.push("round starts at 1");
  if (typeof r.round === "number" && typeof r.rounds === "number" && r.rounds < r.round) problems.push("rounds is less than round");
  if (r.rounds !== undefined && r.round === undefined) problems.push("rounds without round");
  if (r.phaseLabel !== undefined && typeof r.phaseLabel !== "string") problems.push("phaseLabel must be text");
  if (r.review !== undefined) {
    if (!Array.isArray(r.review) || r.review.some((x) => typeof (x as { id?: unknown })?.id !== "string" || typeof (x as { text?: unknown })?.text !== "string")) problems.push("review must be an array of { id: string, text: string, author?, at? }");
    else if (r.review.length > MAX_REVIEW) problems.push(`review: the box shows the first ${MAX_REVIEW}`);
  }
  return problems;
}
