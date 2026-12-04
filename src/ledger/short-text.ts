/**
 * Title and description for a ledger card posted as a YouTube Short (8-week
 * review decision 2, docs/ledger-gate-review-2026-12-01.md). Pure. Every fixed
 * string comes from copy.ts; the clip itself is the 9:16 card the frontend
 * renders at /ledger/<id>/vertical. Nothing here posts anywhere: upload is by hand.
 */
import { LEDGER_COPY, LEDGER_PATH } from './copy.js';

/** YouTube's title limit. */
export const SHORT_TITLE_MAX = 100;

export interface ShortRow {
  entry_id: string;
  version: number;
  player: string;
  team: string;
  reported_injury: string;
  f4_point: number;
  f4_low: number;
  f4_high: number;
}

export function shortTitle(row: ShortRow): string {
  const tail = ` · ${row.entry_id} #Shorts`;
  const head = `${row.player}, ${row.reported_injury}: ledger estimate ${row.f4_point} (${row.f4_low}–${row.f4_high}) games missed`;
  const room = SHORT_TITLE_MAX - tail.length;
  const cut = head.length <= room ? head : `${head.slice(0, room - 1).trimEnd()}…`;
  return cut + tail;
}

export function shortDescription(row: ShortRow, origin: string): string {
  return [
    `${row.entry_id} v${row.version}. Every version, the resolutions and the evidence: ${origin}${LEDGER_PATH}/${row.entry_id}`,
    '',
    LEDGER_COPY.credit,
    LEDGER_COPY.publisher,
    LEDGER_COPY.ai_disclosure,
    '',
    LEDGER_COPY.card_disclaimer,
  ].join('\n');
}
