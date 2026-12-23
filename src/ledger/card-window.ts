/**
 * Which resolutions belong on this week's resolution card.
 *
 * The window opens at the INSTANT the previous card was posted, not on a date. A
 * date is always wrong on one side: starting on the last card's own date repeats
 * that pass, and starting the day after repeats it too when the pass ran in the
 * evening, because the old filter compared UTC dates and 20:00 in New York is
 * already tomorrow in UTC. The live 2026-12-15 card repeated 15 of its 23 lines
 * from the 2026-12-08 card that way.
 *
 * The posting instant comes out of the X post id (a snowflake), so this needs no
 * network. The ids come from the hand-kept data/ledger-resolution-cards.json; a
 * card missing from that list opens the window one card too early, and the date in
 * the card's heading is what shows it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addDays, etCalendarDate, etToUtcIso, type IsoDate } from './dates.js';
import { listedResolutionCards } from './gate-assemble.js';

const X_EPOCH_MS = 1_288_834_974_657n;
const CARD_FILE = 'data/ledger-resolution-cards.json';

export interface CardWindow {
  /** Resolutions confirmed at or after this UTC instant are on the card. */
  from: string;
  /** The New York date printed in the heading. */
  since: IsoDate;
  source: 'previous_card' | 'explicit_date' | 'last_7_days';
  previous_card_id?: string;
}

/** When an X post was created, from its id. */
export function xPostInstant(id: string): string {
  if (!/^\d{15,20}$/.test(id)) throw new Error(`not an X post id: ${JSON.stringify(id)}`);
  return new Date(Number((BigInt(id) >> 22n) + X_EPOCH_MS)).toISOString();
}

/** An explicit date means midnight in New York, never UTC. */
export function windowFromDate(since: IsoDate, source: CardWindow['source'] = 'explicit_date'): CardWindow {
  return { from: etToUtcIso(since, '00:00'), since, source };
}

/**
 * The default window for a card dated `asOf` (New York). The previous card is the
 * newest one posted BEFORE that day began, so regenerating today's card after it
 * has been posted and listed gives the same card again rather than an empty one.
 */
export function defaultCardWindow(cardFile: unknown, asOf: IsoDate): CardWindow {
  const dayStart = Date.parse(etToUtcIso(asOf, '00:00'));
  const previous = (listedResolutionCards(cardFile as Parameters<typeof listedResolutionCards>[0]).cards ?? [])
    .filter((c) => /^\d{15,20}$/.test(c.x_post_id))
    .map((c) => ({ id: c.x_post_id, at: xPostInstant(c.x_post_id) }))
    .filter((c) => Date.parse(c.at) < dayStart)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (!previous) return windowFromDate(addDays(asOf, -7), 'last_7_days');
  return { from: previous.at, since: etCalendarDate(new Date(previous.at)), source: 'previous_card', previous_card_id: previous.id };
}

/** The tracker file, or null (→ the 7-day window) when it cannot be read. */
export function readResolutionCardFile(): unknown {
  try {
    return JSON.parse(readFileSync(resolve(process.cwd(), CARD_FILE), 'utf8'));
  } catch (err) {
    console.warn(`[Ledger] ${CARD_FILE} unreadable, using a 7-day card window: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}
