import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const callTool = vi.fn();
vi.mock('../src/utils/mcp-client-manager.js', () => ({
  callTool: (...a: unknown[]) => callTool(...a),
  isServerAvailable: () => true,
}));
vi.mock('../src/agents/injury-intelligence/tier-snapshots.js', () => ({ refreshTierSnapshotsIfStale: vi.fn() }));
vi.mock('../src/agents/injury-intelligence/significance.js', () => ({
  loadSignificanceData: vi.fn(),
  lookupAthleteTier: () => ({ tier: 2, source: 'lookup' }),
}));

const { classifyInjury, countEpisodes, rankShortlist } = await import('../src/monitoring/desk-shortlist-ranking.js');
const { dueIssue, planDeskShortlist, runDeskShortlistIfDue, _resetDeskShortlistForTesting } = await import(
  '../src/monitoring/desk-shortlist.js'
);

const NOW = new Date('2026-12-24T17:00:00Z');
let seq = 0;
function post(over: Record<string, unknown> = {}) {
  seq++;
  return {
    id: `post-${seq}`,
    athlete_name: `Athlete ${seq}`,
    sport: 'NFL',
    injury_type: 'ACL tear',
    content_type: 'BREAKING',
    headline: '',
    clinical_summary: '',
    injury_date: '2026-12-18',
    created_at: '2026-12-20T00:00:00Z',
    status: 'PUBLISHED',
    subject_kind: null,
    ...over,
  };
}
const rank = (posts: ReturnType<typeof post>[], tier: 1 | 2 | 3 = 2) =>
  rankShortlist(posts, { now: NOW, lookbackDays: 30, tierOf: () => tier });

describe('classifyInjury', () => {
  // Real injury_type strings from the live corpus.
  it.each([
    ['Quadriceps tendon tear (Grade inferred)', 'quadriceps tendon rupture'],
    ['Hamstring rupture (Grade 3), left — surgical repair planned', 'hamstring rupture'],
    ['UCL sprain, throwing elbow (Grade unconfirmed)', 'elbow UCL injury'],
    ['Stinger (brachial plexus traction injury)', 'stinger'],
    ['Ruptured triceps tendon (Grade 3)', 'biceps or triceps tendon rupture'],
    ['ACL and MCL tear, left knee (combined ligament injury)', 'ACL tear'],
    ['Bi-malleolar/lower leg fracture — right tibia and fibula (surgical repair)', 'tibia or bimalleolar fracture'],
  ])('%s', (type, label) => expect(classifyInjury(type)?.label).toBe(label));

  it.each([
    'Hamstring strain, Grade 1–2 (inferred)',
    'Concussion',
    'Knee contusion (bone bruise), left knee',
    'Achilles tendinitis (left)',
    'Illness (unspecified)',
    'Undisclosed injury — IR placement (injury type and procedure not specified)',
  ])('has no class: %s', (type) => expect(classifyInjury(type)).toBeNull());
});

