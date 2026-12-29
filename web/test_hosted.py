#!/usr/bin/env python3
"""Verify the default no-download hosted mode.

The page is opened at `/` (no ?local=1), no directory picker is used, and the
worker must fetch the manifest plus PFS chunks with HTTP Range.  We then walk
the same language -> title -> chapter-1 path as the local-mode tests.
"""
from __future__ import annotations

import os
import json
import sys
import time
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))

from playwright.sync_api import sync_playwright  # noqa: E402

EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
URL = os.environ.get("HENPRI_TEST_URL", "http://127.0.0.1:8765/")
OUT = os.path.join(ROOT, "web", "test-output")
os.makedirs(OUT, exist_ok=True)


def stage_client(page, x, y):
    box = page.locator("#game-canvas").bounding_box()
    return box["x"] + x / 1600.0 * box["width"], box["y"] + y / 900.0 * box["height"]


def click_stage(page, x, y, hover_ms=0):
    cx, cy = stage_client(page, x, y)
    if hover_ms:
        page.mouse.move(cx, cy)
        page.wait_for_timeout(hover_ms)
    page.mouse.click(cx, cy)


def wait_for_screen(page, timeout=40):
    deadline = time.time() + timeout
    while time.time() < deadline:
        layers = page.evaluate("window.__henpriTest.debugLayers('')")
        if "500.z.bt." in layers:
            return "language"
        if "500.d.1.0" in layers:
            return "title"
        page.wait_for_timeout(700)
    return "timeout"


