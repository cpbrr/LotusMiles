# Lotusmiles Hub

A fast, frequent-flyer-focused web UI for Vietnam Airlines Lotusmiles —
award seat search across SkyTeam, a partner miles calculator, and a member
dashboard (tier progress, miles, expiring points, upcoming flights) that's far
quicker than the official website.

## Why a proxy?

The Vietnam Airlines middleware API blocks direct browser calls (CORS), so the
API layer forwards requests server-side using the bearer token you sign in
with. The token only ever lives in your browser tab's memory for the current
session — it is never written to disk, never logged, and never cached in raw
form.

## Project layout

```
api/index.py         all /api/* routes — Vercel Python serverless function
                     AND the core reused by the local dev server
server.py            local dev server (serves public/ + the same API; not deployed)
vercel.json          Vercel routing, function config, security headers
public/
  index.html         single-page UI (My Lotusmiles / Earn Miles / Redeem Miles)
  css/app.css        design system — light (VNA navy+gold) & dark themes
  js/                utils, components, auth, rewards, mileage, member, main
data/
  skyteam_members.json   curated list of SkyTeam partner airlines
  routes_cache.json      pre-synced route network (regenerate via scripts/sync_data.py)
  mileage_cache.json     pre-synced mileage data (regenerate via scripts/sync_data.py)
scripts/sync_data.py     refreshes both data caches (used by the GitHub Action)
tests/test_security.py   security regression tests (python -m unittest discover tests)
```

## Run locally

```
python server.py
```

Then open http://localhost:8765. Python 3 stdlib only; the server binds to
127.0.0.1 and is never reachable from the network. If your Python install
can't verify the Vietnam Airlines TLS certificate chain (common on Windows),
run `pip install certifi` — certificate verification is always on and is
never downgraded.

## Deploy to Vercel

```
npm i -g vercel     # once
vercel              # preview deployment
vercel --prod       # production
```

Or connect the repo at https://vercel.com/new (framework preset: **Other**,
no build command). Everything is zero-config:

- `public/` is served from Vercel's CDN.
- Every `/api/*` request is rewritten to the `api/index.py` function
  (`vercel.json`), with a 60s `maxDuration` so the on-demand data syncs fit.
- `data/` is bundled into the function read-only; the committed cache files
  are the durable baseline. Refresh them with the sync workflow below (or by
  running `python scripts/sync_data.py` locally) and commit the result.

### Refreshing route & mileage data (monthly)

The in-page sync buttons are gone — data refreshes now go through
`scripts/sync_data.py`, which reruns the same sync code and writes the
updated `data/*.json`:

- **Automatic:** the **Sync VNA data** GitHub Action runs itself at the
  start of every month (`.github/workflows/sync-data.yml`), signing in with
  the `VNA_USERNAME` / `VNA_PASSWORD` repo secrets (add them under
  *Settings → Secrets and variables → Actions*; optional `VNA_LOGIN_TYPE` =
  `email` | `phone` | `bsv`), refreshing both caches, committing to `main`,
  and Vercel auto-deploys that commit. This is the closest thing to a "sync
  button in the Vercel dashboard" — Vercel functions can't write durable
  files, so the refresh has to land as a commit, and every commit to `main`
  redeploys anyway.
- **On demand:** GitHub repo → *Actions* → **Sync VNA data** → *Run
  workflow*, any time you don't want to wait for the monthly run.
- **Locally:** `VNA_USERNAME=… VNA_PASSWORD=… python scripts/sync_data.py`,
  then commit `data/*.json` and push.

### Recommended Vercel dashboard settings

- **Keep the deployment private if it's for personal use.** Enable
  *Settings → Deployment Protection → Vercel Authentication* so only you can
  open it. Anyone who can reach the URL can proxy traffic to Vietnam
  Airlines through your deployment.
- **Rate limiting:** `/api/login` (5/min/IP), booking lookups (20/min/IP)
  and the anonymous estimate endpoints (30/min/IP) are all rate-limited.
  With no configuration this uses a per-warm-instance counter (a speed
  bump — each serverless instance counts separately). For a *global* limit
  that holds across every instance, add a free Upstash Redis and set its
  env vars — see below. (WAF rate-limit rules are an alternative but
  require a Pro plan.)