describe('rankShortlist', () => {
  it('ranks a tier-2 tendon rupture and drops a tier-1 hamstring strain', () => {
    const picks = rankShortlist(
      [post({ athlete_name: 'Star', injury_type: 'Hamstring strain' }), post({ athlete_name: 'Horn', injury_type: 'Quadriceps tendon tear' })],
      { now: NOW, lookbackDays: 30, tierOf: (n) => (n === 'Star' ? 1 : 2) },
    );
    expect(picks.map((p) => p.post.athlete_name)).toEqual(['Horn']);
  });

  it('counts recurrence and a later IR post for a stinger', () => {
    const b = { athlete_name: 'Barkley', injury_type: 'Stinger' };
    const [pick] = rank(
      [
        post({ ...b, injury_date: '2026-09-20', created_at: '2026-09-21T00:00:00Z' }),
        post({ ...b, injury_date: '2026-11-26', created_at: '2026-11-28T00:00:00Z' }),
        post({ ...b, injury_type: 'Undisclosed injury — IR placement', created_at: '2026-12-24T02:00:00Z' }),
      ],
      1,
    );
    expect(pick.score).toBe(75);
    expect(pick.post.injury_type).toBe('Stinger');
    expect(pick.reasons[0]).toContain('2 separate episodes');
  });

  it('does not call two dates for one ACL tear a recurrence', () => {
    const a = { athlete_name: 'P' };
    const [pick] = rank([post({ ...a, injury_date: '2026-10-01', created_at: '2026-10-02T00:00:00Z' }), post(a)]);
    expect(pick.score).toBe(45 + 18);
  });

  it('puts a new injury above a year-old one of the same class and tier', () => {
    const picks = rank([
      post({ athlete_name: 'Old', injury_date: '2025-12-14', created_at: '2026-12-22T00:00:00Z' }),
      post({ athlete_name: 'New' }),
    ]);
    expect(picks.map((p) => p.post.athlete_name)).toEqual(['New', 'Old']);
    expect(picks[1].reasons).toContain('old injury (-15)');
  });

  it('ignores unpublished, type-led, out-of-window and future posts', () => {
    expect(
      rank([
        post({ status: 'REJECTED' }),
        post({ status: 'PENDING_REVIEW' }),
        post({ subject_kind: 'INJURY_TYPE' }),
        post({ created_at: '2026-11-01T00:00:00Z' }),
        post({ created_at: '2026-12-25T00:00:00Z' }),
        post({ sport: 'PREMIER_LEAGUE' }),
      ]),
    ).toEqual([]);
  });

  it('does not read "not season-ending" as season-ending', () => {
    const [pick] = rank([post({ clinical_summary: 'The team said it is not season-ending.' })]);
    expect(pick.reasons).toContain('story (+0)');
  });
});

it('countEpisodes merges close dates and skips missing ones', () => {
  expect(countEpisodes(['2026-11-26', null, '2026-11-27T00:00:00Z', '2026-09-20'])).toBe(2);
  expect(countEpisodes([])).toBe(0);
});

describe('dueIssue', () => {
  it.each([
    ['2026-12-23T20:00:00Z', null],
    // 04:30Z Thursday is still Wednesday evening in New York.
    ['2026-12-24T04:30:00Z', null],
    ['2026-12-24T05:30:00Z', '2026-12-29'],
    ['2026-12-28T12:00:00Z', '2026-12-29'],
    ['2026-12-29T12:00:00Z', null],
    ['2027-01-07T12:00:00Z', '2027-01-12'],
  ])('%s -> %s', (now, issue) => expect(dueIssue(new Date(now), '2026-12-15')).toBe(issue));
});

