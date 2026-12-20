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
  hideRepeatedMessages: false,
  viewerComparisonEnabled: true,
  streamsChartsClientId: "",
  streamschartsToken: "",
  streamsChartsRefreshMinutes: 60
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
  if (area !== "local") return;
  if (changes.enabled || changes.hideChat || changes.blockChat) queueChatRuleSync();
  if (changes.streamsChartsClientId || changes.streamschartsToken || changes.streamsChartsRefreshMinutes) {
    clearExternalMetricCaches();
  }
});


const TRACKER_CACHE_MS = 30 * 60 * 1000;
const STREAM_LOOKUP_CACHE_MS = 6 * 60 * 60 * 1000;
const METRICS_CACHE_PREFIX = "tt:viewer-metrics:";

async function requestJson(url, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      cache: "no-store",
      credentials: "omit",
      redirect: "follow",
      signal: controller.signal
    });
    if (!response.ok) {
      const error = new Error("HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    const body = await response.text();
    try { return JSON.parse(body); }
    catch (_) { throw new Error("Сервис вернул не JSON."); }
  } finally {
    clearTimeout(timeout);
  }
}

async function getStoredMetric(key, maxAgeMs) {
  try {
    const stored = (await chrome.storage.local.get(key))[key];
    if (stored && Number.isFinite(stored.fetchedAt) && Date.now() - stored.fetchedAt < maxAgeMs) {
      return stored.data;
    }
  } catch (_) {
    // Metrics are optional; a storage issue must not affect Twitch playback.
  }
  return null;
}

async function storeMetric(key, data) {
  try {
    await chrome.storage.local.set({ [key]: { fetchedAt: Date.now(), data } });
  } catch (_) {
    // The next request can simply fetch the metric again.
  }
}

function finiteMetric(...values) {
  for (const value of values) {
    const number = Number(value);
    if (value !== null && value !== undefined && value !== "" && Number.isFinite(number) && number >= 0) {
      return Math.round(number);
    }
  }
  return null;
}

async function fetchTwitchTrackerMetric(channel) {
  const cacheKey = METRICS_CACHE_PREFIX + "tracker:" + channel;
  const cached = await getStoredMetric(cacheKey, TRACKER_CACHE_MS);
  if (cached) return { ...cached, cached: true };

  try {
    // TwitchTracker documents this Basic API as a 30-day channel summary.
    // It is an average-viewer benchmark, not a live concurrent-viewer count.
    const payload = await requestJson("https://twitchtracker.com/api/channels/summary/" + encodeURIComponent(channel));
    const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    const value = finiteMetric(
      data?.average_viewers,
      data?.avg_viewers,
      data?.averageViewers,
      data?.viewers_average
    );
    if (value === null) {
      return { available: false, status: "no-data", message: "TwitchTracker не вернул поле среднего числа зрителей." };
    }
    const result = {
      available: true,
      value,
      metric: "30-day average",
      updatedAt: Date.now(),
      sourceUrl: "https://twitchtracker.com/" + encodeURIComponent(channel)
    };
    await storeMetric(cacheKey, result);
    return result;
  } catch (error) {
    const status = error?.status === 403 ? "blocked"
      : error?.status === 404 ? "not-found"
      : error?.name === "AbortError" ? "timeout" : "unavailable";
    return {
      available: false,
      status,
      message: error?.status === 403
        ? "TwitchTracker отклонил API-запрос."
        : "TwitchTracker сейчас недоступен."
    };
  }
}

function parseStreamsChartsTime(value) {
  if (typeof value !== "string") return NaN;
  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  const withZone = /(?:Z|[+-]\\d{2}:?\\d{2})$/i.test(normalized) ? normalized : normalized + "Z";
  return new Date(withZone).getTime();
}

async function getStreamsChartsStreamId(channel, headers) {
  const cacheKey = METRICS_CACHE_PREFIX + "stream-id:" + channel;
  const cached = await getStoredMetric(cacheKey, STREAM_LOOKUP_CACHE_MS);
  if (cached?.streamId) return cached.streamId;

  const payload = await requestJson(
    "https://streamscharts.com/api/v2/channels/" + encodeURIComponent(channel) + "?platform=twitch&time=30-days",
    headers
  );
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const streams = Array.isArray(data?.streams_list) ? data.streams_list : [];
  const sorted = [...streams].sort((a, b) => {
    const aTime = Date.parse(a?.date || "") || 0;
    const bTime = Date.parse(b?.date || "") || 0;
    return bTime - aTime;
  });
  const latest = sorted[0];
  const streamId = String(latest?.id || latest?.stream_id || latest?.streamId || "");
  if (!/^\d{6,24}$/.test(streamId)) {
    throw new Error("Streams Charts не вернул ID текущей трансляции.");
  }
  await storeMetric(cacheKey, { streamId });
  return streamId;
}

