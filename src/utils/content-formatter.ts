import type { InjuryPostContent, ReturnToPlayEstimate } from '../types.js';
import { computeConflictGap, elapsedWeeksSince, isConflict } from './conflict-gap.js';
import {
  BRAND_NAME,
  BRAND_READ_LABEL,
  BRAND_SIGNATURE,
  BRAND_SLUG,
  BRAND_WINDOW_PHRASE,
  rebrandPersona,
} from '../config/brand.js';

const FARCASTER_CHAR_LIMIT = 320;
const TWITTER_CHAR_LIMIT = Number(process.env.TWITTER_CHAR_LIMIT) || 280;
// Premium account (25K chars) enables long-form single posts instead of threads.
// Free/Basic accounts (≤500 chars) use the original thread builders.
const TWITTER_LONG_FORM = TWITTER_CHAR_LIMIT > 500;

// Twitter replaces every URL with a 23-char t.co link regardless of actual length.
// See https://developer.x.com/en/docs/counting-characters
const TWITTER_TCO_LENGTH = 23;
const URL_REGEX = /https?:\/\/\S+/g;

// AequOs (formerly OrthoIQ) is the only referral destination. It points at
// aequos.io directly, not through the orthoiq.io redirect. The legacy
// ORTHOIQ_REFERRAL_URL is deliberately NOT read: production set it to orthoiq.io
// and the code default was orthoiq.com, a domain that never existed.
export const AEQUOS_REFERRAL_URL = process.env.AEQUOS_REFERRAL_URL || `https://aequos.io?ref=${BRAND_SLUG}`;

/**
 * The host every referral CTA contains. Anything auditing where the CTA appears
 * must use this, never a hardcoded domain: republish-social-orphans and its test
 * both searched for 'orthoiq.com' while production emitted orthoiq.io, so the
 * DEEP_DIVE-only guard could only pass when run against a local .env.
 */
export const REFERRAL_CTA_MARKER = (() => {
  try {
    return new URL(AEQUOS_REFERRAL_URL).host.toLowerCase();
  } catch {
    // A malformed env value must not crash the publisher at import. The raw
    // string is still contained in every CTA, so the audit still works.
    return AEQUOS_REFERRAL_URL.toLowerCase();
  }
})();

/**
 * The CTA adjacency rule (monetization plan, Phase 0.2): the commercial CTA
 * appears ONLY on a DEEP_DIVE that is about an injury TYPE. Never on BREAKING,
 * TRACKING or CONFLICT_FLAG, and never on a DEEP_DIVE about one named athlete —
 * a non-patient's medical situation beside "get a personalized consultation"
 * reads as advertising under a physician byline.
 *
 * subject_kind is recorded by the producer (see SubjectKind in types.ts).
 * Anything but INJURY_TYPE — ATHLETE, null from a pre-023 row, absent, or an
 * unrecognized value — carries no CTA. That is the fail-closed direction: a
 * missing CTA costs a click; a wrong one cannot be unposted.
 *
 * The frontend applies the same predicate to the web page
 * (lib/referral-cta.ts). Audits must NOT call this — they read the raw row, so
 * the check stays independent of the thing it checks.
 */
export function carriesReferralCta(
  content: Pick<InjuryPostContent, 'content_type' | 'subject_kind'>,
): boolean {
  return content.content_type === 'DEEP_DIVE' && content.subject_kind === 'INJURY_TYPE';
}

/**
 * DEEP_DIVE post 1's second line. An injury-type-led post opens on the topic;
 * "Athlete (Team) — injury" would frame it as that athlete's story, which is
 * the adjacency the rule above exists to avoid. Athlete-led DEEP_DIVEs keep the
 * athlete line. (skills/references/content-templates.md still shows
 * "[PLAYER] — [INJURY TYPE]" for every DEEP_DIVE; that template is physician-
 * reviewed and flagged for update rather than edited here.)
 */
function deepDiveSubjectLine(content: InjuryPostContent): string {
  return content.subject_kind === 'INJURY_TYPE'
    ? `${content.injury_type} | Severity: ${content.injury_severity}`
    : `${content.athlete_name} (${content.team}) — ${content.injury_type} | Severity: ${content.injury_severity}`;
}

