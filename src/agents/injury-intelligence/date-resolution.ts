// Date Resolution Loop — runs INSIDE the Injury Thread Manager, BEFORE OTM.
//
// ESPN / News API reliably give the *report* date but rarely the injury-onset or
// surgery date. OTM's conflict flags depend on an accurate onset anchor. This
// module resolves that date in two passes:
//
//   Pass 1  — read the source text only (no web search). If confidence lands at
//             'probable' or 'confirmed', return immediately (the common, cheap path).
//   Pass 2  — only when Pass 1 is weak: re-run WITH Anthropic's native web_search
//             server tool to surface the specific date, then re-emit.
//
// The function is pure with respect to persistence: it returns the resolved dates
// and their provenance; the caller (poller) writes them to the thread via
// web_thread_update_dates. This keeps the loop unit-testable without a DB.

import Anthropic from '@anthropic-ai/sdk';
import { DATE_ANCHORING_SHARED } from './date-anchoring.js';
import { detectCarryoverSignals } from './carryover.js';
import type { RawInjuryEvent } from '../../types.js';
import type { ResolvedPlayerInfo, ExtractedInjuryMetadata } from './fact-validator.js';
import { buildCalendarBlock } from './season-calendar.js';
import { validateResolvedDates, type DateViolationCode } from './date-validation.js';
import {
  detectMonthOnly,
  monthOnlyDateEnabled,
  pinsDown,
  type ApproximateDate,
} from './approximate-date.js';
import { recordLlmUsage, type LlmUsageLike } from '../../utils/llm-usage.js';

const MODEL = 'claude-sonnet-4-6';

/**
 * Both passes sample at 0.
 *
 * The same event resolved to a different date on different poll cycles —
 * Patrick Mahomes went 2025-12-14 → 2025-12-15 → 2024-12-15 → 2025-12-15 across
 * three system writes six hours apart — and every one of those lines logged
 * `web_search=false`, which rules out the open web as the source of the
 * variance and leaves sampling. Pass 1 is extraction plus judgement behind a
 * forced tool call; there is no task-level value in sampling diversity, and the
 * tail is exactly what produces "2024" one draw in four.
 *
 * Not a determinism guarantee, and measurably not sufficient on its own: at
 * temperature 0 on 2026-09-09, Ashton Jeanty still answered 2026-08-23 /
 * 2026-08-24 / 2026-08-23 across three real calls. This is the SECONDARY lever.
 * The primary two are the CALENDAR REFERENCE block (which removes the
 * arithmetic the model was getting wrong) and not re-resolving a settled date
 * at all (isSettledThreadDate). Deliberately not an env knob: a hotter date
 * resolver is not a thing anyone wants, and a flag would double the state space
 * the determinism fixture has to cover. It is observable instead — the dry-run
 * reports distinct dates per event.
 */
const TEMPERATURE = 0;

// Native server-side web search (dynamic filtering; no beta header, no separate
// code_execution tool). Capped to keep per-event cost/latency bounded.
const WEB_SEARCH_TOOL = {
  type: 'web_search_20260209' as const,
  name: 'web_search',
  max_uses: 3,
};

const EMIT_TOOL = {
  name: 'emit_date_resolution',
  description:
    'Emit the resolved injury and surgery dates after reading the source (and, if used, the web search results).',
  input_schema: {
    type: 'object' as const,
    properties: {
      injury_date: {
        type: 'string',
        description:
          'ISO 8601 date (YYYY-MM-DD) when the injury or surgery ORIGINALLY occurred, resolved per the DATE ANCHORING rules. For a carryover — an injury the source describes as an ongoing recovery — this is the original date, never the date of the status update being read. Empty string if undeterminable; emit an empty string rather than substituting the report date, and set injury_date_confidence to \'unknown\'. The YEAR is part of the date and is the most common thing to get wrong here: take it from the CALENDAR REFERENCE block in the user message rather than assuming the current calendar year. A December injury reported in September belongs to the PREVIOUS December, and NFL/NBA/Premier League seasons straddle the year end.',
      },
      injury_date_confidence: {
        type: 'string',
        enum: ['unknown', 'possible', 'probable', 'confirmed'],
        description:
          'How well-anchored injury_date is, per the CONFIDENCE TIERS above. This measures the DATE only — not how sure you are of the injury itself. Use \'unknown\' when no rule resolves an original date, including when the only candidate is the report date on a report describing an ongoing recovery.',
      },
      surgery_date: {
        type: 'string',
        description:
          'ISO 8601 date of surgery if distinct and determinable, else empty string. It must fall on or after injury_date and, unless the source says otherwise, in the same season — two dates roughly a year apart at the same time of year mean one of them carries the wrong year.',
      },
      surgery_confirmed: {
        type: 'boolean',
        description:
          'True if a source confirms surgery occurred (independent of whether the surgery DATE is known).',
      },
      reasoning: {
        type: 'string',
        description: 'Brief source-cited explanation of the resolution.',
      },
    },
    required: ['injury_date_confidence'],
  },
};

