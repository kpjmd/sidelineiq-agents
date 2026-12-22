/**
 * A month is not a date. Row text recorded from ESPN's NBA feed, 2026-12-20: the
 * resolver turned "late October" into 2026-10-01 at `probable` (surgery: 10-29).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitoring/return-detector.js', () => ({ loadGames: vi.fn() }));

import { detectMonthOnly, namesDayInMonth, pinsDown } from '../src/agents/injury-intelligence/approximate-date.js';
import { resolveInjuryDate, _setClientForTesting } from '../src/agents/injury-intelligence/date-resolution.js';
import { checkReturnedBeforeReport } from '../src/monitoring/returned-precheck.js';
import { canReuseStaleThread } from '../src/monitoring/stale-thread.js';
import { claimsExactTiming } from '../src/monitoring/poller.js';
import { loadGames } from '../src/monitoring/return-detector.js';
import type { RawInjuryEvent } from '../src/types.js';

const LONG =
  'Edwards underwent arthroscopic right knee surgery in late October and remains without a firm timetable to return. The superstar guard can be considered week-to-week until the Timberwolves offer an update on his progress.';
const event = (long = LONG, reported = '2026-12-20T22:56:00Z'): RawInjuryEvent =>
  ({
    sport: 'NBA',
    athlete_name: 'Anthony Edwards',
    team: 'Minnesota Timberwolves',
    injury_description: "Edwards (knee) has been ruled out for Monday's game against the Suns.",
    injury_description_long: long,
    reported_at: new Date(reported),
    source_url: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries',
    espn_athlete_id: '4594268',
  }) as RawInjuryEvent;

const LATE_OCT = { label: 'late October 2026', start: '2026-10-19', end: '2026-10-31' };
const games = (...dates: string[]) =>
  vi.mocked(loadGames).mockResolvedValue({ games: dates.map((date) => ({ date })), unknown_labels: [] } as never);
const OCT_GAMES = ['2026-10-21', '2026-10-23', '2026-10-25', '2026-10-26'];

beforeEach(() => {
  vi.stubEnv('RETURNED_PRECHECK_MODE', 'on');
  vi.mocked(loadGames).mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  _setClientForTesting(null);
});

describe('detectMonthOnly', () => {
  it('reads the Edwards row as late October', () => {
    expect(detectMonthOnly(event(), '2026-10-01')).toEqual(LATE_OCT);
  });
  it('covers a bare month and "mid-"', () => {
    expect(detectMonthOnly(event('He had surgery in March.'), '2026-03-01')).toEqual({
      label: 'March 2026', start: '2026-03-01', end: '2026-03-31',
    });
    expect(detectMonthOnly(event('He had surgery in mid-November.'), '2026-11-15')?.label).toBe('mid-November 2026');
  });
  it('leaves a stated day alone', () => {
    for (const t of ['underwent surgery on Oct. 29.', 'underwent surgery October 29.', 'had surgery in October (10/29).']) {
      expect(detectMonthOnly(event(t), '2026-10-29'), t).toBeNull();
    }
  });
  it('leaves other months, forward-looking months and dates near the report alone', () => {
    expect(detectMonthOnly(event(), '2026-11-14')).toBeNull();
    expect(detectMonthOnly(event('He suffered a sprain and could be out until January.'), '2026-01-01')).toBeNull();
    expect(detectMonthOnly(event(LONG, '2026-10-30T22:00:00Z'), '2026-10-29')).toBeNull();
  });
  it('does not take a year for a day', () => {
    expect(detectMonthOnly(event('He underwent surgery in October 2026.'), '2026-10-01')?.label).toBe('October 2026');
    expect(namesDayInMonth('October 2026', 10)).toBe(false);
    expect(namesDayInMonth('surgery on October 1', 10)).toBe(true);
  });
});

describe('pinsDown', () => {
  it('needs a day inside the window that is not the 1st', () => {
    expect(pinsDown(LATE_OCT, '2026-10-26', '2026-10-29')).toBe(true);
    expect(pinsDown(LATE_OCT, '2026-10-01', '2026-10-01')).toBe(false);
    expect(pinsDown(LATE_OCT, '2026-10-05', null)).toBe(false);
    expect(pinsDown(LATE_OCT, '2026-11-02', null)).toBe(false);
  });
});

describe('resolveInjuryDate', () => {
  const emit = (injury: string, surgery: string, extra: unknown[] = []) => ({
    content: [
      ...extra,
      {
        type: 'tool_use',
        name: 'emit_date_resolution',
        input: { injury_date: injury, injury_date_confidence: 'probable', surgery_date: surgery, surgery_confirmed: true },
      },
    ],
    stop_reason: 'tool_use',
  });
  const search = {
    type: 'web_search_tool_result',
    content: [{ type: 'web_search_result', url: 'https://example.com/a', title: 't' }],
  };
  const run = (...replies: unknown[]) => {
    const create = vi.fn();
    replies.forEach((r) => create.mockResolvedValueOnce(r));
    _setClientForTesting({ messages: { create } } as never);
    return resolveInjuryDate({
      event: event(),
      player: { full_name: 'Anthony Edwards' } as never,
      metadata: { primary_body_part: 'knee' } as never,
      reportedAt: event().reported_at,
      today: '2026-12-21',
    }).then((result) => ({ result, calls: create.mock.calls.length }));
  };

  it('searches instead of accepting October 1, and takes the day it finds', async () => {
    const { result, calls } = await run(
      emit('2026-10-01', '2026-10-01'),
      emit('2026-10-29', '2026-10-29', [search]),
    );
    expect(calls).toBe(2);
    expect(result).toMatchObject({ injury_date: '2026-10-29', injury_date_confidence: 'probable', surgery_date: '2026-10-29' });
    expect(result.approximate).toBeUndefined();
  });
  it('stays vague when the search finds no day', async () => {
    const { result } = await run(emit('2026-10-01', '2026-10-01'), emit('2026-10-01', '2026-10-01', [search]));
    expect(result).toMatchObject({ injury_date_confidence: 'possible', surgery_date: null, surgery_confirmed: true, approximate: LATE_OCT });
  });
  it('MONTH_ONLY_DATE_MODE=off restores the old behaviour', async () => {
    vi.stubEnv('MONTH_ONLY_DATE_MODE', 'off');
    const { result, calls } = await run(emit('2026-10-01', '2026-10-01'));
    expect(calls).toBe(1);
    expect(result.injury_date_confidence).toBe('probable');
  });
});

describe('games against a vague date', () => {
  const thread = { injury_date: null, injury_date_confidence: 'unknown' as const };
  it('sends games inside the window to review, never as a return', async () => {
    games(...OCT_GAMES);
    expect(await checkReturnedBeforeReport(event(), thread, null, LATE_OCT)).toMatchObject({
      kind: 'review', vague: true, games: 4,
    });
  });
  it('still counts a game after the whole window as a return', async () => {
    games('2026-10-21', '2026-12-10');
    const d = await checkReturnedBeforeReport(event(), thread, null, LATE_OCT);
    expect(d).toMatchObject({ kind: 'inform', games: 1 });
    expect(d).not.toHaveProperty('vague');
  });
  it('ignores games before the window', async () => {
    games('2026-10-05');
    expect(await checkReturnedBeforeReport(event(), thread, null, LATE_OCT)).toEqual({ kind: 'not_returned' });
  });
});

describe('claimsExactTiming', () => {
  const post = (clinical_summary: string) => ({ headline: 'Edwards still out', clinical_summary });
  it('catches the published wording and passes the approximate one', () => {
    expect(claimsExactTiming({ headline: 'now 11 weeks post-op', clinical_summary: '' }, 'late October 2026')).toBe(true);
    expect(claimsExactTiming(post('The procedure performed on October 1 is undisclosed.'), 'late October 2026')).toBe(true);
    expect(claimsExactTiming(post('He had surgery on Nov. 3.'), 'mid-November 2026')).toBe(true);
    expect(claimsExactTiming(post('He had knee surgery in late October 2026.'), 'late October 2026')).toBe(false);
  });
});

describe('canReuseStaleThread', () => {
  const entity = { status: 'ACTIVE', body_part: 'knee', injury_date: '2026-10-27', injury_date_confidence: 'probable' };
  it('reuses the October Edwards thread: no game since 10-27', async () => {
    games(...OCT_GAMES);
    expect(await canReuseStaleThread(event(), entity, 'knee')).toEqual({ reuse: true, reason: 'still_out' });
  });
  it('refuses when he has played since', async () => {
    games('2026-12-10');
    expect((await canReuseStaleThread(event(), entity, 'knee')).reason).toBe('played_since');
  });
  it('refuses without evidence', async () => {
    games();
    expect((await canReuseStaleThread(event('He suffered a setback.'), entity, 'knee')).reason).toBe('fresh_wording');
    expect((await canReuseStaleThread(event(), { ...entity, injury_date: null }, 'knee')).reason).toBe('thread_undated');
    expect((await canReuseStaleThread(event(), { ...entity, injury_date_confidence: 'possible' }, 'knee')).reason).toBe('thread_undated');
    expect((await canReuseStaleThread(event(), { ...entity, body_part: null }, 'knee')).reason).toBe('body_part_unproven');
    expect((await canReuseStaleThread({ ...event(), espn_athlete_id: undefined }, entity, 'knee')).reason).toBe('no_game_log');
    vi.mocked(loadGames).mockRejectedValue(new Error('503'));
    expect((await canReuseStaleThread(event(), entity, 'knee')).reason).toBe('game_log_unavailable');
  });
});
