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
  streamsChartsRefreshMinutes: 360,
  blockTwitchAds: true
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
  if (changes.streamsChartsClientId || changes.streamschartsToken || changes.streamsChartsRefreshMinutes || changes.viewerComparisonEnabled) {
    clearExternalMetricCaches();
  }
});


const TRACKER_CACHE_MS = 30 * 60 * 1000;
const STREAM_LOOKUP_CACHE_MS = 6 * 60 * 60 * 1000;
const METRICS_CACHE_PREFIX = "tt:viewer-metrics:";
let externalCacheGeneration = 0;
let externalCacheWriteQueue = Promise.resolve();
let externalCacheInvalidation = Promise.resolve();
const MAX_METRIC_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_EMOTE_RESPONSE_BYTES = 2500000;

async function readResponseTextLimited(response, maximumBytes) {
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    const error = new Error("Сервис вернул слишком большой ответ.");
    error.code = "RESPONSE_TOO_LARGE";
    try { await response.body?.cancel(); } catch (_) {}
    throw error;
  }

  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maximumBytes) {
      const error = new Error("Сервис вернул слишком большой ответ.");
      error.code = "RESPONSE_TOO_LARGE";
      throw error;
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value?.byteLength || 0;
      if (totalBytes > maximumBytes) {
        try { await reader.cancel(); } catch (_) {}
        const error = new Error("Сервис вернул слишком большой ответ.");
        error.code = "RESPONSE_TOO_LARGE";
        throw error;
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
}

async function requestJson(url, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      cache: "no-store",
      credentials: "omit",
      // Streams Charts receives user-supplied credentials; never forward them through redirects.
      // Public unauthenticated TwitchTracker requests retain normal redirect handling.
      redirect: Object.keys(headers).length ? "error" : "follow",
      signal: controller.signal
    });
    if (!response.ok) {
      const error = new Error("HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    const body = await readResponseTextLimited(response, MAX_METRIC_RESPONSE_BYTES);
    try { return JSON.parse(body); }
    catch (_) { throw new Error("Сервис вернул не JSON."); }
  } finally {
    clearTimeout(timeout);
  }
}

async function getStoredMetric(key, maxAgeMs, generation = externalCacheGeneration) {
  if (generation !== externalCacheGeneration) return null;
  try {
    const stored = (await chrome.storage.local.get(key))[key];
    if (generation !== externalCacheGeneration) return null;
    if (stored && Number.isFinite(stored.fetchedAt) && Date.now() - stored.fetchedAt < maxAgeMs) {
      return stored.data;
    }
  } catch (_) {
    // Metrics are optional; a storage issue must not affect Twitch playback.
  }
  return null;
}

async function storeMetric(key, data, generation = externalCacheGeneration) {
  const operation = externalCacheWriteQueue.then(async () => {
    if (generation !== externalCacheGeneration) return;
    try {
      await chrome.storage.local.set({ [key]: { fetchedAt: Date.now(), data } });
    } catch (_) {
      // The next request can simply fetch the metric again.
    }
  });
  externalCacheWriteQueue = operation.catch(() => {});
  return operation;
}

