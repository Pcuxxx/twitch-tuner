#!/usr/bin/env python3
"""Build a Microsoft Edge Add-ons package with manifest.json at ZIP root."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"

RUNTIME_FILES = {
    "manifest.json",
    "background.js",
    "content.js",
    "page-bridge.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "styles.css",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
    "icons/twitch-tuner.svg",
}


def main() -> None:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]

    if manifest.get("optional_host_permissions"):
        raise SystemExit("Store package must not request optional GitHub API access.")
    if "activeTab" in manifest.get("permissions", []):
        raise SystemExit("Store package still requests unused activeTab permission.")

    for relative in sorted(RUNTIME_FILES):
        if not (ROOT / relative).is_file():
            raise SystemExit(f"Required runtime file is missing: {relative}")

    archive = DIST / f"Twitch-Tuner-Edge-Addons-v{version}.zip"
    DIST.mkdir(parents=True, exist_ok=True)
    if archive.exists():
        archive.unlink()

    with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9) as bundle:
        for relative in sorted(RUNTIME_FILES):
            path = ROOT / relative
            info = ZipInfo(relative, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)

    with ZipFile(archive) as bundle:
        bad = bundle.testzip()
        if bad:
            raise SystemExit(f"ZIP integrity check failed at {bad}")
        names = set(bundle.namelist())
        if "manifest.json" not in names:
            raise SystemExit("manifest.json must be at the ZIP root.")
        if any(name.startswith("Twitch-Tuner/") for name in names):
            raise SystemExit("Store package must not contain an extra top-level folder.")
        if any(name.startswith((".github/", "scripts/", "store-assets/")) for name in names):
            raise SystemExit("Store package contains developer-only files.")
        zipped_manifest = json.loads(bundle.read("manifest.json").decode("utf-8"))
        if zipped_manifest.get("version") != version:
            raise SystemExit("Package version mismatch.")
        if zipped_manifest.get("optional_host_permissions"):
            raise SystemExit("The packaged manifest still requests GitHub access.")

    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    checksum = DIST / f"Twitch-Tuner-Edge-Addons-v{version}.sha256"
    checksum.write_text(f"{digest}  {archive.name}\n", encoding="utf-8")

    print(f"Created: {archive}")
    print(f"Size: {archive.stat().st_size:,} bytes")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    main()
