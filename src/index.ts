import 'dotenv/config';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { initializeMCPClients, disconnectAll, getServerStatus, callTool, isServerAvailable } from './utils/mcp-client-manager.js';
import { publishInjuryPost, publishApprovedPost, isMCPError, extractMCPErrorMessage } from './utils/publishing-pipeline.js';
import { reconstructPostContent, describeReconstructFailure } from './utils/post-content.js';
import { startPolling, stopPolling, pollSport } from './monitoring/poller.js';
import { processInjuryEvent } from './agents/injury-intelligence/agent.js';
import { startDeepDiveScheduler, stopDeepDiveScheduler } from './monitoring/deep-dive-scheduler.js';
import { startMentionMonitor, stopMentionMonitor } from './agents/social/mention-monitor-loop.js';
import { startApprovalSync, stopApprovalSync, getSocialReachReport } from './monitoring/approval-sync.js';
import { startRosterSync, stopRosterSync, syncAllRosters } from './monitoring/roster-sync.js';
import {
  startReturnDetector,
  stopReturnDetector,
  runReturnDetectCycle,
} from './monitoring/return-detector.js';
import { startMetricsSnapshot, stopMetricsSnapshot, takeMetricsSnapshot } from './monitoring/metrics-snapshot.js';
import { startDeskShortlist, stopDeskShortlist, planDeskShortlist, fileDeskShortlist } from './monitoring/desk-shortlist.js';
import {
  computePromotionScore,
  prominenceForTier,
  toPromotionGapWeeks,
  lookupAthleteTier,
  loadSignificanceData,
} from './agents/injury-intelligence/significance.js';
import { computeConflictGap } from './utils/conflict-gap.js';
import { resolveSourceTier } from './agents/injury-intelligence/fact-validator.js';
import type {
  InjuryPostContent,
  SportKey,
  RawInjuryEvent,
  ClassificationResult,
  PromotionScoreInput,
} from './types.js';
import { refreshTierSnapshotsIfStale } from './agents/injury-intelligence/tier-snapshots.js';
import { isRetiredPostStatus } from './utils/web-posts.js';
import { siteOrigin } from './config/brand.js';
import { registerLedgerAdminRoutes } from './ledger/admin-routes.js';
import { startLedgerIngest, stopLedgerIngest } from './ledger/ingest/loop.js';

const app = express();
const PORT = process.env.PORT || 3100;

app.use(express.json());

/**
 * Machine-to-machine auth for every endpoint that can spend money, write to the
 * public site, or publish under the brand. These are server-to-server
 * calls from the frontend (e.g. the approve/promote route handlers), NOT browser
 * requests — the human-facing /admin dashboard authenticates via NextAuth in the
 * frontend and never reaches this service directly. The frontend forwards
 * AGENTS_API_SECRET as a Bearer token; we re-derive and compare it here.
 *
 * Fail-closed: if AGENTS_API_SECRET is unset we refuse rather than leave the
 * endpoints open (approve triggers a live Farcaster + X publish under the brand).
 * Set the env var in both Vercel and Railway before this deploys.
 */
function requireAdminSecret(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  const expected = process.env.AGENTS_API_SECRET;
  if (!expected) {
    console.error('[Auth] AGENTS_API_SECRET not configured — refusing /admin request');
    res.status(503).json({ success: false, error: 'Admin auth not configured' });
    return;
  }
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const provided = Buffer.from(token);
  const secret = Buffer.from(expected);
  if (provided.length !== secret.length || !timingSafeEqual(provided, secret)) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }
  next();
}

// Gate by path prefix, registered before the route definitions so it runs first
// regardless of declaration order — and so any route added under one of these
// prefixes later is gated by default rather than by whoever remembers.
//
// /admin  — approve, promote, roster-sync.
// /poll   — runs the full pipeline (pollSport -> publishInjuryPost), so an open
//           one lets anyone with the Railway URL force live brand casts on
//           demand, outside the 6-hour cadence, and drain the daily publish
//           budget. Note POLLING_ENABLED=false does NOT disable this route; it
//           only skips startPolling() at boot.
// /test   — /test/publish publishes live with hardcoded values chosen to clear
//           every needsMDReview branch; /test/deep-dive takes an
//           attacker-controlled body and spends Sonnet tokens per request.
// /seed   — writes rows with status PUBLISHED and real athlete names, which
//           appear on the public site immediately, and is repeatable.
//
// Prefixes rather than a rename to /admin/*: nothing in the frontend calls
// these, but they are used by hand, and a moved path fails as a 404 that looks
// like the service being down.
for (const prefix of ['/admin', '/poll', '/test', '/seed']) {
  app.use(prefix, requireAdminSecret);
}

