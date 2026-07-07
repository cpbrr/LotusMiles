"""
Lotusmiles Hub — API core.

This single module backs every /api/* route, in two deployment modes:

  * Vercel:   vercel.json rewrites /api/(.*) to this serverless function.
              The exported `handler` class is the Vercel Python entrypoint.
              The filesystem is read-only except /tmp, so on-disk caches are
              layered: the repo's data/ files (bundled into the function via
              vercel.json `includeFiles`) are the read-only baseline, and any
              re-sync writes an overlay copy under /tmp that shadows it for
              the lifetime of that warm instance.
  * Local:    server.py imports this module, reuses ApiHandler for /api/*
              routes, and adds static-file serving on top. Locally the data/
              directory is writable, so caches persist as before.

Security posture (credentials flow through this proxy, so it is deliberately
strict):

  * Upstream TLS certificate verification is ALWAYS on. If your local Python
    lacks a usable CA store (common on Windows), `pip install certifi` —
    verification is never downgraded as a fallback.
  * The only upstream host ever contacted is the fixed Vietnam Airlines API
    base below; every path/query parameter that reaches an upstream URL is
    validated against a strict allowlist pattern first (no SSRF surface).
  * Bearer tokens and passwords are never written to disk, never logged, and
    never used as cache keys in raw form (SHA-256 digests only).
  * Request bodies are size-capped; login and estimate bodies are rebuilt
    from an explicit field whitelist rather than forwarded verbatim.
  * Login attempts are rate-limited per client IP — globally via Upstash
    Redis when its REST credentials are in the environment, otherwise via a
    per-instance in-memory counter. Fails safe (never locks out, never opens
    to unlimited) when the datastore is unavailable.
  * Every API response carries Cache-Control: no-store plus the standard
    hardening headers, and access logs omit query strings (PNR last names
    ride in query parameters).
"""

import datetime
import hashlib
import hmac
import json
import os
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

# ---------- deployment-aware paths ----------

API_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(API_DIR)

# Read-only baseline data shipped with the deployment (curated airline list +
# pre-synced route/mileage caches committed to the repo).
BUNDLED_DATA_DIR = os.path.join(ROOT_DIR, "data")

IS_VERCEL = bool(os.environ.get("VERCEL"))

# Vercel auto-injects these for every deployment — no configuration needed.
# Exposed via GET /api/version so a visitor can verify the *running*
# deployment matches a specific, publicly auditable commit, rather than
# just trusting an unverifiable "we don't store your data" claim.
DEPLOY_COMMIT_SHA = os.environ.get("VERCEL_GIT_COMMIT_SHA", "")
DEPLOY_COMMIT_REF = os.environ.get("VERCEL_GIT_COMMIT_REF", "")
DEPLOY_REPO_OWNER = os.environ.get("VERCEL_GIT_REPO_OWNER", "")
DEPLOY_REPO_SLUG = os.environ.get("VERCEL_GIT_REPO_SLUG", "")

# Where cache writes go. On Vercel only /tmp is writable and it is ephemeral,
# scoped to one warm function instance — acceptable, because the bundled
# baseline always remains underneath.
RUNTIME_DATA_DIR = os.path.join("/tmp", "lotusmiles-data") if IS_VERCEL else BUNDLED_DATA_DIR

AIRLINES_FILENAME = "skyteam_members.json"
ROUTES_CACHE_FILENAME = "routes_cache.json"
MILEAGE_CACHE_FILENAME = "mileage_cache.json"

# Delay between per-airline upstream calls during a sync, so we don't hammer
# the Vietnam Airlines API. Shorter on Vercel so a full sync fits inside the
# function's maxDuration (60s); the committed caches mean syncs are rare.
SYNC_DELAY_SECONDS = 0.5 if IS_VERCEL else 1.5


# ---------- TLS ----------

def _build_ssl_context():
    """Verified TLS context for all upstream calls. certifi is preferred when
    installed (fixes Windows installs with a broken/missing system CA store);
    otherwise the platform default trust store is used. Verification is never
    disabled.

    The Vietnam Airlines server sends an incomplete certificate chain (the
    leaf twice, never its intermediate), which fails verification in any
    client that doesn't do AIA fetching — so the missing intermediate is
    bundled in data/ca_intermediates.pem (see that file's header for its
    provenance) and loaded here in addition to the root store."""
    try:
        import certifi
        ctx = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        ctx = ssl.create_default_context()
    intermediates = os.path.join(BUNDLED_DATA_DIR, "ca_intermediates.pem")
    try:
        ctx.load_verify_locations(cafile=intermediates)
    except (FileNotFoundError, ssl.SSLError, OSError):
        # Missing/unreadable intermediates file just means verification falls
        # back to the root store alone — never a reason to weaken anything.
        pass
    return ctx


SSL_CONTEXT = _build_ssl_context()


# ---------- upstream endpoints (fixed allowlist — nothing else is reachable) ----------

API_BASE = "https://integration-middleware-website.vietnamairlines.com/api/v1"

AIRPORTS_URL = f"{API_BASE}/mcab/air-redemption/airports-for-ticket"
SEARCH_URL = f"{API_BASE}/mcab/ticket-redemption/available-flights"
LOGIN_URL = f"{API_BASE}/customer/login"

# ---- member (frequent flyer) endpoints — all require a bearer token ----
ACCOUNT_SUMMARY_URL = f"{API_BASE}/customer/get-account-summary?qualifyingOption=true"
PROFILE_URL = f"{API_BASE}/customer/profile"
UPCOMING_FLIGHTS_URL = f"{API_BASE}/reservation/upcoming-flights"
# Miles activity: E = Earn Points (flights + promotions), B = Burn Points
# (redemptions). The list endpoint omits qualifying miles; the per-id detail
# endpoint fills those in for flight transactions.
HISTORY_LIST_URL = f"{API_BASE}/history/activity/customer"
HISTORY_DETAIL_URL_TMPL = f"{API_BASE}/history/activity/{{txn_id}}"

# ---- booking (PNR) endpoints — public, but need booking code + last name ----
PNR_URL_TMPL = f"{API_BASE}/public/reservation/pnr/{{pnr}}?lastName={{last}}"
BAGGAGE_URL_TMPL = f"{API_BASE}/public/baggage/allowance/pnr/{{pnr}}?lastName={{last}}"
SPECIAL_SERVICE_URL_TMPL = f"{API_BASE}/public/reservation/special-service/status/{{pnr}}?lastName={{last}}"

# ---- mileage calculator endpoints — public, no token ----
MILEAGE_CARRIERS_URL = f"{API_BASE}/mileage-calculator/public/airline-carriers"
BOOKING_CLASS_GROUP_URL = f"{API_BASE}/public/getBookingClassesGroup"
MILEAGE_ORIGIN_URL_TMPL = f"{API_BASE}/mileage-calculator/public/airport-pairs/{{airline}}/get-origin"
MILEAGE_DEST_URL_TMPL = f"{API_BASE}/mileage-calculator/public/airport-pairs/{{airline}}/{{origin}}/get-destination"
RESERVED_ACCOUNTS_URL = f"{API_BASE}/mileage-calculator/public/customer/reservedAccounts"
MILES_ESTIMATOR_URL_TMPL = f"{API_BASE}/mileage-calculator/public/customer/{{customerId}}/miles-estimator"
# Redemption-cost estimate (miles needed per cabin for a route/date) — also
# public, but keyed by a bare customerId in the path (no "customer/" segment,
# unlike the accrual estimator above) and needs no firstName/lastName in the
# body. Powers the Award Search "estimate before you sign in" preview.
REWARD_ESTIMATE_URL_TMPL = f"{API_BASE}/mileage-calculator/public/{{customerId}}/ticketRedemption/estimate"
# Seat-upgrade cost calculator (public). The static option catalogue (which
# fare groups can upgrade into which cabin) is identical for every caller, so
# it's cached server-side; the per-route estimate itself is never cached.
UPGRADE_OPTIONS_URL = f"{API_BASE}/public/customer/estimateUpgradeCost/upgradeOption"
UPGRADE_ESTIMATE_URL = f"{API_BASE}/mileage-calculator/public/customer/estimateUpgradeCost"
# Excess-baggage award pricing (public SSR calculator, VN flights only) —
# same bare-customerId path convention as the redemption estimate.
BAGGAGE_AWARD_URL_TMPL = f"{API_BASE}/mileage-calculator/public/ssr/{{customerId}}/calculateAward/v1"


# ---------- input validation ----------
#
# Everything that ends up in an upstream URL (path segment or query value) is
# matched against one of these before use. Reject early with a 400/401 —
# nothing unvalidated may reach urllib.

AIRLINE_CODE_RE = re.compile(r"^[A-Z0-9]{2,3}$")
AIRPORT_CODE_RE = re.compile(r"^[A-Z0-9]{3,4}$")
# Booking codes are 5-7 alphanumeric characters (airline PNR format).
PNR_RE = re.compile(r"^[A-Z0-9]{5,7}$")
LANG_RE = re.compile(r"^[a-z]{2}(-[a-zA-Z]{2})?$")
# Applied after .upper(): letters plus the separators that appear in ticketed
# surnames. PNR name fields are ASCII-transliterated, so A-Z is correct here.
LAST_NAME_RE = re.compile(r"^[A-Z][A-Z '\-\.]{0,59}$")
# RFC 6750 b64token charset; also caps length so a hostile client can't stuff
# megabytes into an auth header.
TOKEN_RE = re.compile(r"^[A-Za-z0-9\-\._~\+/=]{20,4096}$")
CUSTOMER_ID_RE = re.compile(r"^[A-Za-z0-9\-]{1,64}$")
# Miles-activity transaction groups (E = earn, B = burn) and numeric ids.
TXN_GROUP_RE = re.compile(r"^[EB]$")
TXN_ID_RE = re.compile(r"^\d{1,15}$")
# Free-ish text fields forwarded to the miles estimator (names, fare-group
# codes like "Q/N/R/T/E", dates in whatever shape the picker emits).
ESTIMATE_TEXT_RE = re.compile(r"^[\w '\-\./:+]{1,80}$", re.UNICODE)
# ISO date (the date pickers only ever emit YYYY-MM-DD).
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# Upgrade option group codes, e.g. TO_BUSINESS / PREMIUM_TO_BUSINESS.
UPGRADE_OPTION_CODE_RE = re.compile(r"^[A-Z][A-Z_]{0,47}$")