export type DateConfidence = 'unknown' | 'possible' | 'probable' | 'confirmed';

export interface DateResolutionSource {
  url?: string;
  title?: string;
  stage: 'api' | 'web_search' | 'md_manual';
}

export interface DateResolutionInput {
  event: RawInjuryEvent;
  player: ResolvedPlayerInfo;
  metadata: ExtractedInjuryMetadata;
  reportedAt: Date;
  today: string; // YYYY-MM-DD
}

export interface DateResolutionResult {
  injury_date: string | null;
  injury_date_confidence: DateConfidence;
  surgery_date: string | null;
  surgery_confirmed: boolean;
  sources: DateResolutionSource[];
  used_web_search: boolean;
  /**
   * Shape/plausibility problems found in the model's emit and already acted on
   * (see date-validation.ts). Reported for logging and the audit trail; they do
   * not themselves force MD review, because the drop or downgrade they caused
   * already routes through the existing gates.
   */
  violations: DateViolationCode[];
  /** Set when the best available date is only a month. See approximate-date.ts. */
  approximate?: ApproximateDate;
}

// Minimal structural type so tests can inject a fake without pulling the full
// Anthropic surface. Matches the repo's singleton-client convention (agent.ts).
interface AnthropicLike {
  messages: { create: (params: Record<string, unknown>) => Promise<AnthropicMessage> };
}

interface AnthropicBlock {
  type: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: unknown;
  [key: string]: unknown;
}

interface AnthropicMessage {
  content: AnthropicBlock[];
  stop_reason?: string | null;
  usage?: LlmUsageLike | null;
}

let client: AnthropicLike | null = null;

function getClient(): AnthropicLike {
  if (!client) {
    client = new Anthropic() as unknown as AnthropicLike;
  }
  return client;
}

// Test seam: inject a fake client (or null to reset to a real one).
export function _setClientForTesting(fake: AnthropicLike | null): void {
  client = fake;
}

// ── Prompt construction ──────────────────────────────────────────────
// The DATE ANCHORING block now comes from the shared constant, so resolution
// logic is genuinely identical to OTM's rather than a copy that drifted.
// Confidence tiers are added below it.
function buildSystemPrompt(): string {
  return `You resolve WHEN a professional athlete's injury or surgery occurred. Accuracy is critical — these dates drive evidence-based return-to-play projections and conflict-flag generation. Output ONLY via the emit_date_resolution tool.

${DATE_ANCHORING_SHARED}

CONFIDENCE TIERS (set injury_date_confidence):
- confirmed = an explicit calendar date stated by the team or a Tier-1 credentialed reporter (Shams, Woj, Rapoport, Pelissero, Schefter equivalent).
- probable = a relative reference ("Wednesday", "yesterday", "today") resolvable against the report date. A stated month and day whose year you had to infer is 'probable' at best, never 'confirmed'.
- possible = only a vague window ("a few weeks ago", "earlier this season"), INCLUDING a month with no day ("underwent surgery in October", "in late October"). Never present the 1st of the month as if it were the reported day.
- unknown = no usable date anchor at all.
- For a FEED-kind source, the row's own timestamp NEVER justifies 'probable' or 'confirmed' on its own — textual corroboration in the source narrative is required. A carryover with no resolvable original date is 'unknown', not a confident guess at the report date.

DISTINCTIONS:
- The injury-occurred date and the surgery-performed date are different — resolve each separately.
- Surgery CONFIRMATION is distinct from the surgery DATE — a surgery can be confirmed without a known date. Set surgery_confirmed accordingly.
- Player statements may underreport severity — weight official team reports and credentialed reporters higher.
- Never guess or fabricate a date to raise confidence. If no rule resolves a date, leave injury_date empty and set confidence to 'unknown' or 'possible'.`;
}