// Prognosis Ledger: POST /admin/ledger/publish/:id, POST /admin/ledger/reply/:id,
// GET /admin/ledger/nflverse-ids, POST /admin/ledger/ingest,
// GET /admin/ledger/scoreboard. Registered AFTER the guard above on purpose —
// tests/ledger-admin-routes.test.ts pins the order. The handlers live in
// src/ledger/admin-routes.ts so they can be unit-tested without booting this file.
registerLedgerAdminRoutes(app);

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    servers: getServerStatus(),
  });
});

app.post('/test/publish', async (_req, res) => {
  const mockContent: InjuryPostContent = {
    athlete_name: '[E2E TEST] Mock Athlete',
    sport: 'NFL',
    team: 'Test Team',
    injury_type: 'Ankle sprain',
    injury_severity: 'MINOR',
    content_type: 'BREAKING',
    headline: '[E2E TEST] Mock athlete reports mild ankle sprain in practice',
    clinical_summary:
      'This is an automated end-to-end test post from sidelineiq-agents. A Grade 1 lateral ankle sprain was reported during practice. ATFL involvement suspected. Ice, compression, and rest recommended.',
    return_to_play: {
      min_weeks: 1,
      max_weeks: 2,
      probability_week_2: 0.90,
      probability_week_4: 0.98,
      probability_week_8: 0.99,
      confidence: 0.90,
    },
    confidence: 0.90,
  };

  try {
    const result = await publishInjuryPost(mockContent);
    res.json({ success: true, result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: message });
  }
});

app.post('/test/deep-dive', async (req, res) => {
  const { athlete_name, sport, team, injury_type, injury_description } = req.body as Record<string, string>;

  if (!athlete_name || !sport || !team || !injury_type || !injury_description) {
    res.status(400).json({
      success: false,
      error: 'Required fields: athlete_name, sport, team, injury_type, injury_description',
    });
    return;
  }

  const sportKey = sport.toUpperCase().replace(/-/g, '_') as SportKey;

  const rawEvent: RawInjuryEvent = {
    athlete_name,
    sport: sportKey,
    team,
    injury_description: `${injury_type}: ${injury_description}`,
    source_url: 'test://deep-dive-endpoint',
    reported_at: new Date(),
  };

  const classified: ClassificationResult = {
    is_injury_event: true,
    confidence: 0.95,
    sport: sportKey,
    athlete_name,
    team,
    injury_description: `${injury_type}: ${injury_description}`,
    content_type: 'DEEP_DIVE',
    is_new: true,
    raw_event: rawEvent,
  };

  try {
    const post = await processInjuryEvent(classified);
    if (!post) {
      res.status(500).json({ success: false, error: 'Agent returned null — check server logs' });
      return;
    }
    // Force content_type to DEEP_DIVE in case agent overrode it
    post.content_type = 'DEEP_DIVE';
    const result = await publishInjuryPost(post);
    res.json({ success: true, post, result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: message });
  }
});

/**
 * Called by the frontend admin approve route after web_approve_injury_post succeeds.
 * Receives the full post row returned by the MCP tool and handles social publishing.
 *
 * Flow:
 *   Frontend: web_approve_injury_post(post_id) → fire-and-forget POST here
 *   Agents: reconstruct InjuryPostContent → publish Farcaster + X → write hashes back
 */