MAX_BODY_BYTES = 64 * 1024
MAX_LOGIN_FIELD_LEN = 256

ALLOWED_LOGIN_TYPES = {"email", "phone", "bsv"}
PHONE_CODE_RE = re.compile(r"^[0-9]{0,4}$")


def valid_token(token):
    return bool(token) and bool(TOKEN_RE.match(token))


def sanitize_login_payload(body):
    """Rebuild the login body from an explicit whitelist so arbitrary extra
    fields can never be smuggled to the upstream login endpoint. Returns
    (payload, None) or (None, error_message)."""
    if not isinstance(body, dict):
        return None, "Body must be a JSON object"
    username = body.get("username")
    password = body.get("password")
    if not isinstance(username, str) or not username.strip():
        return None, "Missing username"
    if not isinstance(password, str) or not password:
        return None, "Missing password"
    if len(username) > MAX_LOGIN_FIELD_LEN or len(password) > MAX_LOGIN_FIELD_LEN:
        return None, "Credential fields too long"
    login_type = body.get("type")
    if login_type not in ALLOWED_LOGIN_TYPES:
        return None, "Invalid login type"
    phone_code = body.get("phoneCode", "")
    if not isinstance(phone_code, str) or not PHONE_CODE_RE.match(phone_code):
        return None, "Invalid phoneCode"
    return {
        "username": username.strip(),
        "password": password,
        "phoneCode": phone_code,
        "type": login_type,
    }, None


# Field -> validator for the miles-estimator body. Only these keys are ever
# forwarded upstream; customerId is validated separately (it goes in the URL
# path, not the body).
ESTIMATE_FIELD_VALIDATORS = {
    "firstName": ESTIMATE_TEXT_RE,
    "lastName": ESTIMATE_TEXT_RE,
    "marketingAirline": AIRLINE_CODE_RE,
    "bookingClassGroup": ESTIMATE_TEXT_RE,
    "origin": AIRPORT_CODE_RE,
    "destination": AIRPORT_CODE_RE,
    "departureDate": ESTIMATE_TEXT_RE,
    # Optional richer VN fare-group identifiers (see mileage.js).
    "bookingClassGroupCode": ESTIMATE_TEXT_RE,
    "bookingClassGroupCategory": ESTIMATE_TEXT_RE,
}
ESTIMATE_REQUIRED_FIELDS = ["firstName", "lastName", "marketingAirline",
                            "bookingClassGroup", "origin", "destination", "departureDate"]


PROMO_CODE_RE = re.compile(r"^[A-Za-z0-9\-]{1,20}$")
ICAO_CODE_RE = re.compile(r"^[A-Z0-9]{2,4}$")
ALLOWED_SEARCH_TYPES = {"ONE_WAY", "ROUND_TRIP", "RETURN"}


def _int_in_range(value, lo, hi):
    """Strictly-typed int bound check (bool is an int subclass — reject it)."""
    return isinstance(value, int) and not isinstance(value, bool) and lo <= value <= hi


def sanitize_search_payload(body):
    """Rebuild the award-search body from an explicit whitelist (same posture
    as login/estimate: nothing client-supplied is forwarded verbatim, even on
    this token-gated endpoint). Returns (payload, None) or (None, error)."""
    if not isinstance(body, dict):
        return None, "Body must be a JSON object"

    out = {}
    for key in ("numOfAdult", "numOfChild", "numOfInfant"):
        v = body.get(key, 0)
        if not _int_in_range(v, 0, 9):
            return None, f"Invalid {key}"
        out[key] = v

    promo = body.get("promotionCode")
    if promo is not None and (not isinstance(promo, str) or not PROMO_CODE_RE.match(promo)):
        return None, "Invalid promotionCode"
    out["promotionCode"] = promo

    search_type = body.get("searchType")
    if search_type not in ALLOWED_SEARCH_TYPES:
        return None, "Invalid searchType"
    out["searchType"] = search_type

    segments = body.get("segments")
    if not isinstance(segments, list) or not 1 <= len(segments) <= 4:
        return None, "Invalid segments"
    out_segments = []
    for seg in segments:
        if not isinstance(seg, dict):
            return None, "Invalid segment"
        origin = str(seg.get("origin") or "").strip().upper()
        destination = str(seg.get("destination") or "").strip().upper()
        departure = str(seg.get("departureDate") or "").strip()
        if not AIRPORT_CODE_RE.match(origin) or not AIRPORT_CODE_RE.match(destination):
            return None, "Invalid segment origin/destination"
        if not ISO_DATE_RE.match(departure):
            return None, "Invalid segment departureDate"
        return_date = seg.get("returnDate")
        if return_date is not None and not (isinstance(return_date, str) and ISO_DATE_RE.match(return_date)):
            return None, "Invalid segment returnDate"
        seg_index = seg.get("segmentIndex", 1)
        last_pos = seg.get("lastPosition", 0)
        max_records = seg.get("maxRecordOnPage", 10)
        if not _int_in_range(seg_index, 1, 8) or not _int_in_range(last_pos, 0, 10000) \
                or not _int_in_range(max_records, 1, 50):
            return None, "Invalid segment paging fields"
        out_segments.append({
            "segmentIndex": seg_index, "origin": origin, "destination": destination,
            "departureDate": departure, "returnDate": return_date,
            "lastPosition": last_pos, "maxRecordOnPage": max_records,
        })
    out["segments"] = out_segments

    airline_code = str(body.get("airlineCode") or "").strip().upper()
    if not AIRLINE_CODE_RE.match(airline_code):
        return None, "Invalid airlineCode"
    out["airlineCode"] = airline_code

    out["isSkyteam"] = bool(body.get("isSkyteam"))

    skyteam_data = body.get("skyteamData")
    if skyteam_data is None:
        out["skyteamData"] = None
    elif isinstance(skyteam_data, dict):
        iata = str(skyteam_data.get("iataCode") or "").strip().upper()
        if not AIRLINE_CODE_RE.match(iata):
            return None, "Invalid skyteamData.iataCode"
        rebuilt = {"iataCode": iata}
        st_id = skyteam_data.get("id")
        if st_id is not None:
            st_id = str(st_id).strip()
            if not CUSTOMER_ID_RE.match(st_id):
                return None, "Invalid skyteamData.id"
            rebuilt["id"] = st_id
        name = skyteam_data.get("airlineName")
        if name is not None:
            name = str(name).strip()
            if not ESTIMATE_TEXT_RE.match(name):
                return None, "Invalid skyteamData.airlineName"
            rebuilt["airlineName"] = name
        icao = skyteam_data.get("icaoCode")
        if icao is not None:
            icao = str(icao).strip().upper()
            if not ICAO_CODE_RE.match(icao):
                return None, "Invalid skyteamData.icaoCode"
            rebuilt["icaoCode"] = icao
        out["skyteamData"] = rebuilt
    else:
        return None, "Invalid skyteamData"

    return out, None


def sanitize_estimate_payload(body):
    """Whitelist + validate the miles-estimator body. Returns
    (customer_id, payload, None) or (None, None, error_message)."""
    if not isinstance(body, dict):
        return None, None, "Body must be a JSON object"
    customer_id = str(body.get("customerId") or "").strip()
    if not CUSTOMER_ID_RE.match(customer_id):
        return None, None, "Missing or invalid customerId"
    missing = [k for k in ESTIMATE_REQUIRED_FIELDS if not body.get(k)]
    if missing:
        return None, None, f"Missing fields: {', '.join(missing)}"
    payload = {}
    for key, pattern in ESTIMATE_FIELD_VALIDATORS.items():
        value = body.get(key)
        if value in (None, ""):
            continue
        value = str(value).strip()
        if not pattern.match(value):
            return None, None, f"Invalid value for {key}"
        payload[key] = value
    return customer_id, payload, None


# ---------- per-IP rate limiting ----------
#
# Slows credential-stuffing through the login proxy AND stops the public
# proxy endpoints (estimates, PNR lookups) from being used as an anonymous
# relay to hammer the Vietnam Airlines API. Two layers:
#
#   1. A global counter in Upstash Redis (free tier, added via the Vercel
#      Marketplace) when its REST credentials are present in the environment.
#      This is the real limit — it holds across every serverless instance,
#      unlike an in-memory counter that each warm instance keeps separately.
#   2. A per-instance in-memory fallback, used when Redis is unconfigured or
#      unreachable. It never fails open to unlimited, and a Redis outage can
#      never lock a legitimate user out.
#
# Buckets (per client IP, per window):
#   login   — 5/min:  credential attempts are the most abuse-sensitive.
#   booking — 20/min: PNR+lastName lookups are enumeration-sensitive; one
#             booking view legitimately fires 3 calls (pnr/baggage/services),
#             so this still allows ~6 full booking views a minute.
#   public  — 30/min: the anonymous estimate calculators (miles / redemption
#             / upgrade / excess baggage), each of which costs one upstream
#             call. Far above any human clicking rate.

LOGIN_RATE_LIMIT = 5
LOGIN_RATE_WINDOW_SECONDS = 60
BOOKING_RATE_LIMIT = 20
BOOKING_RATE_WINDOW_SECONDS = 60
PUBLIC_RATE_LIMIT = 30
PUBLIC_RATE_WINDOW_SECONDS = 60

