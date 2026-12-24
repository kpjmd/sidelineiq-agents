/**
 * Ranking for the Injury Desk shortlist. Pure: rows in, ordered picks out.
 *
 * WHY NOT computePromotionScore. That score is 40% athlete tier and 35%
 * team-vs-OTM conflict, and knows nothing about the injury itself. Replayed over
 * 2026-09-15..12-24 its 55 bar would have proposed 68 athletes, 4 of them
 * SEVERE: every tier-1 hamstring strain scored 63, while a tier-2 quadriceps
 * tendon rupture stopped at 53. A desk entry is a physician breakdown, so the
 * injury has to be interesting first.
 *
 * It RANKS and never gates on a number. The only hard requirement is a
 * recognised injury class; a routine strain, bruise, soreness, concussion or
 * illness has none and is never proposed.
 */
import type { AthleteTier } from '../types.js';

export interface ShortlistPost {
  id: string;
  athlete_name: string;
  sport: string;
  injury_type: string | null;
  content_type: string;
  headline: string | null;
  clinical_summary: string | null;
  injury_date: string | null;
  created_at: string;
  status: string;
  subject_kind?: string | null;
}

interface InjuryClass {
  label: string;
  points: 45 | 32 | 20;
  /** Can happen again within a season, so two dates mean two episodes. For the
   *  rest, two dates on one athlete are two readings of one injury. */
  recurs?: true;
  re: RegExp;
}

/** First match wins, so the most serious reading of a combined injury is used. */
const INJURY_CLASSES: readonly InjuryClass[] = [
  { label: 'Achilles rupture', points: 45, re: /achilles[^,;]*\b(ruptur|tear|torn)|\b(ruptur|torn)\w*[^,;]*achilles/i },
  { label: 'ACL tear', points: 45, re: /\bACL\b/i },
  { label: 'patellar tendon rupture', points: 45, re: /patellar tendon[^,;]*(ruptur|tear)|(ruptur|torn)\w*[^,;]*patellar tendon/i },
  { label: 'quadriceps tendon rupture', points: 45, re: /quad\w* tendon[^,;]*(ruptur|tear)/i },
  { label: 'pectoral rupture', points: 45, re: /pectoral\w*[^,;]*(ruptur|tear)/i },
  { label: 'biceps or triceps tendon rupture', points: 45, re: /\b(biceps|triceps)\b[^,;]*(ruptur|tear)|(ruptur|torn)\w*[^,;]*\b(biceps|triceps)\b/i },
  { label: 'hamstring rupture', points: 45, re: /hamstring[^,;]*(ruptur|avuls)/i },
  { label: 'blood clot', points: 45, re: /thrombosis|\bDVT\b|blood clot|embol/i },
  { label: 'Lisfranc injury', points: 45, re: /lisfranc/i },
  { label: 'Jones fracture', points: 45, re: /\bjones\b/i },
  { label: 'plantar plate or turf toe injury', points: 45, re: /plantar plate|turf toe/i },
  { label: 'tibia or bimalleolar fracture', points: 45, re: /bi-?malleolar|\btibia\w*[^,;]*fractur|fractur\w*[^;]*\btibia/i },
  { label: 'patella dislocation', points: 45, recurs: true, re: /patella\w* dislocat/i },
  { label: 'elbow UCL injury', points: 32, re: /\bUCL\b/i },
  { label: 'dislocation', points: 32, recurs: true, re: /dislocat|sublux/i },
  { label: 'meniscus injury', points: 32, re: /menisc/i },
  { label: 'labral tear', points: 32, re: /labr(al|um)/i },
  { label: 'cartilage injury', points: 32, re: /osteochond|chondral|cartilage/i },
  { label: 'bone stress injury', points: 32, re: /stress (reaction|fracture|injury)/i },
  { label: 'fracture', points: 32, re: /fractur|broken/i },
  { label: 'cervical or lumbar disc injury', points: 32, re: /herniat|\bdisc\b|stenosis/i },
  { label: 'plantar fascia tear', points: 32, re: /plantar fascia[^,;]*(tear|ruptur)/i },
  { label: 'knee arthroscopy', points: 32, re: /arthroscop/i },
  { label: 'oblique or core muscle tear', points: 32, re: /(oblique|abdominal|core muscle)[^,;]*tear|sports hernia|athletic pubalgia/i },
  { label: 'PCL injury', points: 32, re: /\bPCL\b/i },
  { label: 'stinger', points: 20, recurs: true, re: /stinger|brachial plexus/i },
  { label: 'high ankle sprain', points: 20, recurs: true, re: /syndesmo|high ankle/i },
  { label: 'MCL tear', points: 20, re: /\bMCL\b[^,;]*tear/i },
];

const TIER_POINTS: Record<AthleteTier, number> = { 1: 30, 2: 18, 3: 6, 4: 0 };
export const STORY_CAP = 25;
/** Two dates closer than this are one injury dated twice, not a recurrence. */
const EPISODE_GAP_DAYS = 14;
/** An injury this old when the post ran is a long recovery, not a new subject.
 *  Without this a year-old ACL tear outranks, and by variety removes, a new one. */
const OLD_INJURY_DAYS = 90;
const OLD_INJURY_PENALTY = 15;
const DAY_MS = 86_400_000;

export function classifyInjury(injuryType: string | null | undefined): InjuryClass | null {
  if (!injuryType) return null;
  return INJURY_CLASSES.find((c) => c.re.test(injuryType)) ?? null;
}