app.post('/admin/approve/:post_id', async (req, res) => {
  const { post_id } = req.params;
  const body = req.body as Record<string, unknown>;
  const post = body.post as Record<string, unknown> | undefined;

  if (!post) {
    res.status(400).json({
      success: false,
      error: 'Request body must include { post: <approved post object from web_approve_injury_post> }',
    });
    return;
  }

  // Shared with ApprovalSync — these were two hand-maintained copies that had
  // already diverged on content_type, which is the field that decides whether
  // an AequOs referral link gets appended.
  const { content, reason } = reconstructPostContent(post);

  if (!content) {
    res.status(400).json({
      success: false,
      error:
        reason === 'unknown_content_type'
          ? `Post has an unrecognized content_type: "${String(post.content_type ?? '')}"`
          : `Post ${describeReconstructFailure(reason)}`,
    });
    return;
  }

  const slug = String(post.slug ?? '');
  const siteUrl = siteOrigin();
  const postUrl = slug ? `${siteUrl}/post/${slug}` : '';
  const webPostId = String(post.post_id ?? post.id ?? post_id);

  console.log(`[Approve] Social publish triggered for post ${webPostId} (${content.content_type}: ${content.athlete_name})`);

  try {
    const result = await publishApprovedPost(content, postUrl, webPostId);
    res.json({ success: true, result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Approve] Social publish failed for post ${webPostId}: ${message}`);
    res.status(500).json({ success: false, error: message });
  }
});

/**
 * Did anything published recently actually reach an audience?
 *
 * platform_results live in memory and the logs only, so nothing durable ever
 * answered this question — which is how a five-day social publish outage stayed
 * invisible while every approval reported success. This reads the one durable
 * signal there is: a PUBLISHED post carrying neither a farcaster_hash nor a
 * twitter_id.
 *
 * Gated by requireAdminSecret via app.use('/admin', …).
 *   curl -H "Authorization: Bearer $AGENTS_API_SECRET" .../admin/social-health
 */
app.get('/admin/social-health', async (req, res) => {
  const raw = Number(req.query.window_hours);
  const windowHours = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 24 * 30) : 24;

  try {
    const report = await getSocialReachReport(windowHours);
    res.json({
      // A truncated scan is not a clean bill of health — it is an unknown one.
      // Reporting ok:true off a partial window is the failure this endpoint exists to catch.
      ok: report.missing_social === 0 && !report.truncated,
      ...report,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[SocialHealth] Report failed: ${message}`);
    res.status(503).json({ ok: false, error: message });
  }
});

/**
 * Manual trigger for the daily baseline snapshot (metrics-snapshot.ts).
 * Upserts on (metric, day), so running it again the same day only refreshes the
 * reading. ok:false whenever any platform failed — a partial snapshot is not a
 * clean one, and the failed platform has NO row for today rather than a 0.
 *
 * Gated by requireAdminSecret via app.use('/admin', …).
 *   curl -X POST -H "Authorization: Bearer $AGENTS_API_SECRET" .../admin/metrics-snapshot
 */
app.post('/admin/metrics-snapshot', async (_req, res) => {
  try {
    const summary = await takeMetricsSnapshot();
    res.status(summary.failed === 0 ? 200 : 503).json({ ok: summary.failed === 0, ...summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Metrics] Manual snapshot failed: ${message}`);
    res.status(503).json({ ok: false, error: message });
  }
});

/**
 * Manual run of the Injury Desk shortlist, outside its newsletter cadence. Plans
 * and returns the picks; files them only on an explicit {"dry_run": false}.
 * Does not touch the scheduled run's record of which issue it has done.
 *
 * Gated by requireAdminSecret via app.use('/admin', …).
 */
app.post('/admin/desk-shortlist', async (req, res) => {
  const dryRun = req.body?.dry_run !== false;
  try {
    const plan = await planDeskShortlist();
    const result = dryRun ? { filed: 0, failed: 0 } : await fileDeskShortlist(plan);
    res.status(result.failed === 0 ? 200 : 502).json({
      ok: result.failed === 0,
      dry_run: dryRun,
      ...result,
      picks: plan.picks.map((p) => ({
        athlete: p.post.athlete_name,
        sport: p.post.sport,
        injury_type: p.post.injury_type,
        post_id: p.post.id,
        entity_id: p.entity_id,
        score: p.score,
        reasons: p.reasons,
      })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[DeskShortlist] Manual run failed: ${message}`);
    res.status(503).json({ ok: false, error: message });
  }
});

/**
 * Manual trigger for the return detector (monetization plan, Phase 2).
 *
 * Gated by the /admin prefix. Honours RETURN_DETECT_MODE, so in the default
 * shadow mode this reports what it WOULD close and writes nothing — which is
 * how you read a cycle before trusting it.
 *
 *   curl -X POST -H "Authorization: Bearer $AGENTS_API_SECRET" .../admin/return-detect
 */
