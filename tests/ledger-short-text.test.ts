import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { shortDescription, shortTitle, SHORT_TITLE_MAX } from '../src/ledger/short-text.js';
import { LEDGER_COPY } from '../src/ledger/copy.js';

const row = { entry_id: 'PT-2026-037', version: 1, player: 'Example Player', team: 'Miami Dolphins', reported_injury: 'torn ACL', f4_point: 6, f4_low: 6, f4_high: 6 };

describe('YouTube Short text', () => {
  it('title names the entry and the F4 estimate, within the limit', () => {
    const t = shortTitle(row);
    expect(t).toBe('Example Player, torn ACL: ledger estimate 6 (6–6) games missed · PT-2026-037 #Shorts');
    expect(t.length).toBeLessThanOrEqual(SHORT_TITLE_MAX);
  });

  it('a long injury is cut, never the entry id', () => {
    const t = shortTitle({ ...row, reported_injury: 'high-grade proximal hamstring avulsion with retraction, surgery scheduled'.repeat(2) });
    expect(t.length).toBeLessThanOrEqual(SHORT_TITLE_MAX);
    expect(t).toContain('…');
    expect(t.endsWith(' · PT-2026-037 #Shorts')).toBe(true);
  });

  it('description links the entry and carries credit, AI line and the card disclaimer verbatim', () => {
    const d = shortDescription(row, 'https://www.paratros.com');
    expect(d).toContain('https://www.paratros.com/ledger/PT-2026-037');
    for (const s of [LEDGER_COPY.credit, LEDGER_COPY.publisher, LEDGER_COPY.ai_disclosure, LEDGER_COPY.card_disclaimer]) expect(d).toContain(s);
    expect(d).not.toMatch(/\b(diagnosis of|recommend|should)\b/i);
  });

  it('the export script calls no social tool', () => {
    const src = readFileSync(resolve(__dirname, '../src/scripts/ledger-short.ts'), 'utf8');
    expect(src).not.toMatch(/callTool\(\s*'(farcaster|twitter|x_api)'/);
    expect(src).not.toMatch(/publish_cast|post_tweet|create_tweet|post_reply/);
    for (const m of src.matchAll(/callTool\(\s*'(\w+)'/g)) expect(m[1]).toBe('web');
  });
});
