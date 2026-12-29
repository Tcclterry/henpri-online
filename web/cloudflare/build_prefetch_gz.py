#!/usr/bin/env python3
"""Compress the first-chapter Range prefetch groups as standalone gzip files.

Prefix groups p00.gz... cover the language screen / first frame (32 MiB raw,
~18 MiB gzip).  Background groups r00.gz... cover the rest of chapter 1
(60 MiB raw, ~50 MiB gzip).  The Worker expands them with DecompressionStream
before filling Emscripten's chunk cache.  Normal on-demand Range requests are
untouched.
"""
from __future__ import annotations

import gzip
import json
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE.parent
ASSETS = WEB / "assets"
CLOUDFLARE_PREFIX = HERE / "public" / "prefetch"
SITE_PREFIX = WEB / "site" / "prefetch"
CHUNK = 1048576
GROUPS = [
    ("prefix", HERE / "boot-prefix.json", "p"),
    ("rest", HERE / "boot-rest.json", "r"),
]


def main() -> int:
    CLOUDFLARE_PREFIX.mkdir(parents=True, exist_ok=True)
    SITE_PREFIX.mkdir(parents=True, exist_ok=True)
    for label, source, stem in GROUPS:
        groups = json.loads(source.read_text(encoding="utf-8"))
        raw_total = 0
        gz_total = 0
        for index, (name, start, count) in enumerate(groups):
            path = ASSETS / name
            offset = start * CHUNK
            # A group may cover the final, partial 1MiB block of a file (the
            # movie .dat files are not a whole number of MiB).  The Worker
            # clamps expected bytes to the file size, so the gzip builder must
            # do the same.
            length = min(count * CHUNK, path.stat().st_size - offset)
            if length <= 0:
                raise RuntimeError(f"group starts past EOF: {label} {index} {name} {start}")
            with path.open("rb") as handle:
                handle.seek(offset)
                block = handle.read(length)
            if len(block) != length:
                raise RuntimeError(f"short read for {label} group {index}: {name} {start} {count}")
            compressed = gzip.compress(block, compresslevel=9, mtime=0)
            if gzip.decompress(compressed) != block:
                raise RuntimeError(f"gzip verification failed for {label} group {index}")
            filename = f"{stem}{index:02d}.gz"
            (CLOUDFLARE_PREFIX / filename).write_bytes(compressed)
            shutil.copy2(CLOUDFLARE_PREFIX / filename, SITE_PREFIX / filename)
            raw_total += len(block)
            gz_total += len(compressed)
        print(f"{label}: {len(groups)} groups, raw {raw_total} bytes ({raw_total / CHUNK:.0f} MiB), "
              f"gzip {gz_total} bytes ({gz_total / CHUNK:.1f} MiB), ratio {raw_total / gz_total:.2f}x")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
