/**
 * Injury Desk shortlist dry run. Read-only: it plans and prints, and files
 * nothing.
 *
 *   railway run --service sidelineiq-agents -- env \
 *     WEB_MCP_URL=https://sidelineiq-mcp-servers-production.up.railway.app/mcp \
 *     FARCASTER_MCP_URL= TWITTER_MCP_URL= npx tsx src/scripts/desk-shortlist-dryrun.ts [--now=<ISO>]
 *
 * --now replays an earlier date, ignoring posts filed after it. Candidates and
 * athlete tiers are today's, so treat a replay as a view of the ranking only.
 *
 * The numbers that must be zero: picks with no injury class, repeated athletes,
 * repeated injury types, and picks outside the slot count.
 */
import 'dotenv/config';
import { initializeMCPClients, disconnectAll } from '../utils/mcp-client-manager.js';
import { dueIssue, planDeskShortlist } from '../monitoring/desk-shortlist.js';
import { athleteKey, classifyInjury } from '../monitoring/desk-shortlist-ranking.js';

async function main(): Promise<void> {
  const arg = process.argv.find((a) => a.startsWith('--now='))?.slice(6);
  const now = arg ? new Date(arg) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`bad --now: ${arg}`);
  await initializeMCPClients();
  const plan = await planDeskShortlist(now);
  console.log(`\nnow=${now.toISOString()} due_issue=${dueIssue(now) ?? 'none'} slots=${plan.slots}\n\nSHORTLIST`);
  for (const p of plan.picks) {
    console.log(`  ${p.score}  ${p.post.athlete_name} (${p.post.sport}) | ${p.post.injury_type} | ${p.post.created_at.slice(0, 10)}`);
    for (const r of p.reasons) console.log(`        ${r}`);
  }
  console.log('\nNEXT IN THE RANKING');
  const chosen = new Set(plan.picks.map((p) => p.post.id));
  for (const p of plan.ranked.filter((r) => !chosen.has(r.post.id)).slice(0, 20)) {
    console.log(`  ${p.score}  ${p.post.athlete_name} | ${p.post.injury_type} | ${p.reasons[0]}`);
  }
  console.log('\nSKIPPED');
  for (const s of plan.skipped) console.log(`  ${s.athlete}: ${s.reason}`);

  const uniq = (xs: string[]): number => xs.length - new Set(xs).size;
  const checks: Array<[string, number]> = [
    ['picks with no injury class', plan.picks.filter((p) => !classifyInjury(p.post.injury_type)).length],
    ['repeated athletes', uniq(plan.picks.map((p) => athleteKey(p.post.sport, p.post.athlete_name)))],
    ['repeated injury types', uniq(plan.picks.map((p) => p.label))],
    ['picks over the slot count', Math.max(0, plan.picks.length - plan.slots)],
  ];
  console.log('');
  for (const [label, n] of checks) console.log(`  ${n === 0 ? 'OK  ' : 'FAIL'}  ${label}: ${n}`);
  if (checks.some(([, n]) => n > 0)) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnectAll().then(() => process.exit()));