const AEQUOS_CTA = `\n\nDealing with a similar injury? Get a personalized consultation at AequOs. ${AEQUOS_REFERRAL_URL}`;
// Name kept so the character-budget comments below still read; the value is the brand byline.
const OTM_SIGNATURE = BRAND_SIGNATURE;

/**
 * Render the RTP window with its anchor named.
 *
 * min_weeks/max_weeks are TOTAL recovery time from the injury/surgery date —
 * they are the literature range for the injury and do not shrink as the athlete
 * rehabs (see the tool-schema descriptions in agent.ts). Printing them bare
 * ("RTP: 39-52 weeks") beside a story about an athlete nine months post-op
 * reads as "39 more weeks", which is how a clinically CORRECT window becomes a
 * false public claim. So the anchor is always stated, and elapsed/remaining are
 * derived here for display only — never stored, never round-tripped.
 *
 * Three widths, because the budgets differ by an order of magnitude:
 *   - default  — the long-form builders (TWITTER_CHAR_LIMIT > 500, web)
 *   - compact  — the <=500-char thread builders, whose clinical-anchor budget
 *                is computed from this string's length
 *   - minimal  — buildConflictFarcasterCast, which assembles a whole post and
 *                hard-truncates it at 320. Naming the anchor is what stops the
 *                number being read as "from now"; elapsed/remaining is the
 *                enhancement, and it is the first thing to give up when every
 *                character is taken from the clinical summary.
 */
export function formatRtpWindow(
  rtp: ReturnToPlayEstimate,
  injuryDate: string | undefined,
  opts: { label?: string; compact?: boolean; minimal?: boolean; now?: Date } = {},
): string {
  const label = opts.label ?? 'RTP';
  const terse = opts.compact || opts.minimal;
  const dash = terse ? '-' : '\u2013';
  const w = terse ? 'w' : ' weeks';
  const range = `${rtp.min_weeks}${dash}${rtp.max_weeks}${w}`;

  const t = injuryDate ? new Date(`${injuryDate.slice(0, 10)}T00:00:00Z`).getTime() : NaN;
  if (!injuryDate || Number.isNaN(t)) {
    if (opts.minimal) return `${label}: ${range}, start unconfirmed`;
    return opts.compact
      ? `${label}: ${range} from injury (start unconfirmed)`
      : `${label}: ${range} from injury (start date unconfirmed)`;
  }
  if (opts.minimal) return `${label}: ${range} from ${injuryDate.slice(0, 10)}`;

  const now = opts.now ?? new Date();
  // Shared with computeConflictGap so the elapsed time printed here and the
  // elapsed time inside a conflict gap can never disagree.
  const elapsed = elapsedWeeksSince(injuryDate, now) ?? 0;
  // Under a week elapsed the anchor adds nothing a reader does not assume, and
  // this is the common breaking-news case — keep it short.
  if (elapsed < 1) {
    return `${label}: ${range} from injury (${injuryDate.slice(0, 10)})`;
  }

  const minLeft = Math.max(0, rtp.min_weeks - elapsed);
  const maxLeft = Math.max(0, rtp.max_weeks - elapsed);
  if (maxLeft === 0) {
    return opts.compact
      ? `${label}: ${range} from ${injuryDate.slice(0, 10)} \u00b7 window closed`
      : `${label}: ${range} from injury (${injuryDate.slice(0, 10)}) \u00b7 ${elapsed} weeks elapsed \u00b7 return window has closed`;
  }
  return opts.compact
    ? `${label}: ${range} from ${injuryDate.slice(0, 10)} \u00b7 ${elapsed}w in \u00b7 ${minLeft}-${maxLeft}w left`
    : `${label}: ${range} from injury (${injuryDate.slice(0, 10)}) \u00b7 ${elapsed} weeks elapsed \u00b7 ${minLeft}\u2013${maxLeft} weeks remaining`;
}

/**
 * The web tool's own limit: mcp `web_create_injury_post` declares
 * `headline: z.string().min(1).max(120)` (sidelineiq-mcp-servers
 * src/servers/web/tools.ts). One character over fails the WHOLE create, and on
 * the review path that left no post row and no MD queue item (Deshaun Watson,
 * 2026-12). Change both together.
 */
export const HEADLINE_MAX = 120;

