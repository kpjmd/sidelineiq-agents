import type { SportKey } from '../../types.js';
import { isSameAthleteName } from './significance.js';
import type { ResolvedPlayerInfo } from './fact-validator.js';

/**
 * An athlete's position comes from the roster, and is checked afterwards.
 *
 * Until 2026-12-29 no position reached either writing prompt, so the model
 * guessed one: Romello Height, a defensive end, was published as a "wide
 * receiver", and 14 other NFL posts were wrong the same way. Tyler Loop's source
 * said "kicker" and the post still said "running back", because the classifier
 * rewrites the description before the writer sees it.
 *
 * Two pieces, on the same principle as elapsed-claims.ts: buildPositionLine hands
 * the model the answer, which is a request, and findPositionMismatch compares
 * what it wrote with the roster, which is the guarantee.
 */

/** ESPN roster abbreviation → what a reader calls it, and the family it is compared in. */
type Family =
  | 'WR' | 'TE' | 'RB' | 'QB' | 'OL' | 'FRONT' | 'DB' | 'K' | 'P' | 'LS' // NFL
  | 'G' | 'F' | 'C'; // NBA

const NFL_POSITIONS: Record<string, { label: string; families: Family[] }> = {
  WR: { label: 'wide receiver', families: ['WR'] },
  TE: { label: 'tight end', families: ['TE'] },
  RB: { label: 'running back', families: ['RB'] },
  FB: { label: 'fullback', families: ['RB'] },
  QB: { label: 'quarterback', families: ['QB'] },
  OT: { label: 'offensive tackle', families: ['OL'] },
  T: { label: 'offensive tackle', families: ['OL'] },
  G: { label: 'guard', families: ['OL'] },
  C: { label: 'center', families: ['OL'] },
  OL: { label: 'offensive lineman', families: ['OL'] },
  // Edge rusher, defensive end and outside linebacker are one job under three
  // names, and ESPN and the press disagree about it constantly (Jonathan
  // Greenard: LB on the roster, DE in the reporting). One family.
  DE: { label: 'defensive end', families: ['FRONT'] },
  DT: { label: 'defensive tackle', families: ['FRONT'] },
  NT: { label: 'nose tackle', families: ['FRONT'] },
  DL: { label: 'defensive lineman', families: ['FRONT'] },
  EDGE: { label: 'edge rusher', families: ['FRONT'] },
  LB: { label: 'linebacker', families: ['FRONT'] },
  OLB: { label: 'outside linebacker', families: ['FRONT'] },
  ILB: { label: 'inside linebacker', families: ['FRONT'] },
  CB: { label: 'cornerback', families: ['DB'] },
  S: { label: 'safety', families: ['DB'] },
  FS: { label: 'safety', families: ['DB'] },
  SS: { label: 'safety', families: ['DB'] },
  DB: { label: 'defensive back', families: ['DB'] },
  PK: { label: 'kicker', families: ['K'] },
  K: { label: 'kicker', families: ['K'] },
  P: { label: 'punter', families: ['P'] },
  LS: { label: 'long snapper', families: ['LS'] },
};

// Basketball positions blur at the edges, so only guard vs center is a
// contradiction. "Wing" is deliberately not in the vocabulary at all.
const NBA_POSITIONS: typeof NFL_POSITIONS = {
  G: { label: 'guard', families: ['G', 'F'] },
  PG: { label: 'point guard', families: ['G', 'F'] },
  SG: { label: 'shooting guard', families: ['G', 'F'] },
  F: { label: 'forward', families: ['G', 'F', 'C'] },
  SF: { label: 'small forward', families: ['G', 'F', 'C'] },
  PF: { label: 'power forward', families: ['F', 'C'] },
  C: { label: 'center', families: ['F', 'C'] },
};

const PREMIER_LEAGUE_POSITIONS: Record<string, { label: string }> = {
  G: { label: 'goalkeeper' },
  D: { label: 'defender' },
  M: { label: 'midfielder' },
  F: { label: 'forward' },
};