function buildUserMessage(input: DateResolutionInput, withSearch: boolean): string {
  const { event, player, metadata, reportedAt, today } = input;
  const carryover = detectCarryoverSignals(event);
  const isFeed = (event.source_kind ?? 'feed') === 'feed';

  // The narrative is where the historical anchor actually lives — of the
  // in-window ESPN rows carrying an injury_details block, 13 of 21 state it
  // ONLY in longComment, which buildDescription drops. Without this the
  // anchoring rules above have nothing to read.
  const narrative = event.injury_description_long
    ? `Source narrative (published alongside the summary above — for a carryover injury the historical anchor is usually HERE, not in the summary):\n${event.injury_description_long}\n`
    : '';
  const designation = event.roster_designation
    ? `Roster designation: ${event.roster_designation}\n`
    : '';

  // Computed, and stated to the model as authoritative. The arithmetic it
  // replaces — "which December is the most recent one", "does the NFL season
  // straddle the year end", "what local day was this stamped" — is precisely
  // the arithmetic the model got wrong in production.
  const calendar = buildCalendarBlock({ today, reportedAt, sport: event.sport });

  const base = `Resolve the injury/surgery date.
${calendar}

Athlete: ${player.full_name}
Team: ${player.current_team_name ?? event.team}
Sport: ${event.sport}
Injury (raw): ${event.injury_description}
Body part: ${metadata.primary_body_part ?? 'unspecified'}${metadata.injury_type_hint ? ` (${metadata.injury_type_hint})` : ''}
${narrative}${designation}Source kind: ${isFeed ? 'feed — a league-wide status table; the URL below is the same for every athlete and is NOT a story about this injury' : 'article'}
Source: ${event.source_url}
Source name: ${event.source_name ?? 'unknown'}
Reported at: ${reportedAt.toISOString()}
Current date: ${today}`;

  const carryoverBlock =
    carryover.strength === 'none'
      ? ''
      : `

CARRYOVER SIGNAL DETECTED (${carryover.strength}): ${carryover.codes.join(', ')}
Evidence: ${carryover.evidence.map((e) => `"${e}"`).join(' | ')}
This report is very likely a STATUS UPDATE on an injury that occurred BEFORE the report date. Resolve the ORIGINAL injury/surgery date, not the date of this update. If the narrative gives only a relative period ("last season", "in December", "Week 4"), resolve it to the best-supported calendar date and set the confidence tier accordingly. Do NOT emit the report date.`;

  if (!withSearch) {
    return `${base}${carryoverBlock}

Resolve the date from the source text above, then emit via emit_date_resolution.`;
  }

  return `${base}${carryoverBlock}

The source text alone was insufficient to resolve the date with confidence. Use web_search to find the specific date this injury or surgery occurred — search the athlete name plus the injury and team, targeting recent, credentialed reporting. Then emit via emit_date_resolution with the best-supported date and confidence tier.`;
}

// ── Response parsing ─────────────────────────────────────────────────
function extractEmit(blocks: AnthropicBlock[]): Record<string, unknown> | null {
  // The forced/auto emit_date_resolution tool_use block.
  for (const block of blocks) {
    if (block.type === 'tool_use' && block.name === 'emit_date_resolution' && block.input) {
      return block.input;
    }
  }
  return null;
}

function extractSearchSources(blocks: AnthropicBlock[]): DateResolutionSource[] {
  const sources: DateResolutionSource[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block.type !== 'web_search_tool_result') continue;
    const results = Array.isArray(block.content) ? block.content : [];
    for (const r of results as Array<Record<string, unknown>>) {
      if (r?.type !== 'web_search_result') continue;
      const url = typeof r.url === 'string' ? r.url : undefined;
      if (url && seen.has(url)) continue;
      if (url) seen.add(url);
      sources.push({
        url,
        title: typeof r.title === 'string' ? r.title : undefined,
        stage: 'web_search',
      });
    }
  }
  return sources;
}

/**
 * Normalize the model's emit, then VALIDATE it.
 *
 * Validation happens here rather than at the call site so it covers both passes
 * and, critically, runs BEFORE the Pass-1 fast path reads the confidence. One
 * behaviour change worth knowing: a malformed Pass-1 emit now falls through to
 * the web-search pass instead of being returned, because dropping the date
 * drops the confidence with it. That costs one extra search on a rare path.
 */
function toResult(
  emit: Record<string, unknown> | null,
  sources: DateResolutionSource[],
  usedWebSearch: boolean,
  today: string,
): DateResolutionResult {
  const injuryDateRaw = typeof emit?.injury_date === 'string' ? emit.injury_date.trim() : '';
  const surgeryDateRaw = typeof emit?.surgery_date === 'string' ? emit.surgery_date.trim() : '';
  const confidence = (emit?.injury_date_confidence as DateConfidence) ?? 'unknown';
  const validated = validateResolvedDates({
    injury_date: injuryDateRaw || null,
    injury_date_confidence: ['unknown', 'possible', 'probable', 'confirmed'].includes(confidence)
      ? confidence
      : 'unknown',
    surgery_date: surgeryDateRaw || null,
    surgery_confirmed: emit?.surgery_confirmed === true,
    today,
  });

  return { ...validated, sources, used_web_search: usedWebSearch };
}

/**
 * Hold a month-only date at `possible`. The injury date stays for the MD to see.
 * The surgery date is removed, because it carries no confidence of its own and
 * every reader takes it as exact.
 */
