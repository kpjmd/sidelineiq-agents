# ESPN relay (Cloudflare Worker)

Akamai denies Railway's egress range for `*.api.espn.com`. This Worker fetches ESPN
from Cloudflare's network instead. **Prove it works before wiring anything to it** —
Cloudflare IPs are datacenter IPs too and Akamai may deny them as well.

## Deploy
```bash
cd ops/espn-relay
npx wrangler login
openssl rand -hex 32            # this is RELAY_KEY
npx wrangler secret put RELAY_KEY
npx wrangler deploy
```

## Test (from your laptop)
```bash
curl -s -o /dev/null -w "%{http_code}\n" -H "X-Relay-Key: $RELAY_KEY" \
  https://paratros-espn-relay.<subdomain>.workers.dev/site.api.espn.com/apis/site/v2/sports/football/nfl/injuries
curl -si -H "X-Relay-Key: $RELAY_KEY" https://…workers.dev/site.api.espn.com/apis/site/v2/sports/football/nfl/teams | head
```
- `200` → Cloudflare is not blocked; proceed to wire the agents to it.
- `403` with `x-relay-upstream-server: AkamaiGHost` → Cloudflare is blocked too;
  use a proxy on a different network instead.
- `401` → wrong key; `502` → relay could not reach ESPN.
- No key must return `401` and make no upstream call.
