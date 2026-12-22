import type { RawInjuryEvent } from '../../types.js';
import { INJURY_WORD, MONTHS, reportText } from './carryover.js';
import { parseIsoDate } from './season-calendar.js';

/**
 * A source that names only a month has not given a date.
 *
 * ESPN's row said Anthony Edwards "underwent arthroscopic right knee surgery in
 * late October". The resolver emitted 2026-10-01 at `probable`, which skipped the
 * web search, and the post counted 11 weeks from a day nobody had reported (the
 * surgery was 10-29). His four games of Oct 21-26 then read as a comeback.
 *
 * The prompt asks for `possible` here. This function is the guarantee.
 */
export interface ApproximateDate {
  /** "late October 2026", as a reader should see it. */
  label: string;
  /** First and last calendar day the wording allows, inclusive. */
  start: string;
  end: string;
}

export function monthOnlyDateEnabled(env = process.env.MONTH_ONLY_DATE_MODE): boolean {
  return env?.trim().toLowerCase() !== 'off';
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December',
];
const PORTION_DAYS: Record<string, [number, number]> = { early: [1, 12], mid: [9, 22], late: [19, 31] };

const NO_DAY = `(?!\\.?\\s+\\d{1,2}(?!\\d))`;
const REF = `\\b(?:in|since|from|last|during)\\s+(?:(early|mid|late)[-\\s]+)?(${MONTHS})\\b${NO_DAY}`;
const CLINICAL = `(?:${INJURY_WORD}|recover\\w*)`;
const MONTH_ONLY_RES = [
  new RegExp(`\\b${CLINICAL}\\b[^.]{0,60}?${REF}`, 'gi'),
  new RegExp(`${REF}[^.]{0,60}?\\b${CLINICAL}\\b`, 'gi'),
];

const DAY_MS = 86_400_000;
const pad = (n: number): string => String(n).padStart(2, '0');

/** Does the text give a calendar day in this month ("Oct. 29", "10/29")? */
export function namesDayInMonth(text: string, month: number): boolean {
  const abbr = MONTH_NAMES[month - 1].slice(0, 3);
  return new RegExp(`\\b${abbr}[a-z]*\\.?\\s+\\d{1,2}(?!\\d)|\\b0?${month}/\\d{1,2}\\b`, 'i').test(text);
}

/**
 * The window the source supports, when `date` falls in a month the source names
 * without a day. Null when the date rests on something better: a stated day, a
 * different month, or language close to the report ("Wednesday").
 */
export function detectMonthOnly(event: RawInjuryEvent, date: string | null): ApproximateDate | null {
  const parsed = date ? parseIsoDate(date.slice(0, 10)) : null;
  if (!parsed) return null;
  const [year, month] = parsed;
  if (Math.abs(event.reported_at.getTime() - Date.parse(`${date!.slice(0, 10)}T00:00:00Z`)) <= 7 * DAY_MS) {
    return null;
  }
  const text = reportText(event);
  if (namesDayInMonth(text, month)) return null;
  const abbr = MONTH_NAMES[month - 1].slice(0, 3).toLowerCase();
  for (const re of MONTH_ONLY_RES) {
    for (const m of text.matchAll(re)) {
      if (m[2].slice(0, 3).toLowerCase() !== abbr) continue;
      const portion = m[1]?.toLowerCase();
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const [from, to] = portion ? PORTION_DAYS[portion] : [1, 31];
      const prefix = `${year}-${pad(month)}-`;
      return {
        label: `${portion ? `${portion}${portion === 'mid' ? '-' : ' '}` : ''}${MONTH_NAMES[month - 1]} ${year}`,
        start: `${prefix}${pad(from)}`,
        end: `${prefix}${pad(Math.min(to, lastDay))}`,
      };
    }
  }
  return null;
}

/**
 * Did a web search pin the vague date down? The day must sit inside the source's
 * own window, and the 1st does not count: it is what a model writes when it still
 * only knows the month. With a surgery date, the injury may be any earlier day.
 */
export function pinsDown(
  approx: ApproximateDate,
  injuryDate: string | null,
  surgeryDate: string | null,
): boolean {
  const key = surgeryDate ?? injuryDate;
  if (!injuryDate || !key) return false;
  return key >= approx.start && key <= approx.end && !key.endsWith('-01') &&
    injuryDate <= approx.end && !injuryDate.endsWith('-01');
}
