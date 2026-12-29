#!/usr/bin/env python3
"""Apply the HENPRI font-lazy content patch to web/assets/HENPRI.pfs.060.

The effective table/database lives in HENPRI.pfs.060 (the last patch volume).
Changing `fontmax=10` to the equal-length `fontmax=0 ` stops base_fontcache()
from preloading all ten font sets (~107 MiB in the first-screen footprint).
Fonts still exist in the PFS archives and are loaded by the engine on demand.

The original game file is never edited: if the target is still a hardlink,
this script first replaces the target path with an independent copy.
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE.parent
TARGET = WEB / "assets" / "HENPRI.pfs.060"
OLD = b"fontmax=10"
NEW = b"fontmax=0 "


def main() -> int:
    data = TARGET.read_bytes()
    if NEW in data and OLD not in data:
        print("already patched:", TARGET)
        return 0
    count = data.count(OLD)
    if count != 1:
        raise SystemExit(f"expected exactly one {OLD!r} marker, found {count}")
    if os.stat(TARGET).st_nlink > 1:
        temp = TARGET.with_name(TARGET.name + ".fontlazy.tmp")
        shutil.copyfile(TARGET, temp)
        os.remove(TARGET)  # remove this link only; other hardlinks keep the original inode
        os.replace(temp, TARGET)
    patched = data.replace(OLD, NEW)
    TARGET.write_bytes(patched)
    print(f"patched {TARGET}: {OLD!r} -> {NEW!r}; {count} occurrence(s)")
    print("original HENPRI HENPRI.pfs.060 was not modified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
