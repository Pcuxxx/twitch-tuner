#!/usr/bin/env python3
"""Dependency-free checks and install ZIP validation for Twitch Tuner."""
from __future__ import annotations

import json
import re
import subprocess
import sys
import zipfile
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
    try:
        manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        fail(f"manifest.json не читается: {exc}")

    if manifest.get("manifest_version") != 3:
        fail("Ожидался Manifest V3")
    version = manifest.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        fail("Версия должна быть в формате X.Y.Z")

    required = [
        "background.js", "content.js", "page-bridge.js",
        "popup.html", "popup.js", "popup.css", "styles.css",
        "features.js", "features.css", "workspace.html", "workspace.js", "workspace.css", "emotes.js", "twitch-adblock.js", "THIRD_PARTY_NOTICES.md",
        "tests/background.test.js", "tests/background-api.test.js", "tests/emotes.test.js", "tests/adblock-bridge.test.js", "tests/workspace.test.js", "tests/features.test.js", "tests/popup.test.js", "tests/settings-contract.test.js", "tests/reduced-motion.test.js", "tests/chat-normalization.test.js", "tests/chat-repeats.test.js",
    ]
    required += list((manifest.get("background") or {}).values())
    for name in required:
        if isinstance(name, str) and not (ROOT / name).is_file():
            fail(f"Отсутствует обязательный файл: {name}")

    for icon in (manifest.get("icons") or {}).values():
        if not (ROOT / icon).is_file():
            fail(f"Не найдена иконка: {icon}")
    for icon in ((manifest.get("action") or {}).get("default_icon") or {}).values():
        if not (ROOT / icon).is_file():
            fail(f"Не найдена иконка action: {icon}")

    content_scripts = manifest.get("content_scripts") or []
    main_bridge = next((entry for entry in content_scripts if entry.get("world") == "MAIN"), None)
    if not main_bridge or "page-bridge.js" not in (main_bridge.get("js") or []):
        fail("Не зарегистрирован MAIN-world bridge для прямого управления плеером")

    hosts = set(manifest.get("host_permissions") or [])
    for host in ("https://twitchtracker.com/*", "https://streamscharts.com/*", "https://api.github.com/*", "https://gql.twitch.tv/*", "https://api.7tv.app/*", "https://api.betterttv.net/*", "https://api.frankerfacez.com/*"):
        if host not in hosts:
            fail(f"Не добавлено разрешение для внешнего источника: {host}")

    for runtime_path in ("content.js", "background.js", "popup.js"):
        if "blockTwitchAds: true" not in (ROOT / runtime_path).read_text(encoding="utf-8"):
            fail("Настройка blockTwitchAds отсутствует в " + runtime_path)

    if not {"tabs", "notifications"}.issubset(set(manifest.get("permissions") or [])):
        fail("Для рабочей панели нужны разрешения tabs и notifications")

    parser = IdCollector()
    parser.feed((ROOT / "popup.html").read_text(encoding="utf-8"))
    ids = parser.ids
    duplicates = sorted({item for item in ids if ids.count(item) > 1})
    if duplicates:
        fail(f"Повторяются HTML id: {', '.join(duplicates)}")

    popup_js = (ROOT / "popup.js").read_text(encoding="utf-8")
    referenced_ids = set(re.findall(r'\$\(["\']([^"\']+)["\']\)', popup_js))
    missing_ids = sorted(referenced_ids - set(ids))
    if missing_ids:
        fail(f"popup.js обращается к отсутствующим HTML id: {', '.join(missing_ids)}")

    for required_id in ("exportSettings", "importSettings", "importSettingsFile", "transferStatus", "viewerComparisonEnabled", "streamsChartsClientId", "streamschartsToken", "streamsChartsRefreshMinutes", "updateStatus", "checkUpdates", "downloadUpdate"):
        if required_id not in ids:
            fail(f"В popup отсутствует элемент переноса настроек: {required_id}")
    if "SETTINGS_BACKUP_FORMAT" not in popup_js or "sanitizeImportedSettings" not in popup_js:
        fail("Не найдена система экспорта и импорта настроек")
    for marker in ("RELEASE_API_URL", "checkForUpdates", "openAvailableUpdate", "RELEASE_TIMEOUT_MS"):
        if marker not in popup_js:
            fail("Не найдена проверка обновлений в popup: " + marker)
    if "Запрашиваю последний GitHub-релиз" not in popup_js or "Проверить снова" not in popup_js:
        fail("Проверка обновлений должна давать понятный статус и повторный запуск")

    if "PLAYER_REFRESH_INTERVAL_MS = 3000" not in popup_js or "HOME_REFRESH_INTERVAL_MS = 6000" not in popup_js:
        fail("Неверные интервалы автоматической диагностики")
    if '["home", "video"].includes(activePopupTab)' not in popup_js:
        fail("Опрос должен останавливаться вне разделов обзора и видео")
    if "schedulePlayerPolling" not in popup_js or "stopPlayerPolling" not in popup_js:
        fail("Не найден жизненный цикл опроса диагностики")

    content_js = (ROOT / "content.js").read_text(encoding="utf-8")
    if "RESOURCE_METRICS_CACHE_MS = 10000" not in content_js or ".slice(-250)" not in content_js:
        fail("Resource Timing должен использовать кеш и ограниченную выборку")
    if "CHAT_QUEUE_LIMIT = 240" not in content_js or "CHAT_BATCH_SIZE = 60" not in content_js:
        fail("Обработка чата должна использовать ограниченную пакетную очередь")
    if "handlePreviewPointerOver" in content_js or 'addEventListener("pointerover"' in content_js:
        fail("Отключение превью не должно использовать глобальный pointerover listener")
    if "gear.click()" in content_js or "player-settings-menu-item-quality" in content_js:
        fail("Смена качества не должна открывать меню Twitch")
    if 'requestPlayerBridge("set-quality"' not in content_js or 'requestPlayerBridge("get-qualities"' not in content_js:
        fail("Смена качества должна обращаться к прямому player bridge")

    for marker in ("VIEWER_COUNTER_SELECTORS", "insertAdjacentElement(\"afterend\", viewerSourcesNode)",
                   "TT_FETCH_EXTERNAL_METRICS", "TwitchTracker", "Streams Charts",
                   "VIEWER_DISCOVERY_TIMEOUT_MS", "viewerSourcesObservedRoot"):
        if marker not in content_js:
            fail(f"Не найдена реализация внешних показателей аудитории: {marker}")
    if "nativeCounter.textContent" in content_js or "nativeCounter.innerHTML" in content_js:
        fail("Внешние показатели не должны изменять оригинальный счётчик Twitch")

    if "twitch-adblock.js" not in " ".join(
        script for entry in content_scripts if entry.get("world") == "MAIN"
        for script in (entry.get("js") or [])
    ):
        fail("VAFT должен загружаться в MAIN world")
    adblock_js = (ROOT / "twitch-adblock.js").read_text(encoding="utf-8")
    if "ADBLOCK_CONFIG_MAX_ATTEMPTS" not in content_js or 'data.type !== "ack"' not in content_js:
        fail("Передача настроек блокировщика должна повторяться до подтверждения")
    if 'data.type !== "config"' not in adblock_js or 'type: "ack"' not in adblock_js:
        fail("Page-world блокировщик должен подтверждать получение настроек")
    if "upstream commit: 6931ee576ae0e7cf102cb74fc5068950ff08ad26" not in adblock_js or "ourTwitchAdSolutionsVersionName = '68.23.3'" not in adblock_js:
        fail("Встроенный VAFT должен соответствовать закреплённому upstream-релизу v68.23.3")
    if "TT_FETCH_EMOTE_JSON" not in (ROOT / "background.js").read_text(encoding="utf-8"):
        fail("Фоновый обработчик каталога эмотов не зарегистрирован")

    background_js = (ROOT / "background.js").read_text(encoding="utf-8")
    for marker in ("fetchTwitchTrackerMetric", "fetchStreamsChartsMetric", "TT_FETCH_EXTERNAL_METRICS",
                   "TRACKER_CACHE_MS", "STREAM_LOOKUP_CACHE_MS"):
        if marker not in background_js:
            fail(f"В background отсутствует внешний источник: {marker}")
    for marker in ("readResponseTextLimited", "MAX_METRIC_RESPONSE_BYTES", "MAX_EMOTE_RESPONSE_BYTES",
                   "externalMetricRequests", "emoteApiRequests", "externalCacheGeneration", "externalCacheInvalidation", "removeMetric", 'redirect: "error"'):
        if marker not in background_js:
            fail("Не найдена защита внешних API-запросов: " + marker)
    popup_js = (ROOT / "popup.js").read_text(encoding="utf-8")
    if 'settings.streamschartsToken = "";' not in popup_js:
        fail("API Token Streams Charts должен исключаться из резервной копии")

    bridge_js = (ROOT / "page-bridge.js").read_text(encoding="utf-8")
    for marker in ("mediaPlayerInstance", "getQualities", "setQuality", "setAutoQualityMode", "__reactFiber$"):
        if marker not in bridge_js:
            fail(f"В page bridge отсутствует ожидаемый элемент API: {marker}")

    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    for expected in ("### Обновления", "## Установка", "## Как обновлять", "## Конфиденциальность", "## Ограничения"):
        if expected not in readme:
            fail(f"В README отсутствует раздел: {expected}")
    for forbidden in ("Partner Center", "Edge Add-ons", "package_store.py", "publish-edge-addons"):
        if forbidden in readme:
            fail(f"В README осталась отменённая магазинная инструкция: {forbidden}")

    workspace_parser = IdCollector()
    workspace_parser.feed((ROOT / "workspace.html").read_text(encoding="utf-8"))
    workspace_ids = workspace_parser.ids
    workspace_duplicates = sorted({item for item in workspace_ids if workspace_ids.count(item) > 1})
    if workspace_duplicates:
        fail(f"Повторяются ID рабочей панели: {', '.join(workspace_duplicates)}")
    workspace_js = (ROOT / "workspace.js").read_text(encoding="utf-8")
    workspace_referenced = set(re.findall(r'byId\(["\']([^"\']+)["\']\)', workspace_js))
    workspace_missing = sorted(workspace_referenced - set(workspace_ids))
    if workspace_missing:
        fail(f"workspace.js обращается к отсутствующим ID: {', '.join(workspace_missing)}")
    for marker in ("workspaceBase", "workspaceSaveQueue", 'type: "TT_SAVE_WORKSPACE"'):
        if marker not in workspace_js:
            fail("Рабочая панель должна сохранять изменения через очередь слияния: " + marker)
    if "mergeWorkspaceSnapshots" not in background_js or "workspaceSaveQueue" not in background_js or "enqueueWorkspaceSave" not in background_js:
        fail("Background не содержит слияние изменений нескольких окон рабочей панели")
    background_tests = (ROOT / "tests/background.test.js").read_text(encoding="utf-8")
    for marker in ("parallel workspace windows merge edits", "parallel workspace removal and channel addition", "failed workspace save does not block"):
        if marker not in background_tests:
            fail("Не найдена регрессионная проверка: " + marker)
    for marker in ("normalizeWorkspaceChannels", "normalizeSamples", "normalizePlayerHistory",
                   "normalizeChannelStatuses", "handleStorageChanges",
                   "chrome.storage.onChanged.addListener(handleStorageChanges)",
                   "requestAnimationFrame(flushStorageRefresh)", "dataset.channelStatus"):
        if marker not in workspace_js:
            fail("В рабочей панели отсутствует защита/синхронизация данных: " + marker)

    emotes_js = (ROOT / "emotes.js").read_text(encoding="utf-8")
    for marker in ("tt_emote_engine_cache_v1", "api.7tv.app/v3/emote-sets/global",
                   "api.betterttv.net/3/cached/emotes/global", "api.frankerfacez.com/v1/set/global",
                   "renderMessage", "tt-custom-emote", "image.loading=\"lazy\""):
        if marker not in emotes_js:
            fail("В обработчике эмотов чата отсутствует ожидаемая функция: " + marker)
    adblock_js = (ROOT / "twitch-adblock.js").read_text(encoding="utf-8")
    for marker in ("TwitchAdSolutions", "twitch-tuner:adblock-config:v1", "startVaft", "IsAdStrippingEnabled"):
        if marker not in adblock_js:
            fail("В обработчике видеорекламы отсутствует ожидаемый элемент: " + marker)
    for marker in ("PARTIAL_CACHE_RETRY_MS = 5 * 60 * 1000", "cacheIsFresh", "retryAt", "successfulProviders"):
        if marker not in emotes_js:
            fail("Не найдена защита от неполного кеша эмотов: " + marker)
    if "data-panel=\"emotes\"" in (ROOT / "workspace.html").read_text(encoding="utf-8"):
        fail("Emote Lab не должен присутствовать в рабочей панели")

    features_js = (ROOT / "features.js").read_text(encoding="utf-8")
    for marker in ("TT_OPEN_MULTIVIEW", "TT_GET_PAGE_SNAPSHOT", "TT_SAVE_OBSERVATIONS",
                   "collectDirectorySamples", "CHANNEL_SAMPLE_LIMIT", "loading = \"lazy\""):
        if marker not in features_js:
            fail(f"В модуле страниц отсутствует ожидаемая функция: {marker}")
    if ("new WeakMap()" not in features_js or "getCardContainer(anchor, cardCache)" not in features_js or
        "readCardText(card)" not in features_js or "cardTextCache" not in features_js or
        "fallbackAnchors.length >= 180" not in features_js):
        fail("Радар должен кешировать карточки и прекращать fallback-скан после 180 кандидатов")
    if "decodePathSegment" not in features_js:
        fail("Обработка URL-категорий должна безопасно переживать некорректный percent-encoding")
    for marker in ("IGNORED_CAPTURE_MUTATION_SELECTOR", "function shouldCaptureMutation",
                   "records.some(shouldCaptureMutation)", "characterData: true",
                   "'[role=\"log\"]'", "aside[aria-label*=\"Chat\"]"):
        if marker not in features_js:
            fail("Наблюдатель страницы должен игнорировать шумные chat/player-мутации: " + marker)
    for marker in ("OBSERVATION_LIMIT = 1200", "OBSERVATION_RETENTION_MS", "TT_SAVE_OBSERVATIONS",
                   "chrome.notifications.create", "isTransitionToLive"):
        if marker not in background_js:
            fail(f"В фоне отсутствует локальная аналитика или уведомления: {marker}")
    if "dispatchWorkspaceNotifications" not in background_js or "pendingNotifications" not in background_js:
        fail("Уведомления должны отправляться отдельно от транзакции записи наблюдений")
    observation_saver_start = background_js.find("async function saveWorkspaceObservations")
    observation_saver_end = background_js.find("\nchrome.runtime.onMessage.addListener", observation_saver_start)
    if observation_saver_start < 0 or observation_saver_end < 0:
        fail("Не найдена граница транзакции сохранения наблюдений")
    if "await chrome.notifications.create" in background_js[observation_saver_start:observation_saver_end]:
        fail("Запись наблюдений не должна ждать отображения браузерного уведомления")
    for marker in ("Twitch Tuner / Multiview", "player.twitch.tv", "muted: \"true\""):
        if marker not in features_js:
            fail(f"Не найдена реализация Multiview: {marker}")

    features_css = (ROOT / "features.css").read_text(encoding="utf-8")
    for marker in ("min-width: 400px", "min-height: 300px", "min-height: 672px", 'data-count="2"', "overflow: auto"):
        if marker not in features_css:
            fail(f"Multiview не сохраняет минимальный размер плеера: {marker}")
    for script in ("background.js", "content.js", "page-bridge.js", "popup.js", "features.js", "workspace.js", "emotes.js", "twitch-adblock.js"):
        try:
            subprocess.run(
                ["node", "--check", str(ROOT / script)],
                check=True,
                capture_output=True,
                text=True,
            )
        except FileNotFoundError:
            fail("Для проверки JavaScript нужен Node.js")
        except subprocess.CalledProcessError as exc:
            fail(f"Синтаксическая ошибка в {script}: {exc.stderr.strip()}")

    try:
        subprocess.run(
            [sys.executable, str(ROOT / "scripts/package.py")],
            check=True,
            capture_output=True,
            text=True,
        )
    except subprocess.CalledProcessError as exc:
        fail(f"Не удалось собрать установочный ZIP: {exc.stderr.strip()}")

    archive_path = ROOT / "dist" / f"Twitch-Tuner-v{version}.zip"
    try:
        with zipfile.ZipFile(archive_path) as archive:
            bad = archive.testzip()
            if bad:
                fail(f"Повреждён файл внутри ZIP: {bad}")
            names = archive.namelist()
            top_level = {name.split("/", 1)[0] for name in names}
            if top_level != {"Twitch-Tuner"}:
                fail(f"В ZIP должны находиться только файлы внутри папки Twitch-Tuner/. Найдено: {sorted(top_level)}")
            if "Twitch-Tuner/" not in names or "Twitch-Tuner/manifest.json" not in names:
                fail("В архиве отсутствует папка Twitch-Tuner/ или manifest.json внутри неё")
            if any(name.startswith(("Twitch-Tuner/.github/", "Twitch-Tuner/scripts/", "Twitch-Tuner/store-assets/")) for name in names):
                fail("В установочный ZIP попали файлы разработки")
            for runtime_file in ("features.js", "features.css", "workspace.html", "workspace.js", "workspace.css", "emotes.js", "twitch-adblock.js", "THIRD_PARTY_NOTICES.md"):
                if "Twitch-Tuner/" + runtime_file not in names:
                    fail(f"В ZIP отсутствует модуль рабочей панели: {runtime_file}")
            zipped_manifest = json.loads(archive.read("Twitch-Tuner/manifest.json").decode("utf-8"))
            if zipped_manifest.get("version") != version:
                fail("Версия в ZIP не совпадает с manifest.json")
    except (OSError, zipfile.BadZipFile, KeyError) as exc:
        fail(f"Не удалось проверить установочный ZIP: {exc}")

    print(f"OK: Twitch Tuner v{version}. Синтаксис, ресурсы и ZIP с одной папкой Twitch-Tuner/ проверены.")


if __name__ == "__main__":
    main()
