import { describe, expect, it } from 'vitest';
import { defaultCardWindow, windowFromDate, xPostInstant } from '../src/ledger/card-window.js';
import { buildResolutionCardText } from '../src/ledger/card-text.js';

// The real cards and real confirmation instants, December 2026.
const CARDS = {
  cards: [
    { tuesday: '2026-12-08', x_post_id: '2130471356219183161' },
    { tuesday: '2026-12-15', x_post_id: '2132942756674675188' },
    { tuesday: '2026-12-22', x_post_id: '2135539833296900382' },
  ],
};
const CONFIRMED: Array<[string, string, string]> = [
  ['PT-2026-038', 'F1', '2026-12-09T01:01:07.024Z'], // Tue 12-08, 20:01 ET: on the 12-08 card
  ['PT-2026-004', 'F4', '2026-12-09T01:02:40.493Z'],
  ['PT-2026-039', 'F1', '2026-12-15T01:16:03.118Z'],
  ['PT-2026-007', 'F5', '2026-12-15T20:40:06.932Z'], // 16 minutes before the 12-15 card
  ['PT-2026-042', 'F1', '2026-12-17T01:25:08.226Z'],
  ['PT-2026-006', 'F5', '2026-12-22T17:52:50.786Z'],
];
const rows = CONFIRMED.map(([entry_id, field, confirmed_at]) => ({ entry_id, field, status: 'void', void_reason: 'traded', outcome: null, confirmed_at }));
const on = (w: Parameters<typeof buildResolutionCardText>[2]) =>
  buildResolutionCardText([], rows as never, w).split('\n').filter((l) => l.startsWith('PT-')).map((l) => l.slice(0, 14).trim());

describe('resolution card window', () => {
  it('reads the posting instant out of the X id', () => {
    expect(xPostInstant('2130471356219183161')).toBe('2026-12-09T01:15:28.223Z'); // X says 01:15:28
    expect(xPostInstant('2132942756674675188')).toBe('2026-12-15T20:55:56.008Z');
    expect(() => xPostInstant('nope')).toThrow();
  });

  it('puts every resolution on exactly one card, evening passes included', () => {
    const c15 = on(defaultCardWindow({ cards: CARDS.cards.slice(0, 1) }, '2026-12-15'));
    const c22 = on(defaultCardWindow({ cards: CARDS.cards.slice(0, 2) }, '2026-12-22'));
    expect(c22).toEqual(['PT-2026-006 · ', 'PT-2026-042 · '].map((s) => s.trim()));
    expect(c15).toEqual(expect.arrayContaining(['PT-2026-007 ·', 'PT-2026-039 ·']));
    expect(c15.filter((l) => /-(038|004) /.test(l))).toEqual([]);
  });

  it("regenerating a card after it is listed gives the same card; the next day's starts after it", () => {
    expect(defaultCardWindow(CARDS, '2026-12-22').previous_card_id).toBe('2132942756674675188');
    expect(defaultCardWindow(CARDS, '2026-12-29').previous_card_id).toBe('2135539833296900382');
  });

  it('an explicit date is midnight in New York, not UTC', () => {
    expect(windowFromDate('2026-12-09').from).toBe('2026-12-09T05:00:00.000Z');
    expect(on('2026-12-09')).not.toContain('PT-2026-038 ·');
  });

  it('falls back to seven days when no earlier card can be read', () => {
    for (const file of [null, {}, { cards: [] }, { cards: [{ tuesday: '2026-12-15', x_post_id: 'abc' }] }]) {
      expect(defaultCardWindow(file, '2026-12-22')).toMatchObject({ source: 'last_7_days', since: '2026-12-15' });
    }
  });
});
