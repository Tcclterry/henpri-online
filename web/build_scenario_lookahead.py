#!/usr/bin/env python3
"""Build the .ast -> resources -> PFS chunk index for script-aware preloading.

The game exposes the current .ast (scr.ip.file/block/count).  This script turns
each block's resource tags (bg/vo/se/bgm/fg/...) into concrete PFS 1MiB chunk
ranges.  The browser worker will use it to prefetch upcoming blocks instead of
relying only on a recorded click trace.
"""
from __future__ import annotations

import collections
import json
import os
import re
import struct
from pathlib import Path

WEB = Path(__file__).resolve().parent
ASSETS = WEB / "assets"
STATIC = WEB / "static"
SITE = WEB / "site"
OUT_NAME = "scenario-lookahead.json"
CHUNK = 1048576

# Tags whose file= attribute names a real PFS resource (or another .ast).
RESOURCE_TAGS = {
    "bg", "se", "bgm", "vo", "lvo", "movie", "scene", "excall", "evset",
    "select", "selback", "brandlogo", "fg", "mbgm", "chmbgm",
}
# BGM files are stored as hprison_bgm23_a/b, while scripts say bgm23.
BGM_TAGS = {"bgm", "mbgm", "chmbgm"}
FG_IMAGE_KEYS = {"file", "brow", "eyes", "lips", "head", "bang", "hoho",
                 "ex01", "ex02", "ex03", "ex04", "scolor"}


def read_index(path: Path):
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
        pos += 4
        if pos + name_len + 12 > len(table):
            break
        name = table[pos:pos + name_len].decode("cp932", "replace").replace("\\", "/")
        pos += name_len
        pad, offset, size = struct.unpack_from("<III", table, pos)
        pos += 12
        entries.append((name, offset, size))
    return entries