/**
 * Fit a model-written headline under HEADLINE_MAX. The prompt asks for it; this
 * is the guarantee, applied after rebrandPersona (which can lengthen a headline:
 * "OTM" becomes the brand name). Cuts at a word boundary when one is reasonably
 * close and ends with a single-character ellipsis.
 */
export function fitHeadline(text: string, maxLen: number = HEADLINE_MAX): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const room = trimmed.slice(0, maxLen - 1);
  const lastSpace = room.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? room.slice(0, lastSpace) : room;
  return cut.replace(/[\s,;:\u2014\u2013-]+$/, '') + '\u2026';
}

function truncateWithEllipsis(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3).trimEnd() + '...';
}

/**
 * Effective post length on X/Twitter, counting each URL as 23 chars (t.co shortening).
 * Use this for casts that include URLs to avoid pre-truncating text that Twitter will
 * render within the 280-char limit after shortening.
 */
function twitterEffectiveLength(text: string): number {
  const urls = text.match(URL_REGEX) ?? [];
  const rawUrlChars = urls.reduce((sum, u) => sum + u.length, 0);
  return text.length - rawUrlChars + urls.length * TWITTER_TCO_LENGTH;
}

function splitIntoChunks(text: string, maxLen: number): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+\s*/g) || [text];
  const chunks: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if ((current + sentence).length > maxLen) {
      if (current) chunks.push(current.trim());
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks.map((c) => truncateWithEllipsis(c, maxLen));
}

/**
 * Strips markdown formatting from text for social platform output.
 * The agent generates rich web-format clinical summaries; social posts
 * need plain text.
 *
 * Also strips OTM-specific structured annotation that Sonnet embeds in
 * clinical_summary for web rendering:
 *   [CLASSIFICATION: MYO / Grade 2 / LE — ...]
 *   [CONFIDENCE: Grade INFERRED ...]
 *   OTM THREE-AXIS CLASSIFICATION:   (section header lines)
 */
/**
 * Strips internal OTM framework taxonomy labels from text.
 * These labels should never appear in public-facing content but can leak
 * from the agent's clinical_summary if the model ignores prompt guardrails.
 * Applied as a safety net on both social and web content.
 */
function stripFrameworkLabels(text: string): string {
  // Prose may arrive already rebranded (agent.ts runs rebrandPersona at
  // emission), which turns "per OTM protocol" into "per protocol"; both forms
  // are stripped. The rewrite runs again LAST, for text that did not come
  // through the agent (a reconstructed or hand-seeded post).
  const stripped = text
    // "Axis N — ..." header lines (e.g. "Axis 1 — Tissue: NRV")
    .replace(/^Axis\s+\d+\s*[—\-][^\n]*$/gim, '')
    // "per SKILL.md ..." inline phrases
    .replace(/\bper\s+SKILL\.md[^.!\n]*/gi, '')
    // "per OTM protocol ..." inline phrases
    .replace(/\bper\s+(?:OTM\s+)?protocol[^.!\n]*/gi, '')
    // "MD review flagged ..." standalone lines
    .replace(/^MD\s+review\s+flagged[^\n]*\.?\s*$/gim, '')
    // "Evidence Tier: T1 ..." standalone lines
    .replace(/^Evidence\s+Tier:\s+T[1-4][^\n]*\.?\s*$/gim, '')
    // "Flag: ESCALATION ..." standalone lines
    .replace(/^Flag:\s+ESCALATION[^\n]*\.?\s*$/gim, '')
    // "ESCALATION — ..." standalone lines
    .replace(/^ESCALATION\s*—[^\n]*\.?\s*$/gim, '')
    // Collapse any blank lines left behind
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return rebrandPersona(stripped);
}