# Vercel's Upstash/KV Marketplace integration injects KV_REST_API_*; a direct
# Upstash integration injects UPSTASH_REDIS_REST_*. Accept either.
REDIS_REST_URL = (os.environ.get("KV_REST_API_URL")
                  or os.environ.get("UPSTASH_REDIS_REST_URL") or "").rstrip("/")
REDIS_REST_TOKEN = (os.environ.get("KV_REST_API_TOKEN")
                    or os.environ.get("UPSTASH_REDIS_REST_TOKEN") or "")
# Keep this short: a slow datastore must never stall a sign-in — on timeout we
# fall back to the in-memory limiter.
REDIS_TIMEOUT_SECONDS = 2


def redis_available():
    return bool(REDIS_REST_URL and REDIS_REST_TOKEN)


def _redis_incr_with_expiry(key, window_seconds):
    """Atomically INCR `key` and, on first use, set its TTL (EXPIRE ... NX) in
    one pipelined round trip. Returns the post-increment count, or None if
    Redis is unconfigured / errored / timed out — the caller then falls back
    to the in-memory limiter. The token is only ever sent in the Authorization
    header, never logged."""
    if not redis_available():
        return None
    body = json.dumps([
        ["INCR", key],
        ["EXPIRE", key, str(int(window_seconds)), "NX"],
    ]).encode("utf-8")
    req = urllib.request.Request(
        f"{REDIS_REST_URL}/pipeline", data=body,
        headers={"Authorization": f"Bearer {REDIS_REST_TOKEN}",
                 "Content-Type": "application/json"},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=REDIS_TIMEOUT_SECONDS, context=SSL_CONTEXT) as resp:
            results = json.loads(resp.read().decode("utf-8"))
        # Upstash pipeline returns [{"result": <count>}, {"result": 0|1}];
        # an {"error": ...} entry means that command failed.
        first = results[0] if isinstance(results, list) and results else {}
        if not isinstance(first, dict) or "error" in first:
            return None
        count = first.get("result")
        return int(count) if count is not None else None
    except (urllib.error.URLError, ssl.SSLError, OSError, ValueError, KeyError, IndexError):
        return None


# One shared attempts table for every bucket; entries key on "bucket:ip".
# (The name predates the generalization — tests clear it directly.)
_LOGIN_ATTEMPTS = {}
_LOGIN_ATTEMPTS_LOCK = threading.Lock()


def _rate_limited_local(bucket, client_ip, limit, window_seconds, now=None):
    """Per-instance sliding-window fallback. Record one attempt; True if it
    should be rejected."""
    now = time.time() if now is None else now
    cutoff = now - window_seconds
    key = f"{bucket}:{client_ip}"
    with _LOGIN_ATTEMPTS_LOCK:
        attempts = [t for t in _LOGIN_ATTEMPTS.get(key, []) if t > cutoff]
        if len(attempts) >= limit:
            _LOGIN_ATTEMPTS[key] = attempts
            return True
        attempts.append(now)
        _LOGIN_ATTEMPTS[key] = attempts
        # Keep the table bounded even under address-spoofing churn.
        if len(_LOGIN_ATTEMPTS) > 10000:
            _LOGIN_ATTEMPTS.clear()
            _LOGIN_ATTEMPTS[key] = attempts
    return False


def rate_limited(bucket, client_ip, limit, window_seconds, now=None):
    """True if this attempt for (bucket, client_ip) should be rejected.
    Prefers the global Upstash counter; falls back to the per-instance
    limiter when Redis is unavailable."""
    count = _redis_incr_with_expiry(f"ratelimit:{bucket}:{client_ip}", window_seconds)
    if count is not None:
        return count > limit
    return _rate_limited_local(bucket, client_ip, limit, window_seconds, now=now)


def _login_rate_limited_local(client_ip, now=None):
    return _rate_limited_local("login", client_ip, LOGIN_RATE_LIMIT,
                               LOGIN_RATE_WINDOW_SECONDS, now=now)


def login_rate_limited(client_ip, now=None):
    return rate_limited("login", client_ip, LOGIN_RATE_LIMIT,
                        LOGIN_RATE_WINDOW_SECONDS, now=now)


# ---------- admin gating (developer tools) ----------
#
# The developer tools (route/mileage sync, cache reset) must not be open to
# every visitor of a public deployment. They are gated to the deployment
# owner: set ADMIN_MEMBER_ID to your Lotusmiles membership number (digits,
# spaces ignored) in the Vercel environment. Dev endpoints then require a
# bearer token whose account-summary membership number matches — i.e. an
# attacker would have to actually sign in to Vietnam Airlines AS the owner.
#
# The check is enforced HERE, server-side, on every dev endpoint. Hiding the
# dev-tools UI client-side is purely cosmetic (anyone can curl the API), and
# the membership number itself is treated as an identifier, not a secret —
# it appears on boarding passes. The secret is the owner's VNA password,
# which is what producing a matching bearer token requires.
#
# Unset: locally the tools stay open (personal dev machine); on a Vercel
# deployment they are disabled entirely (fail closed).

ADMIN_MEMBER_ID = re.sub(r"\D", "", os.environ.get("ADMIN_MEMBER_ID", ""))


def _find_any_key(obj, keys):
    """Depth-first search for the first non-empty value under any of `keys`
    (checked in order at each dict level). Unlike _find_key this accepts
    non-string values (membership numbers sometimes arrive as integers)."""
    if isinstance(obj, dict):
        for key in keys:
            v = obj.get(key)
            if v is not None and str(v).strip():
                return str(v).strip()
        for v in obj.values():
            r = _find_any_key(v, keys)
            if r:
                return r
    elif isinstance(obj, list):
        for item in obj:
            r = _find_any_key(item, keys)
            if r:
                return r
    return None


def _member_id_from_summary(parsed):
    """Extract the membership number from an account-summary response,
    normalized to digits. Field names mirror what the member page reads
    (summary.identifierNo / profile.mainIdentifier)."""
    raw = _find_any_key(parsed, ["identifierNo", "mainIdentifier", "membershipNumber"])
    return re.sub(r"\D", "", raw) if raw else ""


def is_admin_token(token):
    """True if this bearer token belongs to the configured admin account.
    Reuses the member-summary cache, so repeated dev-tool calls within the
    TTL don't re-hit the upstream API."""
    if not ADMIN_MEMBER_ID:
        # No admin configured: open locally, fail closed on Vercel.
        return not IS_VERCEL
    status, body = cached_upstream_get(
        _member_cache_key(token, "summary"), MEMBER_CACHE_TTL_SECONDS,
        ACCOUNT_SUMMARY_URL, token=token, extra_headers={"lang": "en"})
    if status != 200:
        return False
    try:
        parsed = json.loads(body)
    except Exception:
        return False
    member_id = _member_id_from_summary(parsed)
    return bool(member_id) and hmac.compare_digest(member_id, ADMIN_MEMBER_ID)


# ---------- security headers ----------
#
# API responses are personal/credentialed: never cacheable anywhere. The
# static-file headers (CSP etc.) live in vercel.json for production and are
# mirrored by server.py for local dev — keep the three in sync.

API_SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    # vercel.json applies this to every path in production; setting it here
    # too keeps local dev responses identical (and covers the API even if
    # the vercel.json header block ever drifts).
    "Cross-Origin-Resource-Policy": "same-origin",
}

# script-src stays 'self' (no 'unsafe-inline'): the Vercel Analytics /
# Speed Insights scripts load same-origin from /_vercel/ with no inline
# bootstrap (see index.html). style-src keeps 'unsafe-inline' because the UI
# uses inline style="" attributes, plus fonts.googleapis.com for the Source
# Serif 4 / Instrument Sans stylesheet; font-src allows fonts.gstatic.com for
# the actual woff2 files that stylesheet references. The insights connect-src
# domains allow their telemetry beacons.
STATIC_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
              "img-src 'self' data:; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https://vercel-insights.com https://*.vercel-insights.com https://vercel-speed-insights.com https://*.vercel-speed-insights.com; object-src 'none'; "
              "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")


# ---------- sync progress trackers ----------
#
# Polled by the UI (GET /api/sync-progress, /api/mileage/sync-progress) to
# drive a progress bar while a sync POST is in flight. In-memory: exact on the
# local server; on Vercel a poll may land on a different instance than the one
# running the sync, in which case the bar just degrades to indeterminate.

ROUTE_SYNC_PROGRESS = {"running": False, "current": 0, "total": 0, "currentLabel": ""}
MILEAGE_SYNC_PROGRESS = {"running": False, "current": 0, "total": 0, "currentLabel": ""}

# Vietnam Airlines operates this system itself, so it isn't in
# skyteam_members.json (the 11 SkyTeam *partner* airlines) — it's added as a
# synthetic 12th entry since its flights use the same endpoints with
# skyTeamMemberCode=VN. No partner "id" GUID exists for it.
VN_AIRLINE = {"id": None, "airlineName": "Vietnam Airlines", "iataCode": "VN", "icaoCode": "HVN"}


# ---------- layered data files ----------

def _read_json_file(filename, default):
    """Runtime overlay first (a re-sync on this instance), then the bundled
    baseline shipped with the deployment."""
    dirs = [RUNTIME_DATA_DIR]
    if BUNDLED_DATA_DIR not in dirs:
        dirs.append(BUNDLED_DATA_DIR)
    for d in dirs:
        path = os.path.join(d, filename)
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            continue
    return default


def _truncate_to_written_size(path, payload_bytes):
    # Defensive: on some setups (e.g. a Desktop folder under OneDrive's
    # "back up my Desktop" sync), os.replace() has been observed to swap in
    # new, smaller content but leave the file's on-disk size unchanged —
    # padding the tail with NUL bytes. Explicitly truncate to the exact byte
    # length just written so a shrinking save never leaves stale bytes.
    try:
        with open(path, "r+b") as f:
            f.truncate(len(payload_bytes))
    except OSError:
        pass


