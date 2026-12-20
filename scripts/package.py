#!/usr/bin/env python3
"""Build the single-folder ZIP used for manual Chromium extension installation."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"

# Runtime files and required third-party notices are shipped. Other docs,
# CI files, store drafts and development scripts stay out of the install archive.
RUNTIME_FILES = {
    "manifest.json",
    "background.js",
    "content.js",
    "page-bridge.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "styles.css",
    "features.js",
    "features.css",
    "workspace.html",
    "workspace.js",
    "workspace.css",
    "emotes.js",
    "twitch-adblock.js",
    "THIRD_PARTY_NOTICES.md",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
}


def main() -> None:
    manifest_path = ROOT / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = manifest.get("version")
    if not isinstance(version, str):
        raise SystemExit("manifest.json does not contain a valid version.")

    for relative in sorted(RUNTIME_FILES):
        if not (ROOT / relative).is_file():
            raise SystemExit(f"Required runtime file is missing: {relative}")

    archive = DIST / f"Twitch-Tuner-v{version}.zip"
    DIST.mkdir(parents=True, exist_ok=True)
    if archive.exists():
        archive.unlink()

    with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9) as bundle:
        # Explicit directory entry makes the single install folder visible in
        # archive managers instead of presenting a loose collection of files.
        folder = ZipInfo("Twitch-Tuner/", date_time=(2020, 1, 1, 0, 0, 0))
        folder.compress_type = ZIP_DEFLATED
        folder.external_attr = (0o40755 << 16) | 0x10
        bundle.writestr(folder, b"")

        for relative in sorted(RUNTIME_FILES):
            path = ROOT / relative
            name = f"Twitch-Tuner/{relative}"
            info = ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)

    with ZipFile(archive) as bundle:
        bad = bundle.testzip()
        if bad:
            raise SystemExit(f"ZIP integrity check failed at {bad}")

        names = bundle.namelist()
        top_level = {name.split("/", 1)[0] for name in names}
        if top_level != {"Twitch-Tuner"}:
            raise SystemExit(f"Unexpected ZIP root entries: {sorted(top_level)}")
        if "Twitch-Tuner/" not in names:
            raise SystemExit("The ZIP must contain an explicit Twitch-Tuner/ folder entry.")
        if "Twitch-Tuner/manifest.json" not in names:
            raise SystemExit("manifest.json must be inside Twitch-Tuner/.")
        if len(names) != len(RUNTIME_FILES) + 1:
            raise SystemExit("The ZIP contains unexpected or missing entries.")

        zipped_manifest = json.loads(bundle.read("Twitch-Tuner/manifest.json").decode("utf-8"))
        if zipped_manifest.get("version") != version:
            raise SystemExit("Package version does not match manifest.json.")

    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    checksum = DIST / "SHA256SUMS.txt"
    checksum.write_text(f"{digest}  {archive.name}\n", encoding="utf-8")

    print(f"Created: {archive}")
    print(f"Size: {archive.stat().st_size:,} bytes")
    print(f"Entries: {len(RUNTIME_FILES)} runtime files inside Twitch-Tuner/")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    main()
