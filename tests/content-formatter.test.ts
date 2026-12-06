import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { formatForFarcaster, formatForTwitter, formatForWeb, fitHeadline, HEADLINE_MAX } from '../src/utils/content-formatter.js';
import { rebrandPersona } from '../src/config/brand.js';
import type { InjuryPostContent } from '../src/types.js';

function makeContent(overrides: Partial<InjuryPostContent> = {}): InjuryPostContent {
  return {
    athlete_name: 'Patrick Mahomes',
    sport: 'NFL',
    team: 'Kansas City Chiefs',
    injury_type: 'High ankle sprain',
    injury_severity: 'MODERATE' as const,
    content_type: 'BREAKING',
    headline: 'Patrick Mahomes suffers high ankle sprain in Week 12',
    clinical_summary:
      'MRI confirms a Grade 2 high ankle sprain involving the anterior tibiofibular ligament. This typically involves partial tearing with moderate instability. Initial treatment includes immobilization and progressive weight-bearing.',
    return_to_play: {
      min_weeks: 4,
      max_weeks: 6,
      probability_week_2: 0.20,
      probability_week_4: 0.65,
      probability_week_8: 0.95,
      confidence: 0.85,
    },
    source_url: 'https://example.com/mahomes-injury',
    confidence: 0.92,
    ...overrides,
  };
}

describe('formatForFarcaster', () => {
  it('formats BREAKING as 2-cast thread within 320 chars each', () => {
    const result = formatForFarcaster(makeContent());
    expect(result).toHaveLength(2);
    result.forEach((cast) => expect(cast.length).toBeLessThanOrEqual(320));
    expect(result[0]).toContain('🚨');
    expect(result[0]).toContain('Mahomes');
    expect(result[1]).toContain('RTP');
  });

  it('formats TRACKING as 2-cast thread with UPDATE prefix', () => {
    const result = formatForFarcaster(makeContent({ content_type: 'TRACKING' }));
    expect(result).toHaveLength(2);
    result.forEach((cast) => expect(cast.length).toBeLessThanOrEqual(320));
    expect(result[0]).toContain('UPDATE');
  });

  it('formats DEEP_DIVE as thread of 3-5 casts', () => {
    const result = formatForFarcaster(
      makeContent({
        content_type: 'DEEP_DIVE',
        clinical_summary:
          'The anterior cruciate ligament is one of the key stabilizing ligaments in the knee. ACL injuries are common in contact sports and typically occur during sudden stops or changes in direction. Surgical reconstruction is often recommended for athletes who wish to return to high-level competition. Recovery involves extensive rehabilitation over 9-12 months.',
      })
    );
    expect(result.length).toBeGreaterThanOrEqual(3);
    expect(result.length).toBeLessThanOrEqual(5);
    result.forEach((cast) => {
      expect(cast.length).toBeLessThanOrEqual(320);
    });
  });

  it('appends AequOs referral on final DEEP_DIVE cast only', () => {
    const result = formatForFarcaster(makeContent({ content_type: 'DEEP_DIVE', subject_kind: 'INJURY_TYPE' }));
    const lastCast = result[result.length - 1];
    expect(lastCast).toContain('AequOs');

    // No other cast should have AequOs
    for (let i = 0; i < result.length - 1; i++) {
      expect(result[i]).not.toContain('AequOs');
    }
  });

  it('does NOT append AequOs referral on BREAKING', () => {
    const result = formatForFarcaster(makeContent({ content_type: 'BREAKING' }));
    result.forEach((cast) => {
      expect(cast).not.toContain('AequOs');
    });
  });

  it('does NOT append AequOs referral on TRACKING', () => {
    const result = formatForFarcaster(makeContent({ content_type: 'TRACKING' }));
    result.forEach((cast) => {
      expect(cast).not.toContain('AequOs');
    });
  });
});

