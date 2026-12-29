#!/usr/bin/env python3
"""Local server for the hosted HENPRI Web native prototype.

- `/` serves the static page from web/site (never cached while developing).
- `/assets/` serves the manifest and game volumes from web/assets with HTTP
  Range support, so Emscripten's lazy files can fetch 1 MiB chunks on demand.
- It binds to 127.0.0.1 by default.  Nothing is uploaded anywhere.
"""
from __future__ import annotations

import argparse
import functools
import http.server
import os
import re
import sys
import threading
import urllib.parse
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
SITE = os.path.join(ROOT, "site")
ASSETS = os.path.join(ROOT, "assets")
ASSET_PREFIX = "/assets/"
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    assets_dir = ASSETS
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".json": "application/json; charset=utf-8",
    }

    def do_GET(self):
        if self._request_is_asset():
            self._asset_response = True
            self._serve_asset(head_only=False)
            return
        self._asset_response = False
        super().do_GET()

    def do_HEAD(self):
        if self._request_is_asset():
            self._asset_response = True
            self._serve_asset(head_only=True)
            return
        self._asset_response = False
        super().do_HEAD()

    def _request_is_asset(self):
        return urllib.parse.urlsplit(self.path).path.startswith(ASSET_PREFIX)

    def _asset_file(self):
        raw = urllib.parse.urlsplit(self.path).path[len(ASSET_PREFIX):]
        rel = urllib.parse.unquote(raw).replace("\\", "/")
        if not rel or rel.endswith("/"):
            return None
        base = os.path.abspath(self.assets_dir)
        full = os.path.abspath(os.path.join(base, rel.replace("/", os.sep)))
        if full != base and not full.startswith(base + os.sep):
            return None
        if not os.path.isfile(full):
            return None
        return full

    def _send_asset_common_headers(self, content_type):
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "public, max-age=3600")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")

    def _send_range_not_satisfiable(self, size):
        self.send_response(416)
        self.send_header("Content-Range", f"bytes */{size}")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _serve_asset(self, head_only):
        full = self._asset_file()
        if not full:
            self.send_error(404, "Asset not found")
            return
        size = os.path.getsize(full)
        content_type = (
            "application/json; charset=utf-8"
            if full.lower().endswith(".json")
            else "application/octet-stream"
        )

        range_header = self.headers.get("Range")
        start, end = 0, size - 1
        partial = False
        if range_header:
            match = RANGE_RE.match(range_header.strip())
            if not match:
                self._send_range_not_satisfiable(size)
                return
            left, right = match.groups()
            if left:
                start = int(left)
                end = int(right) if right else size - 1
            elif right:
                # Suffix range: bytes=-N means the final N bytes.
                start = max(0, size - int(right))
                end = size - 1
            else:
                self._send_range_not_satisfiable(size)
                return
            if start >= size or end < start:
                self._send_range_not_satisfiable(size)
                return
            end = min(end, size - 1)
            partial = True

        length = max(0, end - start + 1)
        self.send_response(206 if partial else 200)
        self._send_asset_common_headers(content_type)
        self.send_header("Content-Length", str(length))
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if head_only:
            return

        try:
            with open(full, "rb") as handle:
                handle.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = handle.read(min(256 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            # A lazy chunk request may be cancelled when the page navigates away.
            pass

    def end_headers(self):
        if not getattr(self, "_asset_response", False):
            # Development server: never cache wasm/JS between rebuilds.
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        super().end_headers()

    def log_message(self, fmt, *args):
        # Range traffic can be very chatty (one request per 1 MiB chunk).
        if getattr(self, "_asset_response", False):
            return
        sys.stderr.write("[henpri-web] " + (fmt % args) + "\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--assets", default=ASSETS, help="directory exposed at /assets/")
    parser.add_argument("--open", action="store_true", help="open the default browser after startup")
    args = parser.parse_args()
    if not os.path.isfile(os.path.join(SITE, "index.html")):
        print("web/site has not been assembled yet. Run web/build.ps1 first.", file=sys.stderr)
        return 1

    assets = os.path.abspath(args.assets)
    manifest = os.path.join(assets, "manifest.json")
    if os.path.isfile(manifest):
        print(f"Online assets: {assets} (manifest + HTTP Range enabled)")
    else:
        print("WARNING: web/assets/manifest.json is missing. Default hosted mode will fail.", file=sys.stderr)
        print("         Run: python -X utf8 tools/prepare_hosted_assets.py", file=sys.stderr)

    Handler.assets_dir = assets
    handler = functools.partial(Handler, directory=SITE)
    httpd = http.server.ThreadingHTTPServer((args.bind, args.port), handler)
    print(f"HENPRI Web native prototype: http://{args.bind}:{args.port}/")
    print("Local debug mode with directory picker: add ?local=1 to the URL.")
    print("Press Ctrl+C to stop. Nothing is uploaded by this server.")
    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://{args.bind}:{args.port}/")).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
