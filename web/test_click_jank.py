#!/usr/bin/env python3
"""Instrument click-time hitches in hosted mode.

Reaches chapter 1, records worker tick durations before/after a burst of 12
dialogue clicks, and prints any newly observed slow ticks / Range fetches.
"""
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
from test_hosted import (  # noqa: E402
    EDGE,
    URL,
    OUT,
    click_stage,
    stage_client,
    wait_for_screen,
    wait_for_title,
    wait_for_text,
)


def read_stats(page):
    raw = page.evaluate("window.__henpriTest.debugStats()")
    try:
        return json.loads(raw)
    except Exception:
        return {"raw": raw}


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        range_log = []

        def on_asset_response(response):
            if "/assets/" not in response.url or response.status != 206:
                return
            name = response.url.split("/assets/", 1)[1].split("?", 1)[0]
            range_log.append([name, response.headers.get("content-range")])

        context.on("response", on_asset_response)
        page.goto(URL, wait_until="load", timeout=60000)
        page.locator("label.age-row").click()
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=180000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=120000)
        if wait_for_screen(page, 15) != "language":
            raise RuntimeError("language selector not found")
        # Let the language screen's uitrans/allkeyon sequence finish before
        # clicking the first choice.
        page.wait_for_timeout(1600)
        click_stage(page, 802, 418)
        next_deadline = time.time() + 8
        while time.time() < next_deadline:
            hit = page.evaluate("window.__henpriTest.debugHit(802, 626)")
            if "500.z.bt.5" in (hit or ""):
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
        print("BEFORE:", json.dumps(before, ensure_ascii=False))
        print("BULK BEFORE:", before.get("bulkRead"))
        start_at = int(before.get("now", 0))

        for i in range(12):
            click_stage(page, 800, 450)
            page.wait_for_timeout(720)
            if i in (0, 3, 7, 11):
                t = page.evaluate("window.__henpriTest.debugText()")
                print("click", i + 1, "text:", repr((t or "")[:60]))

        after = read_stats(page)
        print("probe log:", page.evaluate("window.__henpriTest.debugProbeLog()"))
        print("AFTER:", json.dumps(after, ensure_ascii=False))
        print("BULK AFTER:", after.get("bulkRead"))
        new_slow_ticks = [x for x in after.get("recentSlowTicks", []) if x.get("at", 0) >= start_at]
        new_resources = [x for x in after.get("slowResources", []) if x.get("at", 0) >= start_at]
        before_perf = before.get("perf") or {}
        after_perf = after.get("perf") or {}
        new_perf = [
            x for x in after_perf.get("recent", [])
            if x.get("frame", 0) >= before_perf.get("frames", 0)
        ]
        slow_steps = after_perf.get("slowSteps", [])
        page.wait_for_timeout(300)
        print("NEW SLOW TICKS:", json.dumps(new_slow_ticks, ensure_ascii=False))
        print("NEW SLOW RESOURCES:", json.dumps(new_resources, ensure_ascii=False))
        print("NEW FRAME PHASES:", json.dumps(new_perf, ensure_ascii=False))
        print("SLOW SCRIPT STEPS:", json.dumps(slow_steps[-12:], ensure_ascii=False))
        load_logs = [
            line for line in (page.locator("#log-output").text_content() or "").splitlines()
            if "loadperf" in line
        ]
        print("LOADPERF LOGS:")
        print("\n".join(load_logs[-20:]))
        range_path = os.environ.get("HENPRI_TEST_RANGE_LOG")
        if range_path:
            with open(range_path, "w", encoding="utf-8") as handle:
                json.dump(range_log, handle)
            print("range log:", range_path, "entries:", len(range_log))
        page.screenshot(path=os.path.join(OUT, "40-click-jank-probe.png"), full_page=True)
        browser.close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
