// Publish one approved correction to a PUBLISHED post, from a data file.
//
// The text lives in data/post-corrections/*.json so what the physician approved
// is what is committed, reviewed and sent. The write is one call to
// web_correct_published_post, which puts the note above the article and keeps
// the whole previous row in audit_log. Nothing here can reach X or Farcaster.
//
// Usage:
//   npx tsx src/scripts/correct-published-post.ts --file=data/post-corrections/<f>.json
//   npx tsx src/scripts/correct-published-post.ts --file=<f> --corrected-by=<md user uuid> --apply
//
// Dry run is the default. --apply refuses on any day but the file's publish_on
// (New York): the note is dated and the article counts weeks "as of" that day,
// so a late publish needs new wording and a new approval, not a flag.

import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeMCPClients, callTool, disconnectAll } from '../utils/mcp-client-manager.js';
import { isMCPError, extractMCPErrorMessage } from '../utils/publishing-pipeline.js';
import { HEADLINE_MAX } from '../utils/content-formatter.js';

type Row = Record<string, unknown>;

export const CORRECTABLE = [
  'headline',
  'clinical_summary',
  'injury_type',
  'injury_date',
  'return_to_play_min_weeks',
  'return_to_play_max_weeks',
  'rtp_probability_week_2',
  'rtp_probability_week_4',
  'rtp_probability_week_8',
] as const;

/** Columns the tool itself moves. Everything outside both lists must not change. */
const BOOKKEEPING = ['version', 'correction_count', 'corrected_at', 'updated_at'];

export interface Correction {
  post_id: string;
  expected_version: number;
  /** YYYY-MM-DD, New York. The day the dated wording is true. */
  publish_on: string;
  correction_note: string;
  fields: Partial<Record<(typeof CORRECTABLE)[number], string | number>>;
}

export function parseCorrection(raw: string): Correction {
  const c = JSON.parse(raw) as Correction;
  const problems: string[] = [];
  if (!c.post_id) problems.push('post_id is missing');
  if (!Number.isInteger(c.expected_version)) problems.push('expected_version is missing');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.publish_on ?? '')) problems.push('publish_on must be YYYY-MM-DD');
  if (!c.correction_note?.trim()) problems.push('correction_note is empty');
  const allowed = new Set<string>(CORRECTABLE);
  for (const key of Object.keys(c.fields ?? {})) {
    if (!allowed.has(key)) problems.push(`${key} is not correctable`);
  }
  if (String(c.fields?.headline ?? '').length > HEADLINE_MAX) {
    problems.push(`headline is over ${HEADLINE_MAX} characters`);
  }
  if (problems.length > 0) throw new Error(`Correction file: ${problems.join('; ')}`);
  return { ...c, fields: c.fields ?? {} };
}

export function newYorkDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
}

/** Reasons the write must not run. Empty means it may. */
export function blockers(c: Correction, post: Row, today: string): string[] {
  const out: string[] = [];
  if (post.status !== 'PUBLISHED') out.push(`post is ${String(post.status)}, not PUBLISHED`);
  if (post.version !== c.expected_version) {
    out.push(`post is at version ${String(post.version)}, the file expects ${c.expected_version} (already applied?)`);
  }
  if (today !== c.publish_on) {
    out.push(`the wording is dated ${c.publish_on} and today is ${today} in New York; recompute it and get it approved`);
  }
  return out;
}

