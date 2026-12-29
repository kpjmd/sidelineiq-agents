import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(() => ({ messages: { create } })),
}));
vi.mock('../src/utils/skill-loader.js', () => ({
  loadSkillContext: vi.fn(async () => ({ core: 'core', rtpTables: 'tables', sportReference: null })),
}));
const callTool = vi.fn();
vi.mock('../src/utils/mcp-client-manager.js', async (original) => ({
  ...(await original<object>()),
  callTool: (...args: unknown[]) => callTool(...args),
}));

import {
  buildPositionLine,
  findPositionMismatch,
  rosterPositionFor,
  statedPositions,
} from '../src/agents/injury-intelligence/athlete-position.js';
import { processDeepDive, processInjuryEvent } from '../src/agents/injury-intelligence/agent.js';
import { lookupPositions } from '../src/monitoring/deep-dive-scheduler.js';
import { shouldForcePositionReview } from '../src/monitoring/poller.js';
import type { ClassificationResult } from '../src/types.js';

const HEIGHT =
  'San Francisco 49ers wide receiver Romello Height has been ruled out for the final two regular-season games.';

describe('findPositionMismatch', () => {
  // Wording from published posts.
  it.each([
    [HEIGHT, 'Romello Height', 'DE', 'wide receiver'],
    ['Ravens RB Tyler Loop Placed on IR With Groin Injury', 'Tyler Loop', 'PK', 'RB'],
    ['Colton Hood, a Giants tight end, faces a different demand profile', 'Colton Hood', 'CB', 'tight end'],
    ['Kris Jenkins Jr. (WR, Detroit Lions) is listed as Questionable', 'Kris Jenkins Jr.', 'DT', 'WR'],
    ['As a WR, Jenkins operates in a role where ankle stability matters', 'Kris Jenkins Jr.', 'DT', 'WR'],
    ['The ankle is sprained. For a wide receiver, ankle health is demand-critical.', 'Kris Jenkins Jr.', 'DT', 'wide receiver'],
    ['Packers TE Zach Bako-Bewele Out for Season', 'Zach Bako-Bewele', 'OT', 'TE'],
  ])('flags %s', (text, name, roster, stated) => {
    expect(findPositionMismatch(text, name, 'NFL', roster)?.stated).toBe(stated);
  });

  it.each([
    ['Eagles defensive end Jonathan Greenard is out', 'Jonathan Greenard', 'LB'],
    ['Bears cornerback Coby Bryant is out', 'Coby Bryant', 'S'],
    ['Nnamdi Madubuike is out. Madubuike is a defensive lineman', 'Nnamdi Madubuike', 'DT'],
    ['Browns left tackle Joe Alt is out', 'Joe Alt', 'OT'],
  ])('accepts the naming variant in %s', (text, name, roster) => {
    expect(statedPositions(text, name, 'NFL')).toHaveLength(1);
    expect(findPositionMismatch(text, name, 'NFL', roster)).toBeNull();
  });

  it.each([
    "Mahomes' sprint load is lower than a wide receiver or running back.",
    'Hamstring health is critical, the same way it is for a wide receiver, so watch Mahomes.',
    'Mahomes was hit by linebacker Patrick Queen.',
  ])('ignores a comparison or another player: %s', (text) => {
    expect(findPositionMismatch(text, 'Patrick Mahomes', 'NFL', 'QB')).toBeNull();
  });

  it('does not credit a sentence opener to one athlete in a multi-athlete post', () => {
    const text = 'Three players are out. For a wide receiver, the ankle matters.';
    expect(findPositionMismatch(text, 'Colton Hood', 'NFL', 'CB')).not.toBeNull();
    expect(findPositionMismatch(text, 'Colton Hood', 'NFL', 'CB', { singleAthlete: false })).toBeNull();
  });

  it('never fires on an unknown roster position or an unchecked sport', () => {
    expect(findPositionMismatch(HEIGHT, 'Romello Height', 'NFL', null)).toBeNull();
    expect(findPositionMismatch(HEIGHT, 'Romello Height', 'NFL', 'offense')).toBeNull();
    expect(findPositionMismatch('Arsenal forward Bukayo Saka is out', 'Bukayo Saka', 'PREMIER_LEAGUE', 'D')).toBeNull();
  });

  it('treats only guard vs center as an NBA contradiction', () => {
    expect(findPositionMismatch('Suns center Devin Booker is out', 'Devin Booker', 'NBA', 'G')).not.toBeNull();
    expect(findPositionMismatch('Suns forward Devin Booker is out', 'Devin Booker', 'NBA', 'G')).toBeNull();
  });
});