function stripMarkdown(text: string): string {
  return stripFrameworkLabels(text)
    // OTM bracket annotation: [ALL CAPS LABEL: content] — remove entirely
    .replace(/\[[A-Z][A-Z\s/]+:[^\]]*\]/g, '')
    // OTM / all-caps section header lines ending in colon (e.g. "OTM THREE-AXIS CLASSIFICATION:")
    .replace(/^(?:[A-Z][A-Z\s\-]+:)\s*$/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')       // **bold**
    .replace(/\*([^*]+)\*/g, '$1')            // *italic*
    .replace(/#{1,6}\s+/gm, '')               // ## headings
    .replace(/^[-*+]\s+/gm, '')               // bullet points
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // [links](url)
    .replace(/`([^`]+)`/g, '$1')             // `code`
    .replace(/\n{3,}/g, '\n\n')              // collapse extra blank lines
    .trim();
}

/**
 * Strips internal OTM framework labels from clinical_summary before web storage.
 * Unlike stripMarkdown(), this preserves markdown formatting — the web uses full
 * markdown rendering. It only removes content that should never be public-facing.
 */
function sanitizeClinicalSummary(text: string): string {
  return stripFrameworkLabels(text);
}

/**
 * Extracts a short clinical anchor from the full summary.
 * Finds the last complete sentence that fits within maxChars.
 * Falls back to hard-truncation if no sentence boundary found.
 */
function shortClinicalAnchor(text: string, maxChars: number): string {
  const plain = stripMarkdown(text);
  if (plain.length <= maxChars) return plain;
  const window = plain.slice(0, maxChars);
  const lastEnd = Math.max(
    window.lastIndexOf('. '),
    window.lastIndexOf('! '),
    window.lastIndexOf('? ')
  );
  if (lastEnd > maxChars * 0.4) return plain.slice(0, lastEnd + 1).trim();
  return window.trimEnd() + '...';
}

/**
 * BREAKING — 2-post thread.
 *
 * Post 1: headline + athlete/team/injury identity (the news hook)
 * Post 2: OTM clinical anchor + RTP range + signature
 *
 * Splitting into a thread ensures the full message is never truncated.
 * charLimit applies independently to each post so both fit within the
 * platform limit (280 chars on X, 320 on Farcaster).
 */
function buildBreakingThread(content: InjuryPostContent, charLimit: number): string[] {
  const rtp = content.return_to_play;

  const post1 = truncateWithEllipsis(
    [
      `🚨 ${content.headline}`,
      '',
      `${content.athlete_name} (${content.team}) — ${content.injury_type}`,
      `Severity: ${content.injury_severity}`,
    ].join('\n'),
    charLimit
  );

  const rtpLine = formatRtpWindow(rtp, content.injury_date, { compact: true });
  // Compute exact overhead so the anchor budget is never too large and the
  // assembled post2 never exceeds charLimit (which would clip OTM_SIGNATURE).
  const post2Overhead = 2 + rtpLine.length + 2 + OTM_SIGNATURE.length; // \n\n + rtp + \n\n + sig
  // Floor it: the RTP line now names its anchor and can carry elapsed/remaining,
  // so on a 320-char cast the overhead can in principle exceed the limit and
  // hand shortClinicalAnchor a negative budget (which yields a bare '...').
  // truncateWithEllipsis does the real clamping downstream.
  const anchorBudget = Math.max(40, charLimit - post2Overhead);
  const anchor = shortClinicalAnchor(content.clinical_summary, anchorBudget);

  const post2 = truncateWithEllipsis(
    [anchor, '', rtpLine, '', OTM_SIGNATURE].join('\n'),
    charLimit
  );

  return [post1, post2];
}

/**
 * TRACKING — 2-post thread.
 *
 * Post 1: update headline + athlete
 * Post 2: clinical update anchor + current RTP window + signature
 */
function buildTrackingThread(content: InjuryPostContent, charLimit: number): string[] {
  const rtp = content.return_to_play;

  const post1 = truncateWithEllipsis(
    [
      `📋 UPDATE: ${content.headline}`,
      '',
      `${content.athlete_name} (${content.team})`,
    ].join('\n'),
    charLimit
  );

  const rtpLine = formatRtpWindow(rtp, content.injury_date, { label: 'RTP window', compact: true });
  const post2Overhead = 2 + rtpLine.length + 2 + OTM_SIGNATURE.length; // \n\n + rtp + \n\n + sig
  // Floor it: the RTP line now names its anchor and can carry elapsed/remaining,
  // so on a 320-char cast the overhead can in principle exceed the limit and
  // hand shortClinicalAnchor a negative budget (which yields a bare '...').
  // truncateWithEllipsis does the real clamping downstream.
  const anchorBudget = Math.max(40, charLimit - post2Overhead);
  const anchor = shortClinicalAnchor(content.clinical_summary, anchorBudget);

  const post2 = truncateWithEllipsis(
    [anchor, '', rtpLine, '', OTM_SIGNATURE].join('\n'),
    charLimit
  );

  return [post1, post2];
}

function buildDeepDiveThread(
  content: InjuryPostContent,
  charLimit: number,
  postUrl?: string,
  platform: 'farcaster' | 'twitter' = 'farcaster'
): string[] {
  const casts: string[] = [];

  // Cast 1: headline + injury overview
  casts.push(truncateWithEllipsis(
    `🔬 DEEP DIVE: ${content.headline}\n\n${deepDiveSubjectLine(content)}`,
    charLimit
  ));

  // Cast 2-3: clinical detail (split if needed)
  const clinicalChunks = splitIntoChunks(stripMarkdown(content.clinical_summary), charLimit);
  for (const chunk of clinicalChunks.slice(0, 2)) {
    casts.push(chunk);
  }

  // Cast 4: RTP breakdown
  const rtp = content.return_to_play;
  casts.push(truncateWithEllipsis(
    `${formatRtpWindow(rtp, content.injury_date, { label: '⏱️ Return to Play', compact: true })}\nWk 2: ${Math.round(rtp.probability_week_2 * 100)}% | Wk 4: ${Math.round(rtp.probability_week_4 * 100)}% | Wk 8: ${Math.round(rtp.probability_week_8 * 100)}%`,
    charLimit
  ));

  // Final cast: web link (drives traffic) + AequOs CTA + OTM signature. The CTA
  // only when carriesReferralCta — an athlete-led DEEP_DIVE ends on the link.
  // A final cast with neither link nor CTA is still the signature cast.
  // On Twitter this cast contains up to two URLs; the t.co shortener makes the
  // rendered length ~45 chars shorter than raw. Using raw-length truncation
  // here would clip OTM_SIGNATURE even though the actual tweet fits 280 chars.
  const webLine = postUrl ? `Full clinical breakdown → ${postUrl}\n\n` : '';
  const ctaLine = carriesReferralCta(content) ? `${AEQUOS_CTA.trim()}\n\n` : '';
  const finalText = `${webLine}${ctaLine}${OTM_SIGNATURE}`;
  const effectiveLen = platform === 'twitter' ? twitterEffectiveLength(finalText) : finalText.length;
  casts.push(effectiveLen <= charLimit ? finalText : truncateWithEllipsis(finalText, charLimit));

  // Ensure 3-5 casts
  while (casts.length < 3) {
    casts.splice(casts.length - 1, 0, truncateWithEllipsis(stripMarkdown(content.clinical_summary), charLimit));
  }
  if (casts.length > 5) {
    // Keep first 4 + final cast
    const final = casts[casts.length - 1];
    casts.length = 4;
    casts.push(final);
  }

  return casts;
}

/**
 * The team-vs-OTM gap line, in the one currency both numbers can share.
 *
 * `team_timeline_weeks` is weeks REMAINING from the report; `min_weeks`/
 * `max_weeks` are TOTAL from `injury_date`. Three builders used to print
 * `|team − max_weeks|`, which is the elapsed time since injury plus the real
 * divergence — and none of them matched the midpoint rule that fired the flag,
 * so a post could be flagged with one number and published with another.
 * Everything now goes through computeConflictGap. See src/utils/conflict-gap.ts.
 *
 * Without an anchor there is no number to print. Saying so is the point: the
 * old code printed a confident delta beside an "OTM read: 39-52w, start
 * unconfirmed" line that admitted it did not know when the injury happened.
 */
export function formatConflictGapLine(
  content: InjuryPostContent,
  opts: { compact?: boolean; minimal?: boolean; now?: Date } = {},
): string {
  const rtp = content.return_to_play;
  const label = opts.compact || opts.minimal ? 'Gap' : 'Delta';
  const gap = computeConflictGap({
    team_timeline_weeks: content.team_timeline_weeks ?? null,
    min_weeks: rtp.min_weeks,
    max_weeks: rtp.max_weeks,
    injury_date: content.injury_date,
    as_of: opts.now ?? new Date(),
  });

  if (gap.status === 'no_timeline') return `${label}: exceeds 2-week conflict threshold`;
  if (gap.status === 'no_anchor') return `${label}: not computable — injury date unresolved`;
  if (gap.status === 'inside') return `${label}: team timeline sits inside ${BRAND_WINDOW_PHRASE}`;

  const magnitude = Math.abs(gap.gap_weeks);
  const direction = gap.status === 'shorter' ? 'short of' : 'beyond';
  const anchor = String(content.injury_date).slice(0, 10);
  const total =
    opts.minimal
      ? `team ~${gap.team_total_weeks}w total`
      : `team ~${gap.team_total_weeks}w total from ${anchor}`;
  const met = isConflict(gap) ? ' — conflict threshold met' : '';
  return `${label}: ${magnitude}w ${direction} ${BRAND_WINDOW_PHRASE} (${total})${met}`;
}

// CONFLICT_FLAG — Farcaster: single long-form cast with OTM 🚩 sections
function buildConflictFarcasterCast(content: InjuryPostContent, charLimit: number): string {
  const rtp = content.return_to_play;
  const teamLine = content.team_timeline_weeks != null
    ? `Team timeline: ${content.team_timeline_weeks} weeks from report`
    : 'Team timeline: not disclosed';
  const otmLine = formatRtpWindow(rtp, content.injury_date, { label: BRAND_READ_LABEL, minimal: true });
  const deltaLine = formatConflictGapLine(content, { minimal: true });

  const parts = [
    `${BRAND_NAME} 🚩 ${content.athlete_name}`,
    '',
    `${content.team} says ${content.team_timeline_weeks != null ? `${content.team_timeline_weeks} weeks` : 'day-to-day'}. That's not what the biology says.`,
    '',
    'THE INJURY',
    stripMarkdown(content.clinical_summary),
    '',
    'THE GAP',
    teamLine,
    otmLine,
    deltaLine,
    '',
    'WHY IT MATTERS',
    content.conflict_reason ?? `The ${BRAND_NAME} clinical estimate diverges from team disclosure.`,
    '',
    OTM_SIGNATURE,
  ];
  return truncateWithEllipsis(parts.join('\n'), charLimit);
}