- **Developer tools (`ADMIN_MEMBER_ID` env var):** the developer-tools panel
  (raw request/response) and the sync / reset-cache API endpoints are
  owner-only in production. Set `ADMIN_MEMBER_ID` to
  your Lotusmiles membership number (digits; spaces are ignored) in
  *Settings → Environment Variables*. The dev endpoints then only accept a
  bearer token whose Vietnam Airlines account-summary membership number
  matches — enforced server-side on every call, so hiding the UI is just
  cosmetics on top. The number itself is an identifier, not a secret (it's
  printed on boarding passes); the real credential is your VNA password,
  which is what an attacker would need to produce a matching token. If the
  var is unset on Vercel, the dev tools are disabled for everyone (fail
  closed); locally they stay open.

### Global rate limiting with Upstash Redis (optional, free tier)

The login limiter automatically upgrades from per-instance to global when
Upstash Redis REST credentials are present in the environment:

1. Vercel dashboard → your project → **Storage → Marketplace → Upstash
   (Redis)** → create a free database and connect it to the project. This
   injects `KV_REST_API_URL` / `KV_REST_API_TOKEN` (or
   `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` — either is
   accepted) as encrypted env vars.
2. Redeploy. That's it — no code change. The limiter now counts attempts in
   Redis (`ratelimit:login:<ip>`), so the 5/min cap is enforced across all
   instances.

If Redis is unconfigured, unreachable, or slow (2s timeout), the limiter
silently falls back to the per-instance counter — a datastore outage can
never lock you out or fail open to unlimited attempts.

## Security posture

Credentials (passwords, bearer tokens) flow through the API layer, so it is
deliberately strict — see the header comment in `api/index.py` for the full
list. Highlights:

- Upstream TLS certificate verification is mandatory; the only host ever
  contacted is the fixed Vietnam Airlines API base.
- Every parameter that reaches an upstream URL is validated against a strict
  allowlist pattern (airline/airport codes, PNRs, names, tokens, languages).
- Every request body that reaches Vietnam Airlines (login, award search,
  miles/redemption/upgrade/baggage estimators) is rebuilt from an explicit
  field whitelist — arbitrary fields are never forwarded.
- Tokens/passwords are never logged (access logs drop query strings too) and
  in-memory response caches key on SHA-256 digests, never raw credentials.
- Per-IP rate limiting (global via Upstash Redis when configured, per-
  instance otherwise, failing safe if the datastore is unavailable):
  login 5/min, PNR/booking lookups 20/min, anonymous estimate calculators
  30/min — so the deployment can't be used as an open relay to hammer the
  Vietnam Airlines API or enumerate bookings.
- All API responses are `Cache-Control: no-store`; the whole site ships
  HSTS, a strict CSP, `nosniff`, `frame-ancestors 'none'`, and a
  no-referrer policy (`vercel.json`, mirrored by the local dev server).
- Request bodies are size-capped; caches are size-bounded.

Run the security regression suite with:

```
python -m unittest discover tests
```

## Features

- **My Lotusmiles** — membership card, tier/Million-Miler progress bars,
  expiring miles, travel snapshot, full profile & account details, and
  upcoming flights as expandable cards (click one to load seats, tickets,
  terminals and baggage allowance for that booking).
- **Miles Activity** — combined earn/burn transaction history (latest 50 of
  each, shown 5 at a time with "Show more"), filterable into Flights /
  Promotions / Spent; expanding a flight row lazily fetches its qualifying
  miles, segments, itinerary and ticket number from the per-transaction
  detail API.
- **Redeem Miles** — reward-flight search across SkyTeam award availability,
  plus upgrade-cost and excess-baggage calculators as sub-sections. The
  by-airline mode is live; a multi-carrier, multi-stop by-airport mode (with
  a Google-Flights-style airlines filter, a persistent carrier-priority
  order that ranks results, layover windows, and overnight-connection flags)
  is built but hidden pending polish.
- **Earn Miles** — accrual estimates on partner/alliance carriers,
  public API, no login needed.
- Searchable dropdowns everywhere, light/dark theme toggle (persisted).

## First-time setup

1. Sign in (top-right pill) with your Vietnam Airlines account (email, phone
   number, or membership number + password — or paste an existing bearer
   token).
2. The repo ships with pre-synced route and mileage caches. These refresh
   automatically every month via the **Sync VNA data** GitHub Action (or
   run it on demand, or `python scripts/sync_data.py` locally) — see
   "Refreshing route & mileage data" above.

## License

[MIT](LICENSE).