describe('formatForTwitter', () => {
  it('formats BREAKING as 2-tweet thread within 280 chars each', () => {
    const result = formatForTwitter(makeContent());
    expect(result).toHaveLength(2);
    result.forEach((tweet) => expect(tweet.length).toBeLessThanOrEqual(280));
    expect(result[0]).toContain('🚨');
    expect(result[1]).toContain('RTP');
  });

  it('formats DEEP_DIVE as thread within 280 char limit per tweet', () => {
    const result = formatForTwitter(makeContent({ content_type: 'DEEP_DIVE' }));
    expect(result.length).toBeGreaterThanOrEqual(3);
    result.forEach((tweet) => {
      expect(tweet.length).toBeLessThanOrEqual(280);
    });
  });

  it('handles very long clinical summary without exceeding char limit', () => {
    // Long summary should be truncated in post 2 but post 1 is always clean
    const longSummary = 'A very detailed clinical note. '.repeat(20);
    const result = formatForTwitter(makeContent({ clinical_summary: longSummary }));
    expect(result).toHaveLength(2);
    result.forEach((tweet) => expect(tweet.length).toBeLessThanOrEqual(280));
    expect(result[1]).toContain('Physician-founded.');
  });

  it('preserves OTM signature on TRACKING post2 with long clinical summary', () => {
    // Regression: hardcoded 90-char reserve was too small; signature got clipped.
    // Repro: Anthony Edwards TRACKING post, April 25 2026, 1,105 views, sig truncated to "Physician-fou..."
    const longSummary =
      'Anthony Edwards sustained a Grade 2 posterior cruciate ligament sprain during a contested drive to the basket. ' +
      'MRI confirmed partial tearing of the PCL with mild posterior tibial translation. ' +
      'Associated popliteal region edema noted. Progressive rehab protocol initiated with emphasis on quadriceps strengthening.';
    const result = formatForTwitter(
      makeContent({
        content_type: 'TRACKING',
        clinical_summary: longSummary,
        athlete_name: 'Anthony Edwards',
        team: 'Minnesota Timberwolves',
        return_to_play: {
          min_weeks: 6,
          max_weeks: 10,
          probability_week_2: 0.05,
          probability_week_4: 0.25,
          probability_week_8: 0.80,
          confidence: 0.78,
        },
      })
    );
    expect(result).toHaveLength(2);
    expect(result[1]).toContain('Physician-founded.');
    expect(result[1]).not.toMatch(/Physician-fou\.\.\./);
    expect(result[1].length).toBeLessThanOrEqual(280);
  });

  it('preserves OTM signature on BREAKING post2 with long clinical summary and double-digit weeks', () => {
    // Double-digit week numbers produce a longer rtpLine, stressing the budget calculation.
    const longSummary =
      'Imaging reveals a complete tear of the ulnar collateral ligament with associated flexor-pronator mass strain. ' +
      'Surgical reconstruction (Tommy John) is the expected treatment pathway. ' +
      'Pre-surgical rehabilitation will focus on range of motion preservation and inflammation management.';
    const result = formatForTwitter(
      makeContent({
        content_type: 'BREAKING',
        clinical_summary: longSummary,
        return_to_play: {
          min_weeks: 52,
          max_weeks: 68,
          probability_week_2: 0.0,
          probability_week_4: 0.0,
          probability_week_8: 0.0,
          confidence: 0.90,
        },
      })
    );
    expect(result).toHaveLength(2);
    expect(result[1]).toContain('Physician-founded.');
    expect(result[1].length).toBeLessThanOrEqual(280);
  });

  it('preserves OTM signature on DEEP_DIVE final tweet when postUrl is present', () => {
    // Regression: raw-length truncation was clipping OTM_SIGNATURE into
    // "Physicia..." because the post URL + AequOs URL consumed ~220 chars of
    // raw string before Twitter's t.co shortening. The final cast should now
    // be gauged against Twitter's effective length (URLs = 23 chars each).
    const longPostUrl =
      'https://sidelineiq-frontend.vercel.app/posts/nfl/patrick-mahomes-high-ankle-sprain-week-12-2025';
    const result = formatForTwitter(
      makeContent({ content_type: 'DEEP_DIVE' }),
      longPostUrl
    );
    const finalTweet = result[result.length - 1];
    expect(finalTweet).toContain('Physician-founded.');
    expect(finalTweet).not.toContain('...');

    // Effective tweet length (URLs counted as 23 chars) must fit in 280
    const urls = finalTweet.match(/https?:\/\/\S+/g) ?? [];
    const rawUrlChars = urls.reduce((sum, u) => sum + u.length, 0);
    const effectiveLen = finalTweet.length - rawUrlChars + urls.length * 23;
    expect(effectiveLen).toBeLessThanOrEqual(280);
  });
});

