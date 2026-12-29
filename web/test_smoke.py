#!/usr/bin/env python3
"""Smoke-test the browser-native HENPRI prototype with real Edge.

Run after starting web/serve.py:
    python -X utf8 web/test_smoke.py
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


def main():
    console_lines = []
    page_errors = []
    worker_messages = []
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=[
                "--enable-webgl",
                "--ignore-gpu-blocklist",
                "--enable-features=SharedArrayBuffer",
                "--disable-features=msEdgeFirstRunExperience",
            ],
        )
        context = browser.new_context(
            viewport={"width": 1440, "height": 1120},
            device_scale_factor=1,
        )
        page = context.new_page()
        page.on("console", lambda m: console_lines.append({"type": m.type, "text": m.text}))
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        page.goto(URL, wait_until="load", timeout=60000)
        page.screenshot(path=os.path.join(OUT, "01-start.png"), full_page=True)
        print("title:", page.title())
        print("start button disabled:", page.locator("#start-button").is_disabled())

        # The real input is visually replaced by the label's checkbox-ui span;
        # clicking the label is what a user does.
        page.locator("label.age-row").click()
        assert page.locator("#age-confirm").is_checked()
        page.set_input_files("#folder-input", GAME_DIR, timeout=120000)
        page.wait_for_timeout(400)
        summary = page.locator("#file-summary-text").inner_text()
        print("summary:", summary)
        print("start button disabled after folder:", page.locator("#start-button").is_disabled())
        page.screenshot(path=os.path.join(OUT, "02-folder-picked.png"), full_page=True)

        page.click("#start-button")
        t0 = time.time()
        last_log = 0
        while time.time() - t0 < 240:
            try:
                # <pre> lives inside a collapsed <details>, so inner_text()
                # returns an empty string even though logs are present.
                logs = page.locator("#log-output").text_content() or ""
            except Exception:
                logs = ""
            if len(logs) != last_log:
                last_log = len(logs)
                print("--- logs at %.1fs ---" % (time.time() - t0))
                print(logs[-2500:])
            hidden = page.evaluate("document.getElementById('stage-overlay').hidden")
            if hidden:
                print("stage overlay hidden after %.1fs" % (time.time() - t0))
                break
            err = page.locator("#stage-overlay.is-error").count()
            if err:
                print("overlay entered ERROR state after %.1fs" % (time.time() - t0))
                print(page.locator("#stage-overlay").inner_text())
                break
            page.wait_for_timeout(1000)
        else:
            print("TIMEOUT waiting for stage")

        page.wait_for_timeout(3000)
        page.screenshot(path=os.path.join(OUT, "03-after-start.png"), full_page=True)
        print("--- final logs ---")
        print((page.locator("#log-output").text_content() or "")[-6000:])
        print("stage dim:", page.locator("#stage-dim").inner_text())
        print("canvas box:", page.locator("#game-canvas").bounding_box())

        report = {
            "title": page.title(),
            "summary": summary,
            "overlay_hidden": page.evaluate("document.getElementById('stage-overlay').hidden"),
            "overlay_error": page.locator("#stage-overlay.is-error").count() > 0,
            "logs": page.locator("#log-output").text_content() or "",
            "console": console_lines,
            "page_errors": page_errors,
            "elapsed": time.time() - t0,
        }
        with open(os.path.join(OUT, "smoke-first.json"), "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
        browser.close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