function capMonthOnly(
  result: DateResolutionResult,
  approx: ApproximateDate,
  surgeryOnly: boolean,
): DateResolutionResult {
  return {
    ...result,
    surgery_date: null,
    injury_date_confidence:
      !surgeryOnly && ['probable', 'confirmed'].includes(result.injury_date_confidence)
        ? 'possible'
        : result.injury_date_confidence,
    violations: [...result.violations, 'date_month_only'],
    ...(surgeryOnly ? {} : { approximate: approx }),
  };
}

/**
 * Resolve the injury/surgery date for an athlete injury event.
 *
 * Pass 1 reads the source only. If confidence is probable/confirmed it returns
 * without paying for a web search. Otherwise Pass 2 runs the native web_search
 * server tool and re-emits, returning whatever confidence results (the caller
 * flags needs_date_review when it is still 'unknown').
 *
 * Never throws for a "no date found" outcome — that is a valid 'unknown' result.
 */
export async function resolveInjuryDate(
  input: DateResolutionInput,
): Promise<DateResolutionResult> {
  const anthropic = getClient();
  const system = buildSystemPrompt();
  const apiSource: DateResolutionSource[] = input.event.source_url
    ? [{ url: input.event.source_url, stage: 'api' }]
    : [];

  // ── Pass 1: source text only, forced emit ──────────────────────────
  const pass1 = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 2048,
    temperature: TEMPERATURE,
    system,
    tools: [EMIT_TOOL],
    tool_choice: { type: 'tool', name: 'emit_date_resolution' },
    messages: [{ role: 'user', content: buildUserMessage(input, false) }],
  });
  recordLlmUsage(input.event.sport, 'resolver_pass1', pass1.usage);

  const pass1Emit = extractEmit(pass1.content ?? []);
  let pass1Result = toResult(pass1Emit, apiSource, false, input.today);

  const monthOnly = monthOnlyDateEnabled();
  const injuryApprox = monthOnly ? detectMonthOnly(input.event, pass1Result.injury_date) : null;
  const surgeryApprox = monthOnly ? detectMonthOnly(input.event, pass1Result.surgery_date) : null;
  if (injuryApprox) pass1Result = capMonthOnly(pass1Result, injuryApprox, false);
  else if (surgeryApprox) pass1Result = capMonthOnly(pass1Result, surgeryApprox, true);

  if (
    pass1Result.injury_date_confidence === 'probable' ||
    pass1Result.injury_date_confidence === 'confirmed'
  ) {
    return pass1Result; // fast path — no search cost
  }

  // ── Pass 2: with web_search. tool_choice must be 'auto' (the server
  // runs web_search first), so drive pause_turn continuations to a cap. ──
  const pass2Params = {
    model: MODEL,
    max_tokens: 4096,
    temperature: TEMPERATURE,
    // Marking the request cacheable also lets the server cache inside it, so
    // each search iteration re-reads the earlier ones at 0.1x. Measured on 4
    // real lookups (2026-11-09): $0.138 -> $0.081. Pass 1 is one short call
    // and stays a plain string.
    system: [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }],
    tools: [WEB_SEARCH_TOOL, EMIT_TOOL],
    tool_choice: { type: 'auto' as const },
  };
  const messages: Array<Record<string, unknown>> = [
    { role: 'user', content: buildUserMessage(input, true) },
  ];

  const allBlocks: AnthropicBlock[] = [];
  let response = await anthropic.messages.create({ ...pass2Params, messages });
  recordLlmUsage(input.event.sport, 'resolver_search', response.usage);
  allBlocks.push(...(response.content ?? []));

  let continuations = 0;
  while (response.stop_reason === 'pause_turn' && continuations < 3) {
    messages.push({ role: 'assistant', content: response.content });
    response = await anthropic.messages.create({ ...pass2Params, messages });
    recordLlmUsage(input.event.sport, 'resolver_search', response.usage);
    allBlocks.push(...(response.content ?? []));
    continuations += 1;
  }

  const pass2Emit = extractEmit(allBlocks);
  const sources = [...apiSource, ...extractSearchSources(allBlocks)];
  // Fall back to Pass 1's emit if Pass 2 never emitted (e.g. exhausted continuations).
  const pass2Result = toResult(pass2Emit ?? pass1Emit, sources, true, input.today);
  if (!monthOnly) return pass2Result;

  // The search was run to find the day. Accept its answer only if it did.
  const vague = injuryApprox ?? detectMonthOnly(input.event, pass2Result.injury_date);
  if (vague) {
    const found =
      sources.some((s) => s.stage === 'web_search') &&
      ['probable', 'confirmed'].includes(pass2Result.injury_date_confidence) &&
      pinsDown(vague, pass2Result.injury_date, pass2Result.surgery_date);
    return found ? pass2Result : capMonthOnly(pass2Result, vague, false);
  }
  return pass2Result;
}
