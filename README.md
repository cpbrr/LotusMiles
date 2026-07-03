# Lotusmiles Hub

A fast, frequent-flyer-focused web UI for Vietnam Airlines Lotusmiles: member dashboard, SkyTeam award-seat search, and partner mileage calculator.

The app is now shaped for Vercel: `public/` contains the static frontend, and `server.py` is the Python Vercel entrypoint/proxy.

## Security Model

- Login credentials are forwarded to Vietnam Airlines only for the `/api/login` request.
- The upstream bearer token is never returned to JavaScript and is not written to disk.
- Authenticated API calls use a signed, HttpOnly, SameSite session cookie.
- API responses are sent with `Cache-Control: no-store`.
- The proxy verifies TLS certificates when calling Vietnam Airlines.
- Query strings are not written to server logs, so PNR last-name lookups are not logged by this app.
- Browser hardening headers are set in both `server.py` and `vercel.json`.

## Required Vercel Environment

Set this before deploying production auth:

```bash
LOTUSMILES_SESSION_SECRET=<32+ random bytes/base64 chars>
```

Generate one with:

```bash
openssl rand -base64 32
```

Optional:

```bash
LOTUSMILES_SESSION_SECONDS=3600
LOTUSMILES_CACHE_DIR=/tmp/lotusmiles-hub
```

On Vercel, runtime cache writes are ephemeral. The app will read bundled cache files from `data/` on cold start and write refreshed caches to `/tmp` for the current function instance. Use durable storage such as Vercel KV/Blob later if route/mileage syncs must persist across cold starts and deployments.

## Local Development

```bash
python server.py
```

Then open <http://localhost:8765>.

Local development uses an ephemeral in-process session secret if `LOTUSMILES_SESSION_SECRET` is not set, so signing in again after a server restart is expected.

## Vercel Deployment

The repository includes:

- `pyproject.toml` with `server:handler` as the Python entrypoint.
- `vercel.json` with function duration and security headers.
- `public/` for static assets.
- `.env.example` for required environment variables.

Deploy with the Vercel dashboard or CLI after setting `LOTUSMILES_SESSION_SECRET`.

## Project Layout

```text
server.py              Python proxy, local server, and Vercel handler
public/index.html      Single-page UI
public/css/app.css     Application styles
public/js/*.js         Frontend modules
data/                  Bundled seed data and cache snapshots
pyproject.toml         Python/Vercel entrypoint metadata
vercel.json            Vercel function and header configuration
```

## Notes

- Award search and route sync require a signed-in Lotusmiles session.
- The mileage calculator uses public Vietnam Airlines endpoints and does not require login.
- Pasted bearer tokens are accepted only to create the HttpOnly session cookie.
