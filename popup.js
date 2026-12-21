"use strict";

const DEFAULTS = {
  enabled: true,
  hideChat: false,
  blockChat: false,
  hideSidebar: false,
  hideRecommendations: false,
  hideCategories: false,
  disablePreviews: true,
  reduceAnimations: true,
  pauseWhenHidden: false,
  freezeProtection: true,
  autoReloadOnFreeze: false,
  quality: "auto",
  autoQualityGuard: false,
  hiddenChannels: "",
  chatCompact: false,
  chatFontSize: 13,
  chatHideBadges: false,
  chatHideAvatars: false,
  mutedUsers: "",
  highlightedUsers: "",
  mutedWords: "",
  highlightedWords: "",
  hideRepeatedMessages: false,
  viewerComparisonEnabled: true,
  streamsChartsClientId: "",
  streamschartsToken: "",
  streamsChartsRefreshMinutes: 360,
  blockTwitchAds: true
};

const CHECKBOX_IDS = [
  "enabled", "disableChat", "hideSidebar", "hideRecommendations", "hideCategories",
  "disablePreviews", "reduceAnimations", "pauseWhenHidden", "freezeProtection",
  "autoReloadOnFreeze", "autoQualityGuard", "blockTwitchAds", "chatCompact", "chatHideBadges", "chatHideAvatars", "hideRepeatedMessages", "viewerComparisonEnabled"
];
const TEXT_IDS = ["hiddenChannels", "mutedUsers", "highlightedUsers", "mutedWords", "highlightedWords", "streamsChartsClientId", "streamschartsToken"];
const $ = (id) => document.getElementById(id);
let saveQueue = Promise.resolve();
let textSaveTimer = 0;
let saveStateTimer = 0;
let lastSavedSettings = { ...DEFAULTS };

// The popup exists only while it is open. Polling here cannot keep running in the background.
const PLAYER_REFRESH_INTERVAL_MS = 3000;
const HOME_REFRESH_INTERVAL_MS = 6000;
let activePopupTab = "home";
let playerRefreshTimer = 0;
let playerRefreshInFlight = false;
let currentPageIsTwitch = false;
let playerPopupClosing = false;

const SETTINGS_BACKUP_FORMAT = "twitch-tuner-settings";
const SETTINGS_BACKUP_SCHEMA = 1;
const ALLOWED_QUALITY_MODES = new Set(["auto", "source", "2160p", "1440p", "1080p60", "1080p", "720p60", "720p", "540p", "480p", "360p", "240p", "160p"]);

const RELEASE_API_URL = "https://api.github.com/repos/Pcuxxx/twitch-tuner/releases/latest";
const RELEASE_DOWNLOAD_PREFIX = "https://github.com/Pcuxxx/twitch-tuner/releases/download/";
const RELEASE_PAGE_PREFIX = "https://github.com/Pcuxxx/twitch-tuner/releases/tag/";
const RELEASE_TIMEOUT_MS = 9000;
let updateTargetUrl = "";

function setUpdateStatus(message, state = "") {
  const status = $("updateStatus");
  status.textContent = message;
  if (state) status.dataset.state = state;
  else delete status.dataset.state;
}

function parseReleaseVersion(value) {
  const match = String(value || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  return match ? match.slice(1).map(Number) : null;
}

function compareReleaseVersions(left, right) {
  const a = parseReleaseVersion(left);
  const b = parseReleaseVersion(right);
  if (!a || !b) throw new Error("Не удалось распознать номер версии.");
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1;
    if (a[index] < b[index]) return -1;
  }
  return 0;
}

