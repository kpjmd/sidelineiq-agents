/**
 * Injury Desk shortlist: proposes the best few recent injuries as desk
 * candidates ahead of each Arthrokinetix newsletter issue.
 *
 * Until this existed NOTHING proposed a NEW_POST candidate. The score ran only
 * behind the MD's Promote button, so all 7 candidates ever filed were manual.
 *
 * It PROPOSES and nothing else: the MD accepts, writes, attests and publishes.
 *
 * Cadence. Issues are every 14 days from DESK_SHORTLIST_ANCHOR_DATE (issue 001,
 * Tue 2026-12-15). The window opens five days earlier, on the Thursday, and the
 * first hourly tick inside it runs. The issue date is claimed in social_state
 * BEFORE proposing: a run that proposed and then failed to record itself would
 * add another batch every hour. If nothing could be filed, the claim is released.
 *
 * Every read precedes the first write, and any read that fails or is truncated
 * aborts with nothing written. An unread candidate list must never look empty:
 * the upsert would overwrite an open Return Watch proposal.
 */
import { callTool, isServerAvailable } from '../utils/mcp-client-manager.js';
import { isMCPError, extractMCPErrorMessage } from '../utils/publishing-pipeline.js';
import { readSocialState } from '../utils/social-state.js';
import { listAllPosts } from '../utils/web-posts.js';
import { loadSignificanceData, lookupAthleteTier } from '../agents/injury-intelligence/significance.js';
import { refreshTierSnapshotsIfStale } from '../agents/injury-intelligence/tier-snapshots.js';
import type { SportKey } from '../types.js';
import { athleteKey, rankShortlist, type ShortlistPick, type ShortlistPost } from './desk-shortlist-ranking.js';

export const DESK_SHORTLIST_STATE_KEY = 'desk_shortlist_last_issue';
export const SHORTLIST_MAX = 5;
export const SHORTLIST_MIN = 3;
const ISSUE_INTERVAL_DAYS = 14;
const LEAD_DAYS = 5;
const HISTORY_DAYS = 120;
const DISMISSED_COOLDOWN_DAYS = 60;
const PROMOTED_COOLDOWN_DAYS = 180;
const CANDIDATE_PAGE_LIMIT = 500;
const DAY_MS = 86_400_000;
const DEFAULT_ANCHOR = '2026-12-15';
const STARTUP_DELAY_MS = 5 * 60 * 1000;
const TICK_MS = 60 * 60 * 1000;

export type ShortlistMode = 'off' | 'shadow' | 'on';

export function shortlistMode(): ShortlistMode {
  const raw = (process.env.DESK_SHORTLIST_MODE ?? 'on').trim().toLowerCase();
  if (raw === 'on' || raw === 'off' || raw === 'shadow') return raw;
  console.warn(`[DeskShortlist] unknown DESK_SHORTLIST_MODE "${raw}", using shadow`);
  return 'shadow';
}

function lookbackDays(): number {
  const n = parseInt(process.env.DESK_SHORTLIST_LOOKBACK_DAYS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function anchorDate(): string {
  const raw = process.env.DESK_SHORTLIST_ANCHOR_DATE?.trim();
  if (!raw) return DEFAULT_ANCHOR;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw) && Number.isFinite(Date.parse(raw))) return raw;
  console.warn(`[DeskShortlist] bad DESK_SHORTLIST_ANCHOR_DATE "${raw}", using ${DEFAULT_ANCHOR}`);
  return DEFAULT_ANCHOR;
}

/** The issue whose window (five days before, up to the day itself) is open now
 *  in New York, or null between windows. */
