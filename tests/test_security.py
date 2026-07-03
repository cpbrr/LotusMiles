import json
import ssl
import unittest

import server


class SecurityTests(unittest.TestCase):
    def test_session_cookie_round_trip_and_tamper_rejection(self):
        value = server.create_session_value("bearer-token-123")
        self.assertEqual(server.parse_session_value(value), "bearer-token-123")

        payload, signature = value.split(".", 1)
        tampered_payload = payload[:-1] + ("A" if payload[-1] != "A" else "B")
        self.assertIsNone(server.parse_session_value(f"{tampered_payload}.{signature}"))

    def test_sensitive_payload_redaction(self):
        payload = {
            "accessToken": "secret",
            "nested": {"password": "secret", "safe": "value"},
            "list": [{"jwt": "secret"}],
        }
        redacted = server._redact_sensitive(payload)
        self.assertEqual(redacted["accessToken"], "[redacted]")
        self.assertEqual(redacted["nested"]["password"], "[redacted]")
        self.assertEqual(redacted["nested"]["safe"], "value")
        self.assertEqual(redacted["list"][0]["jwt"], "[redacted]")

    def test_login_payload_validation_drops_unexpected_fields(self):
        cleaned, err = server._validate_login_payload({
            "username": "person@example.com",
            "password": "pw",
            "phoneCode": "84",
            "type": "email",
            "admin": True,
        })
        self.assertIsNone(err)
        self.assertEqual(set(cleaned.keys()), {"username", "password", "phoneCode", "type"})

    def test_search_payload_validation_rejects_bad_airport(self):
        payload = {
            "airlineCode": "VN",
            "segments": [{"origin": "HAN/../../", "destination": "SGN", "departureDate": "2026-07-10"}],
        }
        cleaned, err = server._validate_search_payload(payload)
        self.assertIsNone(cleaned)
        self.assertEqual(err, "Invalid origin")

    def test_tls_verification_is_enabled(self):
        self.assertEqual(server.SSL_CONTEXT.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(server.SSL_CONTEXT.check_hostname)

    def test_vercel_handler_export(self):
        self.assertTrue(issubclass(server.handler, server.Handler))


if __name__ == "__main__":
    unittest.main()