async function checkForUpdates() {
  const button = $("checkUpdates");
  const downloadButton = $("downloadUpdate");
  const currentVersion = chrome.runtime.getManifest().version;
  button.disabled = true;
  button.textContent = "Проверка…";
  downloadButton.hidden = true;
  updateTargetUrl = "";
  setUpdateStatus("Запрашиваю последний GitHub-релиз…");

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), RELEASE_TIMEOUT_MS);
  try {
    const response = await fetch(RELEASE_API_URL, {
      method: "GET",
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: controller.signal
    });
    if (response.status === 403 || response.status === 429) {
      throw new Error("GitHub временно ограничил запросы. Попробуй проверить позже.");
    }
    if (!response.ok) {
      throw new Error("GitHub вернул ошибку HTTP " + response.status + ".");
    }

    const release = await response.json();
    const latestVersion = String(release.tag_name || "").replace(/^v/i, "");
    const comparison = compareReleaseVersions(latestVersion, currentVersion);
    if (comparison <= 0) {
      setUpdateStatus(comparison === 0
        ? "Установлена последняя версия · v" + currentVersion
        : "Установленная версия новее последнего релиза · v" + currentVersion);
      return;
    }

    const expectedAssetName = "Twitch-Tuner-v" + latestVersion + ".zip";
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const packageAsset = assets.find((asset) =>
      asset && asset.name === expectedAssetName &&
      typeof asset.browser_download_url === "string" &&
      asset.browser_download_url.startsWith(RELEASE_DOWNLOAD_PREFIX)
    );
    const releasePage = typeof release.html_url === "string" && release.html_url.startsWith(RELEASE_PAGE_PREFIX)
      ? release.html_url : "";

    if (packageAsset) {
      updateTargetUrl = packageAsset.browser_download_url;
      downloadButton.textContent = "Скачать ZIP";
    } else if (releasePage) {
      updateTargetUrl = releasePage;
      downloadButton.textContent = "Открыть релиз";
    } else {
      throw new Error("Новая версия найдена, но ссылка на её релиз недоступна.");
    }

    setUpdateStatus("Доступна v" + latestVersion + " · установлена v" + currentVersion, "available");
    downloadButton.hidden = false;
  } catch (error) {
    const message = error && error.name === "AbortError"
      ? "GitHub не ответил за 9 секунд. Проверь соединение и повтори."
      : (error && error.message) || "Не удалось проверить обновления.";
    setUpdateStatus(message, "error");
  } finally {
    window.clearTimeout(timeoutId);
    button.disabled = false;
    button.textContent = "Проверить снова";
  }
}

async function openAvailableUpdate() {
  if (!updateTargetUrl) return;
  const button = $("downloadUpdate");
  button.disabled = true;
  try {
    await chrome.tabs.create({ url: updateTargetUrl });
    setUpdateStatus("Ссылка открыта. После скачивания замени файлы в папке Twitch-Tuner и нажми Reload в менеджере расширений.");
  } catch (error) {
    console.error("Twitch Tuner: не удалось открыть страницу обновления.", error);
    setUpdateStatus("Не удалось открыть ссылку. Проверь доступ к GitHub.", "error");
  } finally {
    button.disabled = false;
  }
}

function setTransferStatus(message, isError = false) {
  $("transferStatus").textContent = message;
  $("transferStatus").classList.toggle("is-error", isError);
}

async function flushPendingSettingsSave() {
  if (textSaveTimer) {
    window.clearTimeout(textSaveTimer);
    textSaveTimer = 0;
    queueSave();
  }
  await saveQueue;
}

