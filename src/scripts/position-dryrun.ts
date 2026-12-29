/**
 * Scores the position each stored NFL/NBA post gives its athlete against the
 * roster, using the production check. Read-only.
 *
 * Exits 1 when a known real error (2026-12-29 census) goes unflagged. Every other
 * flagged post is printed for a person to read: each must be a real error, never
 * a naming variant or a comparison. "Not checked" says how much of the archive
 * the answer does not cover. Positions are TODAY's roster, not the post's date.
 *
 *   railway run --service sidelineiq-agents -- env \
 *     WEB_MCP_URL=https://sidelineiq-mcp-servers-production.up.railway.app/mcp \
 *     FARCASTER_MCP_URL= TWITTER_MCP_URL= npx tsx src/scripts/position-dryrun.ts
 */
import 'dotenv/config';
import { initializeMCPClients, callTool, disconnectAll } from '../utils/mcp-client-manager.js';
import { extractMCPErrorMessage, isMCPError } from '../utils/publishing-pipeline.js';
import { listAllPosts } from '../utils/web-posts.js';
import { looseNameKey } from '../agents/injury-intelligence/significance.js';
import { findPositionMismatch, statedPositions } from '../agents/injury-intelligence/athlete-position.js';
import type { SportKey } from '../types.js';

const MUST_FLAG = [
  '300c2d31', 'e7b2c763', '0820541b', 'e2aa8b19', 'cf3cdf75', '5517eae0', '9a35838d', '3b1d159c',
  'e2e51727', 'deaa5303', '9d83c38c', '3115377d', '4091af20',
];
/** Real errors the check cannot read: neither post ties the position to the
 *  athlete's name ("a demand-critical joint for a slot receiver whose…"). */
const KNOWN_UNREAD = ['90e2811e', 'f6806e79'];

interface PostRow {
  id: string;
  athlete_name: string | null;
  sport: string;
  headline: string | null;
  clinical_summary: string | null;
  content_type: string;
  status: string;
  created_at: string;
}

/** loose name → position, or null when two rostered athletes share the name. */
async function rosterPositions(sport: SportKey): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let offset = 0; ; ) {
    const res = await callTool('web', 'web_list_players', { sport, limit: 200, offset });
    if (isMCPError(res)) throw new Error(extractMCPErrorMessage(res));
    const page = JSON.parse((res as { content: Array<{ text: string }> }).content[0].text) as {
      players: Array<{ full_name: string; position: string | null; retired_at: string | null }>;
      has_more: boolean;
      next_offset: number;
    };
    for (const p of page.players.filter((x) => !x.retired_at)) {
      const key = looseNameKey(p.full_name);
      out.set(key, out.has(key) ? null : p.position);
    }
    if (!page.has_more) return out;
    offset = page.next_offset;
  }
}

async function main(): Promise<void> {
  await initializeMCPClients();
  const [nfl, nba, { posts, truncated }] = await Promise.all([
    rosterPositions('NFL'),
    rosterPositions('NBA'),
    listAllPosts<PostRow>({}, { maxPages: 200 }),
  ]);
  if (truncated) throw new Error('post scan truncated — refusing to report a partial answer');

  const flagged = new Set<string>();
  let checked = 0;
  let stating = 0;
  let noPosition = 0;
  for (const p of posts) {
    if ((p.sport !== 'NFL' && p.sport !== 'NBA') || !p.athlete_name) continue;
    const position = (p.sport === 'NFL' ? nfl : nba).get(looseNameKey(p.athlete_name));
    if (!position) {
      noPosition++;
      continue;
    }
    checked++;
    const text = `${p.headline ?? ''}. ${p.clinical_summary ?? ''}`;
    const options = { singleAthlete: p.content_type !== 'DEEP_DIVE' };
    if (statedPositions(text, p.athlete_name, p.sport, options).length > 0) stating++;
    const m = findPositionMismatch(text, p.athlete_name, p.sport, position, options);
    if (!m) continue;
    const id = p.id.slice(0, 8);
    flagged.add(id);
    console.log(
      `${MUST_FLAG.includes(id) ? 'known' : 'NEW  '} ${p.created_at.slice(0, 10)} ${p.status} ${p.content_type} ${id} ` +
        `${p.athlete_name}: post "${m.stated}", roster "${m.roster}"`,
    );
  }
  const missed = MUST_FLAG.filter((id) => !flagged.has(id));
  console.log(
    `\nchecked=${checked} stating_a_position=${stating} flagged=${flagged.size} ` +
      `not_checked(no single roster position)=${noPosition}`,
  );
  console.log(`known errors missed (must be 0): ${missed.length} ${missed.join(' ')}`);
  console.log(`known errors the check cannot read: ${KNOWN_UNREAD.filter((id) => !flagged.has(id)).join(' ')}`);
  await disconnectAll();
  process.exit(missed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
