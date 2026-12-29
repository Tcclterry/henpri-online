#!/usr/bin/env python3
"""Test the HENPRI save export/import buttons against the running web build."""
import base64
import json
import os
import sys
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "toolchain", "py"))

from playwright.sync_api import sync_playwright

from test_hosted import URL, EDGE, click_stage, wait_for_screen, wait_for_title, wait_for_text

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test-output")
EXPORT_FILE = os.path.join(OUT, "save-export-test.json")
IMPORT_FILE = os.path.join(OUT, "save-import-probe.json")


def main() -> int:
    os.makedirs(OUT, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=EDGE,
            headless=True,
            args=["--enable-webgl", "--ignore-gpu-blocklist", "--disable-features=msEdgeFirstRunExperience"],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 1120}, accept_downloads=True)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(URL, wait_until="load", timeout=60000)
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        page.locator("label.age-row").click()
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest.status().running", timeout=300000)
        page.wait_for_function("document.getElementById('stage-overlay').hidden", timeout=420000)
        screen = wait_for_screen(page, 40)
        print("first screen:", screen)
        page.wait_for_timeout(2000)
        click_stage(page, 802, 418)
        page.wait_for_timeout(2000)
        click_stage(page, 802, 626)
        if not wait_for_title(page, 120):
            raise RuntimeError("title did not appear")
        page.wait_for_timeout(4500)
        click_stage(page, 238, 845)
        text = wait_for_text(page, 120)
        print("chapter text:", repr(text[:50]))
        if not text:
            raise RuntimeError("chapter text did not appear")

        page.wait_for_timeout(1200)
        page.keyboard.press("F1")
        page.wait_for_timeout(3500)
        saves = page.evaluate("window.__henpriTest.debugSaves()")
        print("savedata:", saves.replace("\n", " | "))
        if not saves.strip():
            raise RuntimeError("F1 did not write any save files")

        export_button = page.locator("#save-export-button")
        if export_button.is_disabled():
            raise RuntimeError("export button stayed disabled after the game started")
        with page.expect_download(timeout=30000) as download_info:
            export_button.click()
        download = download_info.value
        download.save_as(EXPORT_FILE)
        bundle = json.load(open(EXPORT_FILE, encoding="utf-8"))
        print("exported file:", download.suggested_filename, "format:", bundle.get("format"), "version:", bundle.get("version"))
        print("bundle files:", [(item["name"], len(base64.b64decode(item["bytes"]))) for item in bundle.get("files", [])])
        if bundle.get("format") != "henpri-save-bundle" or not bundle.get("files"):
            raise RuntimeError("export JSON bundle is missing expected structure")

        bundle["files"].append({
            "name": "import-probe.txt",
            "bytes": base64.b64encode(b"henpri save import probe\n").decode("ascii"),
        })
        with open(IMPORT_FILE, "w", encoding="utf-8") as handle:
            json.dump(bundle, handle)

        page.on("dialog", lambda dialog: dialog.accept())
        with page.expect_navigation(timeout=90000):
            page.set_input_files("#save-import-input", IMPORT_FILE)
        page.wait_for_function("window.__henpriTest && window.__henpriTest.status", timeout=15000)
        print("reloaded after import:", page.evaluate("window.__henpriTest.status().mode"))

        # Start the runtime again to access FS via debugSaves().
        page.locator("label.age-row").click()
        page.click("#start-button")
        page.wait_for_function("window.__henpriTest.status().running", timeout=300000)
        wait_for_title(page, 120)
        saves_after = page.evaluate("window.__henpriTest.debugSaves()")
        print("savedata after import:", saves_after.replace("\n", " | "))
        if "import-probe.txt" not in saves_after:
            raise RuntimeError("import probe file was not written to the browser save directory")
        print("page errors:", errors)
        browser.close()
    print("SAVE EXPORT/IMPORT OK")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
