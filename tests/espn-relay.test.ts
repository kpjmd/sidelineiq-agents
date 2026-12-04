import { afterEach, describe, expect, it, vi } from 'vitest';
import { espnRequest, espnFetch } from '../src/monitoring/sports/espn-json.js';

const NFL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries?limit=5';

afterEach(() => {
  delete process.env.ESPN_RELAY_URL;
  delete process.env.ESPN_RELAY_KEY;
  vi.unstubAllGlobals();
});

describe('espnRequest', () => {
  it('is a no-op when no relay is configured', () => {
    const r = espnRequest(NFL, { headers: { Accept: 'application/json' } });
    expect(r.url).toBe(NFL);
    expect(new Headers(r.init.headers).has('x-relay-key')).toBe(false);
  });

  it('rewrites to <relay>/<host><path><query> and adds the key', () => {
    process.env.ESPN_RELAY_URL = 'https://relay.example.workers.dev/';
    process.env.ESPN_RELAY_KEY = 'k';
    const r = espnRequest(NFL, { headers: { Accept: 'application/json' } });
    expect(r.url).toBe(
      'https://relay.example.workers.dev/site.api.espn.com/apis/site/v2/sports/football/nfl/injuries?limit=5',
    );
    const h = new Headers(r.init.headers);
    expect(h.get('x-relay-key')).toBe('k');
    expect(h.get('accept')).toBe('application/json');
  });

  it('goes direct when the key is missing (never an unauthenticated relay call)', () => {
    process.env.ESPN_RELAY_URL = 'https://relay.example.workers.dev';
    expect(espnRequest(NFL).url).toBe(NFL);
  });

  it('never relays a host outside the allowlist', () => {
    process.env.ESPN_RELAY_URL = 'https://relay.example.workers.dev';
    process.env.ESPN_RELAY_KEY = 'k';
    const other = 'https://example.com/x';
    const r = espnRequest(other);
    expect(r.url).toBe(other);
    expect(new Headers(r.init.headers).has('x-relay-key')).toBe(false);
  });

  it('espnFetch sends the rewritten request', async () => {
    process.env.ESPN_RELAY_URL = 'https://relay.example.workers.dev';
    process.env.ESPN_RELAY_KEY = 'k';
    const f = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', f);
    await espnFetch(NFL);
    expect(f.mock.calls[0][0]).toContain('relay.example.workers.dev/site.api.espn.com/');
  });
});
