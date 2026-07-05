# Security Policy

Lotusmiles Hub proxies Vietnam Airlines Lotusmiles credentials and bearer
tokens (see the security posture in `api/index.py` and `README.md`). If you
find a vulnerability, please report it privately rather than opening a
public issue.

## Reporting a vulnerability

Open a [private security advisory](../../security/advisories/new) on this
repository (GitHub → Security → Advisories → "Report a vulnerability"), or
contact the repository owner directly if you don't have GitHub access.

Please include:
- What you found and why it's a security issue (not just a bug).
- Steps to reproduce, or a proof-of-concept request/response.
- Which file/endpoint is affected, if known.

## What's in scope

- `api/index.py` — credential handling, upstream request building, input
  validation, rate limiting, admin gating, response caching.
- `public/js/*.js` — token handling in the browser, storage usage.
- `vercel.json` / deployment configuration — headers, routing, secrets
  exposure.
- `.github/workflows/*` — CI/CD secret handling and permissions.

## What's out of scope

- The upstream Vietnam Airlines API itself — report those findings to
  Vietnam Airlines, not here.
- Denial-of-service testing against the live deployment. Rate-limit and
  input-validation logic can be reviewed/tested against a local instance
  (`python server.py`) instead.
- Social engineering, physical security.

## Response

This is an independent personal project, not a company with an SLA — but
credential-handling reports get prompt attention. Please allow a reasonable
time to fix an issue before any public disclosure.
