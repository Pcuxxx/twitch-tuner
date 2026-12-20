#!/usr/bin/env python3
"""Lightweight, dependency-free sanity checks for Twitch Tuner."""
from __future__ import annotations

import json
import re
import subprocess
import zipfile
import sys
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class IdCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        element_id = values.get("id")
        if element_id:
            self.ids.append(element_id)


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(1)


def main() -> None:
    manifest_path = ROOT / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001 - show a useful validation error
        fail(f"manifest.json не читается: {exc}")

    if manifest.get("manifest_version") != 3:
        fail("Ожидался Manifest V3")
    version = manifest.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        fail("Версия должна быть в формате X.Y.Z")

    required = ["background.js", "content.js", "popup.html", "popup.js", "popup.css", "styles.css"]
    required += manifest.get("background", {}).values() if isinstance(manifest.get("background"), dict) else []
    for name in required:
        if isinstance(name, str) and not (ROOT / name).is_file():
            fail(f"В манифесте или проекте отсутствует файл: {name}")

    for icon in (manifest.get("icons") or {}).values():
        if not (ROOT / icon).is_file():
            fail(f"Не найдена иконка: {icon}")
    action_icons = (manifest.get("action") or {}).get("default_icon") or {}
    for icon in action_icons.values():
        if not (ROOT / icon).is_file():
            fail(f"Не найдена иконка action: {icon}")

    html_path = ROOT / "popup.html"
    parser = IdCollector()
    parser.feed(html_path.read_text(encoding="utf-8"))
    ids = parser.ids
    duplicates = sorted({item for item in ids if ids.count(item) > 1})
    if duplicates:
        fail(f"Повторяются HTML id: {', '.join(duplicates)}")

    popup_js = (ROOT / "popup.js").read_text(encoding="utf-8")
    referenced_ids = set(re.findall(r'\$\(["\']([^"\']+)["\']\)', popup_js))
    missing_ids = sorted(referenced_ids - set(ids))
    if missing_ids:
        fail(f"popup.js обращается к отсутствующим HTML id: {', '.join(missing_ids)}")

    for required_id in ("exportSettings", "importSettings", "importSettingsFile", "transferStatus"):
        if required_id not in ids:
            fail(f"В popup отсутствует элемент переноса настроек: {required_id}")
    if "SETTINGS_BACKUP_FORMAT" not in popup_js or "sanitizeImportedSettings" not in popup_js:
        fail("Не найдена безопасная система экспорта и импорта настроек")
    if manifest.get("optional_host_permissions"):
        fail("Store package не должен запрашивать необязательный доступ к GitHub API")
    if "activeTab" in (manifest.get("permissions") or []):
        fail("В manifest остался неиспользуемый activeTab")
    if "api.github.com" in popup_js or "chrome.permissions.request" in popup_js:
        fail("В store build остался ручной загрузчик обновлений вместо Edge Add-ons")
    privacy = ROOT / "PRIVACY.md"
    if not privacy.is_file():
        fail("Отсутствует privacy policy для Edge Add-ons")
    if not (ROOT / "STORE_SUBMISSION_RU.md").is_file():
        fail("Отсутствуют материалы листинга Edge Add-ons")

    if "PLAYER_REFRESH_INTERVAL_MS = 3000" not in popup_js:
        fail("Автообновление состояния плеера должно работать с интервалом 3 секунды")
    if "playerUpdatedAt" not in ids or "schedulePlayerPolling" not in popup_js:
        fail("В popup отсутствует индикатор или цикл автообновления состояния плеера")
    if "stopPlayerPolling" not in popup_js or 'window.addEventListener("pagehide"' not in popup_js:
        fail("Опрос плеера должен останавливаться при закрытии popup")
    content_js = (ROOT / "content.js").read_text(encoding="utf-8")
    if "RESOURCE_METRICS_CACHE_MS = 10000" not in content_js or ".slice(-250)" not in content_js:
        fail("Resource Timing диагностика должна кешироваться и ограничивать размер выборки")

    for script in ("background.js", "content.js", "popup.js", "scripts/publish-edge-addons.mjs"):
        try:
            subprocess.run(["node", "--check", str(ROOT / script)], check=True, capture_output=True, text=True)
        except FileNotFoundError:
            fail("Для проверки JavaScript нужен Node.js")
        except subprocess.CalledProcessError as exc:
            fail(f"Синтаксическая ошибка в {script}: {exc.stderr.strip()}")

    # Build and inspect the Store ZIP: manifest.json must be at the archive root.
    try:
        subprocess.run([sys.executable, str(ROOT / "scripts/package_store.py")], check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        fail(f"Не удалось собрать ZIP для Edge Add-ons: {exc.stderr.strip()}")
    store_zip = ROOT / "dist" / f"Twitch-Tuner-Edge-Addons-v{version}.zip"
    try:
        with zipfile.ZipFile(store_zip) as archive:
            names = set(archive.namelist())
            if "manifest.json" not in names or any(name.startswith("Twitch-Tuner/") for name in names):
                fail("В ZIP для Edge Add-ons manifest.json должен находиться в корне")
            zipped_manifest = json.loads(archive.read("manifest.json").decode("utf-8"))
            if zipped_manifest.get("version") != version:
                fail("Версия в ZIP для Edge Add-ons не совпадает с manifest.json")
            if zipped_manifest.get("optional_host_permissions"):
                fail("ZIP для Edge Add-ons содержит необязательное разрешение")
    except (OSError, zipfile.BadZipFile, KeyError) as exc:
        fail(f"Не удалось проверить ZIP для Edge Add-ons: {exc}")

    if not (ROOT / "README.md").is_file():
        fail("Отсутствует README.md")
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    for expected in ("Установка в Microsoft Edge", "Как обновлять расширение", "Конфиденциальность", "Ограничения"):
        if expected not in readme:
            fail(f"В README отсутствует раздел: {expected}")

    print(f"OK: Twitch Tuner v{version}. Манифест, ресурсы, HTML id и JavaScript проверены.")


if __name__ == "__main__":
    main()
