import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  blockers,
  expectedAfter,
  newYorkDate,
  parseCorrection,
  verifyAfter,
} from '../src/scripts/correct-published-post.js';
import { selectPostsToRepublish, type ApprovedPost } from '../src/monitoring/approval-sync.js';

// Recorded from web_get_post on 2026-12-21, before the correction.
const before = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/injury-post-published-row.json'), 'utf8'),
) as Record<string, unknown>;
const DIR = resolve(__dirname, '../data/post-corrections');
const load = (f: string) => parseCorrection(readFileSync(resolve(DIR, f), 'utf8'));
const edwards = load('2026-12-21-anthony-edwards.json');

const after = {
  ...before,
  ...expectedAfter(edwards, before),
  rtp_probability_week_2: '0.030',
  rtp_probability_week_4: '0.250',
  rtp_probability_week_8: '0.750',
  version: 3,
  correction_count: 1,
  corrected_at: '2026-12-22T03:00:00.000Z',
  updated_at: '2026-12-22T03:00:00.000Z',
};

describe('correct-published-post', () => {
  it('parses every committed correction file', () => {
    for (const f of readdirSync(DIR)) expect(() => load(f)).not.toThrow();
  });

  it('refuses a bad file', () => {
    const bad = (patch: object) => () => parseCorrection(JSON.stringify({ ...edwards, ...patch }));
    expect(bad({ correction_note: ' ' })).toThrow('correction_note');
    expect(bad({ expected_version: undefined })).toThrow('expected_version');
    expect(bad({ fields: { status: 'REJECTED' } })).toThrow('status is not correctable');
    expect(bad({ fields: { headline: 'x'.repeat(121) } })).toThrow('headline');
  });

  it('blocks on status, version and the wrong day', () => {
    expect(blockers(edwards, before, '2026-12-21')).toEqual([]);
    expect(blockers(edwards, { ...before, version: 3 }, '2026-12-21')[0]).toContain('already applied');
    expect(blockers(edwards, { ...before, status: 'REJECTED' }, '2026-12-21')).toHaveLength(1);
    expect(blockers(edwards, before, '2026-12-22')[0]).toContain('recompute');
  });

  it('reads the day in New York', () => {
    expect(newYorkDate(new Date('2026-12-22T04:59:00Z'))).toBe('2026-12-21');
    expect(newYorkDate(new Date('2026-12-22T05:01:00Z'))).toBe('2026-12-22');
  });

  it('puts the note first', () => {
    expect(String(expectedAfter(edwards, before).clinical_summary).startsWith(edwards.correction_note)).toBe(true);
  });

  it('passes a clean read-back and catches anything else that moved', () => {
    expect(verifyAfter(edwards, before, after)).toEqual([]);
    expect(verifyAfter(edwards, before, { ...after, twitter_id: '1' })).toEqual(['twitter_id changed and must not have']);
    expect(verifyAfter(edwards, before, { ...after, slug: 'x' })).toHaveLength(1);
    expect(verifyAfter(edwards, before, { ...after, return_to_play_max_weeks: 78 })).toHaveLength(1);
    expect(verifyAfter(edwards, before, { ...after, version: 2 })).toHaveLength(1);
  });

  it('leaves the corrected post ineligible for ApprovalSync, with every type allowed', () => {
    const prior = process.env.APPROVAL_SYNC_CONTENT_TYPES;
    process.env.APPROVAL_SYNC_CONTENT_TYPES = 'TRACKING,BREAKING,DEEP_DIVE,CONFLICT_FLAG';
    try {
      const now = Date.parse('2026-12-22T04:00:00Z');
      expect(selectPostsToRepublish([after as unknown as ApprovedPost], now, null).pending).toEqual([]);
      // The social ids are what protects it: the same row without them is eligible.
      const hashless = { ...after, twitter_id: null, farcaster_hash: null } as unknown as ApprovedPost;
      expect(selectPostsToRepublish([hashless], now, null).pending).toHaveLength(1);
    } finally {
      if (prior === undefined) delete process.env.APPROVAL_SYNC_CONTENT_TYPES;
      else process.env.APPROVAL_SYNC_CONTENT_TYPES = prior;
    }
  });
});