async function removeMetric(key, generation = externalCacheGeneration) {
  const operation = externalCacheWriteQueue.then(async () => {
    if (generation !== externalCacheGeneration) return;
    try {
      await chrome.storage.local.remove(key);
    } catch (_) {
      // A stale lookup entry will be checked against the returned stream.
    }
  });
  externalCacheWriteQueue = operation.catch(() => {});
  return operation;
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

async function fetchTwitchTrackerMetric(channel, generation = externalCacheGeneration) {
  const cacheKey = METRICS_CACHE_PREFIX + "tracker:" + channel;
  const cached = await getStoredMetric(cacheKey, TRACKER_CACHE_MS, generation);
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
    await storeMetric(cacheKey, result, generation);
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
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : normalized + "Z";
  return new Date(withZone).getTime();
}

async function getStreamsChartsStreamId(channel, headers, generation = externalCacheGeneration) {
  const cacheKey = METRICS_CACHE_PREFIX + "stream-id:" + channel;
  const cached = await getStoredMetric(cacheKey, STREAM_LOOKUP_CACHE_MS, generation);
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
  await storeMetric(cacheKey, { streamId }, generation);
  return streamId;
}

async function fetchStreamsChartsSeries(channel, streamId, headers) {
  const url = "https://streamscharts.com/api/v2/channels/" + encodeURIComponent(channel) +
    "/streams-extra/" + encodeURIComponent(streamId) + "/intervals?platform=twitch";
  return requestJson(url, headers);
}

async function fetchStreamsChartsMetric(channel, settings, generation = externalCacheGeneration) {
  const clientId = String(settings.streamsChartsClientId || "").trim();
  const token = String(settings.streamschartsToken || "").trim();
  if (!clientId || !token) {
    return { available: false, status: "needs-key", message: "Нужны Client-ID и Token Streams Charts." };
  }

  const refreshMinutes = [360, 720, 1440].includes(Number(settings.streamsChartsRefreshMinutes))
    ? Number(settings.streamsChartsRefreshMinutes) : 360;
  const cacheKey = METRICS_CACHE_PREFIX + "streamscharts:" + channel;
  const cached = await getStoredMetric(cacheKey, refreshMinutes * 60 * 1000, generation);
  if (cached) {
    const sampleAgeMs = Number.isFinite(cached.sampleAt) ? Date.now() - cached.sampleAt : Infinity;
    return { ...cached, cached: true, stale: sampleAgeMs > 15 * 60 * 1000 };
  }

  const headers = { "Client-ID": clientId, Token: token };
  try {
    let streamId = await getStreamsChartsStreamId(channel, headers, generation);
    let payload = await fetchStreamsChartsSeries(channel, streamId, headers);
    let points = Array.isArray(payload?.data) ? payload.data : [];
    let latest = [...points].reverse().find((point) => finiteMetric(point?.viewers) !== null);

    // If the last known stream ended or the service has not seen the current one yet,
    // refresh the stream lookup once before reporting the source as unavailable.
    let sampleTime = parseStreamsChartsTime(latest?.time);
    if (!latest || !Number.isFinite(sampleTime) || Date.now() - sampleTime > 30 * 60 * 1000) {
      try {
        await removeMetric(METRICS_CACHE_PREFIX + "stream-id:" + channel, generation);
        const refreshedStreamId = await getStreamsChartsStreamId(channel, headers, generation);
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
    await storeMetric(cacheKey, result, generation);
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

async function fetchExternalViewerMetricsUncached(channel) {
  if (!/^[a-z0-9_]{2,25}$/i.test(channel)) {
    return { ok: false, message: "Некорректное имя канала." };
  }
  await externalCacheInvalidation;
  const generation = externalCacheGeneration;
  const settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  if (generation !== externalCacheGeneration) return { ok: false, stale: true };
  if (!settings.viewerComparisonEnabled) return { ok: false, disabled: true };
  const [tracker, streamsCharts] = await Promise.all([
    fetchTwitchTrackerMetric(channel, generation),
    fetchStreamsChartsMetric(channel, settings, generation)
  ]);
  return { ok: true, channel, tracker, streamsCharts, fetchedAt: Date.now() };
}

const externalMetricRequests = new Map();
function fetchExternalViewerMetrics(channel) {
  const key = String(channel || "").toLowerCase();
  const existing = externalMetricRequests.get(key);
  if (existing) return existing;
  let request;
  request = fetchExternalViewerMetricsUncached(key)
    .finally(() => {
      if (externalMetricRequests.get(key) === request) externalMetricRequests.delete(key);
    });
  externalMetricRequests.set(key, request);
  return request;
}

function clearExternalMetricCaches() {
  // Old requests may still finish, but their cache writes are rejected by generation.
  externalCacheGeneration += 1;
  externalMetricRequests.clear();

  const operation = externalCacheWriteQueue.then(async () => {
    try {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((key) => key.startsWith(METRICS_CACHE_PREFIX));
      if (keys.length) await chrome.storage.local.remove(keys);
    } catch (_) {
      // Cache invalidation is best-effort.
    }
  });
  externalCacheWriteQueue = operation.catch(() => {});
  externalCacheInvalidation = externalCacheWriteQueue;
  return externalCacheInvalidation;
}

async function fetchEmoteCatalogRequestUncached(message) {
  let url;
  try { url = new URL(String(message.url || "")); }
  catch (_) { return { ok: false, message: "Некорректный адрес API." }; }
  const method = String(message.method || "GET").toUpperCase();
  const path = url.pathname;
  const allowed =
    (url.origin === "https://api.7tv.app" && (
      path === "/v3/emote-sets/global" || /^\/v3\/users\/twitch\/\d+$/.test(path) ||
      /^\/v3\/emote-sets\/[A-Za-z0-9_-]+$/.test(path)
    )) ||
    (url.origin === "https://api.betterttv.net" && (
      path === "/3/cached/emotes/global" || /^\/3\/cached\/users\/twitch\/\d+$/.test(path)
    )) ||
    (url.origin === "https://api.frankerfacez.com" && (
      path === "/v1/set/global" || /^\/v1\/room\/[a-z0-9_]{2,25}$/.test(path)
    )) ||
    (url.origin === "https://gql.twitch.tv" && path === "/gql");
  if (!allowed || (method !== "GET" && method !== "POST") ||
      (method === "POST" && !(url.origin === "https://gql.twitch.tv" && path === "/gql"))) {
    return { ok: false, message: "Запрос к неизвестному API заблокирован." };
  }
  let body = "";
  if (method === "POST") {
    body = String(message.body || "");
    if (body.length > 2048 || !/user\(login:\s*"/i.test(body)) {
      return { ok: false, message: "Некорректный запрос Twitch GQL." };
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const headers = { Accept: "application/json" };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers["Client-ID"] = "kimne78kx3ncx6brgo4mv6w6ki5h1ko";
    }
    const response = await fetch(url.href, {
      method, headers, body: method === "POST" ? body : undefined,
      credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal
    });
    if (!response.ok) return { ok: false, message: "API вернул HTTP " + response.status + "." };
    const responseText = await readResponseTextLimited(response, MAX_EMOTE_RESPONSE_BYTES);
    return { ok: true, data: JSON.parse(responseText) };
  } catch (error) {
    return { ok: false, message: error?.name === "AbortError" ? "API не ответил за 10 секунд." : "Не удалось получить каталог эмотов." };
  } finally { clearTimeout(timer); }
}

const emoteApiRequests = new Map();
function fetchEmoteCatalogRequest(message) {
  const url = String(message?.url || "");
  const method = String(message?.method || "GET").toUpperCase();
  const body = String(message?.body || "");
  if (url.length > 2048 || body.length > 2048) {
    return Promise.resolve({ ok: false, message: "Запрос к каталогу эмотов слишком большой." });
  }
  const key = method + "\u0000" + url + "\u0000" + body;
  const existing = emoteApiRequests.get(key);
  if (existing) return existing;
  const request = fetchEmoteCatalogRequestUncached(message)
    .finally(() => emoteApiRequests.delete(key));
  emoteApiRequests.set(key, request);
  return request;
}

const EMOTE_CACHE_STORAGE_KEY = "tt_emote_engine_cache_v1";
const EMOTE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const EMOTE_CACHE_MAX_CHANNELS = 6;
const EMOTE_CACHE_MAX_TWITCH_IDS = 100;
const EMOTE_CACHE_MAX_GLOBAL_EMOTES = 10500;
const EMOTE_CACHE_MAX_CHANNEL_EMOTES = 1260;

function normalizeEmoteCacheRecord(raw, scope) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const fetchedAt = Number(raw.fetchedAt);
  const now = Date.now();
  if (!Number.isFinite(fetchedAt) || fetchedAt < now - EMOTE_CACHE_MAX_AGE_MS || fetchedAt > now + 60000) {
    return null;
  }

  const complete = raw.complete === true;
  const retryAtValue = Number(raw.retryAt);
  const defaultRetry = fetchedAt + (complete ? 6 * 60 * 60 * 1000 : 5 * 60 * 1000);
  const retryAt = Number.isFinite(retryAtValue) && retryAtValue >= fetchedAt &&
    retryAtValue <= fetchedAt + EMOTE_CACHE_MAX_AGE_MS ? retryAtValue : defaultRetry;
  const maximum = scope === "global" ? EMOTE_CACHE_MAX_GLOBAL_EMOTES : EMOTE_CACHE_MAX_CHANNEL_EMOTES;
  const emotes = [];
  for (const item of (Array.isArray(raw.emotes) ? raw.emotes : []).slice(0, maximum)) {
    if (!item || typeof item !== "object") continue;
    const key = String(item.key || "");
    const id = String(item.id || "");
    const name = String(item.name || "").trim();
    const provider = String(item.provider || "");
    const url = String(item.url || "");
    if (!key || key.length > 120 || !id || id.length > 100 ||
        !/^[A-Za-z0-9_:!?-]{1,40}$/.test(name) || !/[A-Za-z0-9]/.test(name) ||
        !["7tv", "bttv", "ffz"].includes(provider) ||
        url.length > 2048 || !/^https:\/\//i.test(url)) continue;
    emotes.push({ key, id, name, provider, url, animated: Boolean(item.animated), scope });
  }
  return { fetchedAt, complete, retryAt, emotes };
}

function normalizeEmoteCacheSnapshot(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const global = normalizeEmoteCacheRecord(source.global, "global");
  const channels = {};
  const channelSource = source.channels && typeof source.channels === "object" && !Array.isArray(source.channels)
    ? source.channels : {};
  for (const [rawName, record] of Object.entries(channelSource).slice(0, 100)) {
    const name = String(rawName).trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9_]{2,25}$/.test(name)) continue;
    const normalized = normalizeEmoteCacheRecord(record, "channel");
    if (normalized) channels[name] = normalized;
  }

  const twitchIds = {};
  const idSource = source.twitchIds && typeof source.twitchIds === "object" && !Array.isArray(source.twitchIds)
    ? source.twitchIds : {};
  for (const [rawName, rawRecord] of Object.entries(idSource).slice(0, 200)) {
    const name = String(rawName).trim().replace(/^@/, "").toLowerCase();
    const id = String(rawRecord?.id || "");
    const fetchedAt = Number(rawRecord?.fetchedAt);
    const now = Date.now();
    if (!/^[a-z0-9_]{2,25}$/.test(name) || !/^\d{3,20}$/.test(id) ||
        !Number.isFinite(fetchedAt) || fetchedAt < now - EMOTE_CACHE_MAX_AGE_MS || fetchedAt > now + 60000) continue;
    twitchIds[name] = { id, fetchedAt };
  }
  return { global, channels, twitchIds };
}

function mergeEmoteCacheSnapshots(currentRaw, incomingRaw) {
  const current = normalizeEmoteCacheSnapshot(currentRaw);
  const incoming = normalizeEmoteCacheSnapshot(incomingRaw);
  const global = !current.global || (incoming.global && incoming.global.fetchedAt >= current.global.fetchedAt)
    ? incoming.global : current.global;

  const channels = { ...current.channels };
  for (const [name, record] of Object.entries(incoming.channels)) {
    if (!channels[name] || record.fetchedAt >= channels[name].fetchedAt) channels[name] = record;
  }
  const channelNames = Object.keys(channels)
    .sort((a, b) => channels[b].fetchedAt - channels[a].fetchedAt)
    .slice(0, EMOTE_CACHE_MAX_CHANNELS);

  const twitchIds = { ...current.twitchIds };
  for (const [name, record] of Object.entries(incoming.twitchIds)) {
    if (!twitchIds[name] || record.fetchedAt >= twitchIds[name].fetchedAt) twitchIds[name] = record;
  }
  const twitchNames = Object.keys(twitchIds)
    .sort((a, b) => twitchIds[b].fetchedAt - twitchIds[a].fetchedAt)
    .slice(0, EMOTE_CACHE_MAX_TWITCH_IDS);

  return {
    global,
    channels: Object.fromEntries(channelNames.map((name) => [name, channels[name]])),
    twitchIds: Object.fromEntries(twitchNames.map((name) => [name, twitchIds[name]]))
  };
}

let emoteCacheWriteQueue = Promise.resolve();

function enqueueEmoteCacheSave(incoming) {
  const operation = emoteCacheWriteQueue.then(async () => {
    const stored = await chrome.storage.local.get(EMOTE_CACHE_STORAGE_KEY);
    const current = stored[EMOTE_CACHE_STORAGE_KEY];
    const merged = mergeEmoteCacheSnapshots(current, incoming);
    await chrome.storage.local.set({ [EMOTE_CACHE_STORAGE_KEY]: merged });
    return { ok: true };
  });
  emoteCacheWriteQueue = operation.catch((error) => {
    console.warn("Twitch Tuner: ошибка очереди сохранения кеша эмотов.", error);
  });
  return operation;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "TT_SAVE_WORKSPACE") {
    enqueueWorkspaceSave(message.base, message.workspace)
      .then(sendResponse)
      .catch((error) => {
        console.warn("Twitch Tuner: не удалось сохранить рабочую панель.", error);
        sendResponse({ ok: false, message: "Не удалось сохранить рабочую панель." });
      });
    return true;
  }
  if (message?.type === "TT_SAVE_EMOTE_CACHE") {
    enqueueEmoteCacheSave(message.cache)
      .then(sendResponse)
      .catch((error) => {
        console.warn("Twitch Tuner: не удалось сохранить кеш эмотов.", error);
        sendResponse({ ok: false, message: "Не удалось сохранить кеш эмотов." });
      });
    return true;
  }
  if (message?.type === "TT_FETCH_EMOTE_JSON") {
    fetchEmoteCatalogRequest(message).then(sendResponse).catch(() =>
      sendResponse({ ok: false, message: "Ошибка загрузки каталога эмотов." }));
    return true;
  }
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


const WORKSPACE_STORAGE_KEY = "tt_workspace_v1";
const OBSERVATIONS_STORAGE_KEY = "tt_observations_v1";
const CHANNEL_STATUS_STORAGE_KEY = "tt_channel_status_v1";
const OBSERVATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const OBSERVATION_LIMIT = 1200;
const OBSERVATION_DEDUPE_MS = 5 * 60 * 1000;

function normalizeWorkspaceSnapshot(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const channels = [];
  const seen = new Set();
  for (const item of Array.isArray(source.channels) ? source.channels.slice(0, 200) : []) {
    if (!item || typeof item !== "object") continue;
    const name = safeChannelName(item.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const threshold = Number(item.viewerThreshold);
    const addedAt = Number(item.addedAt);
    channels.push({
      name,
      note: typeof item.note === "string" ? item.note.slice(0, 500) : "",
      group: typeof item.group === "string" ? item.group.trim().slice(0, 32) : "",
      viewerThreshold: Number.isFinite(threshold) && threshold > 0
        ? Math.min(1_000_000_000, Math.round(threshold)) : 0,
      notify: item.notify !== false,
      addedAt: Number.isFinite(addedAt) && addedAt > 0 ? addedAt : Date.now()
    });
    if (channels.length >= 100) break;
  }

  const multiviewChannels = [];
  const seenMultiview = new Set();
  for (const rawName of Array.isArray(source.multiviewChannels) ? source.multiviewChannels : []) {
    const name = safeChannelName(rawName);
    if (!name || seenMultiview.has(name)) continue;
    seenMultiview.add(name);
    multiviewChannels.push(name);
    if (multiviewChannels.length >= 4) break;
  }

  return {
    channels,
    multiviewChannels,
    notificationsEnabled: source.notificationsEnabled !== false
  };
}

function cloneWorkspaceValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function sameWorkspaceValue(left, right) {
  if (left === right) return true;
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeWorkspaceSnapshots(baseRaw, nextRaw, currentRaw) {
  const base = normalizeWorkspaceSnapshot(baseRaw);
  const next = normalizeWorkspaceSnapshot(nextRaw);
  const merged = normalizeWorkspaceSnapshot(currentRaw);

  for (const field of ["notificationsEnabled", "multiviewChannels"]) {
    if (!sameWorkspaceValue(base[field], next[field])) {
      merged[field] = cloneWorkspaceValue(next[field]);
    }
  }

  const baseChannels = new Map(base.channels.map((item) => [item.name, item]));
  const nextChannels = new Map(next.channels.map((item) => [item.name, item]));
  const mergedChannels = new Map(merged.channels.map((item) => [item.name, item]));

  for (const name of new Set([...baseChannels.keys(), ...nextChannels.keys()])) {
    const before = baseChannels.get(name);
    const after = nextChannels.get(name);

    if (!before && after) {
      // Preserve a channel already added by another workspace window.
      if (!mergedChannels.has(name)) mergedChannels.set(name, cloneWorkspaceValue(after));
      continue;
    }

    if (before && !after) {
      // Removing a channel is an explicit user action.
      mergedChannels.delete(name);
      continue;
    }

    if (!before || !after) continue;
    const target = { ...(mergedChannels.get(name) || before) };
    for (const field of ["note", "group", "viewerThreshold", "notify", "addedAt"]) {
      if (!sameWorkspaceValue(before[field], after[field])) {
        target[field] = cloneWorkspaceValue(after[field]);
      }
    }
    mergedChannels.set(name, target);
  }

  const orderedNames = [
    ...merged.channels.map((item) => item.name),
    ...next.channels.filter((item) => !baseChannels.has(item.name)).map((item) => item.name)
  ];
  const uniqueNames = [...new Set(orderedNames)];
  merged.channels = uniqueNames
    .map((name) => mergedChannels.get(name))
    .filter(Boolean)
    .slice(0, 100);

  return normalizeWorkspaceSnapshot(merged);
}

let workspaceSaveQueue = Promise.resolve();

function enqueueWorkspaceSave(base, next) {
  const operation = workspaceSaveQueue.then(async () => {
    const stored = await chrome.storage.local.get(WORKSPACE_STORAGE_KEY);
    const current = normalizeWorkspaceSnapshot(stored[WORKSPACE_STORAGE_KEY]);
    const merged = mergeWorkspaceSnapshots(base, next, current);
    await chrome.storage.local.set({ [WORKSPACE_STORAGE_KEY]: merged });
    return { ok: true, workspace: merged };
  });
  workspaceSaveQueue = operation.catch((error) => {
    console.warn("Twitch Tuner: ошибка очереди сохранения рабочей панели.", error);
  });
  return operation;
}

function safeChannelName(value) {
  const name = String(value || "").trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{2,25}$/.test(name) ? name : "";
}

function sanitizeObservation(raw) {
  if (!raw || typeof raw !== "object" || !["channel", "category"].includes(raw.type)) return null;
  const capturedAt = Number(raw.capturedAt);
  if (!Number.isFinite(capturedAt) || capturedAt < Date.now() - OBSERVATION_RETENTION_MS || capturedAt > Date.now() + 60000) {
    return null;
  }
  const sourcePath = String(raw.sourcePath || "/").slice(0, 180).split("?")[0];
  if (!sourcePath.startsWith("/")) return null;

  if (raw.type === "channel") {
    const channel = safeChannelName(raw.channel || raw.key);
    if (!channel) return null;
    const viewerCount = raw.viewerCount === null || raw.viewerCount === undefined
      ? null : Number(raw.viewerCount);
    return {
      type: "channel",
      key: channel,
      channel,
      title: String(raw.title || "").slice(0, 180),
      pageTitle: String(raw.pageTitle || "").slice(0, 180),
      category: String(raw.category || "").slice(0, 100),
      viewerCount: Number.isFinite(viewerCount) && viewerCount >= 0 ? Math.min(1_000_000_000, Math.round(viewerCount)) : null,
      isLive: Boolean(raw.isLive),
      statusKnown: Boolean(raw.statusKnown),
      capturedAt,
      sourcePath
    };
  }

  const key = String(raw.key || "").trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,100}$/.test(key)) return null;
  const sampleViewerCount = raw.sampleViewerCount === null || raw.sampleViewerCount === undefined
    ? null : Number(raw.sampleViewerCount);
  const visibleChannelCount = raw.visibleChannelCount === null || raw.visibleChannelCount === undefined
    ? null : Number(raw.visibleChannelCount);
  return {
    type: "category",
    key,
    name: String(raw.name || key).slice(0, 100),
    sampleViewerCount: Number.isFinite(sampleViewerCount) && sampleViewerCount >= 0
      ? Math.min(1_000_000_000, Math.round(sampleViewerCount)) : null,
    visibleChannelCount: Number.isFinite(visibleChannelCount) && visibleChannelCount >= 0
      ? Math.min(500, Math.round(visibleChannelCount)) : null,
    capturedAt,
    sourcePath
  };
}

// Multiple Twitch tabs can report samples almost simultaneously. Serialize the
// read-modify-write transaction so one tab cannot overwrite another tab's samples.
let workspaceObservationQueue = Promise.resolve();

async function dispatchWorkspaceNotifications(notifications) {
  if (!Array.isArray(notifications) || !notifications.length || !chrome.notifications?.create) return;
  await Promise.all(notifications.map(async (notification) => {
    try {
      await chrome.notifications.create(notification.id, notification.options);
    } catch (error) {
      console.warn("Twitch Tuner: не удалось показать уведомление.", error);
    }
  }));
}

function enqueueWorkspaceObservations(rawSamples) {
  // Keep the storage transaction in the serialized queue, but wait for browser
  // notification UI outside that queue. A slow notification must not block other tabs.
  const operation = workspaceObservationQueue.then(() => saveWorkspaceObservations(rawSamples));
  workspaceObservationQueue = operation.catch((error) => {
    console.warn("Twitch Tuner: не удалось сохранить очередь наблюдений.", error);
  });
  return operation.then(async ({ response, notifications }) => {
    await dispatchWorkspaceNotifications(notifications);
    return response;
  });
}

async function saveWorkspaceObservations(rawSamples) {
  if (!Array.isArray(rawSamples)) {
    return { response: { ok: false, saved: 0 }, notifications: [] };
  }
  const clean = rawSamples.slice(0, 100).map(sanitizeObservation).filter(Boolean);
  if (!clean.length) return { response: { ok: true, saved: 0 }, notifications: [] };
  const pendingNotifications = [];

  const stored = await chrome.storage.local.get([
    OBSERVATIONS_STORAGE_KEY,
    WORKSPACE_STORAGE_KEY,
    CHANNEL_STATUS_STORAGE_KEY
  ]);
  let samples = Array.isArray(stored[OBSERVATIONS_STORAGE_KEY])
    ? stored[OBSERVATIONS_STORAGE_KEY].filter((item) =>
      item && Number.isFinite(item.capturedAt) && item.capturedAt >= Date.now() - OBSERVATION_RETENTION_MS
    ) : [];
  const workspace = stored[WORKSPACE_STORAGE_KEY] && typeof stored[WORKSPACE_STORAGE_KEY] === "object"
    ? stored[WORKSPACE_STORAGE_KEY] : { channels: [], notificationsEnabled: true };
  const savedChannels = Array.isArray(workspace.channels) ? workspace.channels : [];
  const statuses = stored[CHANNEL_STATUS_STORAGE_KEY] && typeof stored[CHANNEL_STATUS_STORAGE_KEY] === "object"
    ? stored[CHANNEL_STATUS_STORAGE_KEY] : {};

  for (const observation of clean) {
    const duplicateIndex = samples.findLastIndex((item) =>
      item.type === observation.type &&
      item.key === observation.key &&
      item.sourcePath === observation.sourcePath &&
      Math.abs(observation.capturedAt - item.capturedAt) <= OBSERVATION_DEDUPE_MS
    );
    if (duplicateIndex >= 0) {
      const existing = samples[duplicateIndex];
      if (observation.capturedAt >= Number(existing.capturedAt)) {
        samples[duplicateIndex] = observation;
      }
    } else {
      samples.push(observation);
    }

    if (observation.type !== "channel" || !observation.statusKnown) continue;
    const previous = statuses[observation.channel] || null;
    const previousUpdatedAt = Number(previous?.updatedAt);
    // Tabs can deliver observations out of order. An older sample may stay in
    // history only when it is outside the dedupe window; it must never roll
    // back the latest channel status or emit a transition notification.
    if (Number.isFinite(previousUpdatedAt) && previousUpdatedAt > 0 &&
        observation.capturedAt <= previousUpdatedAt) continue;
    const isTransitionToLive = Boolean(previous && previous.isLive === false && observation.isLive === true);
    const saved = savedChannels.find((item) => safeChannelName(item?.name) === observation.channel);
    const notificationsAllowed = Boolean(saved && saved.notify !== false && workspace.notificationsEnabled !== false);

    const queueChannelNotification = (kind, title, message) => {
      if (!notificationsAllowed || !chrome.notifications?.create) return;
      pendingNotifications.push({
        id: "tt-" + kind + "-" + observation.channel,
        options: {
          type: "basic",
          iconUrl: "icons/icon128.png",
          title,
          message,
          contextMessage: observation.title || "Twitch Tuner"
        }
      });
    };

    const nextStatus = {
      ...(previous || {}),
      isLive: observation.isLive,
      viewerCount: observation.viewerCount,
      category: observation.category || (previous?.category || ""),
      updatedAt: observation.capturedAt
    };

    if (notificationsAllowed && isTransitionToLive) {
      queueChannelNotification("live", "Канал вышел в эфир", observation.channel + " начал трансляцию в Twitch.");
    } else if (notificationsAllowed && observation.isLive && previous?.isLive === true) {
      if (previous.category && observation.category && previous.category !== observation.category) {
        queueChannelNotification("category", "Стример сменил категорию",
          observation.channel + ": " + previous.category + " → " + observation.category);
      }

      const oldViewers = Number(previous.viewerCount);
      const newViewers = Number(observation.viewerCount);
      const delta = newViewers - oldViewers;
      const growthPercent = oldViewers > 0 ? delta / oldViewers : 0;
      const growthCooldownPassed = !previous.growthNotifiedAt ||
        observation.capturedAt - previous.growthNotifiedAt >= 6 * 60 * 60 * 1000;
      if (Number.isFinite(oldViewers) && Number.isFinite(newViewers) &&
          oldViewers > 0 && delta >= 100 && growthPercent >= 0.3 && growthCooldownPassed) {
        queueChannelNotification("growth", "Аудитория заметно выросла",
          observation.channel + ": +" + Math.round(growthPercent * 100) + "% (+" + delta.toLocaleString("ru-RU") + " зрителей).");
        nextStatus.growthNotifiedAt = observation.capturedAt;
      }

      const threshold = Math.round(Number(saved?.viewerThreshold) || 0);
      const thresholdAlreadyNotified = previous.thresholdNotifiedFor === threshold &&
        observation.capturedAt - (previous.thresholdNotifiedAt || 0) < 6 * 60 * 60 * 1000;
      const previousViewerCountKnown = previous.viewerCount !== null && previous.viewerCount !== undefined &&
        Number.isFinite(oldViewers);
      if (threshold > 0 && previousViewerCountKnown && Number.isFinite(newViewers) &&
          oldViewers < threshold && newViewers >= threshold && !thresholdAlreadyNotified) {
        queueChannelNotification("threshold", "Канал достиг заданной аудитории",
          observation.channel + " достиг " + threshold.toLocaleString("ru-RU") + " зрителей.");
        nextStatus.thresholdNotifiedFor = threshold;
        nextStatus.thresholdNotifiedAt = observation.capturedAt;
      }
    }

    statuses[observation.channel] = nextStatus;
  }

  const statusEntries = Object.entries(statuses).sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0)).slice(0, 300);
  const compactStatuses = Object.fromEntries(statusEntries);
  samples.sort((a, b) => a.capturedAt - b.capturedAt);
  samples = samples.slice(-OBSERVATION_LIMIT);
  // Workspace preferences are owned by workspace.js. Never write that key here:
  // doing so could overwrite a note/group edited while this observation was processed.
  await chrome.storage.local.set({
    [OBSERVATIONS_STORAGE_KEY]: samples,
    [CHANNEL_STATUS_STORAGE_KEY]: compactStatuses
  });
  return {
    response: { ok: true, saved: clean.length, total: samples.length },
    notifications: pendingNotifications
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "TT_SAVE_OBSERVATIONS") return false;
  enqueueWorkspaceObservations(message.samples)
    .then(sendResponse)
    .catch((error) => {
      console.warn("Twitch Tuner: не удалось сохранить локальные наблюдения.", error);
      sendResponse({ ok: false, saved: 0 });
    });
  return true;
});

if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    const match = String(notificationId).match(/^tt-(?:live|growth|category|threshold)-([a-z0-9_]{2,25})$/);
    if (match) chrome.tabs.create({ url: "https://www.twitch.tv/" + match[1] });
  });
}
