#!/usr/bin/env python3
"""Verify that the browser-native port persists its save directory in IndexedDB.

First run goes through language selection -> brand reel -> title -> chapter 1.
The page is then reloaded in the same browser context and the same folder is
selected again.  A persisted system.dat should skip the language selector.
"""
from __future__ import annotations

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


def stage_client(page, x, y):
    box = page.locator("#game-canvas").bounding_box()
    return box["x"] + x / 1600.0 * box["width"], box["y"] + y / 900.0 * box["height"]


def click_stage(page, x, y):
    cx, cy = stage_client(page, x, y)
    page.mouse.click(cx, cy)


def start_runtime(page):
    page.locator("label.age-row").click()
    page.set_input_files("#folder-input", GAME_DIR, timeout=120000)
    page.click("#start-button")
    page.wait_for_function("window.__henpriTest && window.__henpriTest.status().running", timeout=120000)


def wait_for_screen(page, timeout=40):
    """Return 'language', 'title', or 'timeout' based on live layer ids."""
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
        if text and text.strip() and text.strip() != "\u3000":
            return text
        page.wait_for_timeout(500)
    return ""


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
        start_runtime(page)
        screen = wait_for_screen(page, 12)
        print("first launch screen:", screen)
        if screen != "language":
            raise RuntimeError("expected the first-run language selector")
        click_stage(page, 802, 418)  # Simplified Chinese
        page.wait_for_timeout(1200)
        click_stage(page, 802, 626)  # confirm language
        title_ready = wait_for_title(page, 40)
        print("after language selection: title ready =", title_ready)
        if not title_ready:
            raise RuntimeError("title did not appear after language selection")
        page.wait_for_timeout(4500)  # let the title entrance settle
        click_stage(page, 238, 845)  # bt_start
        text = wait_for_text(page, 15)
        print("first chapter message:", repr(text[:80]))
        if not text:
            raise RuntimeError("chapter 1 dialogue did not appear")
        page.wait_for_timeout(1000)

        # F1 is the game's quick-save key in HENPRI's keyconfig.  This also
        # exercises the real save path (thumbnail + slot + system.dat), instead
        # of only calling the host flush helper.
        page.keyboard.press("F1")
        page.wait_for_timeout(3500)

        saves = page.evaluate("window.__henpriTest.debugSaves()")
        print("savedata after quick save:\n" + saves)
        if not saves.strip():
            raise RuntimeError("no save files were written to the IDBFS save directory")

        # Reload in the same browser context (same IndexedDB origin) and start
        # the game again.  The language screen must no longer be shown.
        page.reload(wait_until="load", timeout=60000)
        start_runtime(page)
        page.wait_for_timeout(2000)
        print("status after reload:", page.evaluate("window.__henpriTest.status()"))
        early_layers = page.evaluate("window.__henpriTest.debugLayers('500.z.bt')")
        if "500.z.bt." in early_layers:
            raise RuntimeError("language/config did not persist: language selector appeared after reload")
        if not wait_for_title(page, 40):
            raise RuntimeError("title did not appear after reload")
        saves2 = page.evaluate("window.__henpriTest.debugSaves()")
        print("savedata after reload:\n" + saves2)
        page.screenshot(path=os.path.join(ROOT, "web", "test-output", "20-reload-title.png"), full_page=True)
        browser.close()
    print("PERSISTENCE OK")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