describe('planning and filing', () => {
  let candidates: Record<string, unknown>[];
  let posts: ReturnType<typeof post>[];
  let state: string | null;
  let fail: string | null;
  const reply = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
  const calls = (tool: string) => callTool.mock.calls.filter((c) => c[1] === tool);

  beforeEach(() => {
    _resetDeskShortlistForTesting();
    process.env.DESK_SHORTLIST_MODE = 'on';
    candidates = [];
    state = null;
    fail = null;
    posts = ['ACL tear', 'Jones fracture', 'Lisfranc injury', 'Patella dislocation', 'Meniscus tear', 'Rib fracture'].map((t) =>
      post({ injury_type: t }),
    );
    callTool.mockReset();
    callTool.mockImplementation(async (_s: string, tool: string, args: Record<string, unknown>) => {
      if (tool === fail) return { isError: true, content: [{ type: 'text', text: 'Error: boom' }] };
      switch (tool) {
        case 'web_list_candidates': return reply({ candidates });
        case 'web_list_posts': return reply({ posts, has_more: false, next_offset: null });
        case 'web_get_entity_for_post': return reply({ entity: { id: `ent-${args.post_id}`, status: 'ACTIVE' } });
        case 'web_get_social_state': return reply({ key: args.key, value: state });
        case 'web_set_social_state': state = args.value as string; return reply({ ok: true });
        case 'web_propose_candidate': return reply({ candidate: {} });
        default: throw new Error(`unexpected tool ${tool}`);
      }
    });
  });
  afterEach(() => { delete process.env.DESK_SHORTLIST_MODE; });

  const cand = (over: Record<string, unknown>) => ({
    entity_id: 'e', status: 'PROPOSED', candidate_kind: 'NEW_POST', athlete_name: 'X', sport: 'NFL',
    proposed_at: '2026-12-20T00:00:00Z', decided_at: null, ...over,
  });

  it('files five once per issue, as system NEW_POST proposals', async () => {
    expect(await runDeskShortlistIfDue(NOW)).toBe('filed');
    expect(calls('web_propose_candidate')).toHaveLength(5);
    expect(calls('web_propose_candidate')[0][2]).toMatchObject({ proposed_by: 'system' });
    expect(calls('web_propose_candidate')[0][2]).not.toHaveProperty('target_desk_post_id');
    expect(await runDeskShortlistIfDue(NOW)).toBe('already_ran');
    expect(calls('web_propose_candidate')).toHaveLength(5);
  });

  it('files three when undecided picks already fill the tab', async () => {
    candidates = [1, 2, 3, 4].map((n) => cand({ entity_id: `o${n}`, athlete_name: `Open ${n}` }));
    expect((await planDeskShortlist(NOW)).picks).toHaveLength(3);
  });

  it('skips athletes and threads already open or recently dismissed, not old dismissals', async () => {
    candidates = [
      cand({ athlete_name: posts[0].athlete_name }),
      cand({ entity_id: `ent-${posts[1].id}`, status: 'ACCEPTED', athlete_name: null, sport: null }),
      cand({ athlete_name: posts[2].athlete_name, status: 'DISMISSED', decided_at: '2026-12-01T00:00:00Z' }),
      cand({ athlete_name: posts[3].athlete_name, status: 'DISMISSED', decided_at: '2026-07-01T00:00:00Z' }),
      cand({ athlete_name: posts[4].athlete_name, sport: null, candidate_kind: 'RETURN_WATCH_UPDATE' }),
    ];
    const names = (await planDeskShortlist(NOW)).picks.map((p) => p.post.athlete_name);
    expect(names.sort()).toEqual([posts[3].athlete_name, posts[5].athlete_name].sort());
  });

  it('takes one athlete per injury type', async () => {
    posts = [post(), post(), post()];
    expect((await planDeskShortlist(NOW)).picks).toHaveLength(1);
  });

  it.each(['web_list_candidates', 'web_list_posts', 'web_get_entity_for_post', 'web_get_social_state'])(
    'writes nothing when %s fails',
    async (tool) => {
      fail = tool;
      expect(await runDeskShortlistIfDue(NOW)).toBe('failed');
      expect(calls('web_propose_candidate')).toHaveLength(0);
      expect(calls('web_set_social_state')).toHaveLength(0);
    },
  );

  it('proposes nothing when the claim cannot be written', async () => {
    fail = 'web_set_social_state';
    expect(await runDeskShortlistIfDue(NOW)).toBe('failed');
    expect(calls('web_propose_candidate')).toHaveLength(0);
  });

  it('releases the claim when every proposal is rejected', async () => {
    fail = 'web_propose_candidate';
    expect(await runDeskShortlistIfDue(NOW)).toBe('failed');
    expect(state).not.toBe('2026-12-29');
  });

  it('shadow writes nothing and logs once per issue', async () => {
    process.env.DESK_SHORTLIST_MODE = 'shadow';
    expect(await runDeskShortlistIfDue(NOW)).toBe('shadow');
    expect(await runDeskShortlistIfDue(NOW)).toBe('already_ran');
    expect(calls('web_propose_candidate')).toHaveLength(0);
    expect(calls('web_set_social_state')).toHaveLength(0);
  });

  it('does nothing between windows', async () => {
    expect(await runDeskShortlistIfDue(new Date('2026-12-30T12:00:00Z'))).toBe('not_due');
    expect(callTool).not.toHaveBeenCalled();
  });
});