// CONFLICT_FLAG — Twitter: 5-post thread
function buildConflictTwitterThread(content: InjuryPostContent, charLimit: number): string[] {
  const rtp = content.return_to_play;
  const teamWeeks = content.team_timeline_weeks;
  const teamDisclosure = teamWeeks != null ? `${teamWeeks} weeks` : 'day-to-day';

  const posts: string[] = [
    // Post 1: hook
    truncateWithEllipsis(
      `${BRAND_NAME} 🚩 ${content.athlete_name} — ${content.team}'s timeline doesn't add up.\nThey're saying ${teamDisclosure}. The biology says something different. 🧵`,
      charLimit
    ),
    // Post 2: the gap
    truncateWithEllipsis(
      [
        `The injury: ${content.injury_type}`,
        formatRtpWindow(rtp, content.injury_date, { label: 'Standard recovery', compact: true }),
        `Team disclosed: ${teamDisclosure} from report`,
        formatConflictGapLine(content, { compact: true }),
      ].join('\n'),
      charLimit
    ),
    // Post 3: clinical basis
    truncateWithEllipsis(
      `Here's why this matters:\n${content.conflict_reason ?? content.clinical_summary}`,
      charLimit
    ),
    // Post 4: RTP + evidence
    truncateWithEllipsis(
      `${formatRtpWindow(rtp, content.injury_date, { label: BRAND_READ_LABEL, compact: true })}\nWk 2: ${Math.round(rtp.probability_week_2 * 100)}% | Wk 4: ${Math.round(rtp.probability_week_4 * 100)}% | Wk 8: ${Math.round(rtp.probability_week_8 * 100)}%`,
      charLimit
    ),
    // Post 5: watch + signature
    truncateWithEllipsis(
      `Watch for: the signal that resolves this — imaging update, practice shift, or a quiet timeline revision that validates the flag.\n\n${OTM_SIGNATURE}`,
      charLimit
    ),
  ];
  return posts;
}

