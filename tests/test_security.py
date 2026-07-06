"""Security regression tests for the API core (api/index.py).

Run:  python -m unittest discover tests
"""

import importlib.util
import os
import ssl
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load_api():
    spec = importlib.util.spec_from_file_location(
        "lotusmiles_api_under_test", os.path.join(ROOT, "api", "index.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


api = _load_api()


class TestTLS(unittest.TestCase):
    def test_certificate_verification_is_on(self):
        # The old local-tool version disabled verification; that must never
        # come back — credentials ride on these connections.
        self.assertEqual(api.SSL_CONTEXT.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(api.SSL_CONTEXT.check_hostname)

    def test_globalsign_intermediate_is_loaded(self):
        # The VNA server sends an incomplete chain; verification only works
        # because data/ca_intermediates.pem supplies the missing intermediate.
        subjects = [dict(x[0] for x in c.get("subject", ()))
                    for c in api.SSL_CONTEXT.get_ca_certs()]
        self.assertTrue(any(s.get("commonName") == "GlobalSign RSA OV SSL CA 2018"
                            for s in subjects),
                        "GlobalSign RSA OV SSL CA 2018 intermediate not loaded")


class TestTokenValidation(unittest.TestCase):
    def test_accepts_jwt_shaped_tokens(self):
        self.assertTrue(api.valid_token("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_123"))

    def test_rejects_empty_and_short(self):
        self.assertFalse(api.valid_token(""))
        self.assertFalse(api.valid_token("short"))

    def test_rejects_header_injection_characters(self):
        self.assertFalse(api.valid_token("abcdefghijklmnopqrst\r\nX-Evil: 1"))
        self.assertFalse(api.valid_token("abcdefghij klmnopqrst"))

    def test_rejects_oversized_tokens(self):
        self.assertFalse(api.valid_token("a" * 5000))


class TestLoginSanitizer(unittest.TestCase):
    def _valid(self):
        return {"username": "user@example.com", "password": "hunter22", "phoneCode": "", "type": "email"}

    def test_valid_login_passes(self):
        creds, err = api.sanitize_login_payload(self._valid())
        self.assertIsNone(err)
        self.assertEqual(set(creds), {"username", "password", "phoneCode", "type"})

    def test_extra_fields_are_stripped(self):
        body = self._valid()
        body["isAdmin"] = True
        body["redirectUrl"] = "https://evil.example"
        creds, err = api.sanitize_login_payload(body)
        self.assertIsNone(err)
        self.assertNotIn("isAdmin", creds)
        self.assertNotIn("redirectUrl", creds)

    def test_rejects_bad_type_and_phone_code(self):
        body = self._valid()
        body["type"] = "sso"
        self.assertIsNone(api.sanitize_login_payload(body)[0])
        body = self._valid()
        body["phoneCode"] = "84; DROP"
        self.assertIsNone(api.sanitize_login_payload(body)[0])

    def test_rejects_oversized_fields(self):
        body = self._valid()
        body["password"] = "x" * 10000
        self.assertIsNone(api.sanitize_login_payload(body)[0])

    def test_rejects_non_object_bodies(self):
        self.assertIsNone(api.sanitize_login_payload(["not", "a", "dict"])[0])
        self.assertIsNone(api.sanitize_login_payload("string")[0])


class TestEstimateSanitizer(unittest.TestCase):
    def _valid(self):
        return {
            "customerId": "12345", "firstName": "MILE CAL G", "lastName": "TEST",
            "marketingAirline": "VN", "bookingClassGroup": "Q/N/R/T/E",
            "origin": "SGN", "destination": "HAN", "departureDate": "2026-08-01",
        }

    def test_valid_payload_passes(self):
        cid, payload, err = api.sanitize_estimate_payload(self._valid())
        self.assertIsNone(err)
        self.assertEqual(cid, "12345")
        self.assertEqual(payload["origin"], "SGN")

    def test_customer_id_path_injection_rejected(self):
        body = self._valid()
        body["customerId"] = "123/../../admin"
        self.assertIsNone(api.sanitize_estimate_payload(body)[1])

    def test_airport_code_injection_rejected(self):
        body = self._valid()
        body["origin"] = "SGN?x=1"
        self.assertIsNone(api.sanitize_estimate_payload(body)[1])

    def test_unknown_fields_are_dropped(self):
        body = self._valid()
        body["debug"] = True
        cid, payload, err = api.sanitize_estimate_payload(body)
        self.assertIsNone(err)
        self.assertNotIn("debug", payload)

    def test_optional_vn_fare_fields_forwarded(self):
        body = self._valid()
        body["bookingClassGroupCode"] = "ECONOMY_QNRTE"
        cid, payload, err = api.sanitize_estimate_payload(body)
        self.assertIsNone(err)
        self.assertEqual(payload["bookingClassGroupCode"], "ECONOMY_QNRTE")


class TestUrlParameterPatterns(unittest.TestCase):
    def test_pnr_pattern(self):
        self.assertTrue(api.PNR_RE.match("ABC123"))
        self.assertFalse(api.PNR_RE.match("ABC 123"))
        self.assertFalse(api.PNR_RE.match("../etc"))
        self.assertFalse(api.PNR_RE.match("ABCD12345"))

    def test_last_name_pattern(self):
        self.assertTrue(api.LAST_NAME_RE.match("NGUYEN"))
        self.assertTrue(api.LAST_NAME_RE.match("O'BRIEN-SMITH"))
        self.assertFalse(api.LAST_NAME_RE.match("A&B=C"))
        self.assertFalse(api.LAST_NAME_RE.match("X" * 100))

    def test_airline_and_airport_patterns(self):
        self.assertTrue(api.AIRLINE_CODE_RE.match("VN"))
        self.assertTrue(api.AIRPORT_CODE_RE.match("SGN"))
        self.assertFalse(api.AIRLINE_CODE_RE.match("VN/../x"))
        self.assertFalse(api.AIRPORT_CODE_RE.match("SGN%2F"))


class TestCacheKeys(unittest.TestCase):
    def test_member_cache_key_never_contains_raw_token(self):
        token = "eyJhbGciOiJIUzI1NiJ9.super-secret-token-value.signature"
        key = api._member_cache_key(token, "summary")
        self.assertNotIn(token, key)
        self.assertNotIn("super-secret", key)

    def test_different_tokens_get_different_keys(self):
        # JWTs share a common prefix; a prefix-based key would collide and
        # leak one member's cached data to another.
        common = "eyJhbGciOiJIUzI1NiJ9."
        k1 = api._member_cache_key(common + "userA", "summary")
        k2 = api._member_cache_key(common + "userB", "summary")
        self.assertNotEqual(k1, k2)

    def test_booking_cache_key_never_contains_name(self):
        key = api._booking_cache_key("pnr", "ABC123", "NGUYEN", "en")
        self.assertNotIn("NGUYEN", key)


class TestLoginRateLimit(unittest.TestCase):
    """Per-instance fallback limiter (Redis forced unavailable)."""

    def setUp(self):
        # Force the in-memory path regardless of the developer's environment.
        self._orig = api._redis_incr_with_expiry
        api._redis_incr_with_expiry = lambda key, window: None
        api._LOGIN_ATTEMPTS.clear()

    def tearDown(self):
        api._redis_incr_with_expiry = self._orig
        api._LOGIN_ATTEMPTS.clear()

    def test_blocks_after_limit_within_window(self):
        ip = "test-ip-1"
        now = 1000.0
        for _ in range(api.LOGIN_RATE_LIMIT):
            self.assertFalse(api.login_rate_limited(ip, now=now))
        self.assertTrue(api.login_rate_limited(ip, now=now))

    def test_window_expires(self):
        ip = "test-ip-2"
        for _ in range(api.LOGIN_RATE_LIMIT):
            api.login_rate_limited(ip, now=2000.0)
        self.assertFalse(api.login_rate_limited(ip, now=2000.0 + api.LOGIN_RATE_WINDOW_SECONDS + 1))

    def test_ips_are_independent(self):
        for _ in range(api.LOGIN_RATE_LIMIT + 1):
            api.login_rate_limited("test-ip-3", now=3000.0)
        self.assertFalse(api.login_rate_limited("test-ip-4", now=3000.0))


class TestRedisRateLimit(unittest.TestCase):
    """Global Upstash-backed path and its fail-safe fallback."""

    def test_unconfigured_returns_none(self):
        # With no REST credentials, the helper must report "unavailable" so the
        # caller falls back rather than erroring.
        orig_url, orig_token = api.REDIS_REST_URL, api.REDIS_REST_TOKEN
        api.REDIS_REST_URL, api.REDIS_REST_TOKEN = "", ""
        try:
            self.assertFalse(api.redis_available())
            self.assertIsNone(api._redis_incr_with_expiry("k", 60))
        finally:
            api.REDIS_REST_URL, api.REDIS_REST_TOKEN = orig_url, orig_token

    def test_global_count_over_limit_blocks(self):
        orig = api._redis_incr_with_expiry
        counts = iter([1, 2, 3, 4, 5, 6])
        api._redis_incr_with_expiry = lambda key, window: next(counts)
        try:
            for _ in range(api.LOGIN_RATE_LIMIT):
                self.assertFalse(api.login_rate_limited("ip"))
            # The 6th call returns count=6 > limit 5 → blocked.
            self.assertTrue(api.login_rate_limited("ip"))
        finally:
            api._redis_incr_with_expiry = orig

    def test_redis_failure_falls_back_to_local(self):
        orig = api._redis_incr_with_expiry
        api._redis_incr_with_expiry = lambda key, window: None  # simulate outage
        api._LOGIN_ATTEMPTS.clear()
        try:
            for _ in range(api.LOGIN_RATE_LIMIT):
                self.assertFalse(api.login_rate_limited("ip-fb", now=9000.0))
            self.assertTrue(api.login_rate_limited("ip-fb", now=9000.0))
        finally:
            api._redis_incr_with_expiry = orig
            api._LOGIN_ATTEMPTS.clear()


class TestRouteResolution(unittest.TestCase):
    """The Vercel rewrite may hand the function the original path or the
    rewrite destination — both must resolve to the same route."""

    def test_original_path_passes_through(self):
        path, query = api.resolve_route_path("/api/airlines", {})
        self.assertEqual(path, "/api/airlines")

    def test_orig_query_param_recovers_route(self):
        path, query = api.resolve_route_path("/api/index?__orig=mileage/carriers", {})
        self.assertEqual(path, "/api/mileage/carriers")
        self.assertNotIn("__orig", query)

    def test_orig_preserves_other_query_params(self):
        path, query = api.resolve_route_path(
            "/api/index?__orig=mileage/booking-classes&airlineCode=VN", {})
        self.assertEqual(path, "/api/mileage/booking-classes")
        self.assertEqual(query.get("airlineCode"), ["VN"])

    def test_uninterpolated_placeholder_is_ignored(self):
        path, query = api.resolve_route_path("/api/index?__orig=:path*", {})
        self.assertEqual(path, "/api/index")

    def test_route_matches_header_fallback(self):
        path, query = api.resolve_route_path(
            "/api/index", {"x-now-route-matches": "path=member%2Fsummary"})
        self.assertEqual(path, "/api/member/summary")

    def test_orig_cannot_escape_api_prefix(self):
        path, query = api.resolve_route_path("/api/index?__orig=/../../etc", {})
        self.assertTrue(path.startswith("/api/"))


class TestAdminGating(unittest.TestCase):
    """Developer tools are owner-only: the server compares the signed-in
    account's membership number against ADMIN_MEMBER_ID."""

    SUMMARY = {"data": {"identifierNo": "1234 5678 90", "tier": "GOLD"}}

    def setUp(self):
        self._orig_admin = api.ADMIN_MEMBER_ID
        self._orig_vercel = api.IS_VERCEL
        self._orig_fetch = api.cached_upstream_get

    def tearDown(self):
        api.ADMIN_MEMBER_ID = self._orig_admin
        api.IS_VERCEL = self._orig_vercel
        api.cached_upstream_get = self._orig_fetch

    def _stub_summary(self, obj, status=200):
        import json as _json
        api.cached_upstream_get = lambda *a, **k: (status, _json.dumps(obj))

    def test_member_id_extraction_normalizes_digits(self):
        self.assertEqual(api._member_id_from_summary(self.SUMMARY), "1234567890")

    def test_matching_member_is_admin(self):
        api.ADMIN_MEMBER_ID = "1234567890"
        self._stub_summary(self.SUMMARY)
        self.assertTrue(api.is_admin_token("x" * 32))

    def test_other_member_is_not_admin(self):
        api.ADMIN_MEMBER_ID = "1234567890"
        self._stub_summary({"data": {"identifierNo": "9999 0000 11"}})
        self.assertFalse(api.is_admin_token("x" * 32))

    def test_upstream_failure_is_not_admin(self):
        api.ADMIN_MEMBER_ID = "1234567890"
        self._stub_summary({}, status=401)
        self.assertFalse(api.is_admin_token("x" * 32))

    def test_unset_fails_closed_on_vercel(self):
        api.ADMIN_MEMBER_ID = ""
        api.IS_VERCEL = True
        self.assertFalse(api.is_admin_token("x" * 32))

    def test_unset_stays_open_locally(self):
        api.ADMIN_MEMBER_ID = ""
        api.IS_VERCEL = False
        self.assertTrue(api.is_admin_token("x" * 32))

    def test_summary_without_member_id_is_not_admin(self):
        api.ADMIN_MEMBER_ID = "1234567890"
        self._stub_summary({"data": {"tier": "GOLD"}})
        self.assertFalse(api.is_admin_token("x" * 32))


class TestSecurityHeaders(unittest.TestCase):
    def test_api_responses_are_never_cacheable(self):
        self.assertEqual(api.API_SECURITY_HEADERS.get("Cache-Control"), "no-store")

    def test_core_hardening_headers_present(self):
        for header in ("X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy",
                       "Cross-Origin-Resource-Policy"):
            self.assertIn(header, api.API_SECURITY_HEADERS)


class TestStaticCSP(unittest.TestCase):
    def test_script_src_has_no_unsafe_inline(self):
        # script-src 'self' (no 'unsafe-inline') is the main XSS backstop on
        # a page that handles credentials — see the CSP comment in index.py.
        m = [d for d in api.STATIC_CSP.split(";") if d.strip().startswith("script-src")]
        self.assertEqual(len(m), 1)
        self.assertNotIn("unsafe-inline", m[0])
        self.assertIn("'self'", m[0])

    def test_frame_ancestors_none(self):
        self.assertIn("frame-ancestors 'none'", api.STATIC_CSP)


class TestAirlineList(unittest.TestCase):
    def test_vn_synthetic_entry_added_exactly_once(self):
        airlines = api._load_airlines_with_vn()
        vn = [a for a in airlines if str(a.get("iataCode", "")).upper() == "VN"]
        self.assertEqual(len(vn), 1)


class TestUpstreamErrorMessages(unittest.TestCase):
    def test_send_failure_never_echoes_url(self):
        # Connection errors must not leak the request URL (it can carry PNRs
        # and last names) — only a generic message plus the error class.
        import urllib.request
        req = urllib.request.Request(
            "https://integration-middleware-website.vietnamairlines.com.invalid/api/v1/x?lastName=NGUYEN")
        status, body = api._send(req)
        self.assertEqual(status, 502)
        self.assertNotIn("NGUYEN", body)
        self.assertNotIn("lastName", body)


class TestSearchSanitizer(unittest.TestCase):
    """The award-search body must be rebuilt from a whitelist — the only
    endpoint that previously forwarded client JSON verbatim upstream."""

    def _valid(self):
        return {
            "numOfAdult": 1, "numOfChild": 0, "numOfInfant": 0,
            "promotionCode": None, "searchType": "ONE_WAY",
            "segments": [{"segmentIndex": 1, "origin": "HAN", "destination": "SGN",
                          "departureDate": "2026-07-18", "returnDate": None,
                          "lastPosition": 0, "maxRecordOnPage": 10}],
            "isSkyteam": False, "skyteamData": None, "airlineCode": "VN",
        }

    def test_valid_vn_payload_passes(self):
        payload, err = api.sanitize_search_payload(self._valid())
        self.assertIsNone(err)
        self.assertEqual(payload["airlineCode"], "VN")
        self.assertEqual(payload["segments"][0]["origin"], "HAN")
        self.assertIsNone(payload["skyteamData"])

    def test_valid_partner_payload_passes(self):
        body = self._valid()
        body["airlineCode"] = "CI"
        body["isSkyteam"] = True
        body["skyteamData"] = {"id": "abc-123", "airlineName": "China Airlines",
                               "iataCode": "CI", "icaoCode": "CAL"}
        payload, err = api.sanitize_search_payload(body)
        self.assertIsNone(err)
        self.assertEqual(payload["skyteamData"]["iataCode"], "CI")

    def test_unknown_fields_are_dropped(self):
        body = self._valid()
        body["injected"] = {"evil": True}
        body["skyteamData"] = {"iataCode": "CI", "extra": "smuggled"}
        payload, err = api.sanitize_search_payload(body)
        self.assertIsNone(err)
        self.assertNotIn("injected", payload)
        self.assertNotIn("extra", payload["skyteamData"])

    def test_airport_injection_rejected(self):
        body = self._valid()
        body["segments"][0]["origin"] = "HAN/../x"
        payload, err = api.sanitize_search_payload(body)
        self.assertIsNone(payload)

    def test_bad_dates_and_types_rejected(self):
        for mutate in (
            lambda b: b["segments"][0].update(departureDate="18/07/2026"),
            lambda b: b.update(searchType="'; DROP"),
            lambda b: b.update(numOfAdult="1"),      # string, not int
            lambda b: b.update(numOfAdult=True),     # bool is not a count
            lambda b: b.update(segments=[]),
            lambda b: b.update(segments="x"),
            lambda b: b.update(airlineCode="VNXX"),
            lambda b: b.update(promotionCode="a" * 50),
            lambda b: b.update(skyteamData="not-a-dict"),
        ):
            body = self._valid()
            mutate(body)
            payload, _err = api.sanitize_search_payload(body)
            self.assertIsNone(payload, f"should reject: {body}")

    def test_oversized_segment_list_rejected(self):
        body = self._valid()
        body["segments"] = body["segments"] * 5
        payload, _err = api.sanitize_search_payload(body)
        self.assertIsNone(payload)


class TestGeneralRateLimit(unittest.TestCase):
    """Generalized per-IP buckets: public estimates and booking lookups are
    throttled independently of login (Redis forced unavailable)."""

    def setUp(self):
        self._orig = api._redis_incr_with_expiry
        api._redis_incr_with_expiry = lambda key, window: None
        api._LOGIN_ATTEMPTS.clear()

    def tearDown(self):
        api._redis_incr_with_expiry = self._orig
        api._LOGIN_ATTEMPTS.clear()

    def test_public_bucket_blocks_after_limit(self):
        ip = "pub-ip-1"
        for _ in range(api.PUBLIC_RATE_LIMIT):
            self.assertFalse(api.rate_limited("public", ip, api.PUBLIC_RATE_LIMIT,
                                              api.PUBLIC_RATE_WINDOW_SECONDS, now=100.0))
        self.assertTrue(api.rate_limited("public", ip, api.PUBLIC_RATE_LIMIT,
                                         api.PUBLIC_RATE_WINDOW_SECONDS, now=100.0))

    def test_booking_bucket_blocks_after_limit(self):
        ip = "book-ip-1"
        for _ in range(api.BOOKING_RATE_LIMIT):
            self.assertFalse(api.rate_limited("booking", ip, api.BOOKING_RATE_LIMIT,
                                              api.BOOKING_RATE_WINDOW_SECONDS, now=200.0))
        self.assertTrue(api.rate_limited("booking", ip, api.BOOKING_RATE_LIMIT,
                                         api.BOOKING_RATE_WINDOW_SECONDS, now=200.0))

    def test_buckets_are_independent(self):
        # Exhausting the login bucket must not affect the public bucket for
        # the same IP, and vice versa.
        ip = "shared-ip"
        for _ in range(api.LOGIN_RATE_LIMIT + 1):
            api.login_rate_limited(ip, now=300.0)
        self.assertFalse(api.rate_limited("public", ip, api.PUBLIC_RATE_LIMIT,
                                          api.PUBLIC_RATE_WINDOW_SECONDS, now=300.0))

    def test_window_expiry(self):
        ip = "pub-ip-2"
        for _ in range(api.PUBLIC_RATE_LIMIT):
            api.rate_limited("public", ip, api.PUBLIC_RATE_LIMIT,
                             api.PUBLIC_RATE_WINDOW_SECONDS, now=400.0)
        self.assertFalse(api.rate_limited(
            "public", ip, api.PUBLIC_RATE_LIMIT, api.PUBLIC_RATE_WINDOW_SECONDS,
            now=400.0 + api.PUBLIC_RATE_WINDOW_SECONDS + 1))


if __name__ == "__main__":
    unittest.main()
