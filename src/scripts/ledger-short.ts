/**
 * One ledger card → one YouTube Short (8-week review decision 2,
 * docs/ledger-gate-review-2026-12-01.md). It fetches the frontend's 9:16 card,
 * wraps it in a 15-second still clip with ffmpeg, and prints the title and
 * description. It uploads nothing and calls no social tool: posting is by hand,
 * in YouTube Studio, and only once the post-gate clean-pass streak is met
 * (`ledger-gate-report.ts --through-week=N`).
 *
 *   railway run --service sidelineiq-agents -- env \
 *     WEB_MCP_URL=https://sidelineiq-mcp-servers-production.up.railway.app/mcp \
 *     FARCASTER_MCP_URL= TWITTER_MCP_URL= npx tsx src/scripts/ledger-short.ts PT-2026-037
 *
 *   --base=<origin>   where to fetch the card (default SITE_URL / www.paratros.com)
 *   --out=<dir>       output directory (default ./out/shorts, gitignored)
 *   --seconds=N       clip length, 12–20 per the spec (default 15)
 *
 * Needs ffmpeg on PATH (macOS: brew install ffmpeg). The row is read from
 * web_export_ledger, which returns published forecasts only; the card itself
 * refuses (404) a Tier 2 entry or a row whose hash does not re-derive, and so
 * does this script.
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initializeMCPClients, callTool, isServerAvailable, disconnectAll } from '../utils/mcp-client-manager.js';
import { isMCPError, extractMCPErrorMessage } from '../utils/publishing-pipeline.js';
import { siteOrigin } from '../config/brand.js';
import { shortDescription, shortTitle, type ShortRow } from '../ledger/short-text.js';

const argv = process.argv.slice(2);
const opt = (n: string) => argv.find((a) => a.startsWith(`${n}=`))?.slice(n.length + 1) ?? null;
const entryId = argv.find((a) => !a.startsWith('--'));

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function latestPublished(id: string): Promise<ShortRow & { tier: number }> {
  await initializeMCPClients();
  try {
    if (!isServerAvailable('web')) throw new Error('web MCP unavailable — set WEB_MCP_URL and MCP_AUTH_SECRET');
    const raw = await callTool('web', 'web_export_ledger', {});
    if (isMCPError(raw)) throw new Error(`web_export_ledger: ${extractMCPErrorMessage(raw)}`);
    const t = (raw as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
    if (!t) throw new Error('web_export_ledger returned no content');
    const rows = (JSON.parse(t) as { forecasts: Array<ShortRow & { tier: number }> }).forecasts.filter((f) => f.entry_id === id);
    const row = rows.sort((a, b) => a.version - b.version).at(-1);
    if (!row) throw new Error(`${id} has no published version`);
    return { ...row, f4_point: Number(row.f4_point), f4_low: Number(row.f4_low), f4_high: Number(row.f4_high) };
  } finally {
    await disconnectAll();
  }
}

async function main(): Promise<void> {
  if (!entryId || !/^PT-\d{4}-\d{3,}$/.test(entryId)) throw new Error('usage: ledger-short.ts PT-YYYY-NNN [--base=] [--out=] [--seconds=]');
  const seconds = Number(opt('--seconds') ?? 15);
  if (!Number.isInteger(seconds) || seconds < 12 || seconds > 20) throw new Error('--seconds must be an integer from 12 to 20 (spec: 12–20 s)');
  if (!hasFfmpeg()) throw new Error('ffmpeg not found on PATH (macOS: brew install ffmpeg)');

  const row = await latestPublished(entryId);
  if (row.tier !== 1) throw new Error(`${entryId} is Tier ${row.tier}: ledger-only, no card anywhere (promote with a v2 at tier 1)`);

  const base = (opt('--base') ?? siteOrigin()).replace(/\/$/, '');
  const url = `${base}/ledger/${entryId}/vertical`;
  const res = await fetch(url);
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/png')) {
    throw new Error(`${url} → HTTP ${res.status} ${res.headers.get('content-type') ?? ''} (404 = unpublished, Tier 2, or hash mismatch; or the route is not deployed)`);
  }

  const out = resolve(process.cwd(), opt('--out') ?? 'out/shorts');
  mkdirSync(out, { recursive: true });
  const stem = `${entryId}-v${row.version}`;
  const png = resolve(out, `${stem}.png`);
  const mp4 = resolve(out, `${stem}.mp4`);
  writeFileSync(png, Buffer.from(await res.arrayBuffer()));
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-loop', '1', '-i', png,
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
    '-t', String(seconds), '-r', '30',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-vf', 'scale=1080:1920',
    '-c:a', 'aac', '-shortest', '-movflags', '+faststart',
    mp4,
  ], { stdio: 'inherit' });

  const title = shortTitle(row);
  const description = shortDescription(row, siteOrigin());
  writeFileSync(resolve(out, `${stem}.txt`), `${title}\n\n${description}\n`);
  console.log(`clip:  ${mp4}\ncard:  ${png}\n\nTITLE\n${title}\n\nDESCRIPTION\n${description}`);
}

main().catch((err) => {
  console.error(`[LedgerShort] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