app.post('/admin/return-detect', async (_req, res) => {
  try {
    const summary = await runReturnDetectCycle();
    // A cycle that ABORTED read a partial corpus; reporting 200 would let a
    // caller mistake "ESPN dropped us" for "nobody returned".
    const ok = !summary.aborted && summary.errors === 0;
    res.status(ok ? 200 : 503).json({
      ok,
      // The full decision list is large and carries whole thread rows; the
      // Railway log has it line by line.
      ...summary,
      decisions: summary.decisions.length,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[ReturnDetect] Manual cycle failed: ${message}`);
    res.status(503).json({ ok: false, error: message });
  }
});

// Generic MCP result unwrapper (mirror of the score-candidates-replay helper).
function unwrapMCP<T>(res: unknown): T | null {
  const raw = res as { isError?: boolean; content?: Array<{ text?: string }> };
  if (raw?.isError === true) {
    throw new Error(`MCP error: ${raw?.content?.[0]?.text ?? 'unknown MCP error'}`);
  }
  const text = raw?.content?.[0]?.text;
  if (!text) return null;
  return JSON.parse(text) as T;
}

interface PromotePost {
  status: string;
  athlete_name: string;
  sport: string;
  conflict_reason: string | null;
  team_timeline_weeks: number | null;
  return_to_play_min_weeks: number | null;
  return_to_play_max_weeks: number | null;
  /** The RTP window's anchor — team_timeline_weeks is meaningless without it. */
  injury_date: string | null;
  source_url: string | null;
  created_at: string;
}

interface PromoteEntity {
  id: string;
  last_updated_at: string;
}

/**
 * Manual promotion: the MD clicks "Promote to Injury Desk" on a post (from the
 * review queue or the post browser). We compute the live promotion_score and
 * upsert a desk_candidate (PROPOSED) via web_propose_candidate.
 *
 * Additive — does NOT touch the post's machine-brand review/publish lane.
 * Gated by requireAdminSecret via the /admin prefix, like /admin/approve. Manual
 * promote always proposes regardless of PROMOTION_PROPOSE_THRESHOLD; `proposed`
 * in the response is informational (would the auto-propose gate have fired).
 *
 * Live analogue of scorePost() in scripts/score-candidates-replay.ts. The one
 * divergence: staleness is measured from the entity's real last_updated_at here,
 * whereas the replay used post.created_at (the Phase-0 backfill bulk-reset every
 * entity timestamp, making entity staleness meaningless for legacy rows).
 */
app.post('/admin/promote/:post_id', async (req, res) => {
  const { post_id } = req.params;

  if (!isServerAvailable('web')) {
    res.status(503).json({ success: false, error: 'Web MCP server unavailable' });
    return;
  }

  try {
    // Athlete tiers feed the composite proxy; ensure they're loaded.
    await loadSignificanceData();
    await refreshTierSnapshotsIfStale();

    const post = unwrapMCP<PromotePost>(await callTool('web', 'web_get_post', { post_id }));
    if (!post) {
      res.status(404).json({ success: false, error: `Post ${post_id} not found` });
      return;
    }
    // web_get_post is a plain SELECT * with no status predicate. Before mcp
    // migration 021 a rejected post did not exist, so this route could not
    // reach one; now it can, and promoting a story the MD binned onto the
    // Injury Desk is exactly the outcome keeping the row was meant to prevent.
    if (isRetiredPostStatus(post.status)) {
      res.status(409).json({
        success: false,
        error: `Post ${post_id} is ${post.status} and cannot be promoted`,
      });
      return;
    }

    const entityWrap = unwrapMCP<{ entity: PromoteEntity | null }>(
      await callTool('web', 'web_get_entity_for_post', { post_id }),
    );
    const entity = entityWrap?.entity ?? null;
    if (!entity) {
      res.status(409).json({
        success: false,
        error: 'Post has no linked injury entity; cannot promote. desk_candidates requires an entity.',
      });
      return;
    }

    const { tier } = lookupAthleteTier(post.athlete_name, post.sport as SportKey);
    // The gap is measured as of when the post was written, not as of now: the
    // team's disclosure was weeks-remaining on that date.
    const conflictGapWeeks = toPromotionGapWeeks(
      computeConflictGap({
        team_timeline_weeks: post.team_timeline_weeks,
        min_weeks: post.return_to_play_min_weeks,
        max_weeks: post.return_to_play_max_weeks,
        injury_date: post.injury_date,
        as_of: post.created_at,
      }),
    );
    const stalenessDays = Math.max(
      0,
      Math.round((Date.now() - new Date(entity.last_updated_at).getTime()) / 86_400_000),
    );

    const scoreInput: PromotionScoreInput = {
      composite: prominenceForTier(tier),
      conflict_flag_present: post.conflict_reason != null,
      conflict_gap_weeks: conflictGapWeeks,
      entity_staleness_days: stalenessDays,
      corroboration_tier: await resolveSourceTier(post.source_url),
    };
    const { score, proposed, reasons } = computePromotionScore(scoreInput);

    console.log(`[Promote] post ${post_id} (${post.athlete_name}) → score=${score}, entity=${entity.id}`);

    const candidateRes = unwrapMCP<{ candidate: unknown }>(
      await callTool('web', 'web_propose_candidate', {
        entity_id: entity.id,
        source_post_id: post_id,
        promotion_score: score,
        reasons,
        proposed_by: 'md',
      }),
    );

    res.json({ success: true, candidate: candidateRes?.candidate ?? null, score, proposed, reasons });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Promote] Failed for post ${post_id}: ${message}`);
    res.status(500).json({ success: false, error: message });
  }
});

function extractSeedPostId(data: unknown): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = data as any;
    if (raw?.isError === true) {
      const errText = raw?.content?.[0]?.text ?? 'unknown MCP error';
      throw new Error(`MCP error: ${errText}`);
    }
    const text = raw?.content?.[0]?.text;
    if (!text) return null;
    const payload = JSON.parse(text) as Record<string, unknown>;
    const id = payload?.post_id ?? payload?.id;
    return typeof id === 'string' ? id : null;
  } catch (err) {
    throw err;
  }
}

