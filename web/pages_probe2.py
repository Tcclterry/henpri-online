#!/usr/bin/env python3
"""Public Pages probe: no debugHit, adaptive waits around the language screen."""
from __future__ import annotations

import os
import re
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))
from playwright.sync_api import sync_playwright  # noqa: E402

URL = os.environ.get("HENPRI_TEST_URL", "https://henpri-online.pages.dev/")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


def ev_buttons(layers: str) -> list[str]:
    return [line.split(" vis=")[0] + (" ev=1" if " ev=1" in line else " ev=0")
            for line in layers.splitlines() if "500.z.bt." in line and ".0 " in line]


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE, headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, device_scale_factor=1)
        page = context.new_page()
        counts = {"assets": 0}
        errors: list[str] = []
        context.on("response", lambda r: counts.__setitem__("assets", counts["assets"] + 1) if "/assets/" in r.url else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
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
        print(f"running after {time.time() - t0:.0f}s", flush=True)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=600000)
        print(f"first frame after {time.time() - t0:.0f}s assets={counts['assets']}", flush=True)
        l0 = page.evaluate("window.__henpriTest.debugLayers('')")
        print("language buttons before:", ev_buttons(l0), flush=True)

        box = page.locator("#game-canvas").bounding_box()

        def click_stage(x, y):
            page.mouse.click(box["x"] + x / 1600.0 * box["width"], box["y"] + y / 900.0 * box["height"])

        click_stage(802, 418)
        page.wait_for_timeout(1500)
        l1 = page.evaluate("window.__henpriTest.debugLayers('')")
        print("after language click: layerlen", len(l1), "buttons", ev_buttons(l1), flush=True)
        print("log tail:", repr(page.evaluate("window.__henpriTest.logs()")[-5:]), flush=True)
        click_stage(802, 626)
        print("clicked confirm", flush=True)
        t1 = time.time()
        next_log = 0
        title = False
        while time.time() - t1 < 300:
            layers = page.evaluate("window.__henpriTest.debugLayers('')")
            if "500.d.1.0" in layers:
                title = True
                break
            elapsed = time.time() - t1
            if elapsed >= next_log:
                st = page.evaluate("window.__henpriTest.status()")
                print(f"T+{int(elapsed)}s ticks={st.get('workerTicks')} assets={counts['assets']} "
                      f"title_in_layers={'500.d.1.0' in layers} buttons={ev_buttons(layers)} "
                      f"layerlen={len(layers)}", flush=True)
                next_log = elapsed + 30
            page.wait_for_timeout(700)
        print("TITLE READY", title, "after", f"{time.time() - t1:.0f}s", flush=True)
        print("logs:", repr(page.evaluate("window.__henpriTest.logs()")[-10:]), flush=True)
        print("page errors:", errors[:5], flush=True)
        if title:
            page.wait_for_timeout(4000)
            click_stage(238, 845)
            t2 = time.time()
            last_text = ""
            while time.time() - t2 < 180:
                last_text = page.evaluate("window.__henpriTest.debugText()")
                if last_text:
                    break
                page.wait_for_timeout(700)
            print("chapter text after", f"{time.time() - t2:.0f}s", repr(last_text[:80]), flush=True)
        browser.close()
        return 0 if title else 2


if __name__ == "__main__":
    raise SystemExit(main())
