#!/usr/bin/env python3
"""Build the Cloudflare Workers Static Assets tree for HENPRI.

Every game volume is split into 1 MiB parts.  The Worker's fetch handler
concatenates (or returns the requested slice of) those parts for the original
asset path, so the browser game code stays untouched.

Usage:
  python build_assets.py            # full split (~6.8 GiB of parts on disk)
  python build_assets.py --meta-only  # static shell + chunk metadata only
"""
from __future__ import annotations

import json
import gzip
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE.parent
SITE = WEB / "site"
ASSETS = WEB / "assets"
PUBLIC = HERE / "public"
SRC = HERE / "src"
CHUNK_SIZE = 1024 * 1024
STATIC_SHELL = [
    "index.html",
    "app.js",
    "worker.js",
    "style.css",
    "favicon.svg",
    "henpri.js",
    "scenario-lookahead.json",
]


def copy_static_shell() -> None:
    for name in STATIC_SHELL:
        source = SITE / name
        if not source.is_file():
            raise FileNotFoundError(source)
        shutil.copy2(source, PUBLIC / name)


def main() -> int:
    meta_only = "--meta-only" in sys.argv
    (PUBLIC / "assets").mkdir(parents=True, exist_ok=True)
    if not meta_only:
        # Clear previous generated chunks (this directory is entirely generated).
        for name in ("chunks",):
            target = PUBLIC / name
            if target.exists():
                shutil.rmtree(target)
        source_meta = SRC / "chunk-meta.js"
        if source_meta.exists():
            source_meta.unlink()
    copy_static_shell()
    prefetch_dir = SITE / "prefetch"
    if prefetch_dir.is_dir():
        shutil.copytree(prefetch_dir, PUBLIC / "prefetch", dirs_exist_ok=True)
    shutil.copy2(ASSETS / "manifest.json", PUBLIC / "assets" / "manifest.json")

    manifest = json.loads((ASSETS / "manifest.json").read_text(encoding="utf-8"))
    files: list[tuple[str, Path, int]] = []
    for entry in manifest["files"]:
        path = ASSETS / entry["path"]
        if not path.is_file():
            raise FileNotFoundError(path)
        size = path.stat().st_size
        if size != int(entry["size"]):
            raise RuntimeError(f"size mismatch for {entry['path']}: {size} != {entry['size']}")
        files.append((entry["path"], path, size))

    # The WASM core is 28.39 MiB (> the 25 MiB static-asset per-file limit),
    # so it is also split and served through /henpri.wasm.
    wasm = SITE / "henpri.wasm"
    files.append(("henpri.wasm", wasm, wasm.stat().st_size))

    meta: dict[str, dict[str, object]] = {}
    total_chunks = 0
    for index, (key, source, size) in enumerate(files):
        chunk_id = f"w000" if key == "henpri.wasm" else f"c{index:03d}"
        count = (size + CHUNK_SIZE - 1) // CHUNK_SIZE
        meta[key] = {"id": chunk_id, "size": size, "chunks": count}
        total_chunks += count
        if meta_only:
            continue
        target_dir = PUBLIC / "chunks" / chunk_id
        target_dir.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as handle:
            for part in range(count):
                block = handle.read(CHUNK_SIZE)
                if not block:
                    raise RuntimeError(f"unexpected EOF in {source} at part {part}")
                (target_dir / f"{part:05d}").write_bytes(block)
            if handle.read(1):
                raise RuntimeError(f"trailing bytes in {source}")
        print(f"split {key}: {count} parts ({size} bytes)", flush=True)

    gzip_chunks = None
    if not meta_only and "--gzip" in sys.argv:
        gzip_chunks = {}
        chunk_files = [p for p in (PUBLIC / "chunks").rglob("*") if p.is_file()]
        for chunk in chunk_files:
            if chunk.name.endswith(".gz"):
                continue
            raw = chunk.read_bytes()
            packed = gzip.compress(raw, 6, mtime=0)
            if len(packed) < int(len(raw) * 0.90):
                chunk.with_name(chunk.name + ".gz").write_bytes(packed)
                gzip_chunks[chunk.parent.name + "/" + chunk.name] = len(packed)
        print(f"gzip chunks: {len(gzip_chunks)} / {len(chunk_files)}", flush=True)
        try:
            import brotli
        except ImportError as exc:
            raise RuntimeError(
                "--gzip requires the Python brotli module (pip install brotli)"
            ) from exc
        brotli_count = 0
        for chunk in chunk_files:
            gz_chunk = chunk.with_name(chunk.name + ".gz")
            if not gz_chunk.exists():
                continue
            chunk.with_name(chunk.name + ".br").write_bytes(
                brotli.compress(chunk.read_bytes(), quality=5)
            )
            brotli_count += 1
        print(f"brotli chunks: {brotli_count}", flush=True)

    SRC.mkdir(parents=True, exist_ok=True)
    (SRC / "chunk-meta.js").write_text(
        "// Generated by build_assets.py -- do not edit by hand.\n"
        "export default " + json.dumps(meta, indent=2) + ";\n",
        encoding="utf-8",
    )
    # Pages Advanced Mode needs a single _worker.js in the output directory.
    # Inline the generated metadata so the uploaded Function has no external
    # imports that could be missed by Pages' direct-upload pipeline.
    worker_source = (SRC / "index.js").read_text(encoding="utf-8")
    import_line = 'import META from "./chunk-meta.js";'
    if import_line not in worker_source:
        raise RuntimeError("worker source is missing the chunk-meta import")
    inline_worker = worker_source.replace(
        import_line,
        "const META = " + json.dumps(meta, separators=(",", ":")) + ";",
        1,
    )
    placeholder = "const GZIP_CHUNKS = null;"
    if placeholder not in inline_worker:
        raise RuntimeError("worker source is missing the GZIP_CHUNKS placeholder")
    inline_worker = inline_worker.replace(
        placeholder,
        "const GZIP_CHUNKS = "
        + (json.dumps(gzip_chunks, separators=(",", ":")) if gzip_chunks else "null")
        + ";",
        1,
    )
    (PUBLIC / "_worker.js").write_text(inline_worker, encoding="utf-8")
    total_bytes = sum(size for _, _, size in files)
    print(
        f"build complete: {len(files)} logical files, {total_chunks} chunks, "
        f"{total_bytes} bytes ({total_bytes / (1024 ** 3):.2f} GiB), "
        f"meta_only={meta_only}"
    )
    if not meta_only:
        chunk_files = sum(1 for _ in (PUBLIC / "chunks").rglob("*") if _.is_file())
        print(f"chunk files on disk: {chunk_files}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