def main() -> int:
    manifest = json.loads((ASSETS / "manifest.json").read_text(encoding="utf-8"))
    volume_order = [item["path"] for item in manifest["files"] if item["path"].startswith("HENPRI.pfs")]
    effective = {}
    for volume in volume_order:
        for name, offset, size in read_index(ASSETS / volume):
            effective[(name.lower())] = (volume, name, offset, size)

    by_stem = collections.defaultdict(list)
    for volume, name, offset, size in effective.values():
        stem = os.path.splitext(os.path.basename(name))[0].lower()
        by_stem[stem].append((volume, name, offset, size))

    # Resolve all AST files (effective copies), including both the normal and
    # the "_allage" variants.  scr.ip.file has no suffix, so both are aliases
    # of the same scenario key.
    ast_entries = [item for item in effective.values() if item[1].lower().endswith(".ast")]
    print(f"effective entries {len(effective)}, ast files {len(ast_entries)}")

    scripts = {}  # key -> blocks

    def merge_script(key, blocks):
        target = scripts.setdefault(key, {})
        for block, info in blocks.items():
            cur = target.get(block)
            if not cur:
                target[block] = info
            else:
                cur["tasks"].extend(info["tasks"])
                cur.setdefault("visualTasks", []).extend(info.get("visualTasks", []))
                if info.get("next") and not cur.get("next"):
                    cur["next"] = info["next"]
                if info.get("excall") and not cur.get("excall"):
                    cur["excall"] = info["excall"]

    block_re = re.compile(r'^\s*(?:\["([^"]+)"\]|(block_[A-Za-z0-9_]+))\s*=\s*\{', re.M)
    tag_re = re.compile(r'\{\s*"([A-Za-z0-9_]+)"\s*([^\n]*?)\}', re.M)
    attr_re = re.compile(r'([A-Za-z0-9_]+)="([^"]+)"')
    next_re = re.compile(r'\blinknext="([^"]+)"')
    excall_re = re.compile(r'\{\s*"excall"[^\n]*?file="([^"]+)"')

    all_codes = collections.Counter()
    unresolved = collections.Counter()

    for volume, name, off, sz in ast_entries:
        with (ASSETS / volume).open("rb") as handle:
            handle.seek(off)
            text = handle.read(sz).decode("utf-8", "replace")

        matches = list(block_re.finditer(text))
        blocks = {}
        for index, match in enumerate(matches):
            block = match.group(1) or match.group(2)
            end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
            section = text[match.end():end]
            entries_for_block = set()
            visual_entries = set()
            for tm in tag_re.finditer(section):
                tag = tm.group(1)
                if tag not in RESOURCE_TAGS:
                    continue
                path_match = re.search(r'\bpath="([^"]+)"', tm.group(2))
                path_hint = path_match.group(1).lstrip(":").strip("/").lower() if path_match else ""
                # Not only file=: fg tags put eye/brow/head/lips parts in
                # separate attributes, and mbgm can list two BGM names.
                for am in attr_re.finditer(tm.group(2)):
                    if tag == "fg" and am.group(1) not in FG_IMAGE_KEYS:
                        continue
                    token = am.group(2)
                    for part in token.split(","):
                        key = part.strip().lower()
                        if not key:
                            continue
                        if tag in BGM_TAGS:
                            # e.g. bgm23 -> sound/bgm/hprison_bgm23_a.ogg / _b.ogg
                            candidates = []
                            for stem, records in by_stem.items():
                                if key in stem:
                                    candidates.extend(records)
                        else:
                            candidates = by_stem.get(key, [])
                        if not candidates:
                            unresolved[f"{tag}:{part}"] += 1
                            continue
                        if tag == "fg" and path_hint:
                            narrowed = [rec for rec in candidates if path_hint in rec[1].lower()]
                            if narrowed:
                                candidates = narrowed
                        for volume2, name2, offset2, size2 in candidates:
                            # The Web build has no video decoder.  Do not put
                            # .ogv bytes into gate/prefetch tasks: reaching the
                            # tag would otherwise wait for and synchronously
                            # read megabytes of a video we can only skip.
                            if name2.lower().endswith(".ogv"):
                                continue
                            entry = (volume2, offset2 // CHUNK,
                                     (offset2 + size2 - 1) // CHUNK - offset2 // CHUNK + 1)
                            entries_for_block.add(entry)
                            if name2.lower().startswith((
                                "image/bg/", "image/cg/", "image/anime/",
                                "image/ev/", "movie/",
                            )):
                                visual_entries.add(entry)
                all_codes[tag] += 1
            # Merge adjacent chunks per volume.
            grouped = collections.defaultdict(list)
            for volume2, start, count in entries_for_block:
                grouped[volume2].append((start, count))
            tasks = []
            for volume2, ranges in grouped.items():
                ranges.sort()
                i = 0
                while i < len(ranges):
                    start, count = ranges[i]
                    i += 1
                    while i < len(ranges) and ranges[i][0] == start + count and count < 16:
                        count += ranges[i][1]
                        i += 1
                    tasks.append([volume2, start, count])
            visual_grouped = collections.defaultdict(list)
            for volume2, start, count in visual_entries:
                visual_grouped[volume2].append((start, count))
            visual_tasks = []
            for volume2, ranges in visual_grouped.items():
                ranges.sort()
                i = 0
                while i < len(ranges):
                    start, count = ranges[i]
                    i += 1
                    while i < len(ranges) and ranges[i][0] == start + count and count < 16:
                        count += ranges[i][1]
                        i += 1
                    visual_tasks.append([volume2, start, count])
            nm = next_re.search(section)
            em = excall_re.search(section)
            blocks[block] = {
                "tasks": tasks,
                "visualTasks": visual_tasks,
                "next": nm.group(1) if nm else None,
                "excall": em.group(1).lower().removesuffix(".ast") if em else None,
            }

        # Source order fallback for scripts that omit linknext.
        for index, (block, info) in enumerate(blocks.items()):
            if not info.get("next") and index + 1 < len(blocks):
                info["next"] = list(blocks.keys())[index + 1]

        stem = os.path.splitext(os.path.basename(name))[0]
        merge_script(stem, blocks)
        if stem.endswith("_allage"):
            merge_script(stem[:-7], blocks)

    # Drop empty tasks? Keep all blocks so linknext traversal still works.
    for key, blocks in scripts.items():
        for info in blocks.values():
            unique = {}
            for task in info["tasks"]:
                unique[tuple(task)] = task
            info["tasks"] = list(unique.values())
            unique_visual = {}
            for task in info.get("visualTasks", []):
                unique_visual[tuple(task)] = task
            info["visualTasks"] = list(unique_visual.values())

    # A few resources read around chapter 1 are not tied to .ast tags (movie
    # cut-in, rule UI, a few CG/voice files).  They were captured from the real
    # browser read trace; keep them as small session extras checked by the gate.
    extras = [
        ["movie/kox4IKHmW1.dat", 0, 7],
        ["HENPRI.pfs.013", 49, 1],
        ["HENPRI.pfs", 512, 1],
        ["HENPRI.pfs", 556, 3],
    ]
    payload = {"scripts": scripts, "extras": extras}
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    for folder in (STATIC, SITE):
        folder.mkdir(parents=True, exist_ok=True)
        (folder / OUT_NAME).write_text(raw, encoding="utf-8")

    n_blocks = sum(len(v) for v in scripts.values())
    n_tasks = sum(len(b["tasks"]) for v in scripts.values() for b in v.values())
    print(f"scripts {len(scripts)} blocks {n_blocks} tasks {n_tasks} json {len(raw) / 1024 / 1024:.2f} MiB")
    print("resource tags:", all_codes.most_common())
    print("unresolved top:", unresolved.most_common(20))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
