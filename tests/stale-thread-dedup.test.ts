/** The 21-day miss falls through to an older open thread, and still publishes. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/mcp-client-manager.js', () => ({
  callTool: vi.fn(),
  callToolWithRetry: vi.fn(),
  isServerAvailable: vi.fn(() => true),
}));
vi.mock('../src/monitoring/return-watch.js', () => ({ maybeProposeReturnWatch: vi.fn() }));
vi.mock('../src/monitoring/return-detector.js', () => ({ loadGames: vi.fn() }));

import { callTool } from '../src/utils/mcp-client-manager.js';
import { checkForExisting } from '../src/monitoring/deduplicator.js';
import { loadGames } from '../src/monitoring/return-detector.js';
import type { RawInjuryEvent } from '../src/types.js';

const OLD = 'a14fb210-6972-45ce-a347-439793c9d3c3';
const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
const event = {
  sport: 'NBA', athlete_name: 'Anthony Edwards', team: 'Minnesota Timberwolves',
  injury_description: "Edwards (knee) has been ruled out for Monday's game against the Suns.",
  reported_at: new Date('2026-12-20T22:56:00Z'), source_url: 'https://site.api.espn.com/x', espn_athlete_id: '4594268',
} as RawInjuryEvent;
const context = {
  resolvedPlayer: { player_id: 'p', confidence: 'exact' },
  metadata: { primary_body_part: 'knee', laterality: 'RIGHT', injury_type_hint: 'surgery' },
  isUpdate: false,
} as never;

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(callTool).mockReset().mockImplementation(async (_s, tool, args) => {
    const a = args as { recency_days?: number };
    if (tool === 'web_find_matching_entity') {
      return text(a.recency_days === 21
        ? { matched: false, entity_id: null }
        : { matched: true, entity_id: OLD, canonical_post_id: 'post', body_part: 'knee', laterality: 'RIGHT' });
    }
    if (tool === 'web_thread_get') {
      return text({ entity: { status: 'ACTIVE', body_part: 'knee', injury_date: '2026-10-27', injury_date_confidence: 'probable' }, updates: [] });
    }
    return text({});
  });
  vi.mocked(loadGames).mockResolvedValue({ games: [{ date: '2026-10-26' }], unknown_labels: [] } as never);
});

describe('stale-thread reuse in dedup', () => {
  it('returns the October thread and lets the report through', async () => {
    expect(await checkForExisting(event, context)).toMatchObject({
      isDuplicate: false, entityId: OLD, existingPostId: 'post', decision: 'entity_stale_reuse',
    });
  });
  it('misses as before when he has played since, and when switched off', async () => {
    vi.mocked(loadGames).mockResolvedValue({ games: [{ date: '2026-12-10' }], unknown_labels: [] } as never);
    expect((await checkForExisting(event, context)).decision).toBe('entity_miss');
    vi.stubEnv('STALE_THREAD_REUSE_MODE', 'off');
    expect((await checkForExisting(event, context)).decision).toBe('entity_miss');
    vi.unstubAllEnvs();
  });
});
