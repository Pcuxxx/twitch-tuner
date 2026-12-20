#!/usr/bin/env python3
"""Create a repeatable, install-ready ZIP for the Edge/Chromium extension."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
EXCLUDE_DIRS = {".git", ".github", "dist", "scripts", "tests", "node_modules", "store-assets"}
EXCLUDE_FILES = {".gitignore", ".editorconfig"}


def main() -> None:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    DIST.mkdir(exist_ok=True)
    archive = DIST / f"Twitch-Tuner-v{version}.zip"
    if archive.exists():
        archive.unlink()

    files = sorted(
        path for path in ROOT.rglob("*")
        if path.is_file()
        and not any(part in EXCLUDE_DIRS for part in path.relative_to(ROOT).parts)
        and path.name not in EXCLUDE_FILES
        and path != archive
    )

    with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9) as bundle:
        for path in files:
            relative = path.relative_to(ROOT).as_posix()
            name = f"Twitch-Tuner/{relative}"
            info = ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)

    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    checksum = DIST / "SHA256SUMS.txt"
    checksum.write_text(f"{digest}  {archive.name}\n", encoding="utf-8")

    with ZipFile(archive) as bundle:
        bad = bundle.testzip()
        if bad:
            raise SystemExit(f"ZIP check failed at {bad}")
        names = set(bundle.namelist())
        if "Twitch-Tuner/manifest.json" not in names:
            raise SystemExit("The archive does not contain Twitch-Tuner/manifest.json")

    print(f"Created: {archive}")
    print(f"Size: {archive.stat().st_size:,} bytes")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    main()
