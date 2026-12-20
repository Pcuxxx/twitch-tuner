"use strict";

/* Twitch Tuner v1.3.3 — всё, что происходит на странице Twitch.
   Настройки приходят из chrome.storage.local, применяются без перезагрузки. */

const WATCHDOG_TICK_MS = 5000;
const FREEZE_DELAY_MS = 18000;
const RECOVER_WINDOW_MS = 14000;
const QUALITY_MIN_GAP_MS = 180000;
const QUALITY_LOSS_THRESHOLD = 0.08;
const QUALITY_STRIKES = 3;
const RELOAD_GUARD_KEY = "ttLastAutoReloadAt";
const RELOAD_GUARD_MS = 300000;
const DYNAMIC_STYLE_ID = "twitch-tuner-dynamic-style";
const PLACEHOLDER_ID = "tt-chat-paused-placeholder";

const MESSAGE_SELECTOR = [
  '[data-a-target="chat-line-message"]',
  ".chat-line__message",
  '[data-test-selector="chat-line-message"]'
].join(",");

const CHAT_CONTAINER_SELECTORS = [
  '[data-test-selector="chat-scrollable-area__message-container"]',
  ".chat-scrollable-area__message-container",
  '[aria-label="Chat messages"]'
];

const CHAT_PANEL_SELECTORS = [
  '[data-test-selector="chat-room-component-layout"]',
  '[aria-label="Twitch Chat"]',
  ".chat-shell"
];

const PAGE_CLASSES = {
  hideChat: "tt-hide-chat",
  hideSidebar: "tt-hide-sidebar",
  hideRecommendations: "tt-hide-recommendations",
  hideCategories: "tt-hide-categories",
  reduceAnimations: "tt-reduce-animations",
  chatCompact: "tt-chat-compact",
  chatHideBadges: "tt-chat-hide-badges",
  chatHideAvatars: "tt-chat-hide-avatars"
};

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

let settings = { ...DEFAULTS };
let lastMessageSignature = "";
let observer = null;
let observerTimer = 0;
let watchdogTimer = 0;
let recoverTimer = 0;
let lastFrameCount = -1;
let lastTime = -1;
let stalledSince = 0;
let recovering = false;
let qualityStrikes = 0;
let lastQualityChange = 0;
let lastKnownQuality = "";
let visibilityHookInstalled = false;

/* ---------- утилиты ---------- */

