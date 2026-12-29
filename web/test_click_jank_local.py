#!/usr/bin/env python3
"""Click-hitch probe using the local WORKERFS debug mode as a comparison."""
from __future__ import annotations

import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
ROOT = os.path.dirname(HERE)
_toolchain = os.path.join(ROOT, "toolchain", "py")
if _toolchain not in sys.path:
    sys.path.insert(0, _toolchain)

from playwright.sync_api import sync_playwright  # noqa: E402
from test_hosted import EDGE, OUT, click_stage, wait_for_screen, wait_for_title, wait_for_text  # noqa: E402

URL = "http://127.0.0.1:8765/?local=1"
GAME_DIR = os.path.join(os.path.dirname(ROOT), "HENPRIVer1.0.2")


def read_stats(page):
    return json.loads(page.evaluate("window.__henpriTest.debugStats()"))


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        page.goto(URL, wait_until="load", timeout=60000)
        page.locator("label.age-row").click()
        page.set_input_files("#folder-input", GAME_DIR, timeout=120000)
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=120000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=120000)
        if wait_for_screen(page, 15) != "language":
            raise RuntimeError("language selector not found")
        page.wait_for_timeout(1600)
        click_stage(page, 802, 418)
        deadline = time.time() + 8
        while time.time() < deadline:
            if "500.z.bt.5" in (page.evaluate("window.__henpriTest.debugHit(802, 626)") or ""):
                break
            page.wait_for_timeout(300)
        else:
            raise RuntimeError("language confirmation button did not appear")
        page.wait_for_timeout(1000)
        click_stage(page, 802, 626)
        if not wait_for_title(page, 45):
            raise RuntimeError("title not found")
        page.wait_for_timeout(4500)
        click_stage(page, 238, 845)
        if not wait_for_text(page, 20):
            raise RuntimeError("chapter text not found")
        page.wait_for_timeout(1200)
        print("install probes:", page.evaluate("window.__henpriTest.debugInstallProbes()"))
        before = read_stats(page)
        start_at = int(before.get("now", 0))
        for i in range(12):
            click_stage(page, 800, 450)
            page.wait_for_timeout(720)
        after = read_stats(page)
        print("probe log:", page.evaluate("window.__henpriTest.debugProbeLog()"))
        print("NEW SLOW TICKS:", json.dumps([x for x in after.get("recentSlowTicks", []) if x.get("at", 0) >= start_at], ensure_ascii=False))
        bp = before.get("perf") or {}
        ap = after.get("perf") or {}
        print("NEW PERF:", json.dumps([x for x in ap.get("recent", []) if x.get("frame", 0) >= bp.get("frames", 0)], ensure_ascii=False))
        print("MAX TICK MS:", after.get("maxTickMs"))
        logs = [l for l in (page.locator("#log-output").text_content() or "").splitlines() if "loadperf" in l]
        print("LOADPERF LOGS:")
        print("\n".join(logs[-20:]))
        browser.close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
