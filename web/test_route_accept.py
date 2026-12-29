#!/usr/bin/env python3
"""Acceptance test for the unlocked SCENARIOS pages after chapter 1.

For each later route page:
  title -> SCENARIOS -> page N -> first chapter entry -> verify debugScenario.
The first click after a screen transition sometimes only cursor-sync's the
button in headless Chromium; results are driven by actual game logs, and a
click is retried if the log does not show an executed button path.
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
from test_hosted import EDGE, URL, OUT, click_stage, wait_for_screen, wait_for_title  # noqa: E402

ROUTES = {
    2: ("d02_ik01_1", 367),
    3: ("d03_th01_1", 452),
    4: ("d04_nk01_1", 537),
    5: ("d05_g01_1", 622),
    6: ("d09_hy01_1", 707),
}
ONLY = os.environ.get("HENPRI_ACCEPT_PAGES", "")
SUMMARY = os.environ.get("HENPRI_ACCEPT_SUMMARY", os.path.join(OUT, "route-accept-summary.json"))


def logs_of(page):
    return page.evaluate("window.__henpriTest.logs()")


def click_until_exec(page, x, y, marker, tries=5):
    """Click at a stage point until logs gain a line containing marker."""
    before = len(logs_of(page))
    for attempt in range(tries):
        click_stage(page, x, y, hover_ms=250)
        page.wait_for_timeout(900)
        new = logs_of(page)[before:]
        if any(marker in line for line in new):
            return True, new[-3:]
        # let any transition settle before retrying
        page.wait_for_timeout(500)
    return False, logs_of(page)[-6:]


def run_route(p, page_no, expected, nav_y):
    errors = []
    console_errors = []
    browser = p.chromium.launch(
        executable_path=EDGE,
        headless=True,
        args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
    )
    context = browser.new_context(viewport={"width": 1440, "height": 1120})
    page = context.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)[:300]))
    page.on("console", lambda m: console_errors.append(m.text[:300]) if m.type == "error" else None)
    result = {"page": page_no, "expected": expected}
    try:
        page.goto(URL, wait_until="load", timeout=60000)
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        page.locator("label.age-row").click()
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest.status().running", timeout=300000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=300000)
        screen = wait_for_screen(page, 30)
        if screen != "language":
            raise RuntimeError("language screen: " + screen)
        page.wait_for_timeout(1600)
        click_stage(page, 802, 418)
        page.wait_for_timeout(2000)
        click_stage(page, 802, 626)
        if not wait_for_title(page, 60):
            raise RuntimeError("title not found")
        # Wait until the worker reports its unlock result.
        deadline = time.time() + 15
        while time.time() < deadline:
            if any("全章节解锁完成" in x for x in logs_of(page)):
                break
            page.wait_for_timeout(400)
        page.wait_for_timeout(2000)

        ok, detail = click_until_exec(page, 871, 845, "exec='title_click'")
        result["scenarios_click"] = ok
        if not ok:
            raise RuntimeError("SCENARIOS button did not execute: " + str(detail))
        page.wait_for_timeout(2500)

        if page_no > 1:
            ok, detail = click_until_exec(page, 1448, nav_y, "exec='scenario_click'")
            result["nav_click"] = ok
            if not ok:
                raise RuntimeError("page nav did not execute: " + str(detail))
            page.wait_for_timeout(2000)

        # First chapter entry on this page (button x=96,w=576,y=192,h=45).
        ok, detail = click_until_exec(page, 384, 214, "exec='scenario_click'")
        result["chapter_click"] = ok
        if not ok:
            raise RuntimeError("chapter entry did not execute: " + str(detail))

        scenario = ""
        deadline = time.time() + 20
        while time.time() < deadline:
            scenario = page.evaluate("window.__henpriTest.debugScenario()")
            if expected in scenario:
                break
            page.wait_for_timeout(500)
        result["scenario"] = scenario
        result["scenario_ok"] = expected in scenario
        txt = ""
        deadline = time.time() + 20
        while time.time() < deadline:
            txt = page.evaluate("window.__henpriTest.debugText()")
            if txt and txt.strip() and txt.strip() not in ("\u3000", "timeout"):
                break
            page.wait_for_timeout(500)
        result["text"] = txt[:120]
        result["text_ok"] = bool(txt and txt.strip())
        result["errors"] = errors
        result["console_errors"] = console_errors[:5]
        result["ok"] = bool(result["scenario_ok"] and result["text_ok"] and not errors)
    except Exception as exc:
        result["exception"] = str(exc)
        result["errors"] = errors
        result["ok"] = False
    finally:
        context.close()
        browser.close()
    return result


def main():
    pages = [int(x) for x in ONLY.split(",") if x.strip()] or sorted(ROUTES)
    results = []
    with sync_playwright() as p:
        for page_no in pages:
            expected, nav_y = ROUTES[page_no]
            print(f"== route page {page_no} -> {expected} ==", flush=True)
            res = run_route(p, page_no, expected, nav_y)
            print(json.dumps(res, ensure_ascii=False), flush=True)
            results.append(res)
    summary = {"routes": results, "all_ok": all(r.get("ok") for r in results)}
    os.makedirs(os.path.dirname(SUMMARY), exist_ok=True)
    with open(SUMMARY, "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)
    print("SUMMARY", json.dumps(summary, ensure_ascii=False), flush=True)
    print("SUMMARY_FILE", SUMMARY, flush=True)
    return 0 if summary["all_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