function parseList(value) {
  return String(value || "")
    .split(/[\n,]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function visibleVideo() {
  const videos = Array.from(document.querySelectorAll("video"));
  let best = null;
  let bestArea = 0;
  for (const video of videos) {
    const rect = video.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (rect.width < 120 || rect.height < 90) continue;
    if (area > bestArea) {
      best = video;
      bestArea = area;
    }
  }
  return best;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripAccents(value) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

/* ---------- страница ---------- */

function applyPageClasses() {
  const root = document.documentElement;
  if (!root) return;
  const on = settings.enabled;
  for (const [key, className] of Object.entries(PAGE_CLASSES)) {
    const value = key === "reduceAnimations" ? settings.reduceAnimations : settings[key];
    root.classList.toggle(className, Boolean(on && value));
  }
  root.style.setProperty("--tt-chat-font-size", `${Number(settings.chatFontSize) || 13}px`);
}

function applyDynamicStyles() {
  let style = document.getElementById(DYNAMIC_STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = DYNAMIC_STYLE_ID;
    (document.head || document.documentElement).appendChild(style);
  }

  const rules = [];
  const channels = parseList(settings.hiddenChannels);
  if (settings.enabled && channels.length) {
    for (const channel of channels) {
      const safe = channel.replace(/[^a-z0-9_]/g, "");
      if (!safe) continue;
      rules.push(
        `html a[href="/${safe}"]{display:none !important}`,
        `html [data-a-target="side-nav-card"] a[href="/${safe}"]{display:none !important}`
      );
    }
  }
  style.textContent = rules.join("\n");
}

/* ---------- чат: панель и фильтры ---------- */

function findChatPanel() {
  for (const selector of CHAT_PANEL_SELECTORS) {
    const node = document.querySelector(selector);
    if (node) return node;
  }
  return null;
}

function renderChatPlaceholder(panel) {
  let placeholder = document.getElementById(PLACEHOLDER_ID);
  if (!placeholder) {
    placeholder = document.createElement("div");
    placeholder.id = PLACEHOLDER_ID;

    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 128 128");
    icon.setAttribute("class", "tt-chat-paused-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = [
      '<rect x="3" y="3" width="122" height="122" rx="29" fill="#17131e" stroke="#66507d" stroke-width="3"/>',
      '<path d="M26 39H102M26 64H102M26 89H102" fill="none" stroke="#51445f" stroke-width="7" stroke-linecap="round"/>',
      '<path d="M26 39H47M26 64H75M26 89H57" fill="none" stroke="#8f70b2" stroke-width="7" stroke-linecap="round"/>',
      '<circle cx="48" cy="39" r="8" fill="#d5b9fa" stroke="#17131e" stroke-width="3"/>',
      '<circle cx="76" cy="64" r="8" fill="#8bd8b5" stroke="#17131e" stroke-width="3"/>',
      '<circle cx="58" cy="89" r="8" fill="#d5b9fa" stroke="#17131e" stroke-width="3"/>'
    ].join("");

    const title = document.createElement("span");
    title.className = "tt-chat-paused-title";
    title.textContent = "Чат на паузе";

    const copy = document.createElement("span");
    copy.className = "tt-chat-paused-copy";
    copy.textContent = "Соединение с чатом закрыто. Сообщения не грузятся и не тратят трафик.";

    const hint = document.createElement("span");
    hint.className = "tt-chat-paused-hint";
    hint.textContent = "Twitch Tuner";

    const enable = document.createElement("button");
    enable.className = "tt-chat-paused-enable";
    enable.type = "button";
    enable.textContent = "Включить чат";
    enable.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await chrome.storage.local.set({ hideChat: false, blockChat: false });
    });

    placeholder.append(icon, title, copy, enable, hint);
  }

  if (placeholder.parentElement !== panel) {
    panel.classList.add("tt-chat-paused-host");
    panel.appendChild(placeholder);
  }
}

function clearChatPlaceholder() {
  const placeholder = document.getElementById(PLACEHOLDER_ID);
  if (placeholder) {
    const host = placeholder.parentElement;
    placeholder.remove();
    if (host) host.classList.remove("tt-chat-paused-host");
  }
}

function syncChatPausedCard() {
  const shouldShow = Boolean(settings.enabled && settings.hideChat && settings.blockChat);
  if (!shouldShow) {
    clearChatPlaceholder();
    return;
  }
  const panel = findChatPanel();
  if (panel) renderChatPlaceholder(panel);
}

function textOfNode(node) {
  return (node.textContent || "").replace(/\s+/g, " ").trim();
}

function includesAny(haystack, needles) {
  if (!needles.length) return false;
  return needles.some((needle) => haystack.includes(needle));
}

function matchesAnyWord(text, words) {
  if (!words.length) return false;
  for (const word of words) {
    const pattern = word.length > 12 ? word : `\\b${escapeRegExp(word)}\\b`;
    try {
      if (new RegExp(pattern, "i").test(text)) return true;
    } catch {
      if (text.includes(word)) return true;
    }
  }
  return false;
}

function filterMessage(line) {
  if (!settings.enabled) return;

  const userNode = line.querySelector('[data-a-target="chat-message-username"], .chat-author__display-name');
  const user = stripAccents(textOfNode(userNode).toLowerCase()).replace(/^@/, "");
  const body = stripAccents(textOfNode(line.querySelector('[data-a-target="chat-line-message-body"], .text-fragment') || line).toLowerCase());

  const mutedUsers = parseList(settings.mutedUsers).map((name) => name.replace(/^@/, ""));
  if (user && mutedUsers.includes(user)) {
    line.dataset.ttFiltered = "muted-user";
    line.style.display = "none";
    return;
  }

  const mutedWords = parseList(settings.mutedWords).map(stripAccents);
  if (body && matchesAnyWord(body, mutedWords)) {
    line.dataset.ttFiltered = "muted-word";
    line.style.display = "none";
    return;
  }

  const highlightedUsers = parseList(settings.highlightedUsers).map((name) => name.replace(/^@/, ""));
  if (user && highlightedUsers.includes(user)) {
    line.classList.add("tt-hl-user");
  }

  const highlightedWords = parseList(settings.highlightedWords).map(stripAccents);
  if (body && includesAny(body, highlightedWords)) {
    line.classList.add("tt-hl-word");
  }

  if (settings.hideRepeatedMessages) {
    const signature = `${user}|${body}`;
    if (signature && signature === lastMessageSignature && line.dataset.ttRepeated !== "true") {
      line.dataset.ttRepeated = "true";
      line.classList.add("tt-repeated");
    }
    lastMessageSignature = signature;
  }
}

function processMessages(root) {
  if (!root || !root.querySelectorAll) return;
  if (!settings.enabled) return;
  const lines = root.matches?.(MESSAGE_SELECTOR) ? [root] : [];
  const nested = root.querySelectorAll(MESSAGE_SELECTOR);
  for (const line of lines) filterMessage(line);
  for (const line of nested) filterMessage(line);
}

function ensureObserver() {
  const needed = settings.enabled && (
    parseList(settings.mutedUsers).length > 0 ||
    parseList(settings.highlightedUsers).length > 0 ||
    parseList(settings.mutedWords).length > 0 ||
    parseList(settings.highlightedWords).length > 0 ||
    settings.hideRepeatedMessages
  );

  if (!needed) {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    return;
  }

  const container = CHAT_CONTAINER_SELECTORS.map((selector) => document.querySelector(selector)).find(Boolean);
  if (!container) return;
  if (observer && observer.__ttTarget === container) return;

  if (observer) observer.disconnect();
  observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1) processMessages(node);
      }
    }
  });
  observer.__ttTarget = container;
  observer.observe(container, { childList: true, subtree: true });
  processMessages(container);
}

