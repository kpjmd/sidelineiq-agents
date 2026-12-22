import type { RawInjuryEvent } from '../types.js';
import { reportsFreshEvent } from '../agents/injury-intelligence/carryover.js';
import { isSettledThreadDate, type SettledDateThread } from '../agents/injury-intelligence/date-anchoring.js';
import { localCalendarDate } from '../agents/injury-intelligence/season-calendar.js';
import { loadGames } from './return-detector.js';
import { hasGamelog } from './sports/espn-gamelog.js';

/**
 * May a report reuse an ACTIVE thread that the 21-day matching window has aged out?
 *
 * The window is measured from the thread's last update, so a long absence with no
 * new report ages out while the athlete is still hurt. Anthony Edwards: thread
 * opened 2026-10-28 with the surgery dated 10-27, nothing until 2026-12-20, then a
 * second thread with a freshly resolved (and wrong) date of 10-01.
 *
 * Reuse needs positive evidence that this is the same injury: a settled date to
 * measure from, no new-injury wording, and a game log showing no regular-season
 * game since that date. Not knowing opens a new thread, which is what happened
 * before this existed. The caller has already matched player, side and type.
 */
export type StaleReuse = { reuse: boolean; reason: string };

export function staleThreadReuseEnabled(env = process.env.STALE_THREAD_REUSE_MODE): boolean {
  return env?.trim().toLowerCase() !== 'off';
}

export const STALE_REUSE_RECENCY_DAYS = 365;

export async function canReuseStaleThread(
  event: RawInjuryEvent,
  entity: (SettledDateThread & { body_part?: string | null; status?: string }) | null | undefined,
  eventBodyPart: string | null | undefined,
): Promise<StaleReuse> {
  if (!entity || entity.status !== 'ACTIVE') return { reuse: false, reason: 'thread_not_active' };
  // The lookup lets a missing body part match anything. Fine inside 21 days,
  // far too weak across months.
  if (!eventBodyPart || entity.body_part?.toLowerCase() !== eventBodyPart.toLowerCase()) {
    return { reuse: false, reason: 'body_part_unproven' };
  }
  const anchor = entity.injury_date?.slice(0, 10);
  if (!anchor || !isSettledThreadDate(entity).settled) return { reuse: false, reason: 'thread_undated' };
  if (reportsFreshEvent(event)) return { reuse: false, reason: 'fresh_wording' };
  if (!hasGamelog(event.sport) || !event.espn_athlete_id) return { reuse: false, reason: 'no_game_log' };
  const reportDate = localCalendarDate(event.reported_at, event.sport).date;
  try {
    const loaded = await loadGames(event.sport, event.espn_athlete_id, anchor, reportDate);
    if (!loaded) return { reuse: false, reason: 'athlete_not_found' };
    return loaded.games.some((g) => g.date > anchor && g.date < reportDate)
      ? { reuse: false, reason: 'played_since' }
      : { reuse: true, reason: 'still_out' };
  } catch {
    return { reuse: false, reason: 'game_log_unavailable' };
  }
}
