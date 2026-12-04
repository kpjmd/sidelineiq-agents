// ESPN relay — a Cloudflare Worker that fetches ESPN on our behalf.
//
// Why: Akamai (ESPN's CDN) returns "Access Denied" to Railway's egress range
// (AS400940). The same URLs answer 200 from other networks. This Worker makes
// the request from Cloudflare's network instead.
//
// Request shape:  GET https://<worker>/<espn-host>/<path>?<query>
//   e.g. /site.api.espn.com/apis/site/v2/sports/football/nfl/injuries
// Auth: header `X-Relay-Key: <RELAY_KEY secret>`. Without it the Worker is an
// open proxy for ESPN, so it is refused with 401 and no upstream call is made.
// Only GET, only the hosts below. Nothing is cached: ESPN's injury status
// table is time-sensitive and a stale 200 would look like a fresh read.

const ALLOWED_HOSTS = new Set([
  'site.api.espn.com',
  'site.web.api.espn.com',
  'sports.core.api.espn.com',
  'www.espn.com',
]);

// Constant-time compare so the key cannot be recovered by timing.
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

function text(status, body) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain' } });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET') return text(405, 'method not allowed');
    if (!env.RELAY_KEY) return text(500, 'relay not configured');
    const key = request.headers.get('x-relay-key') ?? '';
    if (!safeEqual(key, env.RELAY_KEY)) return text(401, 'unauthorized');

    const url = new URL(request.url);
    const [, host, ...rest] = url.pathname.split('/');
    if (!host || !ALLOWED_HOSTS.has(host)) return text(403, 'host not allowed');

    const target = `https://${host}/${rest.join('/')}${url.search}`;
    let upstream;
    try {
      upstream = await fetch(target, {
        method: 'GET',
        headers: {
          accept: request.headers.get('accept') ?? 'application/json',
          'user-agent': 'Mozilla/5.0 (compatible; paratros-relay)',
        },
        cf: { cacheTtl: 0, cacheEverything: false },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      return text(502, `upstream fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Pass status and body through unchanged so the caller's 404-vs-5xx logic
    // (fetchEspnJson) keeps working. Add a marker so a block by Akamai is
    // distinguishable from a relay failure.
    const headers = new Headers();
    headers.set('content-type', upstream.headers.get('content-type') ?? 'application/json');
    headers.set('x-relay-upstream-status', String(upstream.status));
    headers.set('x-relay-upstream-server', upstream.headers.get('server') ?? '');
    headers.set('cache-control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