async function fetchStreamsChartsSeries(channel, streamId, headers) {
  const url = "https://streamscharts.com/api/v2/channels/" + encodeURIComponent(channel) +
    "/streams-extra/" + encodeURIComponent(streamId) + "/intervals?platform=twitch";
  return requestJson(url, headers);
}

async function fetchStreamsChartsMetric(channel, settings) {
  const clientId = String(settings.streamsChartsClientId || "").trim();
  const token = String(settings.streamschartsToken || "").trim();
  if (!clientId || !token) {
    return { available: false, status: "needs-key", message: "Нужны Client-ID и Token Streams Charts." };
  }

  const refreshMinutes = [360, 720, 1440].includes(Number(settings.streamsChartsRefreshMinutes))
    ? Number(settings.streamsChartsRefreshMinutes) : 360;
  const cacheKey = METRICS_CACHE_PREFIX + "streamscharts:" + channel;
  const cached = await getStoredMetric(cacheKey, refreshMinutes * 60 * 1000);
  if (cached) {
    const sampleAgeMs = Number.isFinite(cached.sampleAt) ? Date.now() - cached.sampleAt : Infinity;
    return { ...cached, cached: true, stale: sampleAgeMs > 15 * 60 * 1000 };
  }

  const headers = { "Client-ID": clientId, Token: token };
  try {
    let streamId = await getStreamsChartsStreamId(channel, headers);
    let payload = await fetchStreamsChartsSeries(channel, streamId, headers);
    let points = Array.isArray(payload?.data) ? payload.data : [];
    let latest = [...points].reverse().find((point) => finiteMetric(point?.viewers) !== null);

    // If the last known stream ended or the service has not seen the current one yet,
    // refresh the stream lookup once before reporting the source as unavailable.
    let sampleTime = parseStreamsChartsTime(latest?.time);
    if (!latest || !Number.isFinite(sampleTime) || Date.now() - sampleTime > 30 * 60 * 1000) {
      try {
        await chrome.storage.local.remove(METRICS_CACHE_PREFIX + "stream-id:" + channel);
        const refreshedStreamId = await getStreamsChartsStreamId(channel, headers);
        if (refreshedStreamId !== streamId) {
          streamId = refreshedStreamId;
          payload = await fetchStreamsChartsSeries(channel, streamId, headers);
          points = Array.isArray(payload?.data) ? payload.data : [];
          latest = [...points].reverse().find((point) => finiteMetric(point?.viewers) !== null);
          sampleTime = parseStreamsChartsTime(latest?.time);
        }
      } catch (_) {
        // Keep the first response; the final freshness check below decides whether it is usable.
      }
    }

    const value = finiteMetric(latest?.viewers);
    if (value === null || !Number.isFinite(sampleTime)) {
      return { available: false, status: "no-data", message: "Нет доступного 5-минутного среза Streams Charts." };
    }
    if (Date.now() - sampleTime > 30 * 60 * 1000) {
      return { available: false, status: "stale", message: "Последний срез Streams Charts старше 30 минут." };
    }

    const result = {
      available: true,
      value,
      metric: "5-minute sample",
      sampleAt: sampleTime,
      stale: Date.now() - sampleTime > 15 * 60 * 1000,
      updatedAt: Date.now(),
      streamId,
      sourceUrl: "https://streamscharts.com/channels/" + encodeURIComponent(channel)
    };
    await storeMetric(cacheKey, result);
    return result;
  } catch (error) {
    const status = error?.status === 401 || error?.status === 403 ? "invalid-key"
      : error?.status === 429 ? "rate-limit"
      : error?.status === 404 ? "not-found"
      : error?.name === "AbortError" ? "timeout" : "unavailable";
    return {
      available: false,
      status,
      message: status === "invalid-key"
        ? "Streams Charts отклонил ключи или у API нет доступа."
        : status === "rate-limit"
          ? "Достигнут лимит запросов Streams Charts."
          : "Не удалось получить срез Streams Charts."
    };
  }
}

async function fetchExternalViewerMetrics(channel) {
  if (!/^[a-z0-9_]{2,25}$/i.test(channel)) {
    return { ok: false, message: "Некорректное имя канала." };
  }
  const settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  if (!settings.viewerComparisonEnabled) return { ok: false, disabled: true };
  const [tracker, streamsCharts] = await Promise.all([
    fetchTwitchTrackerMetric(channel),
    fetchStreamsChartsMetric(channel, settings)
  ]);
  return { ok: true, channel, tracker, streamsCharts, fetchedAt: Date.now() };
}

async function clearExternalMetricCaches() {
  try {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((key) => key.startsWith(METRICS_CACHE_PREFIX));
    if (keys.length) await chrome.storage.local.remove(keys);
  } catch (_) {
    // Cache invalidation is best-effort.
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "TT_FETCH_EXTERNAL_METRICS") {
    fetchExternalViewerMetrics(String(message.channel || "").toLowerCase())
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, message: "Ошибка получения внешней статистики." }));
    return true;
  }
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
