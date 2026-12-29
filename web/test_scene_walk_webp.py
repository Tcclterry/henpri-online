#!/usr/bin/env python3
"""Walk dialogue clicks beyond chapter 1 and record scene-transition reads.

This is a diagnostic probe.  It clicks the centre of the stage repeatedly,
records text changes, slow ticks, and every on-demand /assets/ 206 response.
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
    clicks = int(os.environ.get("HENPRI_SCENE_CLICKS", "120"))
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
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        page.locator('label[for="age-confirm"]').click()
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest.status().running", timeout=180000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=120000)
        if wait_for_screen(page, 15) != "language":
            raise RuntimeError("language selector not found")
        page.wait_for_timeout(1600)
        click_stage(page, 802, 418)
        page.wait_for_timeout(2000)
        click_stage(page, 802, 626)
        if not wait_for_title(page, 45):
            raise RuntimeError("title not found")
        page.wait_for_timeout(4500)
        click_stage(page, 238, 845)
        if not wait_for_text(page, 20):
            raise RuntimeError("chapter text not found")
        page.wait_for_timeout(1200)

        settle = int(os.environ.get("HENPRI_SCENE_SETTLE_MS", "0"))
        if settle: page.wait_for_timeout(settle)
        print("RANGE AT LOOP START:", len(range_log), flush=True)
        before = read_stats(page)
        start_at = int(before.get("now", 0))
        before_frames = (before.get("perf") or {}).get("frames", 0)
        before_long = before.get("longTickCount", 0)
        print("BEFORE frames", before_frames, "longTicks", before_long, "prefetch", before.get("prefetch"))
        print("BULK BEFORE", before.get("bulkRead"))
        print("initial layers:", page.evaluate("window.__henpriTest.debugLayers('')")[:1000])

        text_changes = 0
        last_text = None
        start_time = time.time()
        for i in range(clicks):
            click_stage(page, 800, 450)
            page.wait_for_timeout(800)
            text = page.evaluate("window.__henpriTest.debugText()")
            if text != last_text:
                text_changes += 1
                last_text = text
                if text_changes <= 30 or text_changes % 10 == 0:
                    print(f"click {i + 1:03d} text#{text_changes}: {text[:70]!r}")
            if i in (9, 29, 59, 89, 119):
                st = read_stats(page)
                pf = st.get("prefetch") or {}
                print(f"progress click {i+1}: longTicks={st.get('longTickCount')} frames={(st.get('perf') or {}).get('frames')} "
                      f"prefetch rest={pf.get('restDone')}/{pf.get('restTotal')} paused={pf.get('restPaused')} "
                      f"rangeSoFar={len(range_log)}", flush=True)
        after = read_stats(page)
        print("AFTER longTicks", after.get("longTickCount"), "frames", (after.get("perf") or {}).get("frames"))
        print("AFTER prefetch:", json.dumps(after.get("prefetch"), ensure_ascii=False))
        print("BULK AFTER", after.get("bulkRead"))
        b0 = before.get("bulkRead") or {}
        b1 = after.get("bulkRead") or {}
        print("BULK DELTA", {k: (b1.get(k, 0) - b0.get(k, 0)) for k in ("calls", "xhrMs", "missingReads", "missingMs")})
        print("TEXT CHANGES", text_changes, "elapsed", round(time.time() - start_time, 1))
        print("RANGE COUNT", len(range_log))
        for item in range_log[:60]:
            print("RANGE", item[0], item[1])
        slow = [x for x in after.get("recentSlowTicks", []) if x.get("at", 0) >= start_at]
        print("NEW SLOW TICKS:", json.dumps(slow, ensure_ascii=False))
        res = [x for x in after.get("slowResources", []) if x.get("at", 0) >= start_at]
        print("NEW SLOW RESOURCES:", json.dumps(res, ensure_ascii=False))
        print("last layers:", page.evaluate("window.__henpriTest.debugLayers('')")[:1000])
        range_path = os.environ.get("HENPRI_TEST_RANGE_LOG")
        if range_path:
            with open(range_path, "w", encoding="utf-8") as handle:
                json.dump(range_log, handle)
            print("range log:", range_path)
        page.screenshot(path=os.path.join(OUT, "scene-walk-end.png"), full_page=True)
        browser.close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
