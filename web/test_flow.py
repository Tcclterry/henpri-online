#!/usr/bin/env python3
"""Drive the native core through the title screen toward chapter 1.

This is the interactive companion to test_smoke.py.  It uses real mouse input
on the canvas and reads the engine's active message cursor via the read-only
test bridge.
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))

from playwright.sync_api import sync_playwright  # noqa: E402

EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
GAME_DIR = os.path.join(os.path.dirname(ROOT), "HENPRIVer1.0.2")
URL = "http://127.0.0.1:8765/?local=1"
OUT = os.path.join(ROOT, "web", "test-output")
os.makedirs(OUT, exist_ok=True)


def stage_client(page, x, y):
    box = page.locator("#game-canvas").bounding_box()
    assert box is not None
    return box["x"] + x / 1600.0 * box["width"], box["y"] + y / 900.0 * box["height"]


def get_logs(page):
    return page.locator("#log-output").text_content() or ""


def main():
    console_lines = []
    page_errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=[
                "--enable-webgl",
                "--ignore-gpu-blocklist",
                "--disable-features=msEdgeFirstRunExperience",
            ],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        page.on("console", lambda m: console_lines.append({"type": m.type, "text": m.text}))
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        page.goto(URL, wait_until="load", timeout=60000)
        page.locator("label.age-row").click()
        page.set_input_files("#folder-input", GAME_DIR, timeout=120000)
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=120000)
        # First launch opens the language selector (lang_init in title.lua).
        # The three choice buttons are at x=680..924, y=290/386/482.  Pick
        # Simplified Chinese, then its confirmation button (which appears at
        # x=680..924, y=594 only after selecting a language).
        page.wait_for_timeout(3500)
        print("=== language select ===")
        lang_layers = page.evaluate("window.__henpriTest.debugLayers('500.z.bt')")
        print(lang_layers[:2200])
        cx, cy = stage_client(page, 802, 418)
        page.mouse.click(cx, cy)
        page.wait_for_timeout(1200)
        cx, cy = stage_client(page, 802, 626)
        page.mouse.click(cx, cy)
        page.wait_for_timeout(1700)
        print("after language choice:", page.evaluate("window.__henpriTest.debugScript()"))

        # The brand-logo reel follows language selection (several 2.5 s logo
        # steps). Poll until the real title button layers exist before waiting
        # for the title entrance animation.
        for _ in range(35):
            title_layers = page.evaluate("window.__henpriTest.debugLayers('500.d')")
            if title_layers.strip():
                print("title button layers appeared")
                break
            page.wait_for_timeout(1000)
        else:
            print("title buttons did not appear; layers:", page.evaluate("window.__henpriTest.debugLayers('')")[:1000])

        # The title entrance animation deliberately disables input while seven
        # buttons tween in (about 3.6 s of eqwait), then calls allkeyon().
        page.wait_for_timeout(6000)
        print("=== title ready ===")
        print("status:", page.evaluate("window.__henpriTest.status()"))
        print("script:", page.evaluate("window.__henpriTest.debugScript()"))
        print("text:", repr(page.evaluate("window.__henpriTest.debugText()")))
        print("hit(238,845):", repr(page.evaluate("window.__henpriTest.debugHit(238,845)")))
        print("layers 500.d:\n", page.evaluate("window.__henpriTest.debugLayers('500.d')"))
        print("layers 500.z:\n", page.evaluate("window.__henpriTest.debugLayers('500.z')"))
        page.screenshot(path=os.path.join(OUT, "10-title.png"), full_page=True)
        page.evaluate("""() => {
            window.__debugPointer = [];
            const c = document.getElementById('game-canvas');
            for (const t of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'click']) {
                c.addEventListener(t, (e) => window.__debugPointer.push([t, e.button, e.pointerId, Math.round(e.clientX), Math.round(e.clientY)]), true);
            }
        }""")

        # bt_start: x=138 y=832 w=201 h=26 in the 1600x900 stage (from
        # HENPRI.pfs.060 system/table/list_windows_cn.tbl).  Use the real DOM
        # mouse path here so the pointer event handlers are exercised too.
        cx, cy = stage_client(page, 238, 845)
        print("stage client:", cx, cy, "hit:", page.evaluate("""([x,y]) => {
            const e = document.elementFromPoint(x,y);
            return {tag:e&&e.tagName,id:e&&e.id,cls:e&&e.className,rect:(()=>{const r=document.getElementById('game-canvas').getBoundingClientRect();return [r.left,r.top,r.width,r.height]})()};
        }""", [cx, cy]))
        page.mouse.move(cx, cy)
        page.mouse.down()
        page.wait_for_timeout(80)
        page.mouse.up()
        print("clicked title start at", round(cx, 1), round(cy, 1))
        page.wait_for_timeout(1700)
        print("dom pointer events:", page.evaluate("window.__debugPointer"))
        print("status after click:", page.evaluate("window.__henpriTest.status()"))
        print("after real click script:", page.evaluate("window.__henpriTest.debugScript()"))
        # If the DOM route did not move the cursor, test the worker-input route
        # directly to distinguish an event-routing bug from a game-logic bug.
        if "ui.asb" in (page.evaluate("window.__henpriTest.debugScript()") or ""):
            print("trying bridge clickStage(238,845)")
            page.evaluate("window.__henpriTest.clickStage(238,845)")
            page.wait_for_timeout(700)
            print("after bridge click script:", page.evaluate("window.__henpriTest.debugScript()"))

        reached = False
        for i in range(1, 13):
            page.wait_for_timeout(1500)
            script = page.evaluate("window.__henpriTest.debugScript()")
            text = page.evaluate("window.__henpriTest.debugText()")
            print(f"--- after {(i * 1.5):.1f}s: script={script} text={text!r}")
            if i in (1, 2, 4, 6, 9, 12):
                page.screenshot(path=os.path.join(OUT, f"11-after-start-{i:02d}.png"), full_page=True)
            if text and text.strip() and text.strip() != "\u3000":
                print("REACHED CHAPTER 1: active message is non-empty")
                print("ACTIVE MESSAGE:", text)
                reached = True
                break

        if reached:
            # Pause/resume should stop the frame pump and later continue with
            # the same narrative state (and re-open the audio ring).
            page.click("#pause-button")
            page.wait_for_timeout(500)
            during_pause = page.evaluate("window.__henpriTest.status()")
            page.wait_for_timeout(700)
            during_pause2 = page.evaluate("window.__henpriTest.status()")
            print("pause ticks:", during_pause["workerTicks"], "->", during_pause2["workerTicks"], "paused:", during_pause2["paused"])
            if not during_pause2["paused"] or during_pause2["workerTicks"] - during_pause["workerTicks"] > 1:
                raise RuntimeError("pause did not stop the frame loop")
            page.click("#pause-button")
            page.wait_for_timeout(900)
            after_resume = page.evaluate("window.__henpriTest.status()")
            print("resume ticks:", during_pause2["workerTicks"], "->", after_resume["workerTicks"], "paused:", after_resume["paused"])
            if after_resume["paused"] or after_resume["workerTicks"] <= during_pause2["workerTicks"]:
                raise RuntimeError("resume did not restart the frame loop")

            # Click through a few lines to verify that the narrative cursor
            # advances (not just that the first frame was rendered).
            seen = {text.strip()}
            for j in range(10):
                cx, cy = stage_client(page, 800, 450)
                page.mouse.click(cx, cy)
                page.wait_for_timeout(850)
                t = page.evaluate("window.__henpriTest.debugText()")
                print(f"advance {j + 1}: {t!r}")
                if t and t.strip():
                    seen.add(t.strip())
            print("unique messages observed:", len(seen))
            page.wait_for_timeout(500)
            page.screenshot(path=os.path.join(OUT, "13-after-advances.png"), full_page=True)

        page.wait_for_timeout(2500)
        page.screenshot(path=os.path.join(OUT, "12-scene.png"), full_page=True)
        logs = get_logs(page)
        print("=== filtered logs ===")
        print("\n".join(line for line in logs.splitlines() if "tag[trace]" not in line)[-5000:])

        report = {
            "script": page.evaluate("window.__henpriTest.debugScript()"),
            "text": page.evaluate("window.__henpriTest.debugText()"),
            "logs": logs,
            "console": console_lines,
            "page_errors": page_errors,
            "status": page.evaluate("window.__henpriTest.status()"),
        }
        with open(os.path.join(OUT, "flow-first.json"), "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)

        browser.close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
