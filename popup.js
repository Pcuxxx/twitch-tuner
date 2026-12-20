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
  hideRepeatedMessages: false
};

const CHECKBOX_IDS = [
  "enabled", "disableChat", "hideSidebar", "hideRecommendations", "hideCategories",
  "disablePreviews", "reduceAnimations", "pauseWhenHidden", "freezeProtection",
  "autoReloadOnFreeze", "autoQualityGuard", "chatCompact", "chatHideBadges", "chatHideAvatars", "hideRepeatedMessages"
];
const TEXT_IDS = ["hiddenChannels", "mutedUsers", "highlightedUsers", "mutedWords", "highlightedWords"];
const $ = (id) => document.getElementById(id);
let saveQueue = Promise.resolve();
let textSaveTimer = 0;
let saveStateTimer = 0;
let lastSavedSettings = { ...DEFAULTS };

// The popup exists only while it is open. Polling here cannot keep running in the background.
const PLAYER_REFRESH_INTERVAL_MS = 3000;
let playerRefreshTimer = 0;
let playerRefreshInFlight = false;
let currentPageIsTwitch = false;
let playerPopupClosing = false;

const GITHUB_RELEASES_API = "https://api.github.com/repos/Pcuxxx/twitch-tuner/releases/latest";
const GITHUB_API_ORIGIN = "https://api.github.com/*";
let latestReleaseUrl = "";
let latestAssetUrl = "";

function compareVersions(left, right) {
  const a = String(left).replace(/^v/i, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = String(right).replace(/^v/i, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

function openUpdateTarget() {
  const url = latestAssetUrl || latestReleaseUrl || "https://github.com/Pcuxxx/twitch-tuner/releases/latest";
  chrome.tabs.create({ url }).catch(() => {
    window.open(url, "_blank", "noopener");
  });
}

async function checkForUpdates() {
  const button = $("checkUpdates");
  const status = $("updateStatus");
  const title = $("updateStatusTitle");
  const download = $("downloadUpdate");
  button.disabled = true;
  download.hidden = true;
  button.textContent = "Проверяю…";
  status.textContent = "Проверяю GitHub Releases. Никаких фоновых запросов.";
  try {
    // Keep the permission prompt directly inside the click handler's user gesture.
    const permitted = await chrome.permissions.request({ origins: [GITHUB_API_ORIGIN] });
    if (!permitted) {
      title.textContent = `Установлена версия v${chrome.runtime.getManifest().version}`;
      status.textContent = "Доступ к GitHub API не выдан. Открою страницу релизов для ручной проверки.";
      latestReleaseUrl = "https://github.com/Pcuxxx/twitch-tuner/releases/latest";
      latestAssetUrl = "";
      download.hidden = false;
      download.textContent = "Открыть релизы";
      return;
    }

    const response = await fetch(GITHUB_RELEASES_API, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store"
    });
    if (response.status === 404) {
      title.textContent = `Установлена версия v${chrome.runtime.getManifest().version}`;
      status.textContent = "Публичных релизов пока нет. Исходники доступны на GitHub.";
      latestReleaseUrl = "https://github.com/Pcuxxx/twitch-tuner/releases";
      latestAssetUrl = "";
      download.hidden = false;
      download.textContent = "Открыть GitHub";
      return;
    }
    if (!response.ok) throw new Error(`GitHub ответил HTTP ${response.status}`);

    const release = await response.json();
    const currentVersion = chrome.runtime.getManifest().version;
    const latestVersion = String(release.tag_name || "").replace(/^v/i, "");
    latestReleaseUrl = release.html_url || "https://github.com/Pcuxxx/twitch-tuner/releases/latest";
    const zipAsset = (release.assets || []).find((asset) =>
      asset.name === `Twitch-Tuner-v${latestVersion}.zip` || /Twitch-Tuner.*\.zip$/i.test(asset.name || "")
    );
    latestAssetUrl = zipAsset?.browser_download_url || "";

    if (latestVersion && compareVersions(latestVersion, currentVersion) > 0) {
      title.textContent = `Доступно обновление v${latestVersion}`;
      status.textContent = "Скачай ZIP и замени файлы установленной распакованной версии. Браузер не разрешает расширению обновлять себя без подтверждения.";
      download.textContent = "Скачать ZIP";
      download.hidden = false;
    } else {
      title.textContent = `Установлена последняя версия v${currentVersion}`;
      status.textContent = "Новых релизов нет. Следующую версию можно будет скачать здесь.";
    }
  } catch (error) {
    title.textContent = `Установлена версия v${chrome.runtime.getManifest().version}`;
    status.textContent = `Не удалось проверить GitHub: ${error.message || "ошибка сети"}. Можно открыть страницу релизов вручную.`;
    latestReleaseUrl = "https://github.com/Pcuxxx/twitch-tuner/releases/latest";
    latestAssetUrl = "";
    download.textContent = "Открыть релизы";
    download.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Проверить";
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
    hiddenChannels: $("hiddenChannels").value.slice(0, 2500),
    chatCompact: $("chatCompact").checked,
    chatFontSize: Number($("chatFontSize").value),
    chatHideBadges: $("chatHideBadges").checked,
    chatHideAvatars: $("chatHideAvatars").checked,
    mutedUsers: $("mutedUsers").value.slice(0, 2000),
    highlightedUsers: $("highlightedUsers").value.slice(0, 2000),
    mutedWords: $("mutedWords").value.slice(0, 2000),
    highlightedWords: $("highlightedWords").value.slice(0, 2000),
    hideRepeatedMessages: $("hideRepeatedMessages").checked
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
      await chrome.tabs.sendMessage(tab.id, { type: "TT_APPLY_SETTINGS", settings });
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
    textSaveTimer = window.setTimeout(run, 260);
  } else {
    run();
  }
}

function setTab(name) {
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
  if (name === "video") refreshDiagnostics();
  if (name === "chat") checkChat();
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
  $("playerUpdatedAt").textContent = `Обновлено в ${formatPlayerUpdateTime()} · автораз в 3 с`;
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
  if (playerPopupClosing || !currentPageIsTwitch || document.visibilityState !== "visible") return;
  playerRefreshTimer = window.setTimeout(async () => {
    await refreshDiagnostics({ silent: true });
    schedulePlayerPolling();
  }, PLAYER_REFRESH_INTERVAL_MS);
}

function startPlayerPolling() {
  if (playerPopupClosing) return;
  stopPlayerPolling();
  if (!currentPageIsTwitch || document.visibilityState !== "visible") return;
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

async function applyQuality() {
  const button = $("applyQuality");
  button.disabled = true;
  $("qualityHelp").textContent = "Передаю команду текущему плееру…";
  try {
    const response = await sendToCurrentPage("TT_APPLY_QUALITY", { mode: $("quality").value });
    $("qualityHelp").textContent = response?.message || "Плеер не подтвердил смену качества.";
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
  $("extensionVersion").textContent = `v${chrome.runtime.getManifest().version}`;
  CHECKBOX_IDS.forEach((id) => $(id).addEventListener("change", () => queueSave()));
  $("quality").addEventListener("change", () => queueSave());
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
  $("checkUpdates").addEventListener("click", checkForUpdates);
  $("downloadUpdate").addEventListener("click", openUpdateTarget);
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
      ? "Twitch обнаружен · автообновление каждые 3 с"
      : "Открой трансляцию Twitch для диагностики";
    if (isTwitch) startPlayerPolling();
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
