#!/usr/bin/env python3
"""Losslessly subset the bundled fonts to the characters the game text uses.

This modifies a copy of web/assets/HENPRI.pfs (never the original game):
- collect the union of characters from all .ast/.lua/.tbl/.csv/.iet/.ini/.txt
  entries in all HENPRI.pfs* volumes; always add printable ASCII
- subset every .ttf/.otf entry with fontTools, keeping all layout features
- write the smaller font in place, zero the trailing bytes, and update only the
  PF6 record's size field; offsets stay unchanged.

Usage: python subset_fonts.py [--apply]
Without --apply it is a dry run and writes no files.
"""
from __future__ import annotations

import io
import os
import shutil
import struct
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

HERE = Path(__file__).resolve().parent
WEB = HERE.parent
ASSETS = WEB / "assets"
BASE = ASSETS / "HENPRI.pfs"
TEXT_EXTS = {".ast", ".lua", ".tbl", ".csv", ".iet", ".ini", ".txt"}
FONT_EXTS = {".ttf", ".otf"}
VOLUMES = sorted(p for p in ASSETS.glob("HENPRI.pfs*") if p.is_file())


def read_entries(path: Path):
    """Return (name, offset, size, size_field_offset) for each PF6 record."""
    with path.open("rb") as handle:
        header = handle.read(11)
        if header[:3] != b"pf6":
            return []
        index_size = struct.unpack_from("<I", header, 3)[0]
        count = struct.unpack_from("<I", header, 7)[0]
        handle.seek(11)
        table = handle.read(index_size - 4)
    entries = []
    pos = 0
    for _ in range(count):
        if pos + 4 > len(table):
            break
        name_len = struct.unpack_from("<I", table, pos)[0]
        record_start = pos
        pos += 4
        if pos + name_len + 12 > len(table):
            break
        name = table[pos:pos + name_len].decode("cp932", "replace")
        pos += name_len
        # pad4, offset4, size4; the size field is the final uint32
        size_field_pos = record_start + 4 + name_len + 8
        pad, offset, size = struct.unpack_from("<III", table, pos)
        pos += 12
        entries.append((name, offset, size, 11 + size_field_pos))
    return entries


def collect_chars() -> set[int]:
    codes = set(range(0x20, 0x7F))
    for path in VOLUMES:
        with path.open("rb") as handle:
            for name, offset, size, _ in read_entries(path):
                if os.path.splitext(name)[1].lower() not in TEXT_EXTS:
                    continue
                handle.seek(offset)
                data = handle.read(size)
                for ch in data.decode("utf-8", "ignore"):
                    codes.add(ord(ch))
    return codes


def subset_font(data: bytes, codes: set[int]) -> bytes:
    font = TTFont(io.BytesIO(data), lazy=True)
    options = subset.Options()
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.name_legacy = True
    options.name_languages = ["*"]
    options.notdef_outline = True
    options.recalc_bounds = True
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=codes)
    subsetter.subset(font)
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()


def main() -> int:
    apply = "--apply" in sys.argv
    codes = collect_chars()
    print(f"character set: {len(codes)} codepoints")
    entries = read_entries(BASE)
    fonts = [(name, offset, size, field) for name, offset, size, field in entries
             if os.path.splitext(name)[1].lower() in FONT_EXTS]
    print(f"fonts in HENPRI.pfs: {len(fonts)}, total {sum(x[2] for x in fonts) / 1048576:.1f} MiB")

    temp = BASE.with_name(BASE.name + ".fontsubset.tmp")
    if apply:
        # Break a hardlink before editing: original game file must stay intact.
        shutil.copyfile(BASE, temp)
        work = temp
    else:
        work = BASE

    source = work.open("rb")
    rewritten = []
    new_total = 0
    try:
        for name, offset, size, field in fonts:
            source.seek(offset)
            data = source.read(size)
            try:
                smaller = subset_font(data, codes)
            except Exception as exc:
                print(f"skip {name}: {type(exc).__name__}: {exc}")
                rewritten.append((name, size, size, "skipped"))
                new_total += size
                continue
            if len(smaller) >= size:
                rewritten.append((name, size, size, "not smaller"))
                new_total += size
                continue
            if apply:
                source.close()
                with work.open("r+b") as handle:
                    handle.seek(offset)
                    handle.write(smaller)
                    remaining = size - len(smaller)
                    zero = b"\0" * min(remaining, 1048576)
                    written = 0
                    while written < remaining:
                        chunk = zero[:min(len(zero), remaining - written)]
                        handle.write(chunk)
                        written += len(chunk)
                    handle.seek(field)
                    handle.write(struct.pack("<I", len(smaller)))
                source = work.open("rb")
            rewritten.append((name, size, len(smaller), "subset"))
            new_total += len(smaller)
    finally:
        source.close()

    for name, old, new, status in sorted(rewritten, key=lambda x: -(x[1] - x[2])):
        if status == "subset":
            print(f"{old / 1048576:6.2f} -> {new / 1048576:5.2f} MiB  {name}")
    print(f"total fonts: {sum(x[1] for x in rewritten) / 1048576:.1f} MiB -> {new_total / 1048576:.1f} MiB")
    print("skipped:", [x[0] for x in rewritten if x[3] == "skipped"][:20])

    if apply:
        os.remove(BASE)
        os.replace(temp, BASE)
        print("applied to HENPRI.pfs; original game file was not modified")
    else:
        print("dry run only; pass --apply to modify web/assets/HENPRI.pfs")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
