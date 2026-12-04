import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  activeSpanMinutes,
  buildGateReport,
  compareImpressions,
  gateWeekBounds,
  gateWeekOf,
  gateWeekStart,
  resolutionCardCheck,
  thirdPartyReplies,
  tuesdayPass,
  type CardReading,
} from '../src/ledger/gate.js';
import { assembleGate, listedResolutionCards, type GateRawResponses } from '../src/ledger/gate-assemble.js';

// Recorded from prod by `ledger-gate-report.ts --record-fixtures` (user ids redacted).
const RECORDED = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/ledger-gate/2026-11-06/responses.json'), 'utf8'),
) as GateRawResponses & { recorded_at: string };
const AS_OF = RECORDED.recorded_at;

describe('gate weeks', () => {
  it('week 1 is Sun 2026-10-04 and week 8 ends before the Tue 12-01 review', () => {
    expect(gateWeekStart(1)).toBe('2026-10-04');
    expect(gateWeekStart(8)).toBe('2026-11-22');
    expect(gateWeekBounds(8).end).toBe('2026-11-29T05:00:00.000Z');
  });

  it('buckets on the New York calendar across the Nov 1 DST change', () => {
    // PT-2026-020 published 2026-11-01T03:38Z = Sat Oct 31 23:38 EDT → week 4.
    expect(gateWeekOf('2026-11-01T03:38:22.206Z')).toBe(4);
    expect(gateWeekOf('2026-11-01T03:59:59Z')).toBe(4);
    expect(gateWeekOf('2026-11-01T04:00:00Z')).toBe(5);
    expect(gateWeekBounds(5)).toEqual({ start: '2026-11-01T04:00:00.000Z', end: '2026-11-08T05:00:00.000Z' });
    // PT-2026-001 published Tue Oct 6 20:15 EDT.
    expect(gateWeekOf('2026-10-07T00:15:20.352Z')).toBe(1);
    expect(gateWeekOf('2026-10-04T03:59:59Z')).toBe(0);
  });
});

describe('activeSpanMinutes', () => {
  it('sums only gaps at or under the cap', () => {
    expect(activeSpanMinutes(['2026-10-01T10:00:00Z', '2026-10-01T10:20:00Z', '2026-10-01T10:41:00Z'])).toBe(20);
    expect(activeSpanMinutes(['2026-10-01T10:41:00Z', '2026-10-01T10:00:00Z', '2026-10-01T10:05:00Z'])).toBe(5);
    expect(activeSpanMinutes(['2026-10-01T10:00:00Z'])).toBe(0);
  });
});

describe('compareImpressions', () => {
  const card = (posted_at: string, impressions: number, frozen = true): CardReading =>
    ({ entry_id: 'X', x_post_id: posted_at, posted_at, impressions, reply_count: 0, age_days: 7, frozen });

  it('rising only when the weeks 5–8 median is strictly above weeks 1–4', () => {
    expect(compareImpressions([card('2026-10-10T12:00:00Z', 100), card('2026-11-10T12:00:00Z', 100)]).verdict).toBe('not_rising');
    expect(compareImpressions([card('2026-10-10T12:00:00Z', 100), card('2026-11-10T12:00:00Z', 101)]).verdict).toBe('rising');
  });

  it('never lets a live (<7d) reading into a median', () => {
    const c = compareImpressions([card('2026-10-10T12:00:00Z', 100), card('2026-11-10T12:00:00Z', 9999, false)]);
    expect(c.verdict).toBe('not_measurable');
    expect(c.late_n).toBe(0);
  });
});