// ─── Long-form builders (Premium account, TWITTER_CHAR_LIMIT > 500) ───────────
// These produce single rich posts or 2-post threads rather than splitting
// content across 2-5 tweets to fit within the free-account 280-char limit.

/**
 * Long-form BREAKING or TRACKING — single post.
 * Full clinical summary, RTP, and OTM signature in one tweet.
 */
function buildLongFormBreakingOrTracking(content: InjuryPostContent): string[] {
  const rtp = content.return_to_play;
  const isTracking = content.content_type === 'TRACKING';
  const prefix = isTracking ? '📋 UPDATE: ' : '🚨 ';
  const rtpLine = isTracking
    ? formatRtpWindow(rtp, content.injury_date, { label: 'RTP window' })
    : formatRtpWindow(rtp, content.injury_date);

  const post = [
    `${prefix}${content.headline}`,
    '',
    `${content.athlete_name} (${content.team}) — ${content.injury_type}`,
    `Severity: ${content.injury_severity}`,
    '',
    stripMarkdown(content.clinical_summary),
    '',
    rtpLine,
    '',
    OTM_SIGNATURE,
  ].join('\n');

  return [post];
}

/**
 * Long-form DEEP_DIVE — 1 or 2 posts.
 * Post 1: full clinical content + RTP + signature.
 * Post 2 (only when postUrl provided): web link, + AequOs CTA when
 * carriesReferralCta. The CTA appears on the final post only.
 */