describe('formatForTwitter — long-form (Premium, 25K chars)', () => {
  const originalLimit = process.env.TWITTER_CHAR_LIMIT;

  beforeEach(() => {
    process.env.TWITTER_CHAR_LIMIT = '25000';
  });

  afterEach(() => {
    if (originalLimit === undefined) {
      delete process.env.TWITTER_CHAR_LIMIT;
    } else {
      process.env.TWITTER_CHAR_LIMIT = originalLimit;
    }
  });

  it('BREAKING returns a single post with headline, clinical summary, RTP, and full signature', () => {
    const result = formatForTwitter(makeContent({ content_type: 'BREAKING' }));
    expect(result).toHaveLength(1);
    expect(result[0]).toContain('🚨');
    expect(result[0]).toContain('Mahomes');
    expect(result[0]).toContain('MRI confirms');
    expect(result[0]).toContain('RTP:');
    expect(result[0]).toContain('Physician-founded.');
  });

  it('TRACKING returns a single post with UPDATE prefix, clinical summary, RTP window, and full signature', () => {
    const result = formatForTwitter(makeContent({ content_type: 'TRACKING' }));
    expect(result).toHaveLength(1);
    expect(result[0]).toContain('📋 UPDATE:');
    expect(result[0]).toContain('MRI confirms');
    expect(result[0]).toContain('RTP window:');
    expect(result[0]).toContain('Physician-founded.');
  });

  it('DEEP_DIVE without postUrl returns a single post', () => {
    const result = formatForTwitter(makeContent({ content_type: 'DEEP_DIVE' }));
    expect(result).toHaveLength(1);
    expect(result[0]).toContain('🔬 DEEP DIVE:');
    expect(result[0]).toContain('Physician-founded.');
    expect(result[0]).not.toContain('AequOs');
  });

  it('DEEP_DIVE with postUrl returns 2-post thread; post2 has AequOs CTA, post1 does not', () => {
    const result = formatForTwitter(
      makeContent({ content_type: 'DEEP_DIVE', subject_kind: 'INJURY_TYPE' }),
      'https://sidelineiq.vercel.app/post/test-slug'
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('🔬 DEEP DIVE:');
    expect(result[0]).not.toContain('AequOs');
    expect(result[1]).toContain('AequOs');
    expect(result[1]).toContain('sidelineiq.vercel.app');
  });

  it('CONFLICT_FLAG returns 2-post thread; post1 has clinical summary and gap, post2 has signature', () => {
    const result = formatForTwitter(
      makeContent({
        content_type: 'CONFLICT_FLAG',
        team_timeline_weeks: 2,
        conflict_reason: 'PCL injuries of this grade rarely resolve in under 4 weeks.',
      })
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('ParatrOs 🚩');
    expect(result[0]).toContain('MRI confirms');
    expect(result[0]).toContain('ParatrOs read:');
    expect(result[1]).toContain('Watch for:');
    expect(result[1]).toContain('Physician-founded.');
  });
});

describe('formatForWeb', () => {
  it('returns full structured object', () => {
    const result = formatForWeb(makeContent());
    expect(result).toEqual({
      athlete_name: 'Patrick Mahomes',
      sport: 'NFL',
      team: 'Kansas City Chiefs',
      injury_type: 'High ankle sprain',
      injury_severity: 'MODERATE' as const,
      content_type: 'BREAKING',
      headline: 'Patrick Mahomes suffers high ankle sprain in Week 12',
      clinical_summary: expect.any(String),
      return_to_play_estimate: {
        min_weeks: 4,
        max_weeks: 6,
        probability_week_2: 0.20,
        probability_week_4: 0.65,
        probability_week_8: 0.95,
        confidence: 0.85,
      },
      source_url: 'https://example.com/mahomes-injury',
      // The COLUMN name, not the domain field name. Sent as `confidence` it was
      // stripped by web_create_injury_post's zod object and never stored.
      md_review_confidence: 0.92,
      status: 'PUBLISHED',
      md_review_required: false,
    });
  });

  it('carries the review question on the review path, and only there', () => {
    const pending = formatForWeb(makeContent(), 'PENDING_REVIEW', 'severity is SEVERE');
    expect(pending).toMatchObject({
      status: 'PENDING_REVIEW',
      md_review_required: true,
      md_review_reason: 'severity is SEVERE',
    });
    // A reason with no review status is not a review question.
    expect(formatForWeb(makeContent(), 'PUBLISHED', 'stray')).not.toHaveProperty('md_review_reason');
  });

  it('emits the post-level confidence under the column name, distinct from the RTP one', () => {
    const result = formatForWeb(makeContent());
    expect(result.md_review_confidence).toBe(0.92);
    expect(result).not.toHaveProperty('confidence');
    // Two different judgements, two different numbers, two different columns.
    expect((result.return_to_play_estimate as { confidence: number }).confidence).toBe(0.85);
  });

  it('sets status to PENDING_REVIEW when specified', () => {
    const result = formatForWeb(makeContent(), 'PENDING_REVIEW');
    expect(result.status).toBe('PENDING_REVIEW');
  });

  it('omits source_url when not provided', () => {
    const result = formatForWeb(makeContent({ source_url: undefined }));
    expect(result).not.toHaveProperty('source_url');
  });

  it('includes parent_post_id when set', () => {
    const result = formatForWeb(makeContent({ parent_post_id: 'post-uuid-123' }));
    expect(result.parent_post_id).toBe('post-uuid-123');
  });

  it('omits parent_post_id when not provided', () => {
    const result = formatForWeb(makeContent());
    expect(result).not.toHaveProperty('parent_post_id');
  });
});

describe('ParatrOs rename — nothing that publishes names the retired persona or old brand', () => {
  it('no formatter output carries SidelineIQ, OrthoTriage or a bare OTM label', async () => {
    const { formatForTwitter, formatForFarcaster, buildLaunchAnnouncement } = await import('../src/utils/content-formatter.js');
    const base = {
      athlete_name: 'Test Athlete',
      sport: 'NFL',
      team: 'Test Team',
      injury_type: 'Grade 2 hamstring strain',
      injury_severity: 'MODERATE',
      headline: 'h',
      clinical_summary: 'A Grade 2 hamstring strain. Imaging confirmed.',
      return_to_play: { min_weeks: 3, max_weeks: 6, probability_week_2: 0.1, probability_week_4: 0.5, probability_week_8: 0.9, confidence: 0.7 },
      confidence: 0.8,
      team_timeline_weeks: 1,
      conflict_reason: 'team says 1 week',
      injury_date: '2026-09-01',
      source_url: 'https://example.com',
    };
    const out: string[] = [buildLaunchAnnouncement('https://example.com/p')];
    for (const content_type of ['BREAKING', 'TRACKING', 'DEEP_DIVE', 'CONFLICT_FLAG'] as const) {
      const c = { ...base, content_type } as unknown as Parameters<typeof formatForTwitter>[0];
      out.push(...formatForTwitter(c, 'https://example.com/p'), ...formatForFarcaster(c, 'https://example.com/p'));
    }
    const text = out.join('\n');
    expect(text).not.toMatch(/sidelineiq/i);
    expect(text).not.toMatch(/orthotriage/i);
    expect(text).not.toMatch(/\bOTM\b/);
    expect(text).toContain('ParatrOs');
  });
});

describe('fitHeadline — the web tool rejects a headline over 120 characters', () => {
  it('leaves a headline at or under the limit unchanged', () => {
    const exact = 'x'.repeat(HEADLINE_MAX);
    expect(fitHeadline(exact)).toBe(exact);
    expect(fitHeadline('Deshaun Watson Achilles Re-Rupture')).toBe('Deshaun Watson Achilles Re-Rupture');
  });

  it('cuts a long headline at a word boundary and marks the cut', () => {
    const long =
      'Deshaun Watson Suffers Season-Ending Achilles Re-Rupture During Rehab — What a Second Tear Means for a 31-Year-Old Quarterback';
    expect(long.length).toBeGreaterThan(HEADLINE_MAX);
    const fitted = fitHeadline(long);
    expect(fitted.length).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(fitted.endsWith('\u2026')).toBe(true);
    expect(long.startsWith(fitted.slice(0, -1))).toBe(true);
    expect(long.charAt(fitted.length - 1)).toMatch(/[\s—]/);
  });

  it('hard-cuts when there is no usable space', () => {
    const fitted = fitHeadline('y'.repeat(200));
    expect(fitted.length).toBe(HEADLINE_MAX);
  });

  it('clamps a headline the rebrand pushed over the limit', () => {
    const raw = 'OTM ' + 'a'.repeat(HEADLINE_MAX - 6);
    expect(raw.length).toBeLessThanOrEqual(HEADLINE_MAX);
    const rebranded = rebrandPersona(raw);
    expect(rebranded.length).toBeGreaterThan(HEADLINE_MAX);
    expect(fitHeadline(rebranded).length).toBeLessThanOrEqual(HEADLINE_MAX);
  });
});
