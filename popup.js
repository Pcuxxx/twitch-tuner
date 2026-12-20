"use strict";

/* Twitch Tuner v1.3.3 — интерфейс попапа. */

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

const TEXT_KEYS = new Set([
  "hiddenChannels",
  "mutedUsers",
  "highlightedUsers",
  "mutedWords",
  "highlightedWords"
]);

let settings = { ...DEFAULTS };
let textTimer = 0;

const byId = (id) => document.getElementById(id);

function formatTime(stamp) {
  if (!stamp) return "";
  try {
    return new Date(stamp).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
  } catch {
    return "";
  }
}

/* ---------- вкладки ---------- */

function selectTab(name) {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.classList.toggle("is-active", tab.dataset.tab === name);
    tab.setAttribute("aria-selected", String(tab.dataset.tab === name));
  }
  for (const panel of document.querySelectorAll(".panel")) {
    panel.classList.toggle("is-active", panel.id === `panel-${name}`);
  }
}

/* ---------- настройки ---------- */

function renderInputs() {
  for (const input of document.querySelectorAll("[data-key]")) {
    const key = input.dataset.key;
    if (!(key in DEFAULTS)) continue;
    if (input.type === "checkbox") {
      input.checked = Boolean(settings[key]);
    } else if (input.type === "range") {
      input.value = Number(settings[key]) || DEFAULTS[key];
    } else {
      input.value = settings[key] ?? "";
    }
    const row = input.closest(".row, .field");
    if (row) row.classList.toggle("is-off", !settings.enabled);
  }
  const master = byId("masterToggle");
  if (master) {
    master.classList.toggle("is-off", !settings.enabled);
    master.setAttribute("aria-pressed", String(Boolean(settings.enabled)));
  }
  document.body.classList.toggle("is-disabled", !settings.enabled);
}

async function savePatch(patch) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set(patch);
  if (patch.blockChat !== undefined) {
    try { await chrome.runtime.sendMessage({ type: "TT_SYNC_CHAT_RULE" }); } catch {}
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "TT_APPLY_SETTINGS", settings });
    } catch {
      /* вкладка Twitch не открыта — применится при загрузке страницы */
    }
  }
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  settings = { ...DEFAULTS, ...stored };
  renderInputs();
}

function handleInput(event) {
  const input = event.target.closest("[data-key]");
  if (!input) return;
  const key = input.dataset.key;
  if (!(key in DEFAULTS)) return;

  let value;
  if (input.type === "checkbox") value = input.checked;
  else if (input.type === "range") value = Number(input.value);
  else value = input.value;

  if (TEXT_KEYS.has(key)) {
    clearTimeout(textTimer);
    textTimer = window.setTimeout(() => savePatch({ [key]: value }), 350);
    renderInputs();
    return;
  }

  savePatch({ [key]: value }).then(renderInputs);
}

/* ---------- обновления ---------- */

function renderUpdate(update) {
  const banner = byId("updateBanner");
  const status = byId("updateStatus");
  if (!banner || !status) return;

  if (!update) {
    banner.hidden = true;
    status.textContent = "Ещё не проверялось.";
    return;
  }

  const when = formatTime(update.checkedAt);

  if (update.error) {
    banner.hidden = true;
    status.textContent = `Проверка не удалась: ${update.error}`;
    return;
  }

  if (update.available) {
    banner.hidden = false;
    byId("updateTitle").textContent = `Доступна версия ${update.remoteVersion}`;
    byId("updateMeta").textContent = `Установлена ${update.localVersion}${when ? ` · проверено ${when}` : ""}`;
    byId("updateLink").href = update.downloadUrl || update.releasesUrl;
    status.textContent = `На GitHub ${update.remoteVersion}, установлена ${update.localVersion}.`;
  } else {
    banner.hidden = true;
    status.textContent = `Последняя версия ${update.localVersion}${when ? ` · проверено ${when}` : ""}.`;
  }
}

async function pullUpdateState() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: "TT_GET_UPDATE" });
    renderUpdate(reply?.update || null);
  } catch {
    renderUpdate(null);
  }
}

async function checkUpdateNow() {
  const status = byId("updateStatus");
  if (status) status.textContent = "Проверяю GitHub…";
  try {
    const reply = await chrome.runtime.sendMessage({ type: "TT_CHECK_UPDATE" });
    renderUpdate(reply?.ok ? reply : { error: reply?.error || "нет ответа", checkedAt: Date.now(), localVersion: "?" });
  } catch (error) {
    renderUpdate({ error: String(error?.message || error), checkedAt: Date.now(), localVersion: "?" });
  }
}

/* ---------- диагностика сети ---------- */

async function runNetworkCheck() {
  const out = byId("netResult");
  if (out) out.textContent = "Замеряю задержку…";
  let rtt = 0;
  try {
    const started = performance.now();
    await fetch(`https://www.twitch.tv/favicon.ico?_tt=${Date.now()}`, { cache: "no-store" });
    rtt = Math.round(performance.now() - started);
  } catch {
    rtt = 0;
  }

  const parts = [];
  parts.push(rtt ? `задержка ~${rtt} мс` : "задержка: нет ответа");

  const connection = navigator.connection;
  if (connection?.effectiveType) parts.push(`сеть ${connection.effectiveType}`);
  if (typeof connection?.downlink === "number") parts.push(`${connection.downlink.toFixed(1)} Мбит/с`);

  if (out) out.textContent = `${parts.join(" · ")}.`;
}

/* ---------- запуск ---------- */

document.addEventListener("DOMContentLoaded", async () => {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => selectTab(tab.dataset.tab));
  }
  document.addEventListener("input", handleInput);
  document.addEventListener("change", handleInput);
  byId("checkUpdate")?.addEventListener("click", checkUpdateNow);
  byId("runNet")?.addEventListener("click", runNetworkCheck);

  await loadSettings();
  await pullUpdateState();
});