def _atomic_save_json(filename, obj):
    """Write to a temp file then atomically replace, so a crash mid-write
    never corrupts the existing file. Always writes to RUNTIME_DATA_DIR."""
    os.makedirs(RUNTIME_DATA_DIR, exist_ok=True)
    path = os.path.join(RUNTIME_DATA_DIR, filename)
    tmp = path + ".tmp"
    payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    with open(tmp, "wb") as f:
        f.write(payload)
    os.replace(tmp, path)
    _truncate_to_written_size(path, payload)


def _remove_runtime_file(filename):
    """Delete the writable copy of a cache file. On Vercel this only removes
    the /tmp overlay — the read-only bundled baseline remains, so a 'reset'
    reverts to the snapshot committed with the deployment."""
    path = os.path.join(RUNTIME_DATA_DIR, filename)
    if os.path.exists(path):
        os.remove(path)


def _load_airlines_with_vn():
    """skyteam_members.json plus the synthetic Vietnam Airlines entry — the
    full flyable-airline list used by the dropdown and the route sync."""
    data = _read_json_file(AIRLINES_FILENAME, None)
    if not isinstance(data, dict):
        raise RuntimeError(f"Could not read {AIRLINES_FILENAME}")
    airlines = data.get("data", [])
    if not any(str(a.get("iataCode", "")).upper() == "VN" for a in airlines):
        airlines = airlines + [VN_AIRLINE]
    return airlines


# ---------- upstream HTTP ----------

# Where the bearer token lives in the login response varies, so we search the
# whole JSON tree for the first non-empty value under any of these keys.
TOKEN_KEYS = ["accessToken", "access_token", "token", "idToken", "id_token",
              "jwt", "bearerToken", "authToken"]


