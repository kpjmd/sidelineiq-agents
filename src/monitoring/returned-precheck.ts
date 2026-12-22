import type { RawInjuryEvent } from '../types.js';
import { reportsFreshEvent } from '../agents/injury-intelligence/carryover.js';
import type { ApproximateDate } from '../agents/injury-intelligence/approximate-date.js';
import { localCalendarDate } from '../agents/injury-intelligence/season-calendar.js';
import type { InjuryThreadContext } from '../agents/injury-intelligence/agent.js';
import { callTool } from '../utils/mcp-client-manager.js';
import { isMCPError, extractMCPErrorMessage } from '../utils/publishing-pipeline.js';
import { loadGames } from './return-detector.js';
import { hasGamelog, type GamelogGame } from './sports/espn-gamelog.js';

/**
 * Has this athlete already played since the injury this report is anchored to?
 *
 * ESPN's feed is a status table, so it can list an athlete for an old injury long
 * after he came back. Kyrie Irving: surgery March 2025, five regular-season games
 * from 2026-10-21, then day-to-day for knee management on 2026-11-02. That row
 * minted a thread and produced a post saying he "remains out". The return detector
 * could not help: the thread did not exist when he returned, a game before the
 * first report is a predates_report hold, and a closed thread only lets the next
 * report mint another.
 *
 * What a game in the window means depends on how old the anchor is:
 * - Fresh-injury wording: a physician decides (`review`), because a re-injury
 *   anchored to the old date looks identical from here.
 * - Anchor at least RETURNED_PRECHECK_SKIP_MIN_WEEKS old (default 26): no post
 *   (`skip`). That is Irving: a prior-season surgery, long since returned from.
 * - Anchor younger than that: the post runs, and the prompt is told the athlete
 *   played (`inform`). A first shadow week (2026-11-09..13) showed why skipping
 *   these is wrong: Lauri Markkanen (sprain 10-26, four games, then out on 11-09)
 *   had fractured his hand in his last game, and Trey Murphy III (tendinopathy
 *   11-04, two games, then out) had flared. Both were real news. What was wrong
 *   was Markkanen's post reasoning "still out at two weeks, so Grade 2", which it
 *   could only write because it did not know he had played.
 *
 * The cutoff comes from the original dry run's 33 hits: five prior-season
 * anchors at 290-350 days (Irving ~590), every other one at 91 days or younger.
 *
 * A skip also needs the LAST game to be recent: at most
 * RETURNED_PRECHECK_SKIP_MAX_DAYS_SINCE_LAST_GAME (default 28) before the report.
 * "Already back" means playing now. Jacob Norman-Lott (2026-12-04 dry run) played
 * twice in October 2025 after his anchor, then tore his ACL and had not played
 * since; a 409-day-old last game said nothing about his status 13 months later,
 * and the skip would have silenced his return from PUP. Every correct skip in that
 * run had a last game 1-16 days before the report. A stale last game is `inform`.
 *
 * `skip` suppresses, so every way of not knowing passes the event
 * through: a failed read must never silence a report. That is the opposite of the
 * detector's abort-on-failure, and for the same reason: each takes the direction
 * in which a read failure writes nothing irreversible.
 */

export type ReturnedPrecheckMode = 'off' | 'shadow' | 'on';

export function returnedPrecheckMode(): ReturnedPrecheckMode {
  const raw = (process.env.RETURNED_PRECHECK_MODE ?? '').trim().toLowerCase();
  return raw === 'off' || raw === 'on' ? raw : 'shadow';
}

export const RETURNED_SINCE_CODE = 'returned_since_anchor';
/** Games inside a month-only window: before or after the injury, nobody can say. */
export const GAMES_IN_VAGUE_WINDOW_CODE = 'games_in_vague_date_window';

export const DEFAULT_SKIP_MIN_WEEKS = 26;

/** Anchor age at or above which a report with no fresh wording is skipped. */
export function returnedSkipMinWeeks(): number {
  const n = Number(process.env.RETURNED_PRECHECK_SKIP_MIN_WEEKS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SKIP_MIN_WEEKS;
}

export const DEFAULT_SKIP_MAX_DAYS_SINCE_LAST_GAME = 28;

/** A skip needs the athlete's last game at most this many days before the report. */
export function returnedSkipMaxDaysSinceLastGame(): number {
  const n = Number(process.env.RETURNED_PRECHECK_SKIP_MAX_DAYS_SINCE_LAST_GAME);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SKIP_MAX_DAYS_SINCE_LAST_GAME;
}

const DAY_MS = 86_400_000;

/** Whole days between two YYYY-MM-DD calendar dates. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

const ANCHORED_CONFIDENCE = new Set(['probable', 'confirmed']);

export interface ReturnedHit {
  kind: 'skip' | 'review' | 'inform';
  anchor: string;
  report_date: string;
  /** Days from the anchor to the report, which decides skip vs inform. */
  anchor_age_days: number;
  games: number;
  first_game_date: string;
  last_game_date: string;
  /** Days from the last game in the window to the report; a skip needs it recent. */
  days_since_last_game: number;
  /** The games fall inside a month-only date window, so their order is unknown. */
  vague?: boolean;
}

export type ReturnedDecision =
  | { kind: 'not_applicable'; reason: string }
  | { kind: 'not_returned' }
  | ReturnedHit;

