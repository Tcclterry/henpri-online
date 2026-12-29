#!/usr/bin/env python3
"""Public probe: click title and observe main-thread logs/status while worker loads."""
from __future__ import annotations

import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))
from playwright.sync_api import sync_playwright  # noqa: E402

URL = os.environ.get("HENPRI_TEST_URL", "https://henpri-online.pages.dev/")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE, headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        assets = {"count": 0}
        context.on("response", lambda r: assets.__setitem__("count", assets["count"] + 1) if "/assets/" in r.url else None)
        page.on("pageerror", lambda e: print("PAGEERROR", str(e)[:300], flush=True))
        for attempt in range(3):
            try:
                page.goto(URL, wait_until="load", timeout=60000)
                break
            except Exception as exc:
                print("goto retry", attempt, str(exc)[:160], flush=True)
                page.wait_for_timeout(3000)
        page.locator("label.age-row").click()
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=300000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=600000)
        print("first frame; assets", assets["count"], flush=True)
        page.wait_for_timeout(2000)
        box = page.locator("#game-canvas").bounding_box()

        def click_stage(x, y):
            page.mouse.click(box["x"] + x / 1600.0 * box["width"], box["y"] + y / 900.0 * box["height"])

        click_stage(802, 418)
        page.wait_for_timeout(2000)
        click_stage(802, 626)
        t = time.time()
        while time.time() - t < 180:
            layers = page.evaluate("window.__henpriTest.debugLayers('')")
            if "500.d.1.0" in layers:
                break
            page.wait_for_timeout(700)
        print("title appeared at", round(time.time() - t), "s; assets", assets["count"], flush=True)
        print("logs before title click", page.evaluate("window.__henpriTest.logs()")[-4:], flush=True)
        page.wait_for_timeout(4500)
        click_stage(238, 845)
        print("clicked title; logs immediately after:", page.evaluate("window.__henpriTest.logs()")[-5:], flush=True)
        t1 = time.time()
        last_ticks = None
        next_log = 0
        while time.time() - t1 < 240:
            elapsed = time.time() - t1
            st = page.evaluate("window.__henpriTest.status()")
            ticks = st.get("workerTicks")
            if elapsed >= next_log:
                logs = page.evaluate("window.__henpriTest.logs()")
                print(f"T+{int(elapsed)}s ticks={ticks} assets={assets['count']} logged={len(logs)} last={logs[-2:]}", flush=True)
                next_log = elapsed + 10
            if last_ticks is not None and ticks != last_ticks and ticks > 0:
                print("worker ticks resumed", ticks, "at T+", round(elapsed), "logs", page.evaluate("window.__henpriTest.logs()")[-5:], flush=True)
                break
            last_ticks = ticks
            page.wait_for_timeout(1000)
        # Try a debug text call after ticks resumed (or after timeout); it may time out after 4 s.
        print("final logs", page.evaluate("window.__henpriTest.logs()")[-12:], flush=True)
        print("debugText now", repr(page.evaluate("window.__henpriTest.debugText()")[:100]), flush=True)
        print("status", page.evaluate("window.__henpriTest.status()"), flush=True)
        browser.close()
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