describe('against the 2026-11-06 recording', () => {
  const assembled = assembleGate(RECORDED, AS_OF);
  const report = buildGateReport(assembled.input);

  it('prints weeks 1..5 with the ledger counts', () => {
    expect(report.current_week).toBe(5);
    expect(report.weeks.map((w) => w.week)).toEqual([1, 2, 3, 4, 5]);
    expect(report.gate.entries).toEqual({ value: 23 });
    expect(report.gate.resolved).toEqual({ value: 52 });
    expect(report.weeks[4].void).toBe(1);
  });

  it('week 1 is nothing due, weeks 2–5 are done', () => {
    expect(report.weeks.map((w) => w.tuesday.status)).toEqual(['nothing_due', 'done', 'done', 'done', 'done']);
    expect(report.gate.tuesday_passes).toEqual({ value: { done: 4, counted: 4, nothing_due: 1 } });
  });

  it('counts the Oct 27 00:41 ET decisions inside week 4\'s window', () => {
    const tp = tuesdayPass(4, assembled.input.proposals, assembled.input.resolutions, AS_OF);
    expect(tp.status).toBe('done');
    expect(tp.due).toBe(8);
    expect(tp.decisions_in_window).toBe(8);
  });

  it('a pass whose window has not closed is not_yet, not a miss', () => {
    expect(tuesdayPass(5, assembled.input.proposals, assembled.input.resolutions, '2026-11-04T08:00:00Z').status).toBe('not_yet');
  });

  it('reads every Tier 1 card from X and none is frozen yet', () => {
    expect(assembled.card_rows).toHaveLength(18);
    expect(assembled.unmeasured_cards).toEqual([]);
    expect(assembled.card_rows.every((c) => !c.frozen)).toBe(true);
    expect(report.gate.impressions).toEqual({ not_measurable: 'no frozen readings for weeks 1–4' });
  });

  it('subtracts our own self-reply from every card\'s reply_count', () => {
    const own = assembled.input.baseline.own;
    for (const c of assembled.card_rows) {
      const post = own.find((p) => p.id === c.x_post_id);
      expect(post, c.entry_id).toBeDefined();
      expect(post!.reply_count).toBe(1);
      expect(thirdPartyReplies(post!, own)).toBe(0);
    }
  });

  it('reply rate is not measurable with an empty list, and says what the baseline is', () => {
    const cell = report.gate.reply_rate;
    expect('not_measurable' in cell && cell.not_measurable).toMatch(/^no open-question posts listed.*baseline so far/);
  });

  it('loop time stops at the X post and drops long gaps', () => {
    const pt14 = assembled.loop_rows.find((l) => l.entry_id === 'PT-2026-014')!;
    // Draft opened 10-19 22:44Z, card posted the next day: wall ~22.6h, active ~6 min.
    expect(pt14.wall_min).toBeGreaterThan(1300);
    expect(pt14.active_min).toBeLessThan(10);
    expect(assembled.loop_rows).toHaveLength(18);
    expect(report.gate.loop_time).toMatchObject({ value: { n: 18 } });
  });

  it('an as-of view hides what happened later', () => {
    const early = buildGateReport(assembleGate(RECORDED, '2026-10-21T12:00:00.000Z').input);
    expect(early.current_week).toBe(3);
    expect(early.gate.entries).toEqual({ value: 14 }); // PT-015 published 10-24
    expect(early.weeks[2].tuesday.status).toBe('done');
  });

  it('before any card is listed, every counted pass reads not_listed and week 1 expects none', () => {
    expect(report.weeks.map((w) => w.card.status)).toEqual(['not_expected', 'not_listed', 'not_listed', 'not_listed', 'not_listed']);
    expect(report.gate.resolution_cards).toEqual({ value: { posted: 0, expected: 4 } });
    // The card is beside the pass, never inside it.
    expect(report.gate.tuesday_passes).toEqual({ value: { done: 4, counted: 4, nothing_due: 1 } });
  });
});

describe('resolution cards against recorded X posts', () => {
  // Real posts from the recorded timeline stand in for cards; only the hand-kept
  // list is written here, which is what the list file is by design.
  const withList = (cards: unknown[]) =>
    buildGateReport(assembleGate({ ...RECORDED, resolution_card_file: { cards } as GateRawResponses['resolution_card_file'] }, AS_OF).input);

  it('posted when X has the post inside [Mon 18:00 ET, week end)', () => {
    // 2115175152602202190: Tue 2026-10-27 16:13 ET, week 4.
    const r = withList([{ tuesday: '2026-10-27', x_post_id: '2115175152602202190' }]);
    expect(r.weeks[3].card).toEqual({ status: 'posted', x_post_id: '2115175152602202190', posted_at: '2026-10-27T20:13:49.000Z' });
    expect(r.gate.resolution_cards).toEqual({ value: { posted: 1, expected: 4 } });
  });

  it('outside_window when the listed post predates that Monday 18:00', () => {
    // 2113008146096509334: Wed 2026-10-21, the week before.
    const r = withList([{ tuesday: '2026-10-27', x_post_id: '2113008146096509334' }]);
    expect(r.weeks[3].card.status).toBe('outside_window');
    expect(r.gate.resolution_cards).toEqual({ value: { posted: 0, expected: 4 } });
  });

  it('not_on_x when X never returned the id', () => {
    expect(withList([{ tuesday: '2026-10-27', x_post_id: '1' }]).weeks[3].card.status).toBe('not_on_x');
  });

  it('a card listed for a nothing-due week is shown but not counted', () => {
    const r = withList([{ tuesday: '2026-10-06', x_post_id: '2115175152602202190' }]);
    expect(r.weeks[0].card.status).toBe('outside_window');
    expect(r.gate.resolution_cards).toEqual({ value: { posted: 0, expected: 4 } });
  });

  it('an unreadable list is not measurable, never zero', () => {
    const r = buildGateReport(assembleGate({ ...RECORDED, resolution_card_file: null }, AS_OF).input);
    expect(r.gate.resolution_cards).toEqual({ not_measurable: 'data/ledger-resolution-cards.json unreadable' });
    expect(r.weeks[1].card.status).toBe('list_unreadable');
  });

  it('skips a malformed entry and says why', () => {
    const { cards, ignored } = listedResolutionCards({ cards: [
      { tuesday: '2026-10-28', x_post_id: '2115175152602202190' },
      { tuesday: '2026-10-27', x_post_id: 'https://x.com/Paratrosinjury/status/2115175152602202190' },
      { tuesday: '2026-10-27', x_post_id: '2115175152602202190' },
    ] });
    expect(cards).toEqual([{ tuesday: '2026-10-27', x_post_id: '2115175152602202190' }]);
    expect(ignored).toHaveLength(2);
  });

  it('the shipped list file parses with no ignored entries', () => {
    const file = JSON.parse(readFileSync(resolve(__dirname, '../data/ledger-resolution-cards.json'), 'utf8'));
    expect(listedResolutionCards(file).ignored).toEqual([]);
  });

  it('a card posted after midnight still counts for its Tuesday', () => {
    const tp = tuesdayPass(4, [], [{ entry_id: 'X', field: 'F1', status: 'resolved', confirmed_at: '2026-10-27T15:00:00Z' }], '2026-10-28T11:00:00Z');
    expect(tp.status).toBe('done');
    expect(resolutionCardCheck(tp, [{ tuesday: '2026-10-27', x_post_id: '9', created_at: '2026-10-28T03:30:00Z' }]).status).toBe('posted');
  });
});