export function dueIssue(now: Date, anchor: string = anchorDate()): string | null {
  const today = Date.parse(now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
  const step = ISSUE_INTERVAL_DAYS * DAY_MS;
  const n = Math.max(0, Math.floor((today - Date.parse(anchor)) / step) + 1);
  const issue = Date.parse(anchor) + n * step;
  return today >= issue - LEAD_DAYS * DAY_MS ? new Date(issue).toISOString().slice(0, 10) : null;
}

export interface CandidateRow {
  entity_id: string;
  status: string;
  candidate_kind: string;
  athlete_name: string | null;
  sport: string | null;
  proposed_at: string;
  decided_at: string | null;
}

function parse<T>(raw: unknown, tool: string): T {
  if (isMCPError(raw)) throw new Error(`${tool}: ${extractMCPErrorMessage(raw)}`);
  const text = (raw as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
  if (!text) throw new Error(`${tool}: empty response`);
  return JSON.parse(text) as T;
}

/** Does this earlier candidate rule its thread (and its athlete) out? */
function stillBlocks(c: CandidateRow, now: Date): boolean {
  if (c.status === 'PROPOSED' || c.status === 'ACCEPTED') return true;
  const decided = Date.parse(c.decided_at ?? c.proposed_at);
  if (!Number.isFinite(decided)) return true;
  const days = c.status === 'DISMISSED' ? DISMISSED_COOLDOWN_DAYS : PROMOTED_COOLDOWN_DAYS;
  return now.getTime() - decided < days * DAY_MS;
}

export interface PlannedCandidate extends ShortlistPick {
  entity_id: string;
}

export interface ShortlistPlan {
  picks: PlannedCandidate[];
  /** Everything ranked, for the dry run. */
  ranked: ShortlistPick[];
  slots: number;
  skipped: Array<{ athlete: string; reason: string }>;
}

/** Decide the shortlist. Reads only; throws when any read cannot answer. */
export async function planDeskShortlist(now: Date = new Date()): Promise<ShortlistPlan> {
  await loadSignificanceData();
  await refreshTierSnapshotsIfStale();

  const candidates = parse<{ candidates?: CandidateRow[] }>(
    await callTool('web', 'web_list_candidates', { limit: CANDIDATE_PAGE_LIMIT }),
    'web_list_candidates',
  ).candidates;
  if (!Array.isArray(candidates)) throw new Error('web_list_candidates: no candidates array');
  if (candidates.length >= CANDIDATE_PAGE_LIMIT) throw new Error('web_list_candidates: page is full');

  const { posts, truncated } = await listAllPosts<ShortlistPost>(
    {},
    { stopWhenOlderThan: now.getTime() - HISTORY_DAYS * DAY_MS, maxPages: 60 },
  );
  if (truncated) throw new Error('web_list_posts: scan truncated');

  // Picks the MD has not decided on yet still count, down to a floor of three
  // new ones, so the queue neither floods nor stalls.
  const open = candidates.filter((c) => c.status === 'PROPOSED' && c.candidate_kind === 'NEW_POST').length;
  const slots = Math.max(SHORTLIST_MIN, SHORTLIST_MAX - open);

  const blocking = candidates.filter((c) => stillBlocks(c, now));
  const blockedAthletes = new Set(blocking.filter((c) => c.athlete_name && c.sport).map((c) => athleteKey(c.sport, c.athlete_name)));
  // A Return Watch row or a manual one with no source post carries no sport.
  const blockedNames = new Set(blocking.filter((c) => c.athlete_name && !c.sport).map((c) => athleteKey('', c.athlete_name)));
  const blockedEntities = new Set(blocking.map((c) => c.entity_id));

  const ranked = rankShortlist(posts, {
    now,
    lookbackDays: lookbackDays(),
    tierOf: (name, sport) => lookupAthleteTier(name, sport as SportKey).tier,
  });

  const picks: PlannedCandidate[] = [];
  const skipped: ShortlistPlan['skipped'] = [];
  const labels = new Set<string>();
  for (const pick of ranked) {
    if (picks.length >= slots) break;
    const athlete = pick.post.athlete_name;
    if (blockedAthletes.has(athleteKey(pick.post.sport, athlete)) || blockedNames.has(athleteKey('', athlete))) {
      skipped.push({ athlete, reason: 'already a candidate' });
      continue;
    }
    // One per injury type: three ACL tears are one newsletter subject.
    if (labels.has(pick.label)) {
      skipped.push({ athlete, reason: `${pick.label} already on the shortlist` });
      continue;
    }
    const entity = parse<{ entity: { id: string; status: string } | null }>(
      await callTool('web', 'web_get_entity_for_post', { post_id: pick.post.id }),
      'web_get_entity_for_post',
    ).entity;
    if (!entity || entity.status === 'VOID') {
      skipped.push({ athlete, reason: entity ? 'thread is VOID' : 'post has no injury thread' });
      continue;
    }
    if (blockedEntities.has(entity.id)) {
      skipped.push({ athlete, reason: 'thread already a candidate' });
      continue;
    }
    labels.add(pick.label);
    picks.push({ ...pick, entity_id: entity.id });
  }
  return { picks, ranked, slots, skipped };
}

function logPlan(plan: ShortlistPlan, tag: string): void {
  for (const p of plan.picks) {
    console.log(`[DeskShortlist] ${tag} score=${p.score} ${p.post.athlete_name} (${p.post.sport}) ${p.reasons[0]}`);
  }
  console.log(
    `[DeskShortlist] ${tag} ranked=${plan.ranked.length} slots=${plan.slots} picked=${plan.picks.length} skipped=${plan.skipped.length}`,
  );
}

/** File the picks as PROPOSED candidates. One failure never stops the rest. */
export async function fileDeskShortlist(plan: ShortlistPlan): Promise<{ filed: number; failed: number }> {
  let filed = 0;
  let failed = 0;
  for (const p of plan.picks) {
    try {
      parse(
        await callTool('web', 'web_propose_candidate', {
          entity_id: p.entity_id,
          source_post_id: p.post.id,
          promotion_score: p.score,
          reasons: p.reasons,
          proposed_by: 'system',
        }),
        'web_propose_candidate',
      );
      filed++;
    } catch (err) {
      failed++;
      console.error(
        `[DeskShortlist] PROPOSE FAILED ${p.post.sport} ${p.post.athlete_name} at=${new Date().toISOString()}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { filed, failed };
}

async function writeState(value: string): Promise<void> {
  parse(
    await callTool('web', 'web_set_social_state', { key: DESK_SHORTLIST_STATE_KEY, value }),
    'web_set_social_state',
  );
}

export type ShortlistRunStatus = 'off' | 'not_due' | 'already_ran' | 'shadow' | 'filed' | 'failed' | 'unavailable';

/** Shadow writes no state, so it remembers here instead of re-logging hourly. */
let shadowedIssue: string | null = null;

/** One scheduled tick. Never throws. */
export async function runDeskShortlistIfDue(now: Date = new Date()): Promise<ShortlistRunStatus> {
  const mode = shortlistMode();
  if (mode === 'off') return 'off';
  const issue = dueIssue(now);
  if (!issue) return 'not_due';
  if (mode === 'shadow' && shadowedIssue === issue) return 'already_ran';
  if (!isServerAvailable('web')) return 'unavailable';

  try {
    const state = readSocialState(await callTool('web', 'web_get_social_state', { key: DESK_SHORTLIST_STATE_KEY }));
    if (state.status === 'unreadable') throw new Error(`state unreadable: ${state.reason}`);
    const last = state.status === 'value' ? state.value : '';
    if (last === issue) return 'already_ran';

    const plan = await planDeskShortlist(now);
    logPlan(plan, `issue=${issue} mode=${mode}`);
    if (mode === 'shadow') {
      shadowedIssue = issue;
      return 'shadow';
    }

    await writeState(issue);
    const { filed, failed } = await fileDeskShortlist(plan);
    console.log(`[DeskShortlist] issue=${issue} filed=${filed} failed=${failed}`);
    if (filed === 0 && failed > 0) {
      await writeState(last || 'none');
      return 'failed';
    }
    return 'filed';
  } catch (err) {
    console.error(`[DeskShortlist] RUN FAILED issue=${issue} at=${now.toISOString()}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

let timer: NodeJS.Timeout | null = null;
let stopped = false;

function schedule(ms: number): void {
  if (stopped) return;
  timer = setTimeout(() => {
    void runDeskShortlistIfDue().finally(() => schedule(TICK_MS));
  }, ms);
}

export function startDeskShortlist(): void {
  if (shortlistMode() === 'off') {
    console.log('[DeskShortlist] DESK_SHORTLIST_MODE=off, not started');
    return;
  }
  stopped = false;
  console.log(`[DeskShortlist] Starting mode=${shortlistMode()} anchor=${anchorDate()}`);
  schedule(STARTUP_DELAY_MS);
}

export function stopDeskShortlist(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}

export function _resetDeskShortlistForTesting(): void {
  shadowedIssue = null;
}
