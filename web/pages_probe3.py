#!/usr/bin/env python3
"""Public Pages probe: retry the language button if the first click misses cursor sync."""
from __future__ import annotations

import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))
from playwright.sync_api import sync_playwright  # noqa: E402

URL = os.environ.get("HENPRI_TEST_URL", "https://henpri-online.pages.dev/")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


def enabled_buttons(layers: str) -> list[str]:
    out = []
    for line in layers.splitlines():
        if "500.z.bt." in line and ".0 " in line:
            out.append(line.split(" vis=")[0] + (" ev=1" if " ev=1" in line else " ev=0"))
    return out


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE, headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        page.on("pageerror", lambda e: print("PAGEERROR", str(e)[:200], flush=True))
        for attempt in range(3):
            try:
                page.goto(URL, wait_until="load", timeout=60000)
                break
            except Exception as exc:
                print("goto retry", attempt, str(exc)[:160], flush=True)
                page.wait_for_timeout(3000)
        else:
            raise SystemExit("goto failed")
        page.locator("label.age-row").click()
        page.click("#start-button")
        t0 = time.time()
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=300000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=600000)
        print(f"first frame after {time.time() - t0:.0f}s", flush=True)
        page.wait_for_timeout(2000)
        box = page.locator("#game-canvas").bounding_box()

        def click_stage(x, y):
            page.mouse.click(box["x"] + x / 1600.0 * box["width"], box["y"] + y / 900.0 * box["height"])

        l0 = page.evaluate("window.__henpriTest.debugLayers('')")
        print("before", enabled_buttons(l0), flush=True)
        click_stage(802, 418)
        page.wait_for_timeout(2000)
        l1 = page.evaluate("window.__henpriTest.debugLayers('')")
        print("after click1", enabled_buttons(l1), "logs", page.evaluate("window.__henpriTest.logs()")[-2:], flush=True)
        if "500.z.bt.5.0 ev=1" not in enabled_buttons(l1):
            page.wait_for_timeout(1000)
            click_stage(802, 418)
            page.wait_for_timeout(2000)
            l1 = page.evaluate("window.__henpriTest.debugLayers('')")
            print("after click2", enabled_buttons(l1), "logs", page.evaluate("window.__henpriTest.logs()")[-2:], flush=True)
        if "500.z.bt.5.0 ev=1" in enabled_buttons(l1):
            click_stage(802, 626)
            print("clicked confirm", flush=True)
        t1 = time.time()
        title = False
        while time.time() - t1 < 200:
            layers = page.evaluate("window.__henpriTest.debugLayers('')")
            if "500.d.1.0" in layers:
                title = True
                break
            page.wait_for_timeout(700)
        print("title", title, "after", round(time.time() - t1), "s", flush=True)
        print("tail logs", page.evaluate("window.__henpriTest.logs()")[-6:], flush=True)
        if title:
            page.wait_for_timeout(4000)
            click_stage(238, 845)
            t2 = time.time()
            text = ""
            while time.time() - t2 < 180:
                text = page.evaluate("window.__henpriTest.debugText()")
                if text:
                    break
                page.wait_for_timeout(700)
            print("chapter text after", round(time.time() - t2), "s", repr(text[:70]), flush=True)
            page.wait_for_timeout(1000)
            a = page.evaluate("window.__henpriTest.status()")["workerTicks"]
            page.wait_for_timeout(2000)
            b = page.evaluate("window.__henpriTest.status()")["workerTicks"]
            print("ticks", round((b - a) / 2.0, 1), "per s", flush=True)
        browser.close()
        return 0 if title else 2


if __name__ == "__main__":
    raise SystemExit(main())