/** True only when web_create_injury_post filed the md_reviews row itself. */
function extractSeedReviewFiled(data: unknown): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (data as any)?.content?.[0]?.text;
    return typeof text === 'string' && JSON.parse(text)?.md_review_filed === true;
  } catch {
    return false;
  }
}

app.post('/seed/test-posts', async (_req, res) => {
  if (!isServerAvailable('web')) {
    res.status(503).json({ success: false, error: 'Web MCP server unavailable' });
    return;
  }

  const results: Record<string, string | null> = {
    breaking_id: null,
    tracking_id: null,
    deep_dive_id: null,
    conflict_flag_id: null,
  };

  try {
    // Post 1 — BREAKING
    const breakingData = await callTool('web', 'web_create_injury_post', {
      athlete_name: '[SEED] Patrick Mahomes',
      sport: 'NFL',
      team: 'Kansas City Chiefs',
      injury_type: 'Ankle sprain',
      injury_severity: 'MINOR',
      content_type: 'BREAKING',
      headline: '[SEED] Mahomes exits practice early with ankle soreness',
      clinical_summary:
        'Patrick Mahomes was seen favoring his right ankle during Wednesday\'s practice and exited early. ' +
        'Lateral ankle mechanism noted on video. Grade 1 ATFL sprain suspected. Ice and compression applied on-field. ' +
        'No imaging confirmed yet. Status officially listed as day-to-day.',
      return_to_play_estimate: {
        min_weeks: 1,
        max_weeks: 2,
        probability_week_2: 0.85,
        probability_week_4: 0.97,
        probability_week_8: 0.99,
        confidence: 0.88,
      },
      md_review_confidence: 0.88,
      status: 'PUBLISHED',
    });
    results.breaking_id = extractSeedPostId(breakingData);
    console.log(`[Seed] BREAKING created: ${results.breaking_id}`);

    // Post 2 — TRACKING (parent_post_id links back to BREAKING)
    const trackingData = await callTool('web', 'web_create_injury_post', {
      athlete_name: '[SEED] Patrick Mahomes',
      sport: 'NFL',
      team: 'Kansas City Chiefs',
      injury_type: 'Ankle sprain',
      injury_severity: 'MINOR',
      content_type: 'TRACKING',
      headline: '[SEED] Mahomes ankle update: full practice Wednesday, game status upgraded',
      clinical_summary:
        'Patrick Mahomes returned to full practice two days after the initial ankle soreness report. ' +
        'Coaching staff confirmed no structural concern — ATFL stress reaction, not a full sprain. ' +
        'Game-day status upgraded from questionable to probable. Recovery trajectory consistent with OTM Grade 1 ATFL classification.',
      return_to_play_estimate: {
        min_weeks: 1,
        max_weeks: 2,
        probability_week_2: 0.85,
        probability_week_4: 0.97,
        probability_week_8: 0.99,
        confidence: 0.91,
      },
      parent_post_id: results.breaking_id ?? undefined,
      md_review_confidence: 0.91,
      status: 'PUBLISHED',
    });
    results.tracking_id = extractSeedPostId(trackingData);
    console.log(`[Seed] TRACKING created: ${results.tracking_id}`);

    // Post 3 — DEEP_DIVE (all 6 RTP fields + md_review_required)
    const deepDiveData = await callTool('web', 'web_create_injury_post', {
      athlete_name: '[SEED] Ja Morant',
      sport: 'NBA',
      team: 'Memphis Grizzlies',
      injury_type: 'Shoulder labrum tear',
      injury_severity: 'SEVERE',
      content_type: 'DEEP_DIVE',
      headline: '[SEED] Ja Morant shoulder labrum: clinical breakdown and RTP outlook',
      clinical_summary:
        'Ja Morant\'s reported anterior shoulder labral tear represents a significant structural injury with direct implications for his explosive drive-and-finish game. ' +
        'The labrum functions as the primary static stabilizer of the glenohumeral joint — a tear compromises the socket depth and increases subluxation risk under the high-velocity load patterns of NBA play. ' +
        'Three-axis OTM classification: Structural/Moderate-Severe/In-Season. Surgical repair (Bankart procedure) is the standard intervention for athletes with this mechanism and severity. ' +
        'Post-op protocol: 6 weeks immobilization → 12-week progressive ROM and rotator cuff rehab → return-to-sport testing. ' +
        'Recurrence risk without surgery: ~75% in athletes under 25 with this mechanism. Surgical repair reduces recurrence to ~10–15%. ' +
        'Grade CONFIRMED via MRI per team report.',
      return_to_play_estimate: {
        min_weeks: 6,
        max_weeks: 10,
        probability_week_2: 0.05,
        probability_week_4: 0.35,
        probability_week_8: 0.78,
        confidence: 0.71,
      },
      md_review_required: true,
      md_review_confidence: 0.71,
      status: 'PENDING_REVIEW',
      md_review_reason: 'confidence 0.71 below threshold 0.75',
    });
    results.deep_dive_id = extractSeedPostId(deepDiveData);
    console.log(`[Seed] DEEP_DIVE created: ${results.deep_dive_id}`);

    // The create files the md_reviews row itself now. Flag separately only when
    // it says it did not (an mcp that predates md_review_filed) — flagging
    // unconditionally would file a duplicate queue item, since flagForMdReview
    // inserts one on every call.
    if (results.deep_dive_id && !extractSeedReviewFiled(deepDiveData)) {
      try {
        const flagged = await callTool('web', 'web_flag_for_md_review', {
          post_id: results.deep_dive_id,
          reason: 'confidence 0.71 below threshold 0.75',
          confidence_score: 0.71,
          flagged_by: 'seed-script',
        });
        if (isMCPError(flagged)) throw new Error(extractMCPErrorMessage(flagged));
        console.log('[Seed] DEEP_DIVE flagged for MD review');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[Seed] MD review flag failed (non-fatal): ${message}`);
      }
    }

    // Post 4 — CONFLICT_FLAG (team_timeline_weeks: 2 vs OTM min: 6, gap triggers conflict display)
    const conflictData = await callTool('web', 'web_create_injury_post', {
      athlete_name: '[SEED] Erling Haaland',
      sport: 'PREMIER_LEAGUE',
      team: 'Manchester City',
      injury_type: 'MCL sprain',
      injury_severity: 'MODERATE',
      content_type: 'CONFLICT_FLAG',
      headline: '[SEED] ParatrOs 🚩 Haaland MCL: team says 2 weeks, ParatrOs says 6–8',
      clinical_summary:
        'Manchester City\'s medical team has publicly projected a 2-week return timeline for Erling Haaland\'s medial knee injury. ' +
        'OTM three-axis classification of a Grade II MCL sprain with valgus mechanism yields a 6–8 week evidence-based RTP window. ' +
        'The 4-week gap between team projection and OTM estimate exceeds the 2-week conflict threshold. ' +
        'Possible explanations: team projecting optimistic training-room return rather than match fitness, partial-thickness vs full-thickness discrepancy in imaging read, or early return under pain management for high-stakes fixtures. ' +
        'Grade INFERRED — no MRI confirmation in public reports. Monitor for official imaging update.',
      return_to_play_estimate: {
        min_weeks: 6,
        max_weeks: 8,
        probability_week_2: 0.12,
        probability_week_4: 0.38,
        probability_week_8: 0.82,
        confidence: 0.79,
      },
      team_timeline_weeks: 2,
      conflict_reason:
        'Team medical staff report a 2-week return timeline. OTM three-axis classification of a Grade II MCL sprain estimates 6–8 weeks based on valgus mechanism and ligament fiber involvement — a 4-week gap that exceeds the OTM conflict threshold.',
      md_review_confidence: 0.79,
      status: 'PUBLISHED',
    });
    results.conflict_flag_id = extractSeedPostId(conflictData);
    console.log(`[Seed] CONFLICT_FLAG created: ${results.conflict_flag_id}`);

    res.json({ success: true, posts: results });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Seed] Error during seed: ${message}`);
    res.status(500).json({ success: false, error: message, partial: results });
  }
});

const VALID_SPORTS: SportKey[] = ['NFL', 'NBA', 'PREMIER_LEAGUE', 'UFC'];

app.post('/admin/roster-sync', async (_req, res) => {
  try {
    const results = await syncAllRosters();
    res.json({ success: true, results });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: message });
  }
});