const LABELS: Partial<Record<SportKey, Record<string, { label: string }>>> = {
  NFL: NFL_POSITIONS,
  NBA: NBA_POSITIONS,
  PREMIER_LEAGUE: PREMIER_LEAGUE_POSITIONS,
};

const CHECKED: Partial<Record<SportKey, typeof NFL_POSITIONS>> = {
  NFL: NFL_POSITIONS,
  NBA: NBA_POSITIONS,
};

/** The reader-facing name of a roster abbreviation, or null for one we do not know. */
export function positionLabel(sport: SportKey, position: string | null | undefined): string | null {
  if (!position) return null;
  return LABELS[sport]?.[position.trim().toUpperCase()]?.label ?? null;
}

/**
 * The roster position of the athlete a post is ABOUT, or null when we cannot say.
 *
 * Null for an ambiguous player (rows[0] of an unordered query) and when the
 * resolved player is not the athlete being written about: with name drift the
 * player is resolved from the source's tag while the post follows the classifier.
 * A wrong position from the roster would be worse than none, because the prompt
 * presents it as fact.
 */
export function rosterPositionFor(
  player: Pick<ResolvedPlayerInfo, 'full_name' | 'confidence' | 'position'> | null | undefined,
  athleteName: string,
): string | null {
  if (!player?.position) return null;
  if (player.confidence === 'ambiguous' || player.confidence === 'miss') return null;
  return isSameAthleteName(player.full_name, athleteName) ? player.position : null;
}

/** The prompt line for a single athlete. '' for a sport with no positions (UFC). */
export function buildPositionLine(sport: SportKey, position: string | null | undefined): string {
  if (!LABELS[sport]) return '';
  const label = positionLabel(sport, position);
  return label
    ? `Position: ${label} (from the team roster, authoritative). Do not call the athlete anything else, and base any position-specific reasoning on this.`
    : `Position: not confirmed. Do not state or imply the athlete's position or role unless the injury text above names it, and give no position-specific reasoning.`;
}

const NFL_WORDS: Array<[RegExp, Family]> = [
  [/^(?:wide receiver|wideout|slot receiver|receiver|WR)$/i, 'WR'],
  [/^(?:tight end|TE)$/i, 'TE'],
  [/^(?:running back|tailback|fullback|RB|FB)$/i, 'RB'],
  [/^(?:quarterback|QB)$/i, 'QB'],
  [/^(?:offensive (?:lineman|tackle|guard)|(?:left|right) (?:tackle|guard)|guard|center|OL|OT|LT|RT|LG|RG)$/i, 'OL'],
  [
    /^(?:edge(?: rusher| defender)?|pass rusher|defensive (?:end|tackle|lineman)|nose tackle|(?:outside |inside |middle )?linebacker|EDGE|DE|DT|NT|DL|LB|OLB|ILB)$/i,
    'FRONT',
  ],
  [/^(?:cornerback|corner|safety|defensive back|CB|DB|S)$/i, 'DB'],
  [/^(?:kicker|placekicker|PK|K)$/i, 'K'],
  [/^(?:punter|P)$/i, 'P'],
  [/^(?:long snapper|LS)$/i, 'LS'],
];
const NBA_WORDS: Array<[RegExp, Family]> = [
  [/^(?:(?:point |shooting |combo )?guard|PG|SG)$/i, 'G'],
  [/^(?:(?:small |power )?forward|SF|PF)$/i, 'F'],
  [/^(?:center|big man)$/i, 'C'],
];

// Longest first, so "defensive tackle" is not read as "tackle". Bare "tackle",
// "lineman" and "interior lineman" are absent: each names both sides of the ball.
const NFL_VOCAB =
  'wide receiver|slot receiver|wideout|receiver|tight end|running back|tailback|fullback|quarterback|' +
  'offensive lineman|offensive tackle|offensive guard|left tackle|right tackle|left guard|right guard|guard|center|' +
  'edge rusher|edge defender|pass rusher|defensive end|defensive tackle|defensive lineman|nose tackle|' +
  'outside linebacker|inside linebacker|middle linebacker|linebacker|' +
  'cornerback|corner|safety|defensive back|placekicker|kicker|punter|long snapper|' +
  'WR|TE|RB|FB|QB|OL|OT|LT|RT|LG|RG|EDGE|DE|DT|NT|DL|OLB|ILB|LB|CB|DB|PK|LS';