def _find_key(obj, key):
    """Depth-first search for the first non-empty string value under `key`."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == key and isinstance(v, str) and v.strip():
                return v.strip()
        for v in obj.values():
            r = _find_key(v, key)
            if r:
                return r
    elif isinstance(obj, list):
        for item in obj:
            r = _find_key(item, key)
            if r:
                return r
    return None


def find_token(obj):
    for key in TOKEN_KEYS:
        v = _find_key(obj, key)
        if v:
            return v
    return None


COMMON_HEADERS = {
    "Accept": "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LotusmilesHub/1.0",
}


def upstream_get(url, token=None, extra_headers=None):
    headers = dict(COMMON_HEADERS)
    if token:
        headers["authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, headers=headers, method="GET")
    return _send(req)


def upstream_post(url, token, payload, extra_headers=None):
    headers = dict(COMMON_HEADERS)
    if token:
        headers["authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    return _send(req)


def upstream_post_public(url, payload):
    return upstream_post(url, None, payload)


def upstream_login(creds):
    return upstream_post(LOGIN_URL, None, creds)


def _send(req):
    try:
        with urllib.request.urlopen(req, timeout=30, context=SSL_CONTEXT) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return resp.status, body
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        return e.code, body
    except (urllib.error.URLError, ssl.SSLError, OSError) as e:
        # Never echo exception details verbatim — they can contain the full
        # request URL. A generic message plus the error class is enough.
        return 502, json.dumps({"error": True,
                                "message": f"Could not reach Vietnam Airlines API ({type(e).__name__})."})


VN_TZ = datetime.timezone(datetime.timedelta(hours=7))


def _now_iso():
    """Vietnam local time (UTC+7), formatted for readability — only ever
    shown as sync-status text in the UI, never parsed back."""
    return datetime.datetime.now(VN_TZ).strftime("%d/%m/%Y %H:%M:%S") + " (GMT+7)"


# ---------- short-lived response caches (member + booking data) ----------
#
# Member data changes rarely within a browsing session but the page may
# re-request it on every tab switch, so successful responses are cached
# in-memory for a few minutes. Keys are SHA-256 digests of the credential
# material (never raw tokens or names), values never touch disk, and the
# table is size-bounded. ?refresh=1 bypasses and repopulates.

MEMBER_CACHE_TTL_SECONDS = 300
BOOKING_CACHE_TTL_SECONDS = 600
# A booked transaction never changes once written, so its detail can be
# cached much longer than the rolling activity list.
TXN_DETAIL_CACHE_TTL_SECONDS = 3600
RESPONSE_CACHE_MAX_ENTRIES = 512
_RESPONSE_CACHE = {}
_RESPONSE_CACHE_LOCK = threading.Lock()


def _cache_get(key, ttl):
    with _RESPONSE_CACHE_LOCK:
        hit = _RESPONSE_CACHE.get(key)
        if hit and (time.time() - hit[0]) < ttl:
            return hit[1], hit[2]
    return None, None


def _cache_put(key, status, body):
    with _RESPONSE_CACHE_LOCK:
        if len(_RESPONSE_CACHE) >= RESPONSE_CACHE_MAX_ENTRIES:
            # Evict oldest entries; simple and rarely triggered.
            for old_key in sorted(_RESPONSE_CACHE, key=lambda k: _RESPONSE_CACHE[k][0])[:64]:
                del _RESPONSE_CACHE[old_key]
        _RESPONSE_CACHE[key] = (time.time(), status, body)


def cached_upstream_get(cache_key, ttl, url, token=None, extra_headers=None, refresh=False):
    if not refresh:
        status, body = _cache_get(cache_key, ttl)
        if status is not None:
            return status, body
    status, body = upstream_get(url, token=token, extra_headers=extra_headers)
    if status == 200:
        _cache_put(cache_key, status, body)
    return status, body


def _member_cache_key(token, endpoint):
    # Key by a HASH of the full token, never a prefix: JWTs all start with
    # the same base64 header, so a prefix would collide across accounts and
    # serve one member's cached data to another. Hashing also keeps the raw
    # credential out of memory dumps of the cache table.
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()[:32]
    return f"member:{endpoint}:{digest}"


def _booking_cache_key(kind, pnr, last_name, lang):
    digest = hashlib.sha256(f"{pnr}:{last_name}".encode("utf-8")).hexdigest()[:32]
    return f"booking:{kind}:{lang}:{digest}"


# ---------- route cache ----------
#
# airports-for-ticket returns, per skyTeamMemberCode, origin airports grouped
# by region, each with destinations grouped by region.
# normalize_airline_routes() flattens this into:
#   { originCode: { code, displayName, cityName, countryName, destinations: [...] } }

def normalize_airline_routes(raw):
    try:
        data = raw.get("data", raw) if isinstance(raw, dict) else raw
        groups = data.get("listAirport") if isinstance(data, dict) else None
        if not isinstance(groups, list):
            return None, "Unexpected response shape: no data.listAirport array"

        origins = {}
        for group in groups:
            if not isinstance(group, dict):
                continue
            airports = group.get("airports")
            if not isinstance(airports, list):
                continue
            for origin in airports:
                if not isinstance(origin, dict):
                    continue
                code = str(origin.get("code") or "").upper()
                if not code:
                    continue
                entry = origins.setdefault(code, {
                    "code": code,
                    "displayName": origin.get("displayName", code),
                    "cityName": origin.get("cityName", ""),
                    "countryName": origin.get("countryName", ""),
                    "destinations": {},
                })
                for dest_group in origin.get("destinationLocationGroups") or []:
                    if not isinstance(dest_group, dict):
                        continue
                    dest_airports = dest_group.get("airports")
                    if not isinstance(dest_airports, list):
                        continue
                    for dest in dest_airports:
                        if not isinstance(dest, dict):
                            continue
                        dcode = str(dest.get("code") or "").upper()
                        if not dcode:
                            continue
                        entry["destinations"][dcode] = {
                            "code": dcode,
                            "displayName": dest.get("displayName", dcode),
                            "cityName": dest.get("cityName", ""),
                            "countryName": dest.get("countryName", ""),
                        }

        if not origins:
            return None, "Parsed response but found zero origin airports"

        result = {}
        for code, entry in origins.items():
            entry = dict(entry)
            entry["destinations"] = list(entry["destinations"].values())
            result[code] = entry
        return result, None
    except Exception as e:
        return None, f"Parse error: {type(e).__name__}"


def load_cache():
    default = {"syncedAt": None, "airlines": {}, "lastFailures": []}
    data = _read_json_file(ROUTES_CACHE_FILENAME, default)
    if not isinstance(data, dict):
        return default
    data.setdefault("syncedAt", None)
    data.setdefault("airlines", {})
    data.setdefault("lastFailures", [])
    return data


def save_cache(cache):
    _atomic_save_json(ROUTES_CACHE_FILENAME, cache)


def do_sync(token):
    """Loop over every SkyTeam airline, fetch its routes, and merge into the
    on-disk cache. An airline whose fetch/parse fails this round keeps its
    previous cached entry (if any) untouched."""
    cache = load_cache()

    try:
        airlines_raw = _load_airlines_with_vn()
    except Exception:
        return {"success": False, "error": True, "message": "Could not read the airline list."}

    failures = []
    success_count = 0
    now = _now_iso()
    total = len([a for a in airlines_raw if a.get("iataCode")])

    ROUTE_SYNC_PROGRESS.update({"running": True, "current": 0, "total": total, "currentLabel": "Starting…"})
    try:
        i = 0
        for airline in airlines_raw:
            iata = airline.get("iataCode", "")
            name = airline.get("airlineName", iata).strip() if airline.get("airlineName") else iata
            if not iata:
                continue
            i += 1
            ROUTE_SYNC_PROGRESS.update({"current": i - 1, "currentLabel": f"{name} ({iata})"})

            url = f"{AIRPORTS_URL}?skyTeamMemberCode={urllib.parse.quote(iata)}"
            status, body = upstream_get(url, token)
            if status == 200:
                try:
                    parsed = json.loads(body)
                except Exception:
                    failures.append({"iataCode": iata, "airlineName": name, "error": "Bad JSON"})
                else:
                    origins, err = normalize_airline_routes(parsed)
                    if origins is None:
                        failures.append({"iataCode": iata, "airlineName": name, "error": err or "Unknown parse error"})
                    else:
                        cache["airlines"][iata] = {
                            "airlineName": name,
                            "syncedAt": now,
                            "originCount": len(origins),
                            "origins": origins,
                        }
                        success_count += 1
            else:
                failures.append({"iataCode": iata, "airlineName": name, "error": f"HTTP {status}"})

            ROUTE_SYNC_PROGRESS["current"] = i
            if i < total:
                time.sleep(SYNC_DELAY_SECONDS)

        cache["syncedAt"] = now
        cache["lastFailures"] = failures
        save_cache(cache)
    finally:
        ROUTE_SYNC_PROGRESS.update({"running": False, "currentLabel": "Done"})

    return {
        "success": True,
        "syncedAt": now,
        "totalAirlines": total,
        "successCount": success_count,
        "failureCount": len(failures),
        "failures": failures,
    }


# ---------- mileage calculator cache ----------
#
# mileage_cache.json shape:
#   { syncedAt, carriers: [...], carriersSyncedAt,
#     bookingClassGroups: { <airlineCode>: [...] },
#     origins: [...], originsSyncedAt,
#     reservedAccounts: [...], reservedAccountsSyncedAt,
#     lastFailures: [...] }
#
# Entries are normalized to {code, label, raw} by normalize_generic_list() —
# "raw" keeps the untouched upstream object. Destinations are NOT cached (they
# genuinely vary per (airline, origin) pair and are a single cheap live call).
#
# origins is a single flat list, not per-airline: the get-origin endpoint
# ignores the airline code in its URL and always returns the same global
# airport list (confirmed byte-identical across all partner carriers).

MILEAGE_CACHE_DEFAULT_KEYS = {
    "syncedAt": None, "carriers": [], "carriersSyncedAt": None,
    "bookingClassGroups": {}, "origins": [], "originsSyncedAt": None,
    "reservedAccounts": [], "reservedAccountsSyncedAt": None,
    "lastFailures": [],
}


def _migrate_mileage_cache(data):
    """Self-heal cache files written by older versions:
      - `origins` used to be {airlineCode: [...]} — flatten to the shared list.
      - `destinations` used to be cached on disk; drop any leftover key."""
    changed = False

    origins = data.get("origins")
    if isinstance(origins, dict):
        merged = {}
        for airline_list in origins.values():
            if not isinstance(airline_list, list):
                continue
            for item in airline_list:
                code = item.get("code") if isinstance(item, dict) else None
                if code and code not in merged:
                    merged[code] = item
        data["origins"] = list(merged.values())
        data.setdefault("originsSyncedAt", data.get("syncedAt"))
        changed = True

    if "destinations" in data:
        del data["destinations"]
        changed = True

    return changed


def load_mileage_cache():
    data = _read_json_file(MILEAGE_CACHE_FILENAME, None)
    if not isinstance(data, dict):
        return dict(MILEAGE_CACHE_DEFAULT_KEYS)
    for k, v in MILEAGE_CACHE_DEFAULT_KEYS.items():
        data.setdefault(k, v)
    if _migrate_mileage_cache(data):
        try:
            save_mileage_cache(data)
        except OSError:
            pass
    return data


def save_mileage_cache(cache):
    _atomic_save_json(MILEAGE_CACHE_FILENAME, cache)


def _pick_field(item, keys):
    for k in keys:
        v = item.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
        if v is not None and v != "":
            return v
    return None


def normalize_generic_list(raw, code_keys, label_keys):
    """Normalize a {success, data: [...]} style response (or a bare list)
    into [{code, label, raw}, ...]. Handles list-of-strings too."""
    try:
        data = raw.get("data", raw) if isinstance(raw, dict) else raw
        if isinstance(data, dict):
            for wrapper in ("items", "list", "airports", "carriers", "accounts", "groups"):
                if isinstance(data.get(wrapper), list):
                    data = data[wrapper]
                    break
        if not isinstance(data, list):
            return None, "Unexpected response shape: 'data' is not a list"

        result = []
        for item in data:
            if isinstance(item, str):
                if item.strip():
                    result.append({"code": item.strip(), "label": item.strip()})
                continue
            if not isinstance(item, dict):
                continue
            code = _pick_field(item, code_keys)
            if code is None or str(code).strip() == "":
                continue
            code = str(code).strip()
            label = _pick_field(item, label_keys)
            label = str(label).strip() if label not in (None, "") else code
            result.append({"code": code, "label": label, "raw": item})

        if not result:
            return None, "Parsed response but found zero entries"
        return result, None
    except Exception as e:
        return None, f"Parse error: {type(e).__name__}"


# The reservedAccounts endpoint returns a small fixed set of test/demo
# accounts named "MILE CAL <code> TEST", where <code> maps to a Lotusmiles
# tier, plus one wildcard account representing the top Million Miler tier.
MILEAGE_TIER_CODE_LABELS = {
    "ONE": "Register",
    "S": "Silver",
    "T": "Titanium",
    "G": "Gold",
    "P": "Platinum",
}
MILEAGE_TIER_FALLBACK_LABEL = "Million Miler"


def _mileage_tier_label(first_name):
    # firstName and lastName are separate fields upstream (e.g. firstName
    # "MILE CAL G", lastName "TEST") — match against firstName alone.
    m = re.match(r"^MILE\s+CAL\s+(\S+)$", first_name.strip(), re.IGNORECASE)
    if m:
        code = m.group(1).upper()
        if code in MILEAGE_TIER_CODE_LABELS:
            return MILEAGE_TIER_CODE_LABELS[code]
    # Any account not matching the pattern is assumed to be the one wildcard
    # Million Miler test account.
    return MILEAGE_TIER_FALLBACK_LABEL


def normalize_reserved_accounts(raw):
    try:
        data = raw.get("data", raw) if isinstance(raw, dict) else raw
        if not isinstance(data, list):
            return None, "Unexpected response shape: 'data' is not a list"
        result = []
        for item in data:
            if not isinstance(item, dict):
                continue
            customer_id = item.get("customerId")
            first_name = (item.get("firstName") or "").strip()
            last_name = (item.get("lastName") or "").strip()
            if customer_id is None or not first_name:
                continue
            result.append({
                "customerId": customer_id,
                "mainIdentifier": item.get("mainIdentifier", ""),
                "firstName": first_name,
                "lastName": last_name,
                "label": _mileage_tier_label(first_name),
                "raw": item,
            })
        if not result:
            return None, "Parsed response but found zero reserved accounts"
        return result, None
    except Exception as e:
        return None, f"Parse error: {type(e).__name__}"


def relabel_items(items, label_keys):
    """Recompute .label for already-normalized {code, label, raw} entries
    using the CURRENT label_keys priority, so a label-formatting change
    applies to data already in the cache without a re-sync."""
    out = []
    for it in items:
        raw = it.get("raw")
        label = it.get("code")
        if isinstance(raw, dict):
            picked = _pick_field(raw, label_keys)
            if picked not in (None, ""):
                label = str(picked).strip()
        elif isinstance(raw, str) and raw.strip():
            label = raw.strip()
        out.append({**it, "label": label})
    return out


def relabel_reserved_accounts(items):
    """Same idea as relabel_items(), for reserved accounts: recompute the tier
    label from the stored firstName on every read."""
    return [{**it, "label": _mileage_tier_label(it.get("firstName", ""))} for it in items]


def _fetch_json_public(url):
    status, body = upstream_get(url)
    if status != 200:
        return None, f"HTTP {status}"
    try:
        return json.loads(body), None
    except Exception:
        return None, "Bad JSON"


CARRIER_LABEL_KEYS = ["airlineName", "name"]


def get_mileage_carriers(force=False):
    cache = load_mileage_cache()
    if cache["carriers"] and not force:
        return relabel_items(cache["carriers"], CARRIER_LABEL_KEYS), None
    parsed, err = _fetch_json_public(MILEAGE_CARRIERS_URL)
    if parsed is None:
        return None, f"{err} fetching airline-carriers"
    items, err = normalize_generic_list(parsed, ["iataCode", "code", "airlineCode"], CARRIER_LABEL_KEYS)
    if items is None:
        return None, err
    cache["carriers"] = items
    cache["carriersSyncedAt"] = _now_iso()
    save_mileage_cache(cache)
    return items, None


# bookingClassGroup is the value the miles-estimator call actually wants
# (e.g. "D/I"); bookingClassGroupCodeName is the human-readable label.
BOOKING_CLASS_LABEL_KEYS = ["bookingClassGroupCodeName", "name", "label", "description", "displayName"]


def get_mileage_booking_classes(airline_code, force=False):
    cache = load_mileage_cache()
    existing = cache["bookingClassGroups"].get(airline_code)
    if existing is not None and not force:
        return relabel_items(existing, BOOKING_CLASS_LABEL_KEYS), None
    url = f"{BOOKING_CLASS_GROUP_URL}?airlineCode={urllib.parse.quote(airline_code)}"
    parsed, err = _fetch_json_public(url)
    if parsed is None:
        return None, f"{err} fetching booking classes for {airline_code}"
    items, err = normalize_generic_list(
        parsed, ["code", "bookingClassGroup", "group", "classGroup", "value"],
        BOOKING_CLASS_LABEL_KEYS)
    if items is None:
        return None, err
    cache["bookingClassGroups"][airline_code] = items
    save_mileage_cache(cache)
    return items, None


AIRPORT_LABEL_KEYS = ["displayName", "name", "airportName", "cityName"]


def get_mileage_origins(probe_airline_code=None, force=False):
    """Origins are airline-independent, so this is fetched and cached exactly
    once. probe_airline_code just supplies *some* valid code for the URL's
    required {airline} path segment."""
    cache = load_mileage_cache()
    if cache["origins"] and not force:
        return relabel_items(cache["origins"], AIRPORT_LABEL_KEYS), None
    url = MILEAGE_ORIGIN_URL_TMPL.format(airline=urllib.parse.quote(probe_airline_code or "VN"))
    parsed, err = _fetch_json_public(url)
    if parsed is None:
        return None, f"{err} fetching origins"
    items, err = normalize_generic_list(parsed, ["code", "airportCode", "iataCode"], AIRPORT_LABEL_KEYS)
    if items is None:
        return None, err
    cache["origins"] = items
    cache["originsSyncedAt"] = _now_iso()
    save_mileage_cache(cache)
    return items, None


def get_mileage_destinations(airline_code, origin_code):
    """Not cached, by design — a single cheap live call per origin selection."""
    url = MILEAGE_DEST_URL_TMPL.format(
        airline=urllib.parse.quote(airline_code), origin=urllib.parse.quote(origin_code))
    parsed, err = _fetch_json_public(url)
    if parsed is None:
        return None, f"{err} fetching destinations for {airline_code} from {origin_code}"
    items, err = normalize_generic_list(parsed, ["code", "airportCode", "iataCode"], AIRPORT_LABEL_KEYS)
    if items is None:
        # "zero entries" is a legitimate answer (no mileage-eligible
        # destinations from this origin on this carrier).
        if err and "zero entries" in err:
            return [], None
        return None, err
    return items, None


def get_mileage_reserved_accounts(force=False):
    cache = load_mileage_cache()
    if cache["reservedAccounts"] and not force:
        return relabel_reserved_accounts(cache["reservedAccounts"]), None
    parsed, err = _fetch_json_public(RESERVED_ACCOUNTS_URL)
    if parsed is None:
        return None, f"{err} fetching reserved accounts"
    items, err = normalize_reserved_accounts(parsed)
    if items is None:
        return None, err
    cache["reservedAccounts"] = items
    cache["reservedAccountsSyncedAt"] = _now_iso()
    save_mileage_cache(cache)
    return items, None


# The upgrade-option catalogue is identical for every caller and changes
# essentially never, so one fetch per day per instance is plenty.
UPGRADE_OPTIONS_CACHE_TTL_SECONDS = 24 * 3600


def get_upgrade_options():
    """Fetch (and cache) the static upgrade-option catalogue. Returns
    (status, body, parsed_or_None)."""
    status, body = cached_upstream_get(
        "upgrade:options", UPGRADE_OPTIONS_CACHE_TTL_SECONDS,
        UPGRADE_OPTIONS_URL, extra_headers={"lang": "en"})
    parsed = None
    if status == 200:
        try:
            parsed = json.loads(body)
        except ValueError:
            parsed = None
    return status, body, parsed


def _pick_reward_estimate_customer_id():
    """A redemption-cost estimate needs *some* customerId in the URL, but
    award miles pricing doesn't vary by frequent-flyer tier (unlike accrual),
    so any reserved test account works. Prefer the baseline "Register" tier
    as the most generic "anonymous visitor" stand-in; fall back to whichever
    reserved account comes first if that label isn't present."""
    accounts, _ = get_mileage_reserved_accounts()
    if not accounts:
        return None
    for a in accounts:
        if str(a.get("label", "")).strip().lower() == "register":
            return a.get("customerId")
    return accounts[0].get("customerId")


