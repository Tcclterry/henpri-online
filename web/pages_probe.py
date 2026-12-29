#!/usr/bin/env python3
"""Probe the public Pages flow after the language screen appears."""
from __future__ import annotations

import os
import sys
import time
from collections import Counter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))
from playwright.sync_api import sync_playwright  # noqa: E402

URL = os.environ.get("HENPRI_TEST_URL", "https://henpri-online.pages.dev/")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        counters = {"assets": 0, "wasm": 0}
        statuses = Counter()
        errors: list[str] = []

        def on_response(resp):
            if "/assets/" in resp.url:
                counters["assets"] += 1
                statuses[resp.status] += 1
            if resp.url.endswith("/henpri.wasm"):
                counters["wasm"] += 1

        context.on("response", on_response)
        page.on("pageerror", lambda exc: errors.append(str(exc)))

        for attempt in range(3):
            try:
                page.goto(URL, wait_until="load", timeout=60000)
                break
            except Exception as exc:
                print("goto retry", attempt, str(exc)[:180], flush=True)
                page.wait_for_timeout(3000)
        else:
            raise SystemExit("goto failed")
        page.locator("label.age-row").click()
        page.click("#start-button")
        t0 = time.time()
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=240000)
        print(f"running after {time.time() - t0:.0f}s assets={counters['assets']} statuses={dict(statuses)}", flush=True)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=600000)
        print(f"first frame after {time.time() - t0:.0f}s assets={counters['assets']} statuses={dict(statuses)}", flush=True)
        print("status", page.evaluate("window.__henpriTest.status()"), flush=True)
        screen = page.evaluate("window.__henpriTest.debugLayers('')")
        print("layers@language len", len(screen), repr(screen[:1200]), flush=True)
        for pt in (802, 418, 802, 626, 238, 845):
            pass
        print("hit 802,418", repr(page.evaluate("window.__henpriTest.debugHit(802,418)")), flush=True)
        print("hit 802,626", repr(page.evaluate("window.__henpriTest.debugHit(802,626)")), flush=True)

        def stage_click(x, y):
            box = page.locator("#game-canvas").bounding_box()
            cx = box["x"] + x / 1600.0 * box["width"]
            cy = box["y"] + y / 900.0 * box["height"]
            page.mouse.click(cx, cy)

        stage_click(802, 418)
        page.wait_for_timeout(1200)
        print("hit after first click", repr(page.evaluate("window.__henpriTest.debugHit(802,626)")), flush=True)
        stage_click(802, 626)
        print("clicked confirm; waiting for title", flush=True)
        t1 = time.time()
        title = False
        while time.time() - t1 < 420:
            layers = page.evaluate("window.__henpriTest.debugLayers('')")
            if "500.d.1.0" in layers:
                title = True
                break
            elapsed = int(time.time() - t1)
            if elapsed and elapsed % 15 < 2:
                st = page.evaluate("window.__henpriTest.status()")
                print(
                    f"T+{elapsed}s ticks={st.get('workerTicks')} assets={counters['assets']} "
                    f"logins={st.get('pointerSends')} layerlen={len(layers)} "
                    f"head={layers[:160]!r} hit626={page.evaluate('window.__henpriTest.debugHit(802,626)')!r}",
                    flush=True,
                )
            page.wait_for_timeout(700)
            if int(time.time() - t1) >= 60 and not title and int(time.time() - t1) % 60 < 2:
                stage_click(802, 626)
                print("reclicked confirm at", int(time.time() - t1), flush=True)
        print("title_ready", title, "after", f"{time.time() - t1:.0f}s", flush=True)
        print("page_errors", errors[:5], flush=True)
        print("last assets", counters["assets"], statuses, flush=True)
        browser.close()
        return 0 if title else 2


if __name__ == "__main__":
    raise SystemExit(main())
