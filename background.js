"use strict";

const CHAT_RULE_ID = 71001;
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

function queueChatRuleSync() {
  syncQueue = syncQueue.then(syncChatRule).catch((error) => {
    console.error("Twitch Tuner: не удалось обновить сетевое правило чата.", error);
  });
  return syncQueue;
}

async function syncChatRule() {
  const settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  const shouldBlock = Boolean(settings.enabled && settings.hideChat && settings.blockChat);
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

async function initializeDefaults() {
  const current = await chrome.storage.local.get(null);
  const missing = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (!(key in current)) missing[key] = value;
  }
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
  // Remove the old pseudo-compact option: it never produced a reliably smaller layout.
  if ("compactUI" in current) await chrome.storage.local.remove("compactUI");
}

chrome.runtime.onInstalled.addListener(async () => {
  try { await initializeDefaults(); }
  finally { await queueChatRuleSync(); }
});

chrome.runtime.onStartup.addListener(queueChatRuleSync);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.enabled || changes.hideChat || changes.blockChat)) {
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
  return false;
});