function buildLongFormDeepDive(content: InjuryPostContent, postUrl?: string): string[] {
  const rtp = content.return_to_play;

  const post1 = [
    `🔬 DEEP DIVE: ${content.headline}`,
    '',
    deepDiveSubjectLine(content),
    '',
    stripMarkdown(content.clinical_summary),
    '',
    formatRtpWindow(rtp, content.injury_date, { label: '⏱️ Return to Play' }),
    `Wk 2: ${Math.round(rtp.probability_week_2 * 100)}% | Wk 4: ${Math.round(rtp.probability_week_4 * 100)}% | Wk 8: ${Math.round(rtp.probability_week_8 * 100)}%`,
    '',
    OTM_SIGNATURE,
  ].join('\n');

  if (!postUrl) return [post1];

  const post2 = carriesReferralCta(content)
    ? [`Full clinical breakdown → ${postUrl}`, '', AEQUOS_CTA.trim()].join('\n')
    : `Full clinical breakdown → ${postUrl}`;

  return [post1, post2];
}

/**
 * Long-form CONFLICT_FLAG — 2-post thread.
 * Post 1: hook + injury + full clinical context + team vs OTM gap.
 * Post 2: watch-for signal + OTM signature.
 */
function buildLongFormConflict(content: InjuryPostContent): string[] {
  const rtp = content.return_to_play;
  const teamWeeks = content.team_timeline_weeks;
  const teamDisclosure = teamWeeks != null ? `${teamWeeks} weeks` : 'day-to-day';

  const post1 = [
    `${BRAND_NAME} 🚩 ${content.athlete_name} — ${content.team}'s timeline doesn't add up.`,
    '',
    `The injury: ${content.injury_type} | Severity: ${content.injury_severity}`,
    '',
    stripMarkdown(content.clinical_summary),
    '',
    'The gap:',
    `Team disclosed: ${teamDisclosure} from report`,
    formatRtpWindow(rtp, content.injury_date, { label: BRAND_READ_LABEL }),
    formatConflictGapLine(content),
    ...(content.conflict_reason ? ['', content.conflict_reason] : []),
  ].join('\n');

  const post2 = [
    'Watch for: the signal that resolves this — imaging update, practice shift, or a quiet timeline revision that validates the flag.',
    '',
    OTM_SIGNATURE,
  ].join('\n');

  return [post1, post2];
}

/**
 * Launch announcement — single cast/tweet introducing the platform.
 * Fires alongside the launch deep dive approval when LAUNCH_ANNOUNCEMENT=true.
 * Fits within 280 effective Twitter chars (URL counts as 23 via t.co).
 */
export function buildLaunchAnnouncement(postUrl: string): string {
  return [
    `🏥 Introducing ${BRAND_NAME} — AI sports injury intelligence, physician-founded.`,
    '',
    'We analyze injuries the way team docs do: three-axis classification, evidence-based RTP estimates, and no spin.',
    '',
    `Launching with our Moses Moody deep dive:\n${postUrl}`,
    '',
    `— ${BRAND_NAME}`,
  ].join('\n');
}