/* ---------- превью карточек ---------- */

function installPreviewBlocker() {
  if (!settings.enabled || !settings.disablePreviews) return;
  const handler = (event) => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    if (video.closest?.('[data-a-target="video-player"], .video-player')) return;
    if (event.type === "play") {
      try { video.pause(); } catch {}
      video.removeAttribute("src");
    } else {
      try { video.currentTime = 0; video.pause(); } catch {}
    }
  };
  document.addEventListener("play", handler, true);
  document.addEventListener("pointerover", handler, { capture: true, passive: true });
}

/* ---------- плеер: watchdog зависаний ---------- */

function readQualityLabel() {
  const label = document.querySelector('[data-a-target="player-settings-menu"] [aria-checked="true"]');
  return label ? textOfNode(label) : "";
}

function setQualityByStep() {
  const player = document.querySelector('[data-a-target="video-player"] video');
  if (!player) return false;
  const settingsButton = document.querySelector('[data-a-target="player-settings-button"]');
  if (!settingsButton) return false;
  settingsButton.click();
  const menu = document.querySelector('[data-a-target="player-settings-menu"]');
  if (!menu) return false;
  const qualityItem = Array.from(menu.querySelectorAll('[data-a-target="player-settings-menu-item-quality"]'))
    .find((node) => node.offsetParent !== null);
  if (!qualityItem) return false;
  qualityItem.click();
  const options = Array.from(document.querySelectorAll('[data-a-target="player-settings-submenu-quality-option"]'));
  const currentIndex = options.findIndex((node) => node.getAttribute("aria-checked") === "true" ||
    node.querySelector('[aria-checked="true"]'));
  const target = options[currentIndex >= 0 ? Math.min(currentIndex + 1, options.length - 1) : 0];
  if (!target) return false;
  target.querySelector("button, [role='option']")?.click();
  return true;
}