export interface ShortlistPick {
  post: ShortlistPost;
  label: string;
  tier: AthleteTier;
  score: number;
  /** First line is the plain-language reason; the rest is the breakdown. */
  reasons: string[];
}

export function athleteKey(sport: string | null | undefined, name: string | null | undefined): string {
  return `${sport ?? ''}|${(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

/** Number of dated episodes, counting dates at least EPISODE_GAP_DAYS apart. */
export function countEpisodes(dates: Array<string | null>): number {
  const times = dates
    .map((d) => (d ? Date.parse(d.slice(0, 10)) : NaN))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  let episodes = 0;
  let last = -Infinity;
  for (const t of times) {
    if (t - last >= EPISODE_GAP_DAYS * DAY_MS) {
      episodes++;
      last = t;
    }
  }
  return episodes;
}

const SEASON_OVER_RE =
  /(?<!not )(?<!isn't )season-ending|\bout for the (season|year)\b|remainder of the [\w– -]{0,20}season|placed on (season-ending )?(injured reserve|IR)\b|\bIR placement/i;
const PLAYING_THROUGH_RE = /\bplay(ing|ed)? through\b/i;

interface StorySignal {
  points: number;
  text: string;
}

function storySignals(cls: InjuryClass, best: ShortlistPost, history: ShortlistPost[]): StorySignal[] {
  const out: StorySignal[] = [];
  if (cls.recurs) {
    const n = countEpisodes(
      history.filter((p) => classifyInjury(p.injury_type)?.label === cls.label).map((p) => p.injury_date),
    );
    if (n >= 2) out.push({ points: 15, text: `${n} separate episodes covered` });
  }
  // The chosen post and anything filed since: an IR move often arrives as its
  // own post, with the injury left out.
  const since = history.filter((p) => Date.parse(p.created_at) >= Date.parse(best.created_at));
  const says = (re: RegExp) => since.some((p) => re.test(`${p.injury_type ?? ''}\n${p.headline ?? ''}\n${p.clinical_summary ?? ''}`));
  if (says(SEASON_OVER_RE)) out.push({ points: 10, text: 'our coverage mentions IR or a season-ending absence' });
  if (says(PLAYING_THROUGH_RE)) out.push({ points: 10, text: 'our coverage mentions playing through it' });
  if (since.some((p) => p.content_type === 'CONFLICT_FLAG')) {
    out.push({ points: 10, text: 'team timeline conflicts with the literature' });
  }
  return out;
}

/**
 * Best pick per athlete, best first.
 *
 * `posts` is the whole history window; only posts inside `lookbackDays` can be
 * the pick, the older ones exist to count episodes.
 */
export function rankShortlist(
  posts: ShortlistPost[],
  opts: { now: Date; lookbackDays: number; tierOf: (name: string, sport: string) => AthleteTier },
): ShortlistPick[] {
  const since = opts.now.getTime() - opts.lookbackDays * DAY_MS;
  const byAthlete = new Map<string, ShortlistPost[]>();
  for (const p of posts) {
    // A type-led DEEP_DIVE is about an injury, not about the athlete it names.
    if (p.status !== 'PUBLISHED' || p.subject_kind === 'INJURY_TYPE') continue;
    if (p.sport !== 'NFL' && p.sport !== 'NBA') continue;
    if (!(Date.parse(p.created_at) <= opts.now.getTime())) continue;
    const key = athleteKey(p.sport, p.athlete_name);
    const list = byAthlete.get(key);
    if (list) list.push(p);
    else byAthlete.set(key, [p]);
  }

  const picks: ShortlistPick[] = [];
  for (const history of byAthlete.values()) {
    let best: ShortlistPost | null = null;
    let cls: InjuryClass | null = null;
    // Newest first, so equal classes keep the most recent post.
    for (const p of [...history].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
      if (!(Date.parse(p.created_at) >= since)) continue;
      const c = classifyInjury(p.injury_type);
      if (c && (!cls || c.points > cls.points)) {
        best = p;
        cls = c;
      }
    }
    if (!best || !cls) continue;

    const tier = opts.tierOf(best.athlete_name, best.sport);
    const story = storySignals(cls, best, history);
    const storyPoints = Math.min(STORY_CAP, story.reduce((s, x) => s + x.points, 0));
    const ageDays = best.injury_date
      ? (Date.parse(best.created_at) - Date.parse(best.injury_date.slice(0, 10))) / DAY_MS
      : 0;
    const old = ageDays > OLD_INJURY_DAYS;
    const why = [
      cls.label,
      `tier ${tier} athlete`,
      ...story.map((s) => s.text),
      ...(old ? [`injury was already ${Math.round(ageDays / 7)} weeks old`] : []),
    ].join('; ');
    picks.push({
      post: best,
      label: cls.label,
      tier,
      score: cls.points + TIER_POINTS[tier] + storyPoints - (old ? OLD_INJURY_PENALTY : 0),
      reasons: [
        `Why: ${why}`,
        `clinical=${cls.label} (+${cls.points})`,
        `athlete=tier ${tier} (+${TIER_POINTS[tier]})`,
        `story (+${storyPoints})`,
        ...(old ? [`old injury (-${OLD_INJURY_PENALTY})`] : []),
      ],
    });
  }
  return picks.sort(
    (a, b) => b.score - a.score || Date.parse(b.post.created_at) - Date.parse(a.post.created_at),
  );
}
