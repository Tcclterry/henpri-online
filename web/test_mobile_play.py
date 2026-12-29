#!/usr/bin/env python3
"""Mobile-browser play test using real touch events.

Uses a phone viewport/UA, enters the page, walks language -> title -> chapter
via touchscreen.tap, optionally enters fullscreen, then taps the dialogue
centre and collects JS/audio/prefetch counters.
"""
from __future__ import annotations

import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
ROOT = os.path.dirname(HERE)
_toolchain = os.path.join(ROOT, "toolchain", "py")
if _toolchain not in sys.path:
    sys.path.insert(0, _toolchain)

from playwright.sync_api import sync_playwright  # noqa: E402
from test_hosted import EDGE, URL, OUT, wait_for_screen, wait_for_title, wait_for_text  # noqa: E402

CLICKS = int(os.environ.get("HENPRI_MOBILE_CLICKS", "120"))
CPU = float(os.environ.get("HENPRI_MOBILE_CPU", "1"))
FULLSCREEN = os.environ.get("HENPRI_MOBILE_FULLSCREEN", "1") == "1"
SUMMARY = os.environ.get("HENPRI_MOBILE_SUMMARY", os.path.join(OUT, "mobile-play-summary.json"))
UA = os.environ.get(
    "HENPRI_MOBILE_UA",
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36",
)


def touch_stage(page, sx, sy):
    box = page.locator("#game-canvas").bounding_box()
    page.touchscreen.tap(
        box["x"] + sx / 1600.0 * box["width"],
        box["y"] + sy / 900.0 * box["height"],
    )


def stats(page):
    return json.loads(page.evaluate("window.__henpriTest.debugStats()"))


