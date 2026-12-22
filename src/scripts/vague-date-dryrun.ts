/**
 * Read-only. Month-only dates and stale-thread reuse, against live data.
 *
 * A. Live ESPN rows whose text names a month without a day: what a guessed 1st
 *    would become. Read the list; a row that states a day must not be in it.
 * B. Stored threads opened while an older dated thread for the same player, body
 *    part and side was still open and over 21 days quiet: reuse or not, and why.
 * C. --resolve: runs the real resolver on live rows matching --name (paid calls).
 *
 * Must be zero (exit 1): a stated day read as month-only, a reuse where the two
 * threads hold confident dates over 45 days apart.
 *
 *   railway run --service sidelineiq-agents -- env \
 *     WEB_MCP_URL=https://sidelineiq-mcp-servers-production.up.railway.app/mcp \
 *     FARCASTER_MCP_URL= TWITTER_MCP_URL= npx tsx src/scripts/vague-date-dryrun.ts --resolve --name="Anthony Edwards"
 */
import 'dotenv/config';
import { initializeMCPClients, callTool, disconnectAll } from '../utils/mcp-client-manager.js';
import { ESPNNFLSource } from '../monitoring/sports/espn-nfl.js';
import { ESPNNBASource } from '../monitoring/sports/espn-nba.js';
import { detectMonthOnly, namesDayInMonth } from '../agents/injury-intelligence/approximate-date.js';
import { reportText } from '../agents/injury-intelligence/carryover.js';
import { resolveInjuryDate } from '../agents/injury-intelligence/date-resolution.js';
import { canReuseStaleThread } from '../monitoring/stale-thread.js';
import type { RawInjuryEvent } from '../types.js';

interface Thread {
  id: string; player_id: string; athlete_name: string; sport: RawInjuryEvent['sport']; espn_athlete_id?: string;
  body_part: string | null; laterality: string | null; status: string; closed_at?: string | null;
  injury_date: string | null; injury_date_confidence: string; first_reported_at: string;
}
const DAY = 86_400_000;
const name = process.argv.find((a) => a.startsWith('--name='))?.slice(7);

async function threads(): Promise<Thread[]> {
  const pages = await Promise.all(
    ['ACTIVE', 'RESOLVED'].map(async (status) => {
      const rows: Thread[] = [];
      for (let offset = 0; ; offset += 500) {
        const raw = (await callTool('web', 'web_list_threads', { status, limit: 500, offset })) as { content: Array<{ text: string }> };
        const page: Thread[] = JSON.parse(raw.content[0].text).threads ?? [];
        rows.push(...page);
        if (page.length < 500) return rows;
      }
    }),
  );
  return pages.flat();
}

async function main(): Promise<void> {
  await initializeMCPClients();
  const [nfl, nba, all] = await Promise.all([new ESPNNFLSource().fetchLatestEvents(), new ESPNNBASource().fetchLatestEvents(), threads()]);
  const events = [...nfl, ...nba];
  let bad = 0;

  console.log(`\nA. month-only wording (${events.length} live rows)`);
  let vague = 0;
  for (const e of events) {
    for (let back = 0; back < 12; back++) {
      const d = new Date(Date.UTC(e.reported_at.getUTCFullYear(), e.reported_at.getUTCMonth() - back, 1));
      const hit = detectMonthOnly(e, d.toISOString().slice(0, 10));
      if (!hit) continue;
      vague++;
      const wrong = namesDayInMonth(reportText(e), d.getUTCMonth() + 1);
      if (wrong) bad++;
      console.log(`${wrong ? 'BAD ' : ''}${e.athlete_name} (${e.sport}) → ${hit.label} | ${reportText(e).match(new RegExp(`[^.]*${hit.label.split(/[ -]/).at(-2)!.slice(0, 3)}[^.]*`, 'i'))?.[0].trim().slice(0, 150)}`);
    }
  }
  console.log(`rows=${vague}`);

  console.log('\nB. second threads opened beside an older quiet one');
  const pairs = all.flatMap((b) =>
    all
      .filter((a) =>
        a.id !== b.id && a.player_id === b.player_id && a.body_part && a.body_part === b.body_part && a.injury_date &&
        (a.laterality === b.laterality || a.laterality === 'UNSPECIFIED' || b.laterality === 'UNSPECIFIED') &&
        Date.parse(b.first_reported_at) - Date.parse(a.first_reported_at) > 21 * DAY &&
        (a.status === 'ACTIVE' || (a.closed_at ?? '') > b.first_reported_at))
      .map((a) => ({ a, b })),
  );
  const tally: Record<string, number> = {};
  for (let i = 0; i < pairs.length; i += 5) {
    await Promise.all(
      pairs.slice(i, i + 5).map(async ({ a, b }) => {
        const event = {
          sport: b.sport, athlete_name: b.athlete_name, injury_description: '', source_url: '', team: '',
          espn_athlete_id: b.espn_athlete_id, reported_at: new Date(b.first_reported_at),
        } as RawInjuryEvent;
        const v = await canReuseStaleThread(event, { ...a, status: 'ACTIVE' } as never, b.body_part);
        tally[v.reason] = (tally[v.reason] ?? 0) + 1;
        const apart = b.injury_date ? Math.abs(Date.parse(b.injury_date) - Date.parse(a.injury_date!)) / DAY : null;
        const wrong = v.reuse && apart !== null && apart > 45 && b.injury_date_confidence !== 'possible';
        if (wrong) bad++;
        console.log(`${wrong ? 'BAD ' : ''}${b.athlete_name} ${b.body_part}: old ${a.injury_date?.slice(0, 10)} new ${b.injury_date?.slice(0, 10) ?? 'none'} opened ${b.first_reported_at.slice(0, 10)} → ${v.reuse ? 'REUSE' : 'new thread'} (${v.reason})`);
      }),
    );
  }
  console.log(JSON.stringify(tally));

  if (process.argv.includes('--resolve') && name) {
    console.log('\nC. real resolver');
    for (const e of events.filter((x) => x.athlete_name === name)) {
      const r = await resolveInjuryDate({
        event: e,
        player: { full_name: e.athlete_name, current_team_name: e.team } as never,
        metadata: { primary_body_part: e.injury_details?.type?.toLowerCase() ?? null } as never,
        reportedAt: e.reported_at,
        today: new Date().toISOString().slice(0, 10),
      });
      console.log(e.athlete_name, JSON.stringify({ ...r, sources: r.sources.length }));
    }
  }
  console.log(`\nmust be zero: ${bad}`);
  await disconnectAll();
  process.exit(bad ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