const NBA_VOCAB =
  'point guard|shooting guard|combo guard|guard|small forward|power forward|forward|center|big man|PG|SG|SF|PF';

const SUFFIX = /^(?:jr|sr|ii|iii|iv|v)\.?$/i;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The positions the prose gives THIS athlete, in the words it used.
 *
 * Attribution is the whole difficulty: most position words in a post are
 * comparisons ("sprint load is lower than a wide receiver's") or other people
 * ("protecting quarterback Joe Burrow"), so a phrase counts only when it is tied
 * to the athlete's name, or when it opens a sentence in a post about one athlete.
 */
export function statedPositions(
  text: string,
  athleteName: string,
  sport: SportKey,
  options: { singleAthlete?: boolean } = {},
): string[] {
  const vocab = sport === 'NFL' ? NFL_VOCAB : sport === 'NBA' ? NBA_VOCAB : null;
  const words = athleteName.trim().split(/\s+/).filter((w) => !SUFFIX.test(w));
  if (!vocab || words.length < 2) return [];

  const full = words.map(escapeRe).join('\\s+');
  const last = escapeRe(words[words.length - 1]);
  const w = `(${vocab})`;
  const patterns = [
    // "49ers wide receiver Romello Height", "Ravens RB Tyler Loop"
    `\\b${w}\\s+${full}\\b`,
    // "Hood, a Giants tight end", "Payne is a high-demand defensive tackle"
    `\\b${last}(?:\\s+[JS]r\\.)?(?:,|\\s+is|,\\s+who\\s+is)\\s+(?:an?|the)\\s+(?:[\\w'’-]+\\s+){0,3}?${w}\\b`,
    // "Kris Jenkins Jr. (WR, Detroit Lions)"
    `\\b${last}(?:\\s+[JS]r\\.)?\\s+\\(${w}\\b`,
    // "As a WR, Jenkins", "for a wide receiver like Height"
    `\\b[Aa]s\\s+an?\\s+(?:[\\w-]+\\s+){0,3}?${w},?\\s+(?:${full}|${last})\\b`,
    `\\b[Ff]or\\s+an?\\s+(?:[\\w-]+\\s+){0,3}?${w},?\\s+(?:like|such as)\\s+(?:${full}|${last})\\b`,
  ];
  if (options.singleAthlete !== false) {
    // "For a wide receiver, ankle health is demand-critical." Sentence-initial
    // only: mid-sentence it is nearly always a comparison.
    patterns.push(`(?:^|[.!?]\\s+|\\n\\s*)(?:For|As)\\s+an?\\s+(?:[\\w-]+\\s+){0,2}?${w},`);
  }
  const found = new Set<string>();
  for (const p of patterns) {
    for (const m of text.matchAll(new RegExp(p, 'g'))) found.add(m[1]);
  }
  return [...found];
}

export interface PositionMismatch {
  athlete: string;
  stated: string;
  roster: string;
}

/** The first stated position the roster contradicts, or null. Unknowns never fire. */
export function findPositionMismatch(
  text: string,
  athleteName: string,
  sport: SportKey,
  position: string | null | undefined,
  options: { singleAthlete?: boolean } = {},
): PositionMismatch | null {
  const roster = position ? CHECKED[sport]?.[position.trim().toUpperCase()] : undefined;
  if (!roster) return null;
  const table = sport === 'NFL' ? NFL_WORDS : NBA_WORDS;
  for (const stated of statedPositions(text, athleteName, sport, options)) {
    const family = table.find(([re]) => re.test(stated))?.[1];
    if (family && !roster.families.includes(family)) {
      return { athlete: athleteName, stated, roster: roster.label };
    }
  }
  return null;
}

/** The code recorded when the prose gives an athlete a position the roster contradicts. */
export const POSITION_MISMATCH_CODE = 'position_mismatch';
