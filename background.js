"use strict";

/* Twitch Tuner v1.3.3 — service worker: значения по умолчанию, DNR-правило
   для IRC-сокета и проверка новых версий на GitHub. */

const CHAT_RULE_ID = 71001;
const UPDATE_ALARM = "tt-update-check";
const UPDATE_PERIOD_MINUTES = 360;
const UPDATE_KEY = "ttUpdate";
const UPDATE_MANIFEST_URL = "https://raw.githubusercontent.com/Pcuxxx/twitch-tuner/main/manifest.json";
const REPO_URL = "https://github.com/Pcuxxx/twitch-tuner";
const RELEASES_URL = `${REPO_URL}/releases`;

const DEFAULTS = Object.freeze({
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
});

let syncQueue = Promise.resolve();

/* ---------- блокировка чата ---------- */

function queueChatRuleSync() {
  syncQueue = syncQueue.then(syncChatRule).catch((error) => {
    console.error("Twitch Tuner: не удалось обновить сетевое правило чата.", error);
  });
  return syncQueue;
}

async function syncChatRule() {
  const settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  const shouldBlock = Boolean(settings.enabled && settings.blockChat);
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  const current = rules.find((rule) => rule.id === CHAT_RULE_ID);
  const valid = Boolean(current && current.action?.type === "block" &&
    current.condition?.urlFilter === "||irc-ws.chat.twitch.tv^" &&
    current.condition?.resourceTypes?.includes("websocket") &&
    current.condition?.initiatorDomains?.includes("www.twitch.tv") &&
    current.condition?.initiatorDomains?.includes("m.twitch.tv"));

  if (shouldBlock && valid) return;
  if (!shouldBlock && !current) return;

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: current ? [CHAT_RULE_ID] : [],
    addRules: shouldBlock ? [{
      id: CHAT_RULE_ID,
      priority: 1,
      action: { type: "block" },
      condition: {
        urlFilter: "||irc-ws.chat.twitch.tv^",
        resourceTypes: ["websocket"],
        initiatorDomains: ["www.twitch.tv", "m.twitch.tv"]
      }
    }] : []
  });
}

/* ---------- проверка обновлений ---------- */

function compareVersions(left, right) {
  const a = String(left || "0").split(".").map((part) => parseInt(part, 10) || 0);
  const b = String(right || "0").split(".").map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

async function checkForUpdates() {
  const local = chrome.runtime.getManifest().version;
  try {
    const response = await fetch(UPDATE_MANIFEST_URL, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const remote = await response.json();
    const remoteVersion = String(remote.version || "");
    const available = compareVersions(remoteVersion, local) > 0;
    const payload = {
      available,
      localVersion: local,
      remoteVersion,
      checkedAt: Date.now(),
      error: "",
      downloadUrl: `${RELEASES_URL}/latest/download/Twitch-Tuner-v${remoteVersion}.zip`,
      releasesUrl: `${RELEASES_URL}/latest`
    };
    await chrome.storage.local.set({ [UPDATE_KEY]: payload });
    return payload;
  } catch (error) {
    const payload = {
      available: false,
      localVersion: local,
      remoteVersion: "",
      checkedAt: Date.now(),
      error: String(error?.message || error),
      downloadUrl: `${RELEASES_URL}/latest`,
      releasesUrl: `${RELEASES_URL}/latest`
    };
    await chrome.storage.local.set({ [UPDATE_KEY]: payload });
    return payload;
  }
}

async function ensureUpdateAlarm() {
  const existing = await chrome.alarms.get(UPDATE_ALARM);
  if (!existing) {
    await chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: UPDATE_PERIOD_MINUTES, delayInMinutes: 1 });
  }
}

/* ---------- инициализация ---------- */

async function initializeDefaults() {
  const current = await chrome.storage.local.get(null);
  const missing = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (!(key in current)) missing[key] = value;
  }
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
  // Удаляем старую псевдо-опцию компактного интерфейса.
  if ("compactUI" in current) await chrome.storage.local.remove("compactUI");
}

chrome.runtime.onInstalled.addListener(async () => {
  try { await initializeDefaults(); }
  finally {
    await queueChatRuleSync();
    await ensureUpdateAlarm();
    await checkForUpdates();
  }
});

chrome.runtime.onStartup.addListener(() => {
  queueChatRuleSync();
  ensureUpdateAlarm();
  checkForUpdates();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === UPDATE_ALARM) checkForUpdates();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.enabled || changes.blockChat)) {
    queueChatRuleSync();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "TT_SYNC_CHAT_RULE") {
    queueChatRuleSync().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "TT_GET_RULE_STATUS") {
    chrome.declarativeNetRequest.getDynamicRules()
      .then((rules) => sendResponse({ chatBlocked: rules.some((rule) => rule.id === CHAT_RULE_ID) }))
      .catch(() => sendResponse({ chatBlocked: false }));
    return true;
  }
  if (message?.type === "TT_CHECK_UPDATE") {
    checkForUpdates()
      .then((payload) => sendResponse({ ok: true, ...payload }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (message?.type === "TT_GET_UPDATE") {
    chrome.storage.local.get({ [UPDATE_KEY]: null })
      .then((stored) => sendResponse({ ok: true, update: stored[UPDATE_KEY] }))
      .catch(() => sendResponse({ ok: false, update: null }));
    return true;
  }
  return false;
});