def main():
    errors = []
    console_errors = []
    started = time.time()
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            screen={"width": 390, "height": 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            user_agent=UA,
        )
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)[:400]))
        page.on("console", lambda m: console_errors.append(m.text[:300]) if m.type == "error" else None)
        cdp = context.new_cdp_session(page)
        cdp.send("Emulation.setCPUThrottlingRate", {"rate": CPU})

        page.goto(URL, wait_until="load", timeout=60000)
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        page.locator("label.age-row").tap()
        page.locator("#start-button").tap()
        page.wait_for_function("window.__henpriTest.status().running", timeout=300000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=300000)
        boot_sec = round(time.time() - started, 1)

        screen = wait_for_screen(page, 30)
        if screen != "language":
            raise RuntimeError("language screen not found: " + str(screen))
        page.wait_for_timeout(1600)
        touch_stage(page, 802, 418)
        page.wait_for_timeout(1600)
        touch_stage(page, 802, 626)
        if not wait_for_title(page, 60):
            raise RuntimeError("title not found after touch input")
        page.wait_for_timeout(3500)
        if FULLSCREEN:
            page.locator("#fullscreen-button").tap()
            page.wait_for_timeout(700)
        touch_stage(page, 238, 845)
        text = wait_for_text(page, 30)
        if not text:
            raise RuntimeError("chapter text not found after touch input")
        page.wait_for_timeout(1200)
        reach_sec = round(time.time() - started, 1)
        canvas_box = page.locator("#game-canvas").bounding_box()
        print("BOOT", boot_sec, "REACH", reach_sec, "SCREEN", screen, flush=True)
        print("CANVAS", canvas_box, "FULLSCREEN", page.evaluate("!!document.fullscreenElement"), flush=True)

        before = stats(page)
        before_t = int(before.get("now", 0))
        before_frames = (before.get("perf") or {}).get("frames", 0)
        before_long = before.get("longTickCount", 0)
        before_pf = before.get("prefetch") or {}
        before_bulk = before.get("bulkRead") or {}
        before_status = page.evaluate("window.__henpriTest.status()")
        print("BEFORE frames", before_frames, "longTicks", before_long, "prefetch", before_pf, flush=True)
        print("BEFORE bulk", before_bulk, "audio", {
            k: before_status.get(k) for k in (
                "audioEngine", "audioContextState", "audioContextRate", "audioUnderrunFrames",
                "audioQueuedMs", "audioPrebufferMs", "audioPeak", "audioMessages", "workerTicks",
            )
        }, flush=True)

        loop_start = time.time()
        text_changes = 0
        last_text = None
        for i in range(CLICKS):
            touch_stage(page, 800, 450)
            page.wait_for_timeout(800)
            try:
                now_text = page.evaluate("window.__henpriTest.debugText()")
            except Exception:
                now_text = ""
            if now_text and now_text != last_text:
                text_changes += 1
                last_text = now_text
            if i in (9, 29, 59, 89, 119):
                st = stats(page)
                pf = st.get("prefetch") or {}
                print(
                    f"progress tap {i+1}: textChanges={text_changes} frames={(st.get('perf') or {}).get('frames')} "
                    f"longTicks={st.get('longTickCount')} gateWaits={pf.get('scenarioGateWaits')} "
                    f"missingReads={(st.get('bulkRead') or {}).get('missingReads')}", flush=True
                )
        elapsed = time.time() - loop_start
        after = stats(page)
        after_status = page.evaluate("window.__henpriTest.status()")
        after_frames = (after.get("perf") or {}).get("frames", 0)
        after_long = after.get("longTickCount", 0)
        after_pf = after.get("prefetch") or {}
        after_bulk = after.get("bulkRead") or {}
        slow = [x for x in (after.get("recentSlowTicks") or []) if x.get("at", 0) >= before_t]
        summary = {
            "clicks": CLICKS,
            "cpu_throttle": CPU,
            "fullscreen": bool(page.evaluate("!!document.fullscreenElement")),
            "canvas": canvas_box,
            "boot_seconds": boot_sec,
            "reach_chapter_seconds": reach_sec,
            "elapsed_seconds": round(elapsed, 1),
            "fps": round((after_frames - before_frames) / elapsed, 1) if elapsed else None,
            "worker_fps": round((after_status.get("workerTicks", 0) - before_status.get("workerTicks", 0)) / elapsed, 1) if elapsed else None,
            "text_changes": text_changes,
            "long_ticks_delta": after_long - before_long,
            "max_slow_tick_ms": max([x.get("ms", 0) for x in slow], default=0),
            "slow_tick_count_new": len(slow),
            "missing_reads_delta": after_bulk.get("missingReads", 0) - before_bulk.get("missingReads", 0),
            "missing_ms_delta": after_bulk.get("missingMs", 0) - before_bulk.get("missingMs", 0),
            "gate_waits_delta": after_pf.get("scenarioGateWaits", 0) - before_pf.get("scenarioGateWaits", 0),
            "prefetch_after": after_pf,
            "audio_before": {
                k: before_status.get(k) for k in (
                    "audioEngine", "audioContextState", "audioContextRate", "audioUnderrunFrames",
                    "audioQueuedMs", "audioPrebufferMs", "audioPeak", "audioMessages",
                )
            },
            "audio_after": {
                k: after_status.get(k) for k in (
                    "audioEngine", "audioContextState", "audioContextRate", "audioUnderrunFrames",
                    "audioQueuedMs", "audioPrebufferMs", "audioPeak", "audioMessages",
                )
            },
            "page_errors": errors,
            "console_errors": console_errors[:10],
            "new_slow_ticks": slow,
        }
        print("SUMMARY", json.dumps(summary, ensure_ascii=False), flush=True)
        os.makedirs(os.path.dirname(SUMMARY), exist_ok=True)
        with open(SUMMARY, "w", encoding="utf-8") as fh:
            json.dump(summary, fh, ensure_ascii=False, indent=2)
        print("SUMMARY_FILE", SUMMARY, flush=True)
        page.screenshot(path=os.path.join(OUT, "mobile-play-end.png"), full_page=True)
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