function softRecover(video) {
  recovering = true;
  stalledSince = 0;
  try {
    video.pause();
    video.currentTime = video.currentTime;
    video.load?.();
    video.play().catch(() => {});
  } catch {}

  if (!settings.autoReloadOnFreeze) {
    recoverTimer = window.setTimeout(() => {
      recovering = false;
      lastTime = -1;
      lastFrameCount = -1;
    }, RECOVER_WINDOW_MS);
    return;
  }

  const lastReload = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
  if (Date.now() - lastReload < RELOAD_GUARD_MS) {
    recovering = false;
    return;
  }
  sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
  location.reload();
}

function watchdogTick() {
  clearTimeout(watchdogTimer);
  if (!(settings.enabled && settings.freezeProtection) || document.hidden) {
    watchdogTimer = window.setTimeout(watchdogTick, WATCHDOG_TICK_MS);
    return;
  }

  const video = visibleVideo();
  if (video) {
    const quality = video.getVideoPlaybackQuality?.();
    const frames = quality ? quality.totalVideoFrames : -1;
    const time = video.currentTime;
    const playing = !video.paused && !video.ended;
    const moved = frames !== lastFrameCount || Math.abs(time - lastTime) > 0.05;

    if (playing && moved) {
      stalledSince = 0;
    } else if (playing && !moved) {
      if (!stalledSince) stalledSince = Date.now();
      if (!recovering && Date.now() - stalledSince >= FREEZE_DELAY_MS) softRecover(video);
    } else {
      stalledSince = 0;
    }

    if (typeof frames === "number" && typeof frames === "number" && quality) {
      const dropped = quality.droppedVideoFrames;
      const total = quality.totalVideoFrames;
      if (total > 0 && dropped / total >= QUALITY_LOSS_THRESHOLD && settings.autoQualityGuard) {
        qualityStrikes += 1;
        if (qualityStrikes >= QUALITY_STRIKES && Date.now() - lastQualityChange >= QUALITY_MIN_GAP_MS) {
          if (setQualityByStep()) lastQualityChange = Date.now();
          qualityStrikes = 0;
        }
      } else {
        qualityStrikes = 0;
      }
    }

    lastFrameCount = frames;
    lastTime = time;
  }

  watchdogTimer = window.setTimeout(watchdogTick, WATCHDOG_TICK_MS);
}

/* ---------- фоновая вкладка ---------- */

function installVisibilityHook() {
  if (visibilityHookInstalled) return;
  visibilityHookInstalled = true;
  document.addEventListener("visibilitychange", () => {
    if (!settings.enabled || !settings.pauseWhenHidden) return;
    const video = visibleVideo();
    if (!video) return;
    if (document.hidden) {
      video.pause();
    } else if (settings.pauseWhenHidden) {
      video.play().catch(() => {});
    }
  });
}

/* ---------- применение настроек ---------- */

function applySettings() {
  lastMessageSignature = "";
  applyPageClasses();
  applyDynamicStyles();
  syncChatPausedCard();
  ensureObserver();
  document.querySelectorAll("[data-tt-filtered], [data-tt-repeated]").forEach((line) => {
    delete line.dataset.ttFiltered;
    delete line.dataset.ttRepeated;
    line.style.removeProperty("display");
    line.classList.remove("tt-repeated", "tt-hl-user", "tt-hl-word");
  });
  if (observer && observer.__ttTarget) processMessages(observer.__ttTarget);
  scheduleObserverRetry();
}

function scheduleObserverRetry() {
  clearTimeout(observerTimer);
  observerTimer = window.setTimeout(() => {
    ensureObserver();
    syncChatPausedCard();
  }, 2000);
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  settings = { ...DEFAULTS, ...stored };
  applySettings();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  for (const [key, change] of Object.entries(changes)) {
    if (key in DEFAULTS) settings[key] = change.newValue;
  }
  applySettings();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "TT_APPLY_SETTINGS") {
    if (message.settings) settings = { ...settings, ...message.settings };
    applySettings();
    sendResponse({ ok: true });
  }
});

loadSettings().catch((error) => {
  console.error("Twitch Tuner: настройки не загрузились.", error);
});

installPreviewBlocker();
installVisibilityHook();
watchdogTick();
lastKnownQuality = readQualityLabel();