def do_mileage_sync():
    """Pre-warm carriers, reserved accounts, the shared origins list, and
    per-carrier booking classes."""
    failures = []
    total = 0  # refined once the carrier count is known

    MILEAGE_SYNC_PROGRESS.update({"running": True, "current": 0, "total": 3, "currentLabel": "Fetching carriers…"})
    try:
        carriers, err = get_mileage_carriers(force=True)
        if carriers is None:
            failures.append({"resource": "airline-carriers", "error": err})
            carriers = []
        total = len(carriers)
        MILEAGE_SYNC_PROGRESS.update({"current": 1, "total": 3 + total, "currentLabel": "Fetching reserved accounts…"})

        _, err = get_mileage_reserved_accounts(force=True)
        if err:
            failures.append({"resource": "reservedAccounts", "error": err})
        MILEAGE_SYNC_PROGRESS.update({"current": 2, "currentLabel": "Fetching shared origin airport list…"})

        probe_airline = carriers[0]["code"] if carriers else None
        _, err = get_mileage_origins(probe_airline, force=True)
        if err:
            failures.append({"resource": "origins", "error": err})
        MILEAGE_SYNC_PROGRESS["current"] = 3

        for i, c in enumerate(carriers, start=1):
            iata = c["code"]
            MILEAGE_SYNC_PROGRESS["currentLabel"] = f"Booking classes: {c.get('label', iata)} ({iata})"
            _, err = get_mileage_booking_classes(iata, force=True)
            if err:
                failures.append({"resource": f"booking-classes:{iata}", "error": err})
            MILEAGE_SYNC_PROGRESS["current"] = 3 + i
            if i < total:
                time.sleep(SYNC_DELAY_SECONDS)

        cache = load_mileage_cache()
        now = _now_iso()
        cache["syncedAt"] = now
        cache["lastFailures"] = failures
        save_mileage_cache(cache)
    finally:
        MILEAGE_SYNC_PROGRESS.update({"running": False, "currentLabel": "Done"})

    return {
        "success": True,
        "syncedAt": now,
        "totalAirlines": total,
        "failureCount": len(failures),
        "failures": failures,
    }


# ---------- HTTP handler ----------

def resolve_route_path(raw_path, headers):
    """Return (route_path, query_dict) for an incoming request.

    In production every /api/* URL is rewritten by vercel.json to this single
    function. Depending on platform routing, the function may receive either
    the ORIGINAL path (/api/airlines) or the rewrite DESTINATION (/api/index);
    the rewrite therefore also carries the original sub-path in the __orig
    query parameter, and Vercel exposes matched route params in the
    x-now-route-matches header. Resolution order: __orig, then the header,
    then the path as received (which is also the local-dev path)."""
    parsed = urllib.parse.urlparse(raw_path)
    query = urllib.parse.parse_qs(parsed.query)
    orig = (query.pop("__orig", None) or [""])[0]
    # An uninterpolated ":path*" literal means the platform didn't expand the
    # rewrite parameter — ignore it and fall through.
    if orig and ":" not in orig:
        return "/api/" + orig.lstrip("/"), query
    path = parsed.path
    if path.rstrip("/") in ("/api/index", "/api/index.py"):
        matches = urllib.parse.parse_qs(headers.get("x-now-route-matches", "") or "")
        candidate = (matches.get("path") or matches.get("1") or [""])[0]
        if candidate and ":" not in candidate:
            return "/api/" + candidate.lstrip("/"), query
    return path, query