app.post('/poll/:sport', async (req, res) => {
  const raw = (req.params.sport || '').toUpperCase().replace(/-/g, '_');
  if (!VALID_SPORTS.includes(raw as SportKey)) {
    res.status(400).json({
      success: false,
      error: `Invalid sport '${req.params.sport}'. Expected one of: ${VALID_SPORTS.join(', ')}`,
    });
    return;
  }

  try {
    const summary = await pollSport(raw as SportKey);
    res.json({ success: true, sport: raw, summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: message });
  }
});

async function start(): Promise<void> {
  app.listen(PORT, () => {
    console.log(`[Server] SidelineIQ Agents running on port ${PORT}`);
  });

  console.log('[Server] Initializing MCP clients...');
  await initializeMCPClients();

  if (process.env.POLLING_ENABLED !== 'false') {
    startPolling();
  } else {
    console.log('[Server] POLLING_ENABLED=false — polling loop not started');
  }

  if (process.env.DEEP_DIVE_ENABLED !== 'false') {
    startDeepDiveScheduler();
  } else {
    console.log('[Server] DEEP_DIVE_ENABLED=false — deep-dive scheduler not started');
  }

  if (process.env.SOCIAL_MONITOR_ENABLED !== 'false') {
    startMentionMonitor();
  } else {
    console.log('[Server] SOCIAL_MONITOR_ENABLED=false — mention monitor not started');
  }

  if (process.env.ROSTER_SYNC_ENABLED !== 'false') {
    startRosterSync();
  } else {
    console.log('[Server] ROSTER_SYNC_ENABLED=false — roster sync not started');
  }

  if (process.env.APPROVAL_SYNC_ENABLED !== 'false') {
    startApprovalSync();
  } else {
    console.log('[Server] APPROVAL_SYNC_ENABLED=false — approval sync not started');
  }

  if (process.env.METRICS_SNAPSHOT_ENABLED !== 'false') {
    startMetricsSnapshot();
  } else {
    console.log('[Server] METRICS_SNAPSHOT_ENABLED=false — metrics snapshot not started');
  }

  // Default RETURN_DETECT_MODE is shadow, so starting it changes nothing until
  // the mode is set explicitly.
  if (process.env.RETURN_DETECT_ENABLED !== 'false') {
    startReturnDetector();
  } else {
    console.log('[Server] RETURN_DETECT_ENABLED=false — return detector not started');
  }

  // Injury Desk shortlist: files PROPOSED candidates before each newsletter
  // issue. The MD still accepts, writes and publishes.
  startDeskShortlist();

  // Ledger resolution ingest. Default LEDGER_INGEST_MODE is shadow: it reads
  // and logs, and files nothing until the mode is set to on. Even then it files
  // PROPOSALS only; the physician confirms every resolution.
  startLedgerIngest();
}

function shutdown(): void {
  console.log('[Server] Shutting down...');
  stopPolling();
  stopDeepDiveScheduler();
  stopMentionMonitor();
  stopApprovalSync();
  stopRosterSync();
  stopMetricsSnapshot();
  stopDeskShortlist();
  stopReturnDetector();
  stopLedgerIngest();
  disconnectAll()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

start().catch((err) => {
  console.error('[Server] Failed to start:', err);
  process.exit(1);
});

export { app };
