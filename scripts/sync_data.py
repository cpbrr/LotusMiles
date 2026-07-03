#!/usr/bin/env python3
"""
sync_data.py — refresh the bundled data/ caches (routes + mileage) outside
the website UI.

Runs the exact same sync code the API uses (api/index.py), but locally /
in CI where data/ is writable, so the refreshed JSON can be committed and
shipped with the next deployment. This replaces the old in-page "Sync route
data" / "Sync mileage data" developer buttons.

Credentials (route sync needs a signed-in Vietnam Airlines account):
  VNA_USERNAME    email / phone number / membership number
  VNA_PASSWORD    account password
  VNA_LOGIN_TYPE  email | phone | bsv          (default: email)
  VNA_PHONE_CODE  dial code when type=phone    (default: 84)

Alternatively set VNA_BEARER_TOKEN to skip the login step entirely (paste a
token captured from an already signed-in session).

The mileage sync is public and runs regardless. Exit code is non-zero when
either sync failed outright, so CI can refuse to commit bad data.
"""

import importlib.util
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load_api_module():
    path = os.path.join(ROOT, "api", "index.py")
    spec = importlib.util.spec_from_file_location("lotusmiles_api", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _get_token(api):
    token = os.environ.get("VNA_BEARER_TOKEN", "").strip()
    if token:
        return token
    username = os.environ.get("VNA_USERNAME", "").strip()
    password = os.environ.get("VNA_PASSWORD", "")
    if not username or not password:
        return None
    creds = {
        "username": username,
        "password": password,
        "phoneCode": os.environ.get("VNA_PHONE_CODE", "84")
        if os.environ.get("VNA_LOGIN_TYPE") == "phone" else "",
        "type": os.environ.get("VNA_LOGIN_TYPE", "email"),
    }
    status, body = api.upstream_login(creds)
    if status != 200:
        print(f"[sync] Login failed: HTTP {status}", file=sys.stderr)
        return None
    try:
        parsed = json.loads(body)
    except ValueError:
        print("[sync] Login returned unparseable JSON", file=sys.stderr)
        return None
    token = api.find_token(parsed)
    if not token:
        print("[sync] Login succeeded but no token found in the response", file=sys.stderr)
    return token


def main():
    api = _load_api_module()
    if api.IS_VERCEL:
        print("[sync] Refusing to run on Vercel — data/ is read-only there.", file=sys.stderr)
        return 1

    failed = False

    # ---- routes (needs a bearer token) ----
    token = _get_token(api)
    if token:
        print("[sync] Syncing route data (one call per airline, ~30s)…")
        summary = api.do_sync(token)
        print(f"[sync] Routes: {summary.get('successCount', 0)}/{summary.get('totalAirlines', 0)} "
              f"airlines OK, {summary.get('failureCount', 0)} failed")
        for f in summary.get("failures", []):
            print(f"[sync]   FAIL {f.get('airlineName')} ({f.get('iataCode')}): {f.get('error')}",
                  file=sys.stderr)
        if not summary.get("success") or not summary.get("successCount"):
            failed = True
    else:
        print("[sync] No credentials/token — SKIPPING route sync "
              "(set VNA_USERNAME + VNA_PASSWORD or VNA_BEARER_TOKEN).", file=sys.stderr)
        failed = True

    # ---- mileage (public, no token) ----
    print("[sync] Syncing mileage data (carriers, origins, booking classes)…")
    msummary = api.do_mileage_sync()
    print(f"[sync] Mileage: {msummary.get('totalAirlines', 0)} carriers, "
          f"{msummary.get('failureCount', 0)} failures")
    for f in msummary.get("failures", []):
        print(f"[sync]   FAIL {f.get('resource')}: {f.get('error')}", file=sys.stderr)
    if not msummary.get("success"):
        failed = True

    print("[sync] Done. Updated files live in data/ — commit them to ship.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