// The review recording (docs/ledger-gate-review-2026-12-01.md), taken 2026-12-04.
const REVIEW = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/ledger-gate/2026-12-01/responses.json'), 'utf8'),
) as GateRawResponses & { recorded_at: string };
const REVIEW_AS_OF = '2026-12-02T05:00:00.000Z'; // end of Tue 2026-12-01 ET

describe('against the 2026-12-01 review recording', () => {
  const assembled = assembleGate(REVIEW, REVIEW_AS_OF);
  const report = buildGateReport(assembled.input);

  it('records the verdicts the review was held on', () => {
    expect(report.current_week).toBe(8);
    expect(report.weeks[7].tuesday).toMatchObject({ status: 'missed', due: 10, due_decided_late: 10, decisions_in_window: 0 });
    expect(report.gate.tuesday_passes).toEqual({ value: { done: 6, counted: 7, nothing_due: 1 } });
    expect(report.gate.resolution_cards).toEqual({ value: { posted: 3, expected: 7 } });
    expect(report.gate.entries).toEqual({ value: 34 });
    expect(report.gate.resolved).toEqual({ value: 90 });
    expect(report.gate.impressions).toMatchObject({ value: { verdict: 'not_rising', early_n: 15, late_n: 11 } });
    expect(report.after_gate).toBeUndefined();
  });

  it('through_week shows weeks past 8 and changes no gate cell', () => {
    for (const asOf of [REVIEW_AS_OF, REVIEW.recorded_at]) {
      const input = assembleGate(REVIEW, asOf).input;
      const base = buildGateReport(input);
      const ext = buildGateReport(input, { through_week: 12 });
      expect(JSON.stringify(ext.gate)).toBe(JSON.stringify(base.gate));
      expect(ext.weeks.slice(0, 8)).toEqual(base.weeks);
      expect(ext.current_week).toBe(base.current_week);
    }
  });

  it('week 9 (Tue 12-01) is not_yet at the review and done by 12-04', () => {
    const atReview = buildGateReport(assembled.input, { through_week: 12 });
    expect(atReview.weeks[8].tuesday.status).toBe('not_yet');
    expect(atReview.after_gate).toMatchObject({ clean_pass_streak: 0, done: 0, missed: 0 });
    const later = buildGateReport(assembleGate(REVIEW, REVIEW.recorded_at).input, { through_week: 12 });
    expect(later.weeks).toHaveLength(9);
    expect(later.weeks[8].tuesday.status).toBe('done');
    expect(later.after_gate).toEqual({ through_week: 12, done: 1, missed: 0, nothing_due: 0, clean_pass_streak: 1, streak_target: 3 });
  });

  it('a miss after the gate resets the streak; nothing_due neither counts nor breaks it', () => {
    const input = assembleGate(REVIEW, REVIEW.recorded_at).input;
    // Week 9: a proposal filed before Tue 12-01 and decided a day late turns the clean pass into a miss.
    const late = { entry_id: 'PT-TEST-001', field: 'F2', proposed_at: '2026-11-30T12:00:00Z', decided_at: '2026-12-03T12:00:00Z', decision: 'confirmed' };
    const missed = buildGateReport({ ...input, proposals: [...input.proposals, late] }, { through_week: 12 });
    expect(missed.weeks[8].tuesday.status).toBe('missed');
    expect(missed.after_gate).toMatchObject({ missed: 1, clean_pass_streak: 0 });
    // The weeks 1–8 cells are untouched by a week-9 miss.
    expect(missed.gate.tuesday_passes).toEqual({ value: { done: 6, counted: 7, nothing_due: 1 } });
  });

  it('through_week below 8 is read as 8', () => {
    const r = buildGateReport(assembleGate(REVIEW, REVIEW.recorded_at).input, { through_week: 3 });
    expect(r.weeks).toHaveLength(8);
    expect(r.after_gate).toBeUndefined();
  });
});
