#!/usr/bin/env python3
"""
Lotusmiles Hub — local development server.

Run with:  python server.py
Then open: http://localhost:8765

This file is NOT deployed. In production, Vercel serves public/ from its CDN
and routes /api/* to the serverless function in api/index.py (see
vercel.json). Locally, this wrapper reuses the exact same ApiHandler from
api/index.py and adds static-file serving on top, so the two environments
behave identically.

Binds to 127.0.0.1 only — the local server is never reachable from the
network. Python 3 stdlib only; `pip install certifi` if your local install
can't verify the Vietnam Airlines certificate chain (TLS verification is
always on and never downgraded).
"""

import importlib.util
import os
import sys
import urllib.parse
from http.server import ThreadingHTTPServer

PORT = 8765
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(SCRIPT_DIR, "public")


def _load_api_module():
    """api/ is not a package (Vercel treats each file as a function), so the
    shared handler is loaded straight from its file path."""
    path = os.path.join(SCRIPT_DIR, "api", "index.py")
    spec = importlib.util.spec_from_file_location("lotusmiles_api", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


api = _load_api_module()

STATIC_CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
}

# Mirror the production headers from vercel.json so local dev catches CSP
# breakage before a deploy. HSTS is intentionally omitted locally (no TLS on
# localhost).
STATIC_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": api.STATIC_CSP,
}


class DevHandler(api.ApiHandler):
    """ApiHandler plus static files from public/ for non-/api paths."""

    def _send_static(self, rel_path):
        # Resolve inside PUBLIC_DIR only — no path traversal, no symlink
        # escape (realpath before the containment check).
        full = os.path.realpath(os.path.join(PUBLIC_DIR, rel_path.lstrip("/")))
        root = os.path.realpath(PUBLIC_DIR)
        if os.path.commonpath([full, root]) != root:
            self._send_error_msg(404, "Not found")
            return
        try:
            with open(full, "rb") as f:
                body = f.read()
        except (FileNotFoundError, IsADirectoryError, PermissionError, OSError):
            self._send_error_msg(404, "Not found")
            return
        ext = os.path.splitext(full)[1].lower()
        self.send_response(200)
        self.send_header("Content-Type", STATIC_CONTENT_TYPES.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        for key, value in STATIC_SECURITY_HEADERS.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/index.html"):
            self._send_static("index.html")
            return
        if path.startswith("/css/") or path.startswith("/js/") or path.startswith("/cards/") or path in ("/favicon.ico", "/favicon.svg"):
            self._send_static(path)
            return
        super().do_GET()


def main():
    port = PORT
    if len(sys.argv) > 1:
        try:
            port = int(sys.argv[1])
        except ValueError:
            pass
    server = ThreadingHTTPServer(("127.0.0.1", port), DevHandler)
    print(f"Lotusmiles Hub (local dev) running at http://localhost:{port}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
