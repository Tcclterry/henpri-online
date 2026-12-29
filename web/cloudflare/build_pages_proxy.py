#!/usr/bin/env python3
"""Build the slim Cloudflare Pages site whose Function proxies GitHub Release assets."""
from __future__ import annotations

import json
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE.parent
SITE = WEB / "site"
ASSETS = WEB / "assets"
PUBLIC = HERE / "public"
TEMPLATE = HERE / "src" / "github-proxy.template.js"
STATIC_SHELL = [
    "index.html",
    "app.js",
    "worker.js",
    "style.css",
    "favicon.svg",
    "henpri.js",
]


def main() -> int:
    manifest = json.loads((ASSETS / "manifest.json").read_text(encoding="utf-8"))
    sizes = {entry["path"]: int(entry["size"]) for entry in manifest["files"]}
    for entry in manifest["files"]:
        actual = (ASSETS / entry["path"]).stat().st_size
        if actual != sizes[entry["path"]]:
            raise RuntimeError(f"size mismatch for {entry['path']}")
    sizes["henpri.wasm"] = (SITE / "henpri.wasm").stat().st_size
    basenames = [Path(key).name for key in sizes]
    if len(set(basenames)) != len(basenames):
        raise RuntimeError("two logical assets share a basename; release URLs would collide")

    if PUBLIC.exists():
        shutil.rmtree(PUBLIC)
    (PUBLIC / "assets").mkdir(parents=True)
    for name in STATIC_SHELL:
        shutil.copy2(SITE / name, PUBLIC / name)
    shutil.copy2(ASSETS / "manifest.json", PUBLIC / "assets" / "manifest.json")

    template = TEMPLATE.read_text(encoding="utf-8")
    if "__SIZES__" not in template:
        raise RuntimeError("template placeholder missing")
    worker = template.replace("__SIZES__", json.dumps(sizes, separators=(",", ":")), 1)
    (PUBLIC / "_worker.js").write_text(worker, encoding="utf-8")
    print(f"built Pages proxy: {len(sizes)} GitHub Release assets, {sum(sizes.values())} bytes")
    print(f"public files: {sum(1 for _ in PUBLIC.rglob('*') if _.is_file())}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