describe('rosterPositionFor', () => {
  const player = { full_name: 'Romello Height', confidence: 'exact' as const, position: 'DE' };
  it('returns the position of the athlete being written about', () => {
    expect(rosterPositionFor(player, 'Romello Height')).toBe('DE');
  });
  it('returns null for name drift, an ambiguous player, no player and an older mcp', () => {
    expect(rosterPositionFor(player, 'Mykel Williams')).toBeNull();
    expect(rosterPositionFor({ ...player, confidence: 'ambiguous' }, 'Romello Height')).toBeNull();
    expect(rosterPositionFor(null, 'Romello Height')).toBeNull();
    expect(rosterPositionFor({ ...player, position: undefined }, 'Romello Height')).toBeNull();
  });
});

describe('shouldForcePositionReview', () => {
  const post = { headline: 'h', clinical_summary: HEIGHT, athlete_name: 'Romello Height', sport: 'NFL' as const };
  it('forces review and names both positions', () => {
    expect(shouldForcePositionReview(post, 'DE', '')).toMatchObject({
      force: true,
      detail: 'post says wide receiver, roster says defensive end',
    });
  });
  it('downgrades through MD_REVIEW_ANNOTATE_ONLY_CODES', () => {
    expect(shouldForcePositionReview(post, 'DE', 'position_mismatch')).toMatchObject({ force: false, annotate: true });
  });
  it('stays quiet when they agree', () => {
    expect(shouldForcePositionReview(post, 'WR', '').fires).toBe(false);
  });
});

describe('the writing prompts', () => {
  const RTP = {
    min_weeks: 1, max_weeks: 6, probability_week_2: 0.4, probability_week_4: 0.8, probability_week_8: 0.9, confidence: 0.6,
  };
  const emit = (clinical_summary: string) =>
    create.mockResolvedValue({
      content: [{
        type: 'tool_use', id: 't', name: 'emit_injury_post',
        input: {
          injury_type: 'MCL sprain', injury_severity: 'MODERATE', content_type: 'BREAKING',
          headline: 'h', clinical_summary, return_to_play: RTP, confidence: 0.8,
        },
      }],
    });
  const prompt = (): string => create.mock.calls[0][0].messages[0].content;
  const classified = {
    is_injury_event: true, confidence: 0.9, sport: 'NFL', athlete_name: 'Romello Height',
    team: 'San Francisco 49ers', injury_description: 'MCL sprain', content_type: 'BREAKING', is_new: true,
    raw_event: {
      athlete_name: 'Romello Height', sport: 'NFL', team: 'San Francisco 49ers', injury_description: 'MCL sprain',
      source_url: 'https://example.com', reported_at: new Date('2026-12-29T00:50:00Z'),
    },
  } as ClassificationResult;

  beforeEach(() => {
    create.mockReset();
    callTool.mockReset();
  });

  it('carries the roster position', async () => {
    emit('s');
    await processInjuryEvent(classified, undefined, undefined, 'DE');
    expect(prompt()).toContain('Position: defensive end (from the team roster, authoritative)');
  });

  it('tells the model to state none when it is unknown, and says nothing for UFC', async () => {
    emit('s');
    await processInjuryEvent(classified);
    expect(prompt()).toContain('Position: not confirmed. Do not state or imply');
    expect(buildPositionLine('UFC', null)).toBe('');
  });

  it('lists each DEEP_DIVE athlete with a position and flags a contradiction', async () => {
    emit('Colton Hood, a Giants tight end, dislocated a finger.');
    const post = await processDeepDive({
      injury_type: 'finger dislocation', sport: 'NFL', count: 2,
      athletes: ['Romello Height', 'Colton Hood'], teams: ['San Francisco 49ers', ''], positions: ['DE', 'CB'],
    });
    expect(prompt()).toContain('1. Romello Height (San Francisco 49ers, defensive end)');
    expect(prompt()).toContain('2. Colton Hood (cornerback)');
    expect(post?.md_review_flags?.[0]).toBe('position_mismatch(Colton Hood: post says tight end, roster says cornerback)');
  });

  it('degrades a failed DEEP_DIVE lookup to unknown', async () => {
    callTool
      .mockResolvedValueOnce({
        content: [{ text: JSON.stringify({ resolved: true, player: { full_name: 'A B', confidence: 'normalized', position: 'QB' } }) }],
      })
      .mockResolvedValueOnce({ isError: true, content: [{ text: 'boom' }] })
      .mockResolvedValueOnce({ content: [{ text: JSON.stringify({ resolved: false, player: null }) }] });
    expect(await lookupPositions({ sport: 'NFL', athletes: ['A B', 'C D', 'E F'] })).toEqual(['QB', null, null]);
  });
});