class ApiHandler(BaseHTTPRequestHandler):
    """All /api/* routes. Static files are NOT served here — Vercel's CDN
    serves public/ in production, and server.py adds static serving locally."""

    # Don't advertise the Python/BaseHTTP version in the Server header.
    def version_string(self):
        return "LotusmilesHub"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def log_request(self, code="-", size="-"):
        # Log method + path only. Query strings are deliberately dropped:
        # booking lookups carry passenger last names as query parameters and
        # PII/credentials must never land in access logs.
        path = self.path.split("?", 1)[0]
        self.log_message('"%s %s" %s', self.command, path, str(code))

    def _client_ip(self):
        # On Vercel, x-real-ip is set by the platform and trustworthy. The
        # socket address is the fallback for local runs.
        return (self.headers.get("x-real-ip", "").strip()
                or (self.client_address[0] if self.client_address else "unknown"))

    def _send_json(self, status, payload_str):
        body = payload_str.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for key, value in API_SECURITY_HEADERS.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_obj(self, status, obj):
        self._send_json(status, json.dumps(obj))

    def _send_error_msg(self, status, message):
        self._send_obj(status, {"error": True, "message": message})

    def _token(self):
        # Existing contract is X-Auth-Token; a standard Authorization: Bearer
        # header is accepted too.
        token = self.headers.get("X-Auth-Token", "").strip()
        if not token:
            auth = self.headers.get("Authorization", "").strip()
            if auth.lower().startswith("bearer "):
                token = auth[7:].strip()
        return token

    def _require_token(self):
        token = self._token()
        if not token:
            self._send_error_msg(401, "Missing bearer token")
            return None
        if not valid_token(token):
            self._send_error_msg(401, "Malformed bearer token")
            return None
        return token

    def _rate_limit_or_reject(self, bucket, limit, window_seconds):
        """True (and a 429 already sent) when this client is over the bucket's
        per-IP limit. Applied to endpoints that hit the upstream API without
        any bearer token, so the deployment can't be used as an anonymous
        relay to hammer Vietnam Airlines."""
        if rate_limited(bucket, self._client_ip(), limit, window_seconds):
            self._send_obj(429, {"success": False,
                                 "message": "Too many requests. Wait a minute and try again."})
            return True
        return False

    def _require_admin(self):
        """Valid token AND admin account — the server-side gate for the
        developer tools (sync / cache reset). See the admin section above."""
        token = self._require_token()
        if not token:
            return None
        if not is_admin_token(token):
            self._send_error_msg(403, "Developer tools are restricted to the deployment owner.")
            return None
        return token

    def _read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_error_msg(413, "Request body too large")
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_error_msg(400, "Bad JSON body")
            return None

    # ---- member (frequent flyer) proxying ----

    def _handle_member_get(self, endpoint, url, query):
        token = self._require_token()
        if not token:
            return
        refresh = (query.get("refresh") or [""])[0] in ("1", "true")
        status, body = cached_upstream_get(
            _member_cache_key(token, endpoint), MEMBER_CACHE_TTL_SECONDS,
            url, token=token, extra_headers={"lang": "en"}, refresh=refresh)
        if endpoint == "upcoming" and status == 400:
            payload = {
                "success": True,
                "data": [],
                "warning": "Vietnam Airlines returned HTTP 400 for upcoming flights; treating it as no upcoming flights.",
            }
            self._send_obj(200, payload)
            return
        self._send_json(status if status else 502, body)

    # ---- booking (PNR) proxying ----

    def _handle_booking_get(self, kind, url_tmpl, pnr, query):
        # PNR + last-name pairs are enumeration-sensitive: throttle before
        # any validation work so guessing is slow even with valid shapes.
        if self._rate_limit_or_reject("booking", BOOKING_RATE_LIMIT, BOOKING_RATE_WINDOW_SECONDS):
            return
        last_name = (query.get("lastName") or [""])[0].strip().upper()
        pnr = pnr.strip().upper()
        if not PNR_RE.match(pnr):
            self._send_error_msg(400, "Invalid booking code")
            return
        if not last_name:
            self._send_error_msg(400, "Missing lastName")
            return
        if not LAST_NAME_RE.match(last_name):
            self._send_error_msg(400, "Invalid lastName")
            return
        lang = (query.get("lang") or ["en"])[0]
        if not LANG_RE.match(lang):
            self._send_error_msg(400, "Invalid lang")
            return
        refresh = (query.get("refresh") or [""])[0] in ("1", "true")
        url = url_tmpl.format(pnr=urllib.parse.quote(pnr), last=urllib.parse.quote(last_name))
        status, body = cached_upstream_get(
            _booking_cache_key(kind, pnr, last_name, lang), BOOKING_CACHE_TTL_SECONDS,
            url, extra_headers={"lang": lang}, refresh=refresh)
        self._send_json(status if status else 502, body)

    def do_GET(self):
        path, query = resolve_route_path(self.path, self.headers)

        # ---- reward search ----
        # ---- deployment provenance (public, no auth) ----
        # Lets the frontend show "verify this deployment on GitHub" instead of
        # asking visitors to just trust the privacy claims in the footer —
        # these values are auto-injected by Vercel per build, never secret.
        if path == "/api/version":
            self._send_obj(200, {
                "success": True,
                "commit": DEPLOY_COMMIT_SHA or None,
                "ref": DEPLOY_COMMIT_REF or None,
                "repoOwner": DEPLOY_REPO_OWNER or None,
                "repoSlug": DEPLOY_REPO_SLUG or None,
                "environment": "vercel" if IS_VERCEL else "local",
            })
            return

        if path == "/api/airlines":
            try:
                airlines = _load_airlines_with_vn()
                airlines = sorted(airlines, key=lambda a: a.get("airlineName", "").strip())
                self._send_obj(200, {"success": True, "data": airlines})
            except Exception:
                self._send_error_msg(500, "Could not read the airline list.")
            return

        if path == "/api/airports":
            iata = (query.get("iataCode") or [""])[0].strip().upper()
            if not AIRLINE_CODE_RE.match(iata):
                self._send_error_msg(400, "Invalid iataCode")
                return
            token = self._require_token()
            if not token:
                return
            url = f"{AIRPORTS_URL}?skyTeamMemberCode={urllib.parse.quote(iata)}"
            status, body = upstream_get(url, token)
            self._send_json(status if status else 502, body)
            return

        if path == "/api/routes-cache":
            # The frontend reads route/airport data from here, never from the
            # live airports-for-ticket API directly.
            self._send_obj(200, load_cache())
            return

        if path == "/api/sync-progress":
            self._send_obj(200, ROUTE_SYNC_PROGRESS)
            return

        # ---- admin (developer tools visibility) ----
        if path == "/api/admin/check":
            token = self._require_token()
            if not token:
                return
            self._send_obj(200, {"success": True, "admin": is_admin_token(token)})
            return

        # ---- member (frequent flyer) ----
        if path == "/api/member/summary":
            self._handle_member_get("summary", ACCOUNT_SUMMARY_URL, query)
            return
        if path == "/api/member/profile":
            self._handle_member_get("profile", PROFILE_URL, query)
            return
        if path == "/api/member/upcoming-flights":
            self._handle_member_get("upcoming", UPCOMING_FLIGHTS_URL, query)
            return

        # ---- miles activity (transaction history) ----
        # Detail first: /api/member/transactions/{id}
        m = re.match(r"^/api/member/transactions/(\d{1,15})$", path)
        if m:
            txn_id = m.group(1)
            if not TXN_ID_RE.match(txn_id):
                self._send_error_msg(400, "Invalid transaction id")
                return
            token = self._require_token()
            if not token:
                return
            refresh = (query.get("refresh") or [""])[0] in ("1", "true")
            url = HISTORY_DETAIL_URL_TMPL.format(txn_id=urllib.parse.quote(txn_id))
            status, body = cached_upstream_get(
                _member_cache_key(token, f"txn-detail:{txn_id}"), TXN_DETAIL_CACHE_TTL_SECONDS,
                url, token=token, extra_headers={"lang": "en"}, refresh=refresh)
            self._send_json(status if status else 502, body)
            return

        if path == "/api/member/transactions":
            group = (query.get("group") or ["E"])[0].strip().upper()
            if not TXN_GROUP_RE.match(group):
                self._send_error_msg(400, "Invalid group (use E or B)")
                return
            try:
                max_results = int((query.get("maxResults") or ["50"])[0])
            except ValueError:
                self._send_error_msg(400, "Invalid maxResults")
                return
            max_results = max(1, min(max_results, 100))
            token = self._require_token()
            if not token:
                return
            refresh = (query.get("refresh") or [""])[0] in ("1", "true")
            url = (f"{HISTORY_LIST_URL}?transactionGroupCode={group}"
                   f"&maxResults={max_results}")
            status, body = cached_upstream_get(
                _member_cache_key(token, f"txn:{group}:{max_results}"), MEMBER_CACHE_TTL_SECONDS,
                url, token=token, extra_headers={"lang": "en"}, refresh=refresh)
            self._send_json(status if status else 502, body)
            return

        # ---- booking (PNR) — /api/booking/{pnr}[/baggage|/services] ----
        m = re.match(r"^/api/booking/([^/]+)(?:/(baggage|services))?$", path)
        if m:
            pnr, sub = m.group(1), m.group(2)
            if sub == "baggage":
                self._handle_booking_get("baggage", BAGGAGE_URL_TMPL, pnr, query)
            elif sub == "services":
                self._handle_booking_get("services", SPECIAL_SERVICE_URL_TMPL, pnr, query)
            else:
                self._handle_booking_get("pnr", PNR_URL_TMPL, pnr, query)
            return

        # ---- mileage calculator (public, no token) ----
        if path == "/api/mileage/cache":
            self._send_obj(200, load_mileage_cache())
            return

        if path == "/api/mileage/sync-progress":
            self._send_obj(200, MILEAGE_SYNC_PROGRESS)
            return

        if path == "/api/mileage/carriers":
            items, err = get_mileage_carriers()
            if items is None:
                self._send_error_msg(502, err)
            else:
                self._send_obj(200, {"success": True, "data": items})
            return

        if path == "/api/mileage/booking-classes":
            iata = (query.get("airlineCode") or [""])[0].strip().upper()
            if not AIRLINE_CODE_RE.match(iata):
                self._send_error_msg(400, "Missing or invalid airlineCode")
                return
            items, err = get_mileage_booking_classes(iata)
            if items is None:
                self._send_error_msg(502, err)
            else:
                self._send_obj(200, {"success": True, "data": items})
            return

        if path == "/api/mileage/origins":
            # airlineCode is optional here: origins are a single shared list,
            # the code is only a fallback "probe" if the list isn't cached.
            iata = (query.get("airlineCode") or [""])[0].strip().upper()
            if iata and not AIRLINE_CODE_RE.match(iata):
                self._send_error_msg(400, "Invalid airlineCode")
                return
            items, err = get_mileage_origins(iata or None)
            if items is None:
                self._send_error_msg(502, err)
            else:
                self._send_obj(200, {"success": True, "data": items})
            return

        if path == "/api/mileage/destinations":
            iata = (query.get("airlineCode") or [""])[0].strip().upper()
            origin = (query.get("origin") or [""])[0].strip().upper()
            if not AIRLINE_CODE_RE.match(iata) or not AIRPORT_CODE_RE.match(origin):
                self._send_error_msg(400, "Missing or invalid airlineCode or origin")
                return
            items, err = get_mileage_destinations(iata, origin)
            if items is None:
                self._send_error_msg(502, err)
            else:
                self._send_obj(200, {"success": True, "data": items})
            return

        if path == "/api/mileage/reserved-accounts":
            items, err = get_mileage_reserved_accounts()
            if items is None:
                self._send_error_msg(502, err)
            else:
                self._send_obj(200, {"success": True, "data": items})
            return

        # ---- upgrade calculator (public) ----
        if path == "/api/upgrade/options":
            status, body, _parsed = get_upgrade_options()
            self._send_json(status if status else 502, body)
            return

        self._send_error_msg(404, "Not found")

    def do_POST(self):
        path, _query = resolve_route_path(self.path, self.headers)

        if path == "/api/login":
            if login_rate_limited(self._client_ip()):
                self._send_obj(429, {"success": False,
                                     "message": "Too many sign-in attempts. Wait a minute and try again."})
                return
            body = self._read_json_body()
            if body is None:
                return
            creds, err = sanitize_login_payload(body)
            if creds is None:
                self._send_obj(400, {"success": False, "message": err})
                return
            # Forward the whitelisted credential fields to the Vietnam
            # Airlines login endpoint, then dig the bearer token out of
            # whatever shape it returns so the UI can use it for searches.
            status, body = upstream_login(creds)
            try:
                parsed_body = json.loads(body)
            except Exception:
                parsed_body = None

            if status == 200:
                tok = find_token(parsed_body) if parsed_body is not None else None
                if tok:
                    # Only the token goes back — never the full upstream account
                    # payload (name, DOB, etc. can ride in this response).
                    self._send_obj(200, {"success": True, "token": tok})
                else:
                    msg = (_find_key(parsed_body, "message") or _find_key(parsed_body, "error")
                           or "Login succeeded but no token field was found in the response.")
                    self._send_obj(200, {"success": False, "message": msg})
                return

            # Upstream rejected the login — surface its message only.
            msg = (_find_key(parsed_body, "message") or _find_key(parsed_body, "error")
                   or f"Login failed (HTTP {status}).") if parsed_body is not None else f"Login failed (HTTP {status})."
            self._send_obj(status if status else 502, {"success": False, "message": msg})
            return

        if path == "/api/search":
            token = self._require_token()
            if not token:
                return
            body = self._read_json_body()
            if body is None:
                return
            payload, err = sanitize_search_payload(body)
            if payload is None:
                self._send_error_msg(400, err)
                return
            status, body = upstream_post(SEARCH_URL, token, payload)
            self._send_json(status if status else 502, body)
            return

        if path == "/api/sync-routes":
            # On-demand job: loop through every SkyTeam airline, fetch its
            # routes, and merge into the routes cache. The search UI itself
            # always reads from the cache. Admin-only (developer tool).
            token = self._require_admin()
            if not token:
                return
            if ROUTE_SYNC_PROGRESS["running"]:
                self._send_obj(409, {"success": False, "message": "A route sync is already running."})
                return
            try:
                summary = do_sync(token)
            except Exception:
                self._send_obj(500, {"success": False, "error": True, "message": "Sync crashed."})
                return
            self._send_obj(200, summary)
            return

        if path == "/api/reset-cache":
            if not self._require_admin():
                return
            try:
                _remove_runtime_file(ROUTES_CACHE_FILENAME)
                self._send_obj(200, {"success": True, "message": "Route cache cleared."})
            except OSError:
                self._send_obj(500, {"success": False, "error": True, "message": "Could not clear the route cache."})
            return

        # ---- mileage calculator (estimate is public; sync/reset are
        # developer tools, admin-only) ----

        if path == "/api/mileage/sync":
            if not self._require_admin():
                return
            if MILEAGE_SYNC_PROGRESS["running"]:
                self._send_obj(409, {"success": False, "message": "A mileage sync is already running."})
                return
            try:
                summary = do_mileage_sync()
            except Exception:
                self._send_obj(500, {"success": False, "error": True, "message": "Sync crashed."})
                return
            self._send_obj(200, summary)
            return

        if path == "/api/mileage/reset-cache":
            if not self._require_admin():
                return
            try:
                _remove_runtime_file(MILEAGE_CACHE_FILENAME)
                self._send_obj(200, {"success": True, "message": "Mileage cache cleared."})
            except OSError:
                self._send_obj(500, {"success": False, "error": True, "message": "Could not clear the mileage cache."})
            return

        if path == "/api/mileage/estimate":
            if self._rate_limit_or_reject("public", PUBLIC_RATE_LIMIT, PUBLIC_RATE_WINDOW_SECONDS):
                return
            body = self._read_json_body()
            if body is None:
                return
            customer_id, payload, err = sanitize_estimate_payload(body)
            if payload is None:
                self._send_error_msg(400, err)
                return
            url = MILES_ESTIMATOR_URL_TMPL.format(customerId=urllib.parse.quote(customer_id))
            status, body = upstream_post_public(url, payload)
            self._send_json(status if status else 502, body)
            return

        # ---- award-search redemption cost estimate (public, no token) ----
        # A lightweight "how many miles would this route cost" preview shown
        # before Award Search requires signing in — same origin/destination/
        # date fields the real search form already collects, plus whichever
        # airline is selected as operatingAirline.
        if path == "/api/rewards/estimate":
            if self._rate_limit_or_reject("public", PUBLIC_RATE_LIMIT, PUBLIC_RATE_WINDOW_SECONDS):
                return
            body = self._read_json_body()
            if body is None:
                return
            if not isinstance(body, dict):
                self._send_error_msg(400, "Body must be a JSON object")
                return
            origin = str(body.get("origin") or "").strip().upper()
            destination = str(body.get("destination") or "").strip().upper()
            operating_airline = str(body.get("operatingAirline") or "").strip().upper()
            departure_date = str(body.get("departureDate") or "").strip()
            if not AIRPORT_CODE_RE.match(origin) or not AIRPORT_CODE_RE.match(destination):
                self._send_error_msg(400, "Missing or invalid origin/destination")
                return
            if not AIRLINE_CODE_RE.match(operating_airline):
                self._send_error_msg(400, "Missing or invalid operatingAirline")
                return
            if not ISO_DATE_RE.match(departure_date):
                self._send_error_msg(400, "Missing or invalid departureDate")
                return
            customer_id = _pick_reward_estimate_customer_id()
            if not customer_id or not CUSTOMER_ID_RE.match(str(customer_id)):
                self._send_error_msg(502, "No reserved test account available for the estimate call.")
                return
            estimate_payload = {
                "origin": origin, "destination": destination,
                "operatingAirline": operating_airline, "departureDate": departure_date,
            }
            url = REWARD_ESTIMATE_URL_TMPL.format(customerId=urllib.parse.quote(str(customer_id)))
            status, body = upstream_post_public(url, estimate_payload)
            self._send_json(status if status else 502, body)
            return

        # ---- upgrade cost estimate (public, VN flights only) ----
        # The client only sends route/date + which upgrade group it wants;
        # the nested upgradeOptions array forwarded upstream is rebuilt from
        # the server-cached catalogue, never taken from the request body.
        if path == "/api/upgrade/estimate":
            if self._rate_limit_or_reject("public", PUBLIC_RATE_LIMIT, PUBLIC_RATE_WINDOW_SECONDS):
                return
            body = self._read_json_body()
            if body is None:
                return
            if not isinstance(body, dict):
                self._send_error_msg(400, "Body must be a JSON object")
                return
            origin = str(body.get("origin") or "").strip().upper()
            destination = str(body.get("destination") or "").strip().upper()
            departure_date = str(body.get("departureDate") or "").strip()
            option_code = str(body.get("optionUpgradeCode") or "").strip().upper()
            if not AIRPORT_CODE_RE.match(origin) or not AIRPORT_CODE_RE.match(destination):
                self._send_error_msg(400, "Missing or invalid origin/destination")
                return
            if not ISO_DATE_RE.match(departure_date):
                self._send_error_msg(400, "Missing or invalid departureDate")
                return
            if not UPGRADE_OPTION_CODE_RE.match(option_code):
                self._send_error_msg(400, "Missing or invalid optionUpgradeCode")
                return
            status, _body, parsed = get_upgrade_options()
            groups = (parsed or {}).get("data") if isinstance(parsed, dict) else None
            group = next((g for g in (groups or [])
                          if isinstance(g, dict) and g.get("optionUpgradeCode") == option_code), None)
            if group is None or not isinstance(group.get("options"), list) or not group["options"]:
                self._send_error_msg(502 if status != 200 else 400,
                                     "Unknown upgrade option (catalogue unavailable or code not found).")
                return
            payload = {
                "origin": origin, "destination": destination,
                "operatingAirline": "VN", "departureDate": departure_date,
                "upgradeOptions": group["options"],
            }
            status, body = upstream_post(UPGRADE_ESTIMATE_URL, None, payload,
                                         extra_headers={"lang": "en"})
            self._send_json(status if status else 502, body)
            return

        # ---- excess-baggage award pricing (public, VN flights only) ----
        if path == "/api/baggage/estimate":
            if self._rate_limit_or_reject("public", PUBLIC_RATE_LIMIT, PUBLIC_RATE_WINDOW_SECONDS):
                return
            body = self._read_json_body()
            if body is None:
                return
            if not isinstance(body, dict):
                self._send_error_msg(400, "Body must be a JSON object")
                return
            origin = str(body.get("origin") or "").strip().upper()
            destination = str(body.get("destination") or "").strip().upper()
            departure_date = str(body.get("departureDate") or "").strip()
            if not AIRPORT_CODE_RE.match(origin) or not AIRPORT_CODE_RE.match(destination):
                self._send_error_msg(400, "Missing or invalid origin/destination")
                return
            if not ISO_DATE_RE.match(departure_date):
                self._send_error_msg(400, "Missing or invalid departureDate")
                return
            customer_id = _pick_reward_estimate_customer_id()
            if not customer_id or not CUSTOMER_ID_RE.match(str(customer_id)):
                self._send_error_msg(502, "No reserved test account available for the pricing call.")
                return
            payload = {
                "ssrType": "EXCESS_BAGGAGE",
                "redemptionItems": [{
                    "marketingAirline": "VN", "bookingClass": None,
                    "origin": origin, "destination": destination,
                    "departureDate": departure_date,
                }],
            }
            url = BAGGAGE_AWARD_URL_TMPL.format(customerId=urllib.parse.quote(str(customer_id)))
            status, body = upstream_post(url, None, payload, extra_headers={"lang": "en"})
            self._send_json(status if status else 502, body)
            return

        self._send_error_msg(404, "Not found")


# Vercel's Python runtime looks for a BaseHTTPRequestHandler subclass named
# `handler` in the entrypoint file.
class handler(ApiHandler):
    pass