async function exportSettingsBackup() {
  const button = $("exportSettings");
  button.disabled = true;
  try {
    await flushPendingSettingsSave();
    const settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
    // API credentials stay in this browser profile and are never written to backup files.
    settings.streamsChartsClientId = "";
    settings.streamschartsToken = "";
    const backup = {
      format: SETTINGS_BACKUP_FORMAT,
      schemaVersion: SETTINGS_BACKUP_SCHEMA,
      exportedAt: new Date().toISOString(),
      settings
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const date = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `Twitch-Tuner-settings-${date}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setTransferStatus("Файл настроек сохранён. API-ключи Streams Charts остались только в этом профиле браузера.");
  } catch (error) {
    console.error("Twitch Tuner: не удалось экспортировать настройки.", error);
    setTransferStatus("Не удалось сохранить файл настроек. Попробуй ещё раз.", true);
  } finally {
    button.disabled = false;
  }
}

function sanitizeImportedSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("В файле нет объекта с настройками.");
  }

  const source = input.settings && typeof input.settings === "object" ? input.settings : input;
  const clean = { ...DEFAULTS };

  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const value = source[key];

    if (typeof fallback === "boolean") {
      if (typeof value === "boolean") clean[key] = value;
      continue;
    }

    if (typeof fallback === "string") {
      if (typeof value !== "string") continue;
      if (key === "quality") {
        if (ALLOWED_QUALITY_MODES.has(value)) clean[key] = value;
      } else {
        const limit = key === "hiddenChannels" ? 2500
          : key === "streamsChartsClientId" ? 200
            : key === "streamschartsToken" ? 500 : 2000;
        clean[key] = value.slice(0, limit);
      }
      continue;
    }

    if (key === "chatFontSize" && Number.isFinite(value)) {
      clean.chatFontSize = Math.min(18, Math.max(11, Math.round(value)));
      continue;
    }

    if (key === "streamsChartsRefreshMinutes" && [360, 720, 1440].includes(value)) {
      clean.streamsChartsRefreshMinutes = value;
    }
  }

  // The popup exposes one chat toggle for both hiding the chat and blocking
  // its IRC connection. Normalize inconsistent backups to the same value the
  // UI displays, so stored state cannot disagree with the checkbox.
  const chatDisabled = Boolean(clean.hideChat && clean.blockChat);
  clean.hideChat = chatDisabled;
  clean.blockChat = chatDisabled;

  return clean;
}

async function importSettingsBackup(file) {
  if (!file) return;
  const button = $("importSettings");
  button.disabled = true;
  try {
    if (file.size > 64 * 1024) throw new Error("Файл слишком большой. Ожидался JSON-файл настроек.");
    const parsed = JSON.parse(await file.text());
    if (parsed.format !== SETTINGS_BACKUP_FORMAT || parsed.schemaVersion !== SETTINGS_BACKUP_SCHEMA) {
      throw new Error("Это не файл настроек Twitch Tuner или формат резервной копии не поддерживается.");
    }

    const restored = sanitizeImportedSettings(parsed);
    // Keep credentials already configured in this profile; they are deliberately absent from backups.
    const currentCredentials = await chrome.storage.local.get(["streamsChartsClientId", "streamschartsToken"]);
    restored.streamsChartsClientId = String(currentCredentials.streamsChartsClientId || "").slice(0, 200);
    restored.streamschartsToken = String(currentCredentials.streamschartsToken || "").slice(0, 500);
    window.clearTimeout(textSaveTimer);
    textSaveTimer = 0;
    await saveQueue;
    await chrome.storage.local.set(restored);
    await chrome.storage.local.remove("compactUI");
    paint(restored);
    await broadcastSettings(restored, true);
    lastSavedSettings = { ...restored };
    $("saveState").textContent = "Настройки восстановлены";
    $("footerSaveState").textContent = "Импорт завершён";
    setTransferStatus("Настройки восстановлены. Перезагрузи вкладку Twitch, если менялось отключение чата.");
  } catch (error) {
    console.error("Twitch Tuner: не удалось импортировать настройки.", error);
    setTransferStatus(error.message || "Не удалось прочитать файл настроек.", true);
  } finally {
    button.disabled = false;
    $("importSettingsFile").value = "";
  }
}

function getControlsSettings() {
  const chatDisabled = $("disableChat").checked;
  return {
    enabled: $("enabled").checked,
    hideChat: chatDisabled,
    blockChat: chatDisabled,
    hideSidebar: $("hideSidebar").checked,
    hideRecommendations: $("hideRecommendations").checked,
    hideCategories: $("hideCategories").checked,
    disablePreviews: $("disablePreviews").checked,
    reduceAnimations: $("reduceAnimations").checked,
    pauseWhenHidden: $("pauseWhenHidden").checked,
    freezeProtection: $("freezeProtection").checked,
    autoReloadOnFreeze: $("autoReloadOnFreeze").checked,
    quality: $("quality").value,
    autoQualityGuard: $("autoQualityGuard").checked,
    blockTwitchAds: $("blockTwitchAds").checked,
    hiddenChannels: $("hiddenChannels").value.slice(0, 2500),
    chatCompact: $("chatCompact").checked,
    chatFontSize: Number($("chatFontSize").value),
    chatHideBadges: $("chatHideBadges").checked,
    chatHideAvatars: $("chatHideAvatars").checked,
    mutedUsers: $("mutedUsers").value.slice(0, 2000),
    highlightedUsers: $("highlightedUsers").value.slice(0, 2000),
    mutedWords: $("mutedWords").value.slice(0, 2000),
    highlightedWords: $("highlightedWords").value.slice(0, 2000),
    hideRepeatedMessages: $("hideRepeatedMessages").checked,
    viewerComparisonEnabled: $("viewerComparisonEnabled").checked,
    streamsChartsClientId: $("streamsChartsClientId").value.trim().slice(0, 200),
    streamschartsToken: $("streamschartsToken").value.trim().slice(0, 500),
    streamsChartsRefreshMinutes: [360, 720, 1440].includes(Number($("streamsChartsRefreshMinutes").value))
      ? Number($("streamsChartsRefreshMinutes").value) : 360
  };
}

function updateMasterState(enabled) {
  $("statusDot").classList.toggle("off", !enabled);
  $("statusText").textContent = enabled ? "Оптимизации включены" : "Расширение приостановлено";
  document.querySelector(".app").classList.toggle("is-disabled", !enabled);
}

function paint(settings) {
  const merged = { ...DEFAULTS, ...settings };
  $("enabled").checked = Boolean(merged.enabled);
  $("disableChat").checked = Boolean(merged.hideChat && merged.blockChat);
  for (const id of CHECKBOX_IDS) {
    if (["enabled", "disableChat"].includes(id)) continue;
    $(id).checked = Boolean(merged[id]);
  }
  for (const id of TEXT_IDS) $(id).value = merged[id] || "";
  $("quality").value = merged.quality || "auto";
  $("streamsChartsRefreshMinutes").value = String([360, 720, 1440].includes(Number(merged.streamsChartsRefreshMinutes)) ? Number(merged.streamsChartsRefreshMinutes) : 360);
  $("chatFontSize").value = String(Math.min(18, Math.max(11, Number(merged.chatFontSize) || 13)));
  $("chatFontSizeValue").textContent = `${$("chatFontSize").value} px`;
  $("autoReloadOnFreeze").disabled = !merged.freezeProtection;
  updateMasterState(Boolean(merged.enabled));
}

async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
}

async function broadcastSettings(settings, syncChatRule = false) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && /^https:\/\/(www\.|m\.)?twitch\.tv\//i.test(tab.url || "")) {
      const pageSettings = { ...settings };
      // API credentials remain in extension storage and are read only by the background worker.
      delete pageSettings.streamsChartsClientId;
      delete pageSettings.streamschartsToken;
      delete pageSettings.streamsChartsRefreshMinutes;
      await chrome.tabs.sendMessage(tab.id, { type: "TT_APPLY_SETTINGS", settings: pageSettings });
    }
  } catch (_) {
    // The current page may not be Twitch or may not have loaded the content script.
  }
  if (syncChatRule) {
    try { await chrome.runtime.sendMessage({ type: "TT_SYNC_CHAT_RULE" }); }
    catch (_) { /* The service worker will also sync through storage.onChanged. */ }
  }
}

function queueSave({ delayed = false } = {}) {
  window.clearTimeout(textSaveTimer);
  textSaveTimer = 0;
  const run = () => {
    const next = getControlsSettings();
    saveQueue = saveQueue.then(async () => {
      const patch = {};
      for (const [key, value] of Object.entries(next)) {
        if (!Object.is(lastSavedSettings[key], value)) patch[key] = value;
      }
      if (!Object.keys(patch).length) return;
      const syncChat = ["enabled", "hideChat", "blockChat"].some((key) => key in patch);
      await chrome.storage.local.set(patch);
      await broadcastSettings(next, syncChat);
      lastSavedSettings = { ...next };
      updateMasterState(next.enabled);
      $("autoReloadOnFreeze").disabled = !next.freezeProtection;
      $("chatFontSizeValue").textContent = `${next.chatFontSize} px`;
      $("saveState").textContent = "Применено";
      $("footerSaveState").textContent = "Изменения применены";
      if (saveStateTimer) window.clearTimeout(saveStateTimer);
      saveStateTimer = window.setTimeout(() => {
        if ($("footerSaveState").textContent === "Изменения применены") $("footerSaveState").textContent = "Готово";
        saveStateTimer = 0;
      }, 1300);
    }).catch((error) => {
      console.error("Twitch Tuner: не удалось сохранить настройки.", error);
      $("saveState").textContent = "Ошибка сохранения";
      $("footerSaveState").textContent = "Ошибка сохранения";
    });
  };
  if (delayed) {
    $("saveState").textContent = "Изменения…";
    textSaveTimer = window.setTimeout(() => {
      textSaveTimer = 0;
      run();
    }, 260);
  } else {
    run();
  }
}

function setTab(name) {
  activePopupTab = name;
  document.querySelectorAll("[data-tab]").forEach((button) => {
    const active = button.dataset.tab === name;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll("[data-panel]").forEach((panel) => {
    const active = panel.dataset.panel === name;
    panel.classList.toggle("active", active);
    panel.hidden = !active;
  });
  if (name === "video") {
    refreshDiagnostics();
    refreshAvailableQualities();
  }
  if (name === "chat") checkChat();
  if (name === "home" || name === "video") startPlayerPolling();
  else stopPlayerPolling();
}

async function applyPreset(name) {
  window.clearTimeout(textSaveTimer);
  textSaveTimer = 0;
  if (saveStateTimer) window.clearTimeout(saveStateTimer);
  await saveQueue;
  const base = getControlsSettings();
  const presets = {
    balanced: {
      ...base, enabled: true, hideChat: false, blockChat: false,
      disablePreviews: true, reduceAnimations: true, freezeProtection: true,
      hideSidebar: false, hideRecommendations: false, hideCategories: false,
      pauseWhenHidden: false
    },
    lite: {
      ...base, enabled: true, hideChat: true, blockChat: true,
      hideSidebar: true, hideRecommendations: true, hideCategories: true,
      disablePreviews: true, reduceAnimations: true, freezeProtection: true,
      pauseWhenHidden: false
    },
    video: {
      ...base, enabled: true, hideChat: true, blockChat: true,
      hideSidebar: true, hideRecommendations: true, hideCategories: true,
      disablePreviews: true, reduceAnimations: true, freezeProtection: true,
      pauseWhenHidden: true
    }
  };
  const next = presets[name];
  if (!next) return;
  const patch = {};
  for (const [key, value] of Object.entries(next)) {
    if (!Object.is(lastSavedSettings[key], value)) patch[key] = value;
  }
  const syncChat = ["enabled", "hideChat", "blockChat"].some((key) => key in patch);
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  paint(next);
  await broadcastSettings(next, syncChat);
  lastSavedSettings = { ...next };
  $("saveState").textContent = `Профиль «${name === "balanced" ? "Баланс" : name === "lite" ? "Лёгкий" : "Только видео"}» применён`;
  $("footerSaveState").textContent = "Профиль применён";
}

function getActiveTwitchTab() {
  return chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    if (!tab?.id || !/^https:\/\/(www\.|m\.)?twitch\.tv\//i.test(tab.url || "")) throw new Error("not-twitch");
    return tab;
  });
}

async function sendToCurrentPage(type, payload = {}) {
  const tab = await getActiveTwitchTab();
  return chrome.tabs.sendMessage(tab.id, { type, ...payload });
}

function translatePlayerState(state) {
  const names = {
    playing: "Идёт нормально", "dropped-frames": "Есть пропуски", buffering: "Буферизация",
    "no-new-frames": "Нет новых кадров", frozen: "Завис", paused: "На паузе",
    ended: "Завершён", "tab-hidden": "Вкладка скрыта", "not-found": "Не найден"
  };
  return names[state] || state || "Неизвестно";
}

function formatPlayerUpdateTime() {
  return new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function getPlayerPollingInterval() {
  return activePopupTab === "video" ? PLAYER_REFRESH_INTERVAL_MS : HOME_REFRESH_INTERVAL_MS;
}

function updateMetrics(data) {
  const resolution = data.width && data.height ? `${data.width}×${data.height}` : "—";
  const fps = Number.isFinite(data.fps) ? `${data.fps}` : "—";
  const drops = Number.isFinite(data.droppedFrames) ? data.droppedFrames.toLocaleString("ru-RU") : "—";
  const buffer = Number.isFinite(data.bufferAhead) ? `${data.bufferAhead.toFixed(1)} с` : "—";
  const lifetime = Number.isFinite(data.lifetimeDropRate) ? `${data.lifetimeDropRate}% от кадров` : "Доля недоступна";
  const recent = Number.isFinite(data.dropRate) ? `${data.dropRate}% в последнем интервале` : "Нужен следующий замер";
  const state = data.state || "unknown";

  $("homeResolution").textContent = resolution;
  $("metricResolution").textContent = resolution;
  $("homeDrops").textContent = drops;
  $("metricDrops").textContent = drops;
  $("homeDropRate").textContent = recent;
  $("metricDropRate").textContent = `${lifetime} · ${recent}`;
  $("homeBuffer").textContent = buffer;
  $("metricBuffer").textContent = buffer;
  $("homeState").textContent = translatePlayerState(state);
  $("homeState").dataset.state = state;
  $("metricFPS").textContent = fps;
  $("homeFPS").textContent = Number.isFinite(data.fps) ? `Оценка ${data.fps} FPS` : "Оценка FPS появится после замера";
  $("playerStateBadge").textContent = translatePlayerState(state);
  $("playerStateBadge").dataset.state = state;
  $("playerUpdatedAt").textContent = `Обновлено в ${formatPlayerUpdateTime()} · автораз в ${getPlayerPollingInterval() / 1000} с`;
}

function clearPlayerMetrics(message = "Открой активную трансляцию Twitch.") {
  for (const id of ["homeResolution", "homeDrops", "homeBuffer", "metricResolution", "metricFPS", "metricDrops", "metricBuffer"]) {
    $(id).textContent = "—";
  }
  $("homeDropRate").textContent = "Нет замера";
  $("metricDropRate").textContent = "Нет данных";
  $("homeFPS").textContent = "Ожидает замера";
  $("homeState").textContent = "Не найден";
  $("homeState").dataset.state = "not-found";
  $("playerStateBadge").textContent = "Не найден";
  $("playerStateBadge").dataset.state = "not-found";
  $("playerStatus").textContent = message;
  $("playerUpdatedAt").textContent = `Нет данных · ${formatPlayerUpdateTime()}`;
}

async function refreshDiagnostics({ silent = false } = {}) {
  if (playerRefreshInFlight) return;
  playerRefreshInFlight = true;
  if (!silent) {
    $("playerStatus").textContent = "Считываю статистику видеоплеера…";
    $("refreshDiagnostics").disabled = true;
    $("refreshHome").disabled = true;
  }
  try {
    const data = await sendToCurrentPage("TT_GET_PLAYER_STATUS");
    if (!data?.ok) {
      clearPlayerMetrics(data?.message || "Видеоплеер не найден. Открой активную трансляцию.");
      return;
    }
    updateMetrics(data);
    const stalled = Number.isFinite(data.framesWithoutProgress) && data.state !== "paused"
      ? ` Без новых кадров: ${data.framesWithoutProgress} с.`
      : "";
    $("playerStatus").textContent = `${data.message} ${data.recommendation || ""}${stalled}`;
    if (data.network) renderNetworkMetrics(data.network);
  } catch (_) {
    clearPlayerMetrics("Не удалось получить данные. Убедись, что открыта трансляция Twitch.");
  } finally {
    playerRefreshInFlight = false;
    if (!silent) {
      $("refreshDiagnostics").disabled = false;
      $("refreshHome").disabled = false;
    }
  }
}

function stopPlayerPolling({ terminal = false } = {}) {
  if (playerRefreshTimer) window.clearTimeout(playerRefreshTimer);
  playerRefreshTimer = 0;
  if (terminal) playerPopupClosing = true;
}

function schedulePlayerPolling() {
  stopPlayerPolling();
  if (playerPopupClosing || !currentPageIsTwitch || document.visibilityState !== "visible" || !["home", "video"].includes(activePopupTab)) return;
  playerRefreshTimer = window.setTimeout(async () => {
    await refreshDiagnostics({ silent: true });
    schedulePlayerPolling();
  }, getPlayerPollingInterval());
}

function startPlayerPolling() {
  if (playerPopupClosing) return;
  stopPlayerPolling();
  if (!currentPageIsTwitch || document.visibilityState !== "visible" || !["home", "video"].includes(activePopupTab)) return;
  refreshDiagnostics({ silent: true }).finally(schedulePlayerPolling);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") startPlayerPolling();
  else stopPlayerPolling();
});
window.addEventListener("pagehide", () => stopPlayerPolling({ terminal: true }), { once: true });

function renderNetworkMetrics(network) {
  $("pingMedia").textContent = Number.isFinite(network.mediaMedianTtfb)
    ? `${Math.round(network.mediaMedianTtfb)} мс`
    : "Н/Д";
  const durationText = Number.isFinite(network.mediaMedianDuration)
    ? `длительность ${Math.round(network.mediaMedianDuration)} мс`
    : "длительность скрыта";
  $("mediaDetails").textContent = `${network.mediaRequests || 0} запросов · ${durationText}`;
  $("pingBrowserRtt").textContent = Number.isFinite(network.browserRtt)
    ? `${Math.round(network.browserRtt)} мс` : "Н/Д";
  $("pingChat").textContent = "Н/Д";
  const details = [];
  if (network.effectiveType) details.push(`тип сети ${network.effectiveType}`);
  if (Number.isFinite(network.downlink)) details.push(`${network.downlink} Мбит/с`);
  $("networkNote").textContent = `Browser RTT — общая оценка браузера, не ping конкретного сервера${details.length ? ` · ${details.join(" · ")}` : ""}. CDN TTFB доступен только при разрешённых Twitch таймингах; общая длительность загрузки не равна пингу.`;
}

async function runNetworkTest() {
  const button = $("runNetworkTest");
  button.disabled = true;
  button.textContent = "Проверяю…";
  try {
    const result = await sendToCurrentPage("TT_RUN_NETWORK_TEST");
    if (!result?.ok) throw new Error("network-test-failed");
    $("pingTwitch").textContent = Number.isFinite(result.twitch?.ms) ? `${result.twitch.ms} мс` : "Ошибка";
    renderNetworkMetrics(result.media || {});
    if (!result.twitch?.ok) $("pingTwitch").textContent += " · нет ответа";
    $("networkNote").textContent = "Twitch Web — полное время отдельного HTTP-запроса. Media CDN TTFB — время до первого байта только для уже выполненных запросов и лишь если тайминги раскрыты. Browser RTT — оценка сетевого интерфейса. Для Chat WS нет надёжного публичного ping API.";
    if (result.chat) {
      $("chatConnectionStatus").textContent = result.chat.message;
      $("chatStateBadge").textContent = result.chat.blocked ? "Соединение отключено" : result.chat.found ? "Контейнер найден" : "Не найден";
    }
  } catch (_) {
    $("pingTwitch").textContent = "Нет связи";
    $("networkNote").textContent = "Не удалось выполнить проверку. Убедись, что открыта страница Twitch.";
  } finally {
    button.disabled = false;
    button.textContent = "Запустить сетевую проверку";
  }
}

async function refreshAvailableQualities() {
  const select = $("quality");
  const previous = select.value || lastSavedSettings.quality || "auto";
  try {
    const snapshot = await sendToCurrentPage("TT_GET_QUALITIES");
    if (!snapshot?.ok || !Array.isArray(snapshot.qualities) || !snapshot.qualities.length) {
      $("qualityHelp").textContent = snapshot?.message || "Список качества пока недоступен. Убедись, что видео уже запущено.";
      return;
    }

    const options = [{ value: "auto", label: "Авто · выбирает Twitch" }];
    const availableValues = new Set(["auto"]);
    const sorted = [...snapshot.qualities].sort((a, b) =>
      (Number(b.height) || 0) - (Number(a.height) || 0) ||
      (Number(b.framerate) || 0) - (Number(a.framerate) || 0)
    );

    for (const quality of sorted) {
      const height = Number(quality.height) || 0;
      const fps = Number(quality.framerate) || 30;
      let value = "";
      if (quality.isSource || String(quality.group || "").toLowerCase() === "chunked") value = "source";
      else if (height > 0) value = `${height}p${fps >= 50 ? "60" : ""}`;
      if (!value || availableValues.has(value)) continue;
      availableValues.add(value);
      const label = quality.name || `${height}p${fps >= 50 ? "60" : ""}`;
      options.push({ value, label });
    }

    select.replaceChildren(...options.map(({ value, label }) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }));

    let nextValue = "auto";
    if (snapshot.auto) {
      nextValue = "auto";
    } else if (snapshot.current) {
      const currentHeight = Number(snapshot.current.height) || 0;
      const currentMode = snapshot.current.isSource
        ? "source"
        : currentHeight
          ? `${currentHeight}p${Number(snapshot.current.framerate) >= 50 ? "60" : ""}`
          : "auto";
      nextValue = availableValues.has(currentMode) ? currentMode : (availableValues.has(previous) ? previous : "auto");
    } else if (availableValues.has(previous)) {
      nextValue = previous;
    }
    select.value = nextValue;
    $("qualityHelp").textContent = `Найдено вариантов: ${options.length - 1}. Качество меняется напрямую через контроллер плеера, без открытия меню Twitch.`;
  } catch (_) {
    $("qualityHelp").textContent = "Не удалось получить список качества. Видео должно быть запущено, а плеер Twitch полностью загружен.";
  }
}

async function applyQuality() {
  const button = $("applyQuality");
  button.disabled = true;
  $("qualityHelp").textContent = "Передаю команду непосредственно плееру…";
  try {
    const response = await sendToCurrentPage("TT_APPLY_QUALITY", { mode: $("quality").value });
    $("qualityHelp").textContent = response?.message || "Плеер не подтвердил смену качества.";
    if (response?.ok && response.selected?.name) {
      const selectedLabel = response.selected.name;
      $("qualityHelp").textContent = response.message || `Выбрано: ${selectedLabel}.`;
    }
  } catch (_) {
    $("qualityHelp").textContent = "Не удалось связаться с плеером. Обнови вкладку Twitch и повтори.";
  } finally {
    button.disabled = false;
  }
}

async function recoverPlayer() {
  const button = $("recoverPlayer");
  button.disabled = true;
  $("playerStatus").textContent = "Пробую мягкое восстановление…";
  try {
    const result = await sendToCurrentPage("TT_RECOVER_PLAYER");
    $("playerStatus").textContent = result?.message || "Плеер не вернул результат.";
  } catch (_) {
    $("playerStatus").textContent = "Не удалось связаться с плеером. Перезагрузи вкладку Twitch.";
  } finally {
    button.disabled = false;
  }
}

async function checkChat() {
  $("chatConnectionStatus").textContent = "Проверяю чат…";
  try {
    const result = await sendToCurrentPage("TT_GET_CHAT_STATUS");
    $("chatConnectionStatus").textContent = result?.message || "Статус чата недоступен.";
    $("chatConnectionHint").textContent = result?.blocked
      ? "IRC-соединение заблокировано настройкой экономии"
      : result?.processing ? "Активен ограниченный обработчик локальных фильтров" : "Чат не отключён. Фильтры включаются только при настройке правил.";
    $("chatStateBadge").textContent = result?.blocked ? "Отключён" : result?.found ? "Найден" : "Не найден";
  } catch (_) {
    $("chatConnectionStatus").textContent = "Открой канал Twitch, чтобы проверить чат.";
    $("chatConnectionHint").textContent = "Проверка доступна на странице трансляции.";
    $("chatStateBadge").textContent = "Нет страницы";
  }
}

function bindUiEvents() {
  const currentVersion = chrome.runtime.getManifest().version;
  $("extensionVersion").textContent = `v${currentVersion}`;
  setUpdateStatus("Установлена версия v" + currentVersion);
  $("openWorkspace").addEventListener("click", async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const suffix = tab?.id && /^https:\/\/(www\.|m\.)?twitch\.tv\//i.test(tab.url || "")
        ? "?tabId=" + encodeURIComponent(tab.id) : "";
      await chrome.tabs.create({ url: chrome.runtime.getURL("workspace.html") + suffix });
      window.close();
    } catch (error) {
      console.error("Twitch Tuner: не удалось открыть рабочую панель.", error);
      $("pageStatus").textContent = "Не удалось открыть рабочую панель";
    }
  });
  $("checkUpdates").addEventListener("click", checkForUpdates);
  $("downloadUpdate").addEventListener("click", openAvailableUpdate);
  CHECKBOX_IDS.forEach((id) => $(id).addEventListener("change", () => queueSave()));
  $("quality").addEventListener("change", () => queueSave());
  $("streamsChartsRefreshMinutes").addEventListener("change", () => queueSave());
  $("chatFontSize").addEventListener("input", () => queueSave({ delayed: true }));
  $("chatFontSize").addEventListener("change", () => queueSave());
  TEXT_IDS.forEach((id) => $(id).addEventListener("input", () => queueSave({ delayed: true })));

  document.querySelectorAll("[data-preset]").forEach((button) => {
    button.addEventListener("click", () => applyPreset(button.dataset.preset));
  });
  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab));
  });
  $("openVideoTab").addEventListener("click", () => setTab("video"));
  $("refreshHome").addEventListener("click", refreshDiagnostics);
  $("refreshDiagnostics").addEventListener("click", refreshDiagnostics);
  $("runNetworkTest").addEventListener("click", runNetworkTest);
  $("applyQuality").addEventListener("click", applyQuality);
  $("recoverPlayer").addEventListener("click", recoverPlayer);
  $("exportSettings").addEventListener("click", exportSettingsBackup);
  $("importSettings").addEventListener("click", () => $("importSettingsFile").click());
  $("importSettingsFile").addEventListener("change", (event) => {
    importSettingsBackup(event.target.files?.[0]);
  });
  $("checkChat").addEventListener("click", checkChat);
  $("freezeProtection").addEventListener("change", () => {
    $("autoReloadOnFreeze").disabled = !$("freezeProtection").checked;
  });
  $("reset").addEventListener("click", async () => {
    window.clearTimeout(textSaveTimer);
    textSaveTimer = 0;
    if (saveStateTimer) window.clearTimeout(saveStateTimer);
    await saveQueue;
    const syncChat = ["enabled", "hideChat", "blockChat"].some((key) => lastSavedSettings[key] !== DEFAULTS[key]);
    await chrome.storage.local.set(DEFAULTS);
    paint(DEFAULTS);
    await broadcastSettings(DEFAULTS, syncChat);
    lastSavedSettings = { ...DEFAULTS };
    $("layoutStatus").textContent = "Настройки сброшены. Twitch применяет изменения без перезагрузки страницы, если это поддерживается элементом.";
    $("footerSaveState").textContent = "Сброшено";
  });
}

async function init() {
  bindUiEvents();
  try {
    lastSavedSettings = await getSettings();
  } catch (error) {
    console.error("Twitch Tuner: не удалось прочитать настройки.", error);
    lastSavedSettings = { ...DEFAULTS };
    $("saveState").textContent = "Настройки недоступны";
  }
  paint(lastSavedSettings);
  document.querySelector(".app").setAttribute("aria-busy", "false");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const isTwitch = /^https:\/\/(www\.|m\.)?twitch\.tv\//i.test(tab?.url || "");
    currentPageIsTwitch = isTwitch;
    $("pageStatus").textContent = isTwitch
      ? "Twitch обнаружен · обзор раз в 6 с"
      : "Открой трансляцию Twitch для диагностики";
    if (isTwitch) {
      startPlayerPolling();
      refreshAvailableQualities();
    }
  } catch (error) {
    console.warn("Twitch Tuner: не удалось определить активную вкладку.", error);
    $("pageStatus").textContent = "Не удалось определить активную вкладку";
  }
}

init().catch((error) => {
  console.error("Twitch Tuner popup init failed:", error);
  $("statusText").textContent = "Не удалось загрузить настройки";
  $("statusDot").classList.add("off");
  const app = document.querySelector(".app");
  if (app) app.setAttribute("aria-busy", "false");
  stopPlayerPolling();
});
