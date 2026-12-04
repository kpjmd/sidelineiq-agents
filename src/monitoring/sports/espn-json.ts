/**
 * The one place a bounded-empty ESPN read is told apart from a failed one.
 *
 * Every other ESPN caller in this repo hand-rolls `fetch` and collapses both
 * outcomes into `[]` (espn-base.ts) or `null` (espn-ufc-scoreboard.ts). For a
 * feed that is acceptable: a missed cycle re-reads six hours later. For anything
 * that WRITES off the read it is not, because "this athlete has no games" and
 * "ESPN dropped this request" are the same value and only one of them is safe to
 * act on.
 *
 * The split, lifted verbatim from draft-snapshot.ts where it was module-private:
 *
 *  - **404 is a bad ROW.** Bounded and known — a forfeited pick, a retired
 *    athlete id. Return null; the caller skips it and counts it.
 *  - **A timeout, 429 or 5xx is a bad PAGE.** Throw. ESPN rate-limits by
 *    dropping a CONTIGUOUS BLOCK of requests, so a rate limit read as "no data"
 *    doesn't lose a random sample, it loses a run — and the caller must abort
 *    the whole pass and keep whatever it already had.
 *
 * The timeout is new, and it applies to the draft loader too. There was no
 * timeout on any HTTP call anywhere in this repo (only MCP connect had one), so
 * a hung socket stalled the calling loop indefinitely. A loop that walks the
 * whole ACTIVE thread corpus one athlete at a time is where that finally
 * matters. An AbortSignal timeout surfaces as a throw, which lands on the
 * bad-PAGE side — the cautious direction.
 */

/** A read that failed, as opposed to a resource that is genuinely absent. */
export class TransientEspnError extends Error {}

const DEFAULT_TIMEOUT_MS = 15_000;

function timeoutMs(): number {
  const raw = process.env.ESPN_FETCH_TIMEOUT_MS;
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

/**
 * GET a JSON document from ESPN.
 *
 * @returns the parsed body, or `null` for a 404.
 * @throws {TransientEspnError} on any other non-OK status, a timeout, or a
 *   transport error — every case where the absence of data is OUR failure
 *   rather than ESPN's answer.
 */
export async function fetchEspnJson(url: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (err) {
    // A timeout and a DNS failure are both "we did not get an answer".
    throw new TransientEspnError(`fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    console.warn(`[espn-json] HTTP ${res.status} from ${url} ${await describeEspnFailure(res)}`);
    throw new TransientEspnError(`HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch (err) {
    // A 200 whose body is not JSON is ESPN serving an error page. Not an answer.
    throw new TransientEspnError(`malformed JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Response headers worth logging when ESPN refuses us. None carry secrets. */
const DIAGNOSTIC_HEADERS = [
  'server',
  'content-type',
  'retry-after',
  'x-reference-error',
  'x-cache',
  'x-akamai-request-id',
  'cf-ray',
  'x-served-by',
  'via',
  'x-amzn-errortype',
];

let egressIpLogged = false;

/**
 * One line saying WHO refused a non-OK ESPN response: the diagnostic headers
 * plus the first 300 characters of the body. A bare "HTTP 403" cannot tell an
 * Akamai/WAF IP block from a path rule, and the fix differs. Never throws.
 * Consumes the body, so call it only on a response you are about to discard.
 */
export async function describeEspnFailure(res: Response): Promise<string> {
  // Everything here is best-effort: a diagnostic must never turn a handled
  // HTTP failure into a different error (test doubles carry no headers/text).
  let headers: string[] = [];
  let body = '';
  try {
    headers = DIAGNOSTIC_HEADERS.flatMap((h) => {
      const v = res.headers?.get(h);
      return v ? [`${h}=${v.slice(0, 120)}`] : [];
    });
    body = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch {
    body = body || '<unreadable>';
  }
  if (!egressIpLogged) {
    egressIpLogged = true;
    try {
      const r = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(5_000) });
      console.warn(`[ESPN-diag] egress_ip=${(await r.text()).trim().slice(0, 45)}`);
    } catch {
      console.warn('[ESPN-diag] egress_ip=unknown');
    }
  }
  return `headers{${headers.join(' ')}} body="${body}"`;
}