/** Postgres NUMERIC arrives as "0.030"; compare numbers as numbers. */
function same(a: unknown, b: unknown): boolean {
  if (typeof b === 'number') return a != null && Number(a) === b;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function expectedAfter(c: Correction, before: Row): Row {
  const article = c.fields.clinical_summary ?? before.clinical_summary;
  return { ...c.fields, clinical_summary: `${c.correction_note}\n\n${String(article)}` };
}

/** What the read-back must satisfy: the approved values landed, and nothing else moved. */
export function verifyAfter(c: Correction, before: Row, after: Row): string[] {
  const problems: string[] = [];
  const want = expectedAfter(c, before);
  for (const [key, value] of Object.entries(want)) {
    if (!same(after[key], value)) problems.push(`${key} is ${JSON.stringify(after[key])}`);
  }
  for (const key of Object.keys(before)) {
    if (key in want || BOOKKEEPING.includes(key)) continue;
    if (!same(after[key], before[key])) problems.push(`${key} changed and must not have`);
  }
  if (after.version !== Number(before.version) + 1) problems.push(`version is ${String(after.version)}`);
  if (after.correction_count !== Number(before.correction_count) + 1) {
    problems.push(`correction_count is ${String(after.correction_count)}`);
  }
  if (!after.corrected_at) problems.push('corrected_at is not set');
  return problems;
}

async function read<T>(tool: string, args: Row): Promise<T> {
  const res = await callTool('web', tool, args);
  if (isMCPError(res)) throw new Error(`${tool}: ${extractMCPErrorMessage(res)}`);
  const text = (res as { content?: Array<{ text?: string }> }).content?.[0]?.text;
  if (!text) throw new Error(`${tool} returned nothing`);
  return JSON.parse(text) as T;
}

function show(label: string, value: unknown): void {
  console.log(`  ${label}: ${String(value ?? 'null')}`);
}

async function run(argv: string[]): Promise<void> {
  const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const file = flag('file');
  const correctedBy = flag('corrected-by');
  const apply = argv.includes('--apply');
  if (!file) throw new Error('--file=data/post-corrections/<file>.json is required');
  if (apply && !correctedBy) throw new Error('--apply needs --corrected-by=<md user uuid>');

  const c = parseCorrection(readFileSync(resolve(file), 'utf8'));
  await initializeMCPClients();
  const before = await read<Row>('web_get_post', { post_id: c.post_id });

  console.log(apply ? '\nLIVE RUN' : '\nDRY RUN. Nothing will be written.');
  console.log(`${String(before.athlete_name)} ${c.post_id}, version ${String(before.version)}, ${String(before.status)}`);
  const want = expectedAfter(c, before);
  for (const key of CORRECTABLE) {
    if (!(key in want)) continue;
    console.log(`\n${key}`);
    show('before', before[key]);
    show('after ', want[key]);
  }

  const stop = blockers(c, before, newYorkDate(new Date()));
  if (stop.length > 0) {
    console.log(`\nBLOCKED:\n${stop.map((b) => `  - ${b}`).join('\n')}`);
    if (apply) process.exitCode = 1;
    return;
  }
  if (!apply) {
    console.log('\nNo blockers. Re-run with --corrected-by=<md user uuid> --apply to publish.');
    return;
  }

  const result = await read<{ audit_id: string }>('web_correct_published_post', {
    post_id: c.post_id,
    expected_version: c.expected_version,
    corrector_user_id: correctedBy,
    correction_note: c.correction_note,
    ...c.fields,
  });

  // Read back rather than trusting the write's own echo.
  const after = await read<Row>('web_get_post', { post_id: c.post_id });
  const audit = await read<{ entries: Array<{ id: string; payload?: { previous?: Row } }> }>(
    'web_list_audit_entries',
    { entity_type: 'injury_post', entity_id: c.post_id, limit: 20 },
  );
  const problems = verifyAfter(c, before, after);
  const kept = audit.entries.find((e) => e.id === result.audit_id)?.payload?.previous;
  for (const key of CORRECTABLE) {
    // to_jsonb keeps NUMERIC as a number, so the stored "0.100" compares as 0.1.
    if (!kept || !same(before[key], kept[key])) {
      problems.push(`audit row does not hold the original ${key}`);
    }
  }
  if (problems.length > 0) {
    console.error(`\nWRITTEN, BUT THE READ-BACK DISAGREES:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nPublished. Version ${String(after.version)}, audit row ${result.audit_id} holds the original.`);
  console.log(`Social ids unchanged: X ${String(after.twitter_id)}, Farcaster ${String(after.farcaster_hash)}`);
}

// Only run when invoked directly, so the tests can import the pure parts.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  run(process.argv.slice(2))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => disconnectAll());
}