def wait_for_title(page, timeout=45):
    """Wait specifically for the title buttons, ignoring lingering language UI."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        layers = page.evaluate("window.__henpriTest.debugLayers('')")
        if "500.d.1.0" in layers:
            return True
        page.wait_for_timeout(700)
    return False


def wait_for_text(page, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        text = page.evaluate("window.__henpriTest.debugText()")
        if text and text.strip() and text.strip() not in ("\u3000", "timeout"):
            return text
        page.wait_for_timeout(500)
    return ""


def main():
    console_lines = []
    page_errors = []
    stats = {
        "requests": 0,
        "responses": 0,
        "get_bytes": 0,
        "head_responses": 0,
        "get_responses": 0,
        "statuses": {},
        "full_get_files": [],
        "files": set(),
        "range_examples": [],
        "ranges": [],
    }

    def on_request(request):
        if "/assets/" in request.url:
            stats["requests"] += 1

    def on_response(response):
        url = response.url
        if "/assets/" not in url:
            return
        stats["responses"] += 1
        stats["statuses"][response.status] = stats["statuses"].get(response.status, 0) + 1
        method = response.request.method
        if method == "HEAD":
            # A HEAD carries Content-Length of the complete file but zero bytes
            # on the wire; counting it as downloaded data would be wrong.
            stats["head_responses"] += 1
            return
        stats["get_responses"] += 1
        try:
            length = int(response.headers.get("content-length") or 0)
        except ValueError:
            length = 0
        stats["get_bytes"] += length
        name = url.split("/assets/", 1)[1].split("?", 1)[0]
        stats["files"].add(name)
        if response.status == 200 and not name.endswith(".json"):
            stats["full_get_files"].append(name)
        if response.status == 206 and len(stats["range_examples"]) < 4:
            stats["range_examples"].append((name, response.headers.get("content-range")))
        if response.status == 206:
            stats["ranges"].append([name, response.headers.get("content-range")])

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        _vw, _vh = (os.environ.get("HENPRI_TEST_VIEWPORT", "1440x1120").lower().split("x") + ["1120"])[:2]
        context = browser.new_context(viewport={"width": int(_vw), "height": int(_vh)}, device_scale_factor=1)
        context.on("request", on_request)
        context.on("response", on_response)
        page = context.new_page()
        page.on("console", lambda m: console_lines.append({"type": m.type, "text": m.text}))
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        last_goto_error = None
        for _attempt in range(5):
            try:
                page.goto(URL, wait_until="load", timeout=60000)
                break
            except Exception as _exc:
                last_goto_error = _exc
                page.wait_for_timeout(3000)
        else:
            raise last_goto_error
        try:
            page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        except Exception:
            # A flaky TLS connection can leave an error page after goto();
            # reload once so a transient connection drop is not reported as
            # a game failure.
            print("app did not initialize after goto; reloading once", flush=True)
            page.goto(URL, wait_until="load", timeout=60000)
            page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        page.wait_for_timeout(500)
        print("title:", page.title())
        print("mode:", page.evaluate("window.__henpriTest.status().mode"))
        print("pick button visible:", page.locator("#pick-button").is_visible())
        print("start disabled before age:", page.locator("#start-button").is_disabled())
        print("summary:", page.locator("#file-summary-text").inner_text())
        if page.evaluate("window.__henpriTest.status().mode") != "hosted":
            raise RuntimeError("default page is not in hosted mode")
        if page.locator("#pick-button").is_visible():
            raise RuntimeError("hosted mode still shows the folder picker")
        if not page.locator("#start-button").is_disabled():
            raise RuntimeError("age confirmation should gate start")

        # No set_input_files anywhere: the hosted path must work from the URL alone.
        page.locator("label.age-row").click()
        print("start disabled after age:", page.locator("#start-button").is_disabled())
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=300000)
        print("running:", page.evaluate("window.__henpriTest.status()"))
        # Over a real network the first frame can take several minutes: the
        # emscripten loader reads this first screen synchronously in 1 MiB Range
        # requests, each of which is a separate round trip through the Pages
        # Function.  Local disk runs hit this within seconds.
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=420000)
        page.screenshot(path=os.path.join(OUT, "30-hosted-language.png"), full_page=True)

        screen = wait_for_screen(page, 30)
        print("first screen:", screen)
        if screen != "language":
            raise RuntimeError("expected first-run language selector")

        # Over the network, clicking on the first rendered frame can arrive
        # before the hover/button cursor is synced: the engine then only runs
        # the cursor-sync fallback instead of the language exec handler.  Give
        # the first frame a moment before the automated click.
        page.wait_for_timeout(2000)
        click_stage(page, 802, 418)
        page.wait_for_timeout(2000)
        click_stage(page, 802, 626)
        title_ready = wait_for_title(page, 180)
        print("after language selection: title ready =", title_ready)
        if not title_ready:
            raise RuntimeError("title did not appear")
        page.wait_for_timeout(4500)

        # On the public network the first title click can occasionally resolve
        # through the engine's cursor-sync fallback instead of title_click.
        # Detect that exact log line and click once more while the title screen
        # is still there; a successful click is never repeated.
        log_count_before = len(page.evaluate("window.__henpriTest.logs()"))
        click_stage(page, 238, 845)
        page.wait_for_timeout(1200)
        title_logs = page.evaluate("window.__henpriTest.logs()")
        print("title click logs:", title_logs[-3:])
        if any("cursor-sync path id='500.d.1.0'" in line for line in title_logs[log_count_before:]):
            print("title click used cursor-sync fallback; retrying once")
            page.wait_for_timeout(1200)
            click_stage(page, 238, 845)
            page.wait_for_timeout(1200)
            print("title retry logs:", page.evaluate("window.__henpriTest.logs()")[-3:])
        # Over the Pages network, the worker can spend longer than the 4 s
        # debug-request timeout loading the next screen.  In that case
        # debugText returns the sentinel string "timeout" -- not dialogue.
        text = wait_for_text(page, 420)
        print("chapter 1 active text:", repr(text[:70]))
        try:
            print("scenario ip:", page.evaluate("window.__henpriTest.debugScenario()"))
        except Exception as _scenario_exc:
            print("scenario debug unavailable:", _scenario_exc)
        if not text:
            raise RuntimeError("chapter 1 dialogue did not appear in hosted mode")

        # Idle chapter screen: the worker timer should hold ~60 simulation
        # ticks/s instead of inheriting a 144/165 Hz display refresh rate.
        page.wait_for_timeout(900)
        tick_a = page.evaluate("window.__henpriTest.status()")["workerTicks"]
        page.wait_for_timeout(2000)
        tick_b = page.evaluate("window.__henpriTest.status()")["workerTicks"]
        rate = (tick_b - tick_a) / 2.0
        print("idle simulation tick rate: %.1f ticks/s (%d -> %d)" % (rate, tick_a, tick_b))
        if rate < 45 or rate > 75:
            raise RuntimeError("worker ticker is not near 60 Hz: %.1f ticks/s" % rate)

        page.wait_for_timeout(1200)
        page.screenshot(path=os.path.join(OUT, "32-hosted-chapter1.png"), full_page=True)

        stats["files"] = sorted(stats["files"])
        debug_stats = {}
        try:
            debug_stats = json.loads(page.evaluate("window.__henpriTest.debugStats()"))
            print("prefetch debug:", debug_stats.get("prefetch"))
            print("last logs:", page.evaluate("window.__henpriTest.logs()")[-12:])
        except Exception as _debug_exc:
            print("debug stats unavailable:", _debug_exc)
        prefetch_debug = debug_stats.get("prefetch") or {}
        prefetched_all = bool(prefetch_debug.get("bootComplete")) and prefetch_debug.get("failed", 0) == 0
        # Accessing every lazy file happens through small ranges; 6.58 GB must
        # not have been downloaded to reach chapter 1.  The threshold is
        # intentionally generous for debug-build fonts/images.
        print("asset HTTP stats:", {k: v for k, v in stats.items() if k not in ("files", "full_get_files", "ranges")})
        print("asset files touched:", stats["files"])
        if stats["responses"] == 0 and not prefetched_all:
            raise RuntimeError("no /assets/ responses captured (browser test cannot prove Range loading)")
        if stats["statuses"].get(206, 0) == 0 and not prefetched_all:
            raise RuntimeError("no 206 Partial Content responses; lazy Range loading did not happen")
        if stats["full_get_files"]:
            raise RuntimeError("whole PFS files were downloaded without Range: %r" % stats["full_get_files"])
        if stats["get_bytes"] > 768 * 1024 * 1024:
            raise RuntimeError("too much game data downloaded for chapter-1 start: %d bytes" % stats["get_bytes"])
        if stats["get_bytes"] >= 6_000_000_000:
            raise RuntimeError("the whole game archive was downloaded instead of lazy loading")

        print("HOSTED MODE OK")
        print("page errors:", page_errors)
        range_log = os.environ.get("HENPRI_TEST_RANGE_LOG")
        if range_log:
            with open(range_log, "w", encoding="utf-8") as handle:
                json.dump(stats["ranges"], handle)
            print("range log:", range_log, "entries:", len(stats["ranges"]))
        browser.close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