/** Pure, so the dry run and the live path reach the same verdict. */
export function decideReturned(
  games: GamelogGame[],
  anchor: string,
  reportDate: string,
  freshReport: boolean,
  skipMinWeeks: number = DEFAULT_SKIP_MIN_WEEKS,
  skipMaxDaysSinceLastGame: number = DEFAULT_SKIP_MAX_DAYS_SINCE_LAST_GAME,
): ReturnedDecision {
  // Strictly after the anchor: a game on the injury date is the one he was hurt
  // in. Strictly before the report: a same-day game may be the one being reported.
  const window = games.filter((g) => g.date > anchor && g.date < reportDate);
  if (window.length === 0) return { kind: 'not_returned' };
  const age = daysBetween(anchor, reportDate);
  const lastGame = window[window.length - 1].date;
  const sinceLast = daysBetween(lastGame, reportDate);
  const skip = age >= skipMinWeeks * 7 && sinceLast <= skipMaxDaysSinceLastGame;
  return {
    kind: freshReport ? 'review' : skip ? 'skip' : 'inform',
    anchor,
    report_date: reportDate,
    anchor_age_days: age,
    games: window.length,
    first_game_date: window[0].date,
    last_game_date: lastGame,
    days_since_last_game: sinceLast,
  };
}

export async function checkReturnedBeforeReport(
  event: RawInjuryEvent,
  thread: Pick<InjuryThreadContext, 'injury_date' | 'injury_date_confidence'>,
  skipReason: string | null,
  approximate?: ApproximateDate,
): Promise<ReturnedDecision> {
  const mode = returnedPrecheckMode();
  if (mode === 'off') return { kind: 'not_applicable', reason: 'mode_off' };
  const sport = event.sport;
  if (!hasGamelog(sport)) return { kind: 'not_applicable', reason: 'sport_without_gamelog' };
  if (!event.espn_athlete_id) return { kind: 'not_applicable', reason: 'no_espn_athlete_id' };
  // With a month-only date, only a game after the whole window is certainly after
  // the injury.
  const anchor = approximate ? approximate.end : thread.injury_date?.slice(0, 10);
  if (!anchor) return { kind: 'not_applicable', reason: 'no_anchor' };
  // A guessed date cannot say the athlete played AFTER the injury. An MD's date
  // can, at whatever confidence the MD chose to record.
  if (!approximate && skipReason !== 'md_manual' && !ANCHORED_CONFIDENCE.has(thread.injury_date_confidence)) {
    return { kind: 'not_applicable', reason: 'date_not_anchored' };
  }

  const reportDate = localCalendarDate(event.reported_at, sport).date;
  try {
    const loaded = await loadGames(sport, event.espn_athlete_id, approximate?.start ?? anchor, reportDate);
    if (!loaded) return { kind: 'not_applicable', reason: 'athlete_not_found' };
    const decision = decideReturned(
      loaded.games,
      anchor,
      reportDate,
      reportsFreshEvent(event),
      returnedSkipMinWeeks(),
      returnedSkipMaxDaysSinceLastGame(),
    );
    if (!approximate || decision.kind !== 'not_returned') return decision;
    // Edwards: "surgery in late October", games Oct 21-26. They came BEFORE the
    // surgery, and read as a comeback once the date was guessed as Oct 1.
    const inside = loaded.games.filter(
      (g) => g.date >= approximate.start && g.date <= approximate.end && g.date < reportDate,
    );
    if (inside.length === 0) return decision;
    const last = inside[inside.length - 1].date;
    return {
      kind: 'review',
      vague: true,
      anchor: approximate.start,
      report_date: reportDate,
      anchor_age_days: daysBetween(approximate.start, reportDate),
      games: inside.length,
      first_game_date: inside[0].date,
      last_game_date: last,
      days_since_last_game: daysBetween(last, reportDate),
    };
  } catch (err) {
    console.warn(
      `[ReturnedPrecheck] game log unavailable for ${event.athlete_name} (${sport}), ` +
        `passing the event through: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { kind: 'not_applicable', reason: 'gamelog_unavailable' };
  }
}

/**
 * Retract a thread this cycle minted for a report it then skipped. closed_by is
 * the literal 'system': anything else stamps the audit row as a physician's act.
 * Never fatal, and a failure leaves only a predates_report hold for the MD.
 */
export async function voidUnneededThread(
  entityId: string,
  event: RawInjuryEvent,
  decision: ReturnedHit,
): Promise<void> {
  const reason =
    `Minted from a report dated ${decision.report_date} about an injury dated ${decision.anchor}. ` +
    `The athlete had played ${decision.games} regular-season game(s) in between, first on ` +
    `${decision.first_game_date}, and the report describes nothing new.`;
  try {
    const res = await callTool('web', 'web_thread_close', {
      entity_id: entityId,
      outcome: 'VOID',
      void_reason: reason,
      closed_by: 'system',
    });
    if (isMCPError(res)) {
      console.warn(
        `[ReturnedPrecheck] could not void thread ${entityId} for ${event.athlete_name}: ${extractMCPErrorMessage(res)}`,
      );
    }
  } catch (err) {
    console.warn(
      `[ReturnedPrecheck] could not void thread ${entityId} for ${event.athlete_name}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