export function formatForFarcaster(content: InjuryPostContent, postUrl?: string): string[] {
  switch (content.content_type) {
    case 'BREAKING':
      return buildBreakingThread(content, FARCASTER_CHAR_LIMIT);
    case 'TRACKING':
      return buildTrackingThread(content, FARCASTER_CHAR_LIMIT);
    case 'DEEP_DIVE':
      return buildDeepDiveThread(content, FARCASTER_CHAR_LIMIT, postUrl, 'farcaster');
    case 'CONFLICT_FLAG':
      return [buildConflictFarcasterCast(content, FARCASTER_CHAR_LIMIT)];
  }
}

export function formatForTwitter(content: InjuryPostContent, postUrl?: string): string[] {
  // Read env var at call time so tests (and Railway config changes) take effect
  // without a module reload.
  const charLimit = Number(process.env.TWITTER_CHAR_LIMIT) || 280;
  const longForm = charLimit > 500;

  switch (content.content_type) {
    case 'BREAKING':
      return longForm
        ? buildLongFormBreakingOrTracking(content)
        : buildBreakingThread(content, charLimit);
    case 'TRACKING':
      return longForm
        ? buildLongFormBreakingOrTracking(content)
        : buildTrackingThread(content, charLimit);
    case 'DEEP_DIVE':
      return longForm
        ? buildLongFormDeepDive(content, postUrl)
        : buildDeepDiveThread(content, charLimit, postUrl, 'twitter');
    case 'CONFLICT_FLAG':
      return longForm
        ? buildLongFormConflict(content)
        : buildConflictTwitterThread(content, charLimit);
  }
}

export function formatForWeb(
  content: InjuryPostContent,
  status: 'PUBLISHED' | 'PENDING_REVIEW' = 'PUBLISHED',
  reviewReason?: string
): Record<string, unknown> {
  const pending = status === 'PENDING_REVIEW';
  return {
    athlete_name: content.athlete_name,
    sport: content.sport,
    team: content.team,
    injury_type: content.injury_type,
    injury_severity: content.injury_severity,
    content_type: content.content_type,
    headline: content.headline,
    clinical_summary: sanitizeClinicalSummary(content.clinical_summary),
    return_to_play_estimate: { ...content.return_to_play },
    ...(content.source_url !== undefined && { source_url: content.source_url }),
    ...(content.conflict_reason !== undefined && { conflict_reason: content.conflict_reason }),
    ...(content.team_timeline_weeks !== undefined && { team_timeline_weeks: content.team_timeline_weeks }),
    ...(content.parent_post_id !== undefined && { parent_post_id: content.parent_post_id }),
    ...(content.injury_date !== undefined && { injury_date: content.injury_date }),
    // Column name, and only a real value: web_create_injury_post's enum rejects
    // null, and strict inputs fail the WHOLE create on a bad key.
    ...((content.subject_kind === 'INJURY_TYPE' || content.subject_kind === 'ATHLETE') && {
      subject_kind: content.subject_kind,
    }),
    // The key must be the COLUMN name. This was `confidence`, which
    // web_create_injury_post's zod object does not declare — and z.object strips
    // unknown keys and returns success, so the model's post-level confidence was
    // discarded on 183 of 472 live PUBLISHED rows, every one of them on the
    // auto-publish path. rtp_confidence survived only because it rides nested
    // inside return_to_play_estimate, which IS in the schema.
    md_review_confidence: content.confidence,
    // `status` was ALSO stripped, for months, and the review path leaned on it:
    // the row landed at the DDL default PUBLISHED and a second call,
    // web_flag_for_md_review, flipped it. Had that call failed, a post routed to
    // physician review would have been live on the site and eligible for
    // ApprovalSync's re-cast to social. The server now declares `status` and
    // `md_review_reason` and files the md_reviews row in the SAME statement as
    // the post, echoing `md_review_filed`. `md_review_required` was always
    // declared and never sent; sending it means a review-routed row describes
    // itself from the first write.
    status,
    md_review_required: pending,
    ...(pending && reviewReason && { md_review_reason: reviewReason }),
  };
}
