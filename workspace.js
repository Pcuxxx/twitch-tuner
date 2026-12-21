(() => {
  "use strict";

  const WORKSPACE_KEY = "tt_workspace_v1";
  const SAMPLES_KEY = "tt_observations_v1";
  const PLAYER_HISTORY_KEY = "tt_player_history_v1";
  const CHANNEL_STATUS_KEY = "tt_channel_status_v1";
  const MAX_SAVED_CHANNELS = 100;
  const byId = (id) => document.getElementById(id);
  const state = {
    workspace: { channels: [], multiviewChannels: [], notificationsEnabled: true },
    samples: [],
    playerHistory: [],
    channelStatuses: {},
    profileChannel: "",
    tabId: null
  };
  let workspaceBase = { channels: [], multiviewChannels: [], notificationsEnabled: true };
  let workspaceSaveQueue = Promise.resolve();
  let workspaceRevision = 0;

  function normalizeChannel(value) {
    return String(value || "").trim().replace(/^@/, "").toLowerCase();
  }

  function cloneWorkspaceSnapshot(value) {
    return {
      channels: Array.isArray(value?.channels) ? value.channels.map((item) => ({ ...item })) : [],
      multiviewChannels: Array.isArray(value?.multiviewChannels) ? [...value.multiviewChannels] : [],
      notificationsEnabled: value?.notificationsEnabled !== false
    };
  }

  function normalizeWorkspaceSnapshot(value) {
    return {
      channels: normalizeWorkspaceChannels(value?.channels),
      multiviewChannels: Array.isArray(value?.multiviewChannels)
        ? [...new Set(value.multiviewChannels.map(normalizeChannel)
          .filter((name) => /^[a-z0-9_]{2,25}$/.test(name)))].slice(0, 4) : [],
      notificationsEnabled: value?.notificationsEnabled !== false
    };
  }

  function normalizeWorkspaceChannels(value) {
    if (!Array.isArray(value)) return [];
    const result = [];
    const seen = new Set();
    for (const item of value.slice(0, MAX_SAVED_CHANNELS * 2)) {
      if (!item || typeof item !== "object") continue;
      const name = normalizeChannel(item.name);
      if (!/^[a-z0-9_]{2,25}$/.test(name) || seen.has(name)) continue;
      seen.add(name);
      const threshold = Number(item.viewerThreshold);
      const addedAt = Number(item.addedAt);
      result.push({
        name,
        note: typeof item.note === "string" ? item.note.slice(0, 500) : "",
        group: typeof item.group === "string" ? item.group.trim().slice(0, 32) : "",
        viewerThreshold: Number.isFinite(threshold) && threshold > 0
          ? Math.min(1_000_000_000, Math.round(threshold)) : 0,
        notify: item.notify !== false,
        addedAt: Number.isFinite(addedAt) && addedAt > 0 ? addedAt : Date.now()
      });
      if (result.length >= MAX_SAVED_CHANNELS) break;
    }
    return result;
  }

  function normalizeSamples(value) {
    if (!Array.isArray(value)) return [];
    const now = Date.now();
    const oldestAllowed = now - 30 * 24 * 60 * 60 * 1000;
    const result = [];
    for (const sample of value.slice(-2400)) {
      if (!sample || typeof sample !== "object") continue;
      const capturedAt = Number(sample.capturedAt);
      if (!Number.isFinite(capturedAt) || capturedAt < oldestAllowed || capturedAt > now + 60000) continue;
      if (sample.type === "channel") {
        const channel = normalizeChannel(sample.channel || sample.key);
        if (!/^[a-z0-9_]{2,25}$/.test(channel)) continue;
        const viewerCount = sample.viewerCount === null || sample.viewerCount === undefined
          ? null : Number(sample.viewerCount);
        result.push({
          type: "channel", key: channel, channel,
          title: String(sample.title || "").slice(0, 180),
          pageTitle: String(sample.pageTitle || "").slice(0, 180),
          category: String(sample.category || "").slice(0, 100),
          viewerCount: Number.isFinite(viewerCount) && viewerCount >= 0
            ? Math.min(1_000_000_000, Math.round(viewerCount)) : null,
          isLive: Boolean(sample.isLive),
          statusKnown: Boolean(sample.statusKnown),
          capturedAt,
          sourcePath: String(sample.sourcePath || "/").slice(0, 180)
        });
      } else if (sample.type === "category") {
        const key = String(sample.key || "").trim().toLowerCase();
        if (!/^[a-z0-9_-]{2,100}$/.test(key)) continue;
        const viewers = sample.sampleViewerCount === null || sample.sampleViewerCount === undefined
          ? null : Number(sample.sampleViewerCount);
        const visible = sample.visibleChannelCount === null || sample.visibleChannelCount === undefined
          ? null : Number(sample.visibleChannelCount);
        result.push({
          type: "category", key,
          name: String(sample.name || key).slice(0, 100),
          sampleViewerCount: Number.isFinite(viewers) && viewers >= 0
            ? Math.min(1_000_000_000, Math.round(viewers)) : null,
          visibleChannelCount: Number.isFinite(visible) && visible >= 0
            ? Math.min(500, Math.round(visible)) : null,
          capturedAt,
          sourcePath: String(sample.sourcePath || "/").slice(0, 180)
        });
      }
    }
    return result.slice(-1200);
  }

  function normalizePlayerHistory(value) {
    if (!Array.isArray(value)) return [];
    return value.filter((sample) => sample && typeof sample === "object" &&
      Number.isFinite(sample.capturedAt) && sample.capturedAt > 0)
      .slice(-60)
      .map((sample) => ({
        capturedAt: Number(sample.capturedAt),
        channel: normalizeChannel(sample.channel),
        width: Number.isFinite(Number(sample.width)) ? Math.max(0, Math.min(10000, Math.round(Number(sample.width)))) : 0,
        height: Number.isFinite(Number(sample.height)) ? Math.max(0, Math.min(10000, Math.round(Number(sample.height)))) : 0,
        fpsEstimate: Number.isFinite(sample.fpsEstimate) ? Math.max(0, Math.min(240, sample.fpsEstimate)) : null,
        droppedSincePrevious: Number.isFinite(sample.droppedSincePrevious) ? Math.max(0, sample.droppedSincePrevious) : null,
        bufferSeconds: Number.isFinite(sample.bufferSeconds) ? Math.max(0, Math.min(600, sample.bufferSeconds)) : null,
        paused: Boolean(sample.paused)
      }));
  }

  function normalizeChannelStatuses(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result = Object.create(null);
    for (const [rawName, rawStatus] of Object.entries(value).slice(-300)) {
      const name = normalizeChannel(rawName);
      const updatedAt = Number(rawStatus?.updatedAt);
      if (!/^[a-z0-9_]{2,25}$/.test(name) || !rawStatus || typeof rawStatus !== "object" ||
          !Number.isFinite(updatedAt) || updatedAt <= 0) continue;
      result[name] = {
        isLive: Boolean(rawStatus.isLive),
        updatedAt,
        viewerCount: rawStatus.viewerCount === null || rawStatus.viewerCount === undefined
          ? null : Number.isFinite(Number(rawStatus.viewerCount))
            ? Math.max(0, Math.min(1_000_000_000, Math.round(Number(rawStatus.viewerCount)))) : null,
        category: String(rawStatus.category || "").slice(0, 100)
      };
    }
    return result;
  }

  const pendingStorageValues = Object.create(null);
  let storageRefreshFrame = 0;

  function flushStorageRefresh() {
    storageRefreshFrame = 0;
    if (Object.prototype.hasOwnProperty.call(pendingStorageValues, SAMPLES_KEY)) {
      state.samples = normalizeSamples(pendingStorageValues[SAMPLES_KEY]);
      renderRadar();
      renderCategories();
      if (state.profileChannel) renderChannelHistory(state.profileChannel);
      byId("workspaceStatus").textContent = state.samples.length + " локальных замеров";
    }
    if (Object.prototype.hasOwnProperty.call(pendingStorageValues, CHANNEL_STATUS_KEY)) {
      state.channelStatuses = normalizeChannelStatuses(pendingStorageValues[CHANNEL_STATUS_KEY]);
      const statusLabels = new Map(state.workspace.channels.map((channel) => {
        const status = state.channelStatuses[normalizeChannel(channel.name)];
        const label = status?.updatedAt
          ? status.isLive ? "Последний статус: эфир" : "Последний статус: не в эфире"
          : channel.group ? "Группа: " + channel.group : "Личный список";
        return [normalizeChannel(channel.name), label];
      }));
      document.querySelectorAll("[data-channel-status]").forEach((node) => {
        const label = statusLabels.get(normalizeChannel(node.dataset.channelStatus));
        if (label !== undefined) node.textContent = label;
      });
    }
    if (Object.prototype.hasOwnProperty.call(pendingStorageValues, PLAYER_HISTORY_KEY)) {
      state.playerHistory = normalizePlayerHistory(pendingStorageValues[PLAYER_HISTORY_KEY]);
      renderPlayerHistory();
    }
    for (const key of [SAMPLES_KEY, CHANNEL_STATUS_KEY, PLAYER_HISTORY_KEY]) delete pendingStorageValues[key];
  }

  function handleStorageChanges(changes, area) {
    if (area !== "local" || !changes) return;
    let relevant = false;
    for (const key of [SAMPLES_KEY, CHANNEL_STATUS_KEY, PLAYER_HISTORY_KEY]) {
      if (Object.prototype.hasOwnProperty.call(changes, key)) {
        pendingStorageValues[key] = changes[key].newValue;
        relevant = true;
      }
    }
    if (!relevant || storageRefreshFrame) return;
    storageRefreshFrame = window.requestAnimationFrame(flushStorageRefresh);
  }

  function isTwitchUrl(url) {
    return /^https:\/\/(?:www|m)\.twitch\.tv\//i.test(String(url || ""));
  }

  function setStatus(message) {
    byId("workspaceStatus").textContent = message;
  }

  function formatNumber(value) {
    return Number.isFinite(Number(value)) ? new Intl.NumberFormat("ru-RU").format(Number(value)) : "—";
  }

  function timeAgo(timestamp) {
    const age = Math.max(0, Date.now() - Number(timestamp || 0));
    if (!timestamp || !Number.isFinite(age)) return "время неизвестно";
    if (age < 60000) return "только что";
    if (age < 3600000) return Math.floor(age / 60000) + " мин. назад";
    if (age < 86400000) return Math.floor(age / 3600000) + " ч. назад";
    return Math.floor(age / 86400000) + " дн. назад";
  }

  function create(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function loadData() {
    const stored = await chrome.storage.local.get([WORKSPACE_KEY, SAMPLES_KEY, PLAYER_HISTORY_KEY, CHANNEL_STATUS_KEY]);
    const workspace = stored[WORKSPACE_KEY] && typeof stored[WORKSPACE_KEY] === "object"
      ? stored[WORKSPACE_KEY] : {};
    state.workspace = normalizeWorkspaceSnapshot(workspace);
    workspaceBase = cloneWorkspaceSnapshot(state.workspace);
    state.samples = normalizeSamples(stored[SAMPLES_KEY]);
    state.playerHistory = normalizePlayerHistory(stored[PLAYER_HISTORY_KEY]);
    state.channelStatuses = normalizeChannelStatuses(stored[CHANNEL_STATUS_KEY]);
    byId("workspaceVersion").textContent = "v" + chrome.runtime.getManifest().version;
    renderAll();
  }

  async function saveWorkspace() {
    const revision = ++workspaceRevision;
    const operation = workspaceSaveQueue.then(async () => {
      const base = cloneWorkspaceSnapshot(workspaceBase);
      const next = cloneWorkspaceSnapshot(state.workspace);
      const response = await chrome.runtime.sendMessage({
        type: "TT_SAVE_WORKSPACE",
        base,
        workspace: next
      });
      if (!response?.ok || !response.workspace) {
        throw new Error(response?.message || "Не удалось сохранить рабочую панель.");
      }
      workspaceBase = normalizeWorkspaceSnapshot(response.workspace);
      if (workspaceRevision === revision) {
        state.workspace = cloneWorkspaceSnapshot(workspaceBase);
      }
      setStatus("Сохранено локально");
      return response.workspace;
    });
    workspaceSaveQueue = operation.catch((error) => {
      console.error("Twitch Tuner: не удалось сохранить рабочую панель.", error);
      setStatus("Не удалось сохранить изменения");
    });
    return workspaceSaveQueue;
  }

  async function getTargetTab() {
    if (Number.isInteger(state.tabId)) {
      try {
        const tab = await chrome.tabs.get(state.tabId);
        if (isTwitchUrl(tab.url)) return tab;
      } catch (_) {}
    }
    const tabs = await chrome.tabs.query({ url: ["https://www.twitch.tv/*", "https://m.twitch.tv/*"] });
    return tabs.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))[0] || null;
  }

  async function sendToTwitch(message) {
    const tab = await getTargetTab();
    if (!tab?.id) throw new Error("Не найдена открытая вкладка Twitch. Сначала открой Twitch.");
    return chrome.tabs.sendMessage(tab.id, message);
  }

  function groupLatest(type) {
    const groups = new Map();
    for (const sample of state.samples) {
      if (sample.type !== type) continue;
      const key = String(sample.key || sample.channel || "").toLowerCase();
      if (!key) continue;
      const items = groups.get(key) || [];
      items.push(sample);
      groups.set(key, items);
    }
    return [...groups.entries()].map(([key, items]) => {
      // Sort once for chronological history; find the latest sample in a
      // linear pass instead of allocating and sorting a second copy.
      let latest = items[0] || null;
      for (let index = 1; index < items.length; index += 1) {
        if (items[index].capturedAt > latest.capturedAt) latest = items[index];
      }
      return {
        key,
        items: [...items].sort((a, b) => a.capturedAt - b.capturedAt),
        latest
      };
    });
  }

  function growthFor(items, latest) {
    let previous = null;
    const cutoff = latest.capturedAt - 60000;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.capturedAt < cutoff && Number.isFinite(item.viewerCount)) {
        previous = item;
        break;
      }
    }
    if (!previous || !Number.isFinite(latest.viewerCount)) return null;
    const difference = latest.viewerCount - previous.viewerCount;
    const percent = previous.viewerCount > 0 ? (difference / previous.viewerCount) * 100 : null;
    return { difference, percent, previousAt: previous.capturedAt };
  }

  function previousKnownStatus(items, latestTimestamp) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.capturedAt < latestTimestamp && item.statusKnown) return item;
    }
    return null;
  }

  function makeDataCard(title, meta, value, sub, growthClass = "") {
    const card = create("article", "data-card");
    const main = create("div", "data-main");
    main.append(create("div", "data-title", title), create("div", "data-meta", meta));
    const metric = create("div", "data-value");
    const big = create("b", growthClass, value);
    metric.append(big, create("small", "", sub));
    card.append(main, metric);
    return card;
  }

  function renderRadar() {
    const root = byId("radarList");
    root.replaceChildren();
    const query = byId("radarSearch").value.trim().toLowerCase();
    const sort = byId("radarSort").value;
    const rows = groupLatest("channel")
      .map((group) => ({ ...group, growth: growthFor(group.items, group.latest) }))
      .filter((row) => (!query || row.key.includes(query) || String(row.latest.title || "").toLowerCase().includes(query)))
      .sort((a, b) => {
        if (sort === "recent") return b.latest.capturedAt - a.latest.capturedAt;
        if (sort === "growth") return (b.growth?.difference ?? -Infinity) - (a.growth?.difference ?? -Infinity);
        if (sort === "small") return (a.latest.viewerCount ?? Infinity) - (b.latest.viewerCount ?? Infinity);
        return (b.latest.viewerCount ?? 0) - (a.latest.viewerCount ?? 0);
      }).slice(0, 60);

    byId("radarCount").textContent = rows.length + " каналов";
    byId("radarEmpty").hidden = rows.length > 0;
    for (const row of rows) {
      const latest = row.latest;
      let growthText = "Первый замер";
      let growthClass = "";
      if (row.growth) {
        const sign = row.growth.difference > 0 ? "+" : "";
        const percent = Number.isFinite(row.growth.percent) ? " (" + (row.growth.percent > 0 ? "+" : "") + row.growth.percent.toFixed(1) + "%)" : "";
        growthText = sign + formatNumber(row.growth.difference) + " зрителей" + percent;
        growthClass = row.growth.difference > 0 ? "growth-up" : row.growth.difference < 0 ? "growth-down" : "";
      }
      const previousStatus = previousKnownStatus(row.items, latest.capturedAt);
      const recentlyStarted = Boolean(latest.isLive && previousStatus && previousStatus.isLive === false &&
        latest.capturedAt - previousStatus.capturedAt <= 24 * 60 * 60 * 1000);
      const meta = [latest.title || "Название не получено", latest.category || "",
        recentlyStarted ? "Недавно вышел в эфир" : "", timeAgo(latest.capturedAt)]
        .filter(Boolean).join(" · ");
      root.append(makeDataCard(latest.channel || row.key, meta, formatNumber(latest.viewerCount), growthText, growthClass));
    }
  }

  function renderCategories() {
    const root = byId("categoryList");
    root.replaceChildren();
    const rows = groupLatest("category").sort((a, b) =>
      (b.latest.sampleViewerCount ?? -1) - (a.latest.sampleViewerCount ?? -1) ||
      b.latest.capturedAt - a.latest.capturedAt
    );
    byId("analyticsEmpty").hidden = rows.length > 0;
    byId("sampleCount").textContent = state.samples.length + " замеров";
    for (const row of rows.slice(0, 80)) {
      const latest = row.latest;
      const visibleChannels = Number.isFinite(latest.visibleChannelCount) ? latest.visibleChannelCount : null;
      const average = Number.isFinite(latest.sampleViewerCount) && visibleChannels > 0
        ? Math.round(latest.sampleViewerCount / visibleChannels) : null;
      const previous = [...row.items].reverse().find((item) =>
        item.capturedAt < latest.capturedAt - 60000 && Number.isFinite(item.sampleViewerCount)
      );
      const delta = previous ? latest.sampleViewerCount - previous.sampleViewerCount : null;
      const trend = Number.isFinite(delta) ? (delta > 0 ? "+" : "") + formatNumber(delta) + " vs. прошлый замер" : "пока нет сравнения";
      const sub = average === null ? trend : "≈ " + formatNumber(average) + " зрителей на видимую карточку · " + trend;
      const meta = (visibleChannels === null ? "Число карточек не определено" : visibleChannels + " видимых карточек") +
        " · " + timeAgo(latest.capturedAt);
      root.append(makeDataCard(latest.name || row.key, meta,
        Number.isFinite(latest.sampleViewerCount) ? formatNumber(latest.sampleViewerCount) : "—", sub,
        Number.isFinite(delta) && delta > 0 ? "growth-up" : Number.isFinite(delta) && delta < 0 ? "growth-down" : ""));
    }
  }

  function renderChannels() {
    const root = byId("savedChannels");
    root.replaceChildren();
    byId("savedCount").textContent = state.workspace.channels.length + " сохранено";
    byId("channelsEmpty").hidden = state.workspace.channels.length > 0;
    byId("notificationsEnabled").checked = state.workspace.notificationsEnabled;

    for (const channel of state.workspace.channels) {
      const card = create("article", "data-card channel-card");
      const identity = create("div", "data-main");
      const link = create("a", "data-title channel-link", channel.name);
      link.href = "https://www.twitch.tv/" + encodeURIComponent(channel.name);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const status = state.channelStatuses[normalizeChannel(channel.name)];
      const statusLabel = status && status.updatedAt
        ? status.isLive ? "Последний статус: эфир" : "Последний статус: не в эфире"
        : channel.group ? "Группа: " + channel.group : "Личный список";
      const statusNode = create("div", "data-meta", statusLabel);
      statusNode.dataset.channelStatus = channel.name;
      identity.append(link, statusNode);

      const groupWrap = create("div", "channel-extra");
      groupWrap.append(create("label", "field-label", "Группа"));
      const group = create("input");
      group.type = "text";
      group.maxLength = 32;
      group.value = String(channel.group || "");
      group.placeholder = "Например, друзья";
      groupWrap.append(group);

      const noteWrap = create("div", "channel-extra");
      noteWrap.append(create("label", "field-label", "Заметка"));
      const note = create("textarea");
      note.rows = 2;
      note.maxLength = 500;
      note.value = String(channel.note || "");
      note.setAttribute("aria-label", "Заметка для " + channel.name);
      noteWrap.append(note);

      const extras = create("div", "channel-extra");
      extras.append(create("label", "field-label", "Уведомить от зрителей"));
      const threshold = create("input");
      threshold.type = "number";
      threshold.min = "1";
      threshold.max = "1000000000";
      threshold.step = "100";
      threshold.placeholder = "Не задано";
      threshold.value = Number(channel.viewerThreshold) > 0 ? String(Math.round(Number(channel.viewerThreshold))) : "";
      threshold.setAttribute("aria-label", "Порог зрителей для " + channel.name);
      extras.append(threshold);

      const actions = create("div", "channel-actions");
      const notifyLabel = create("label");
      const notify = create("input");
      notify.type = "checkbox";
      notify.checked = channel.notify !== false;
      notifyLabel.append(notify, create("span", "", "Уведомлять"));
      const remove = create("button", "icon-button", "Удалить");
      remove.type = "button";
      actions.append(notifyLabel, remove);
      card.append(identity, groupWrap, noteWrap, extras, actions);

      group.addEventListener("change", async () => {
        channel.group = group.value.trim().slice(0, 32);
        await saveWorkspace();
        renderChannels();
      });
      note.addEventListener("change", async () => {
        channel.note = note.value.trim().slice(0, 500);
        await saveWorkspace();
      });
      threshold.addEventListener("change", async () => {
        const value = Number(threshold.value);
        channel.viewerThreshold = Number.isFinite(value) && value > 0 ? Math.min(1_000_000_000, Math.round(value)) : 0;
        await saveWorkspace();
      });
      notify.addEventListener("change", async () => {
        channel.notify = notify.checked;
        await saveWorkspace();
      });
      remove.addEventListener("click", async () => {
        state.workspace.channels = state.workspace.channels.filter((item) => item.name !== channel.name);
        await saveWorkspace();
        renderChannels();
      });
      root.append(card);
    }
  }

  function renderAll() {
    renderRadar();
    renderCategories();
    renderChannels();
    renderPlayerHistory();
    byId("multiviewChannels").value = state.workspace.multiviewChannels.join("\n");
    byId("workspaceStatus").textContent = state.samples.length + " локальных замеров";
  }

  function setPanel(name) {
    document.querySelectorAll(".nav-button").forEach((button) => {
      const active = button.dataset.panel === name;
      button.classList.toggle("active", active);
      button.setAttribute("aria-current", active ? "page" : "false");
    });
    document.querySelectorAll(".view").forEach((panel) => {
      const active = panel.id === "panel-" + name;
      panel.classList.toggle("active", active);
      panel.hidden = !active;
    });
    if (name === "player") readPlayerSnapshot();
  }

  async function addChannel() {
    const name = normalizeChannel(byId("newChannel").value);
    if (!/^[a-z0-9_]{2,25}$/.test(name)) {
      setStatus("Имя канала должно содержать 2–25 латинских букв, цифр или подчёркиваний");
      return;
    }
    if (state.workspace.channels.some((item) => item.name === name)) {
      setStatus("Этот канал уже есть в списке");
      return;
    }
    if (state.workspace.channels.length >= MAX_SAVED_CHANNELS) {
      setStatus("Достигнут лимит в 100 каналов");
      return;
    }
    state.workspace.channels.unshift({ name, note: "", notify: true, addedAt: Date.now() });
    byId("newChannel").value = "";
    await saveWorkspace();
    renderChannels();
  }

  async function saveMultiviewChannels() {
    const names = byId("multiviewChannels").value.split(/[\s,;]+/)
      .map(normalizeChannel).filter(Boolean);
    const unique = [...new Set(names)];
    if (unique.length < 2 || unique.length > 4 || unique.some((name) => !/^[a-z0-9_]{2,25}$/.test(name))) {
      byId("multiviewStatus").textContent = "Укажи от двух до четырёх корректных имён каналов.";
      return null;
    }
    state.workspace.multiviewChannels = unique;
    byId("multiviewChannels").value = unique.join("\n");
    await saveWorkspace();
    return unique;
  }

  async function launchMultiview() {
    const channels = await saveMultiviewChannels();
    if (!channels) return;
    const button = byId("launchMultiview");
    button.disabled = true;
    byId("multiviewStatus").textContent = "Подключаю панель к открытой вкладке Twitch…";
    try {
      const response = await sendToTwitch({ type: "TT_OPEN_MULTIVIEW", channels });
      if (!response?.ok) throw new Error(response?.message || "Twitch не открыл Multiview.");
      byId("multiviewStatus").textContent = "Открыто окон: " + response.channels.length + ". Вернись на вкладку Twitch.";
      setStatus("Multiview запущен");
    } catch (error) {
      byId("multiviewStatus").textContent = error?.message || "Не удалось открыть Multiview.";
    } finally {
      button.disabled = false;
    }
  }

  async function readPlayerSnapshot() {
    const button = byId("readPlayer");
    button.disabled = true;
    byId("playerStatus").textContent = "Читаю сведения из вкладки Twitch…";
    try {
      const first = await sendToTwitch({ type: "TT_GET_PAGE_SNAPSHOT" });
      await new Promise((resolve) => window.setTimeout(resolve, 1100));
      const snapshot = await sendToTwitch({ type: "TT_GET_PAGE_SNAPSHOT" });
      const elapsedSeconds = Math.max(0.1, (snapshot.capturedAt - first.capturedAt) / 1000);
      const firstFrames = Number(first.video?.totalFrames);
      const nextFrames = Number(snapshot.video?.totalFrames);
      const firstDrops = Number(first.video?.droppedFrames);
      const nextDrops = Number(snapshot.video?.droppedFrames);
      if (first.video?.available && snapshot.video?.available &&
          Number.isFinite(firstFrames) && Number.isFinite(nextFrames) && nextFrames >= firstFrames) {
        snapshot.video.fpsEstimate = Math.round((nextFrames - firstFrames) / elapsedSeconds);
      }
      if (Number.isFinite(firstDrops) && Number.isFinite(nextDrops) && nextDrops >= firstDrops) {
        snapshot.video.droppedSincePrevious = nextDrops - firstDrops;
      }
      await storePlayerSample(snapshot);
      renderPlayerSnapshot(snapshot);
    } catch (error) {
      byId("channelProfile").replaceChildren(create("div", "profile-empty", error?.message || "Не удалось получить данные. Открой Twitch и обнови страницу."));
      byId("playerStatus").textContent = "Контентный модуль не ответил. Убедись, что вкладка Twitch обновлена после установки расширения.";
    } finally {
      button.disabled = false;
    }
  }

  function renderPlayerSnapshot(snapshot) {
    state.profileChannel = normalizeChannel(snapshot?.channel?.channel);
    const profile = byId("channelProfile");
    profile.replaceChildren();
    if (!snapshot?.ok) {
      profile.append(create("div", "profile-empty", "Не удалось прочитать страницу Twitch."));
      return;
    }
    const channel = snapshot.channel;
    if (!channel) {
      profile.append(create("div", "profile-empty", "Открыта не страница отдельного канала. Перейди на канал стримера и повтори замер."));
    } else {
      const grid = create("div", "profile-grid");
      const entries = [
        ["Канал", channel.channel],
        ["Статус", channel.isLive ? "В эфире" : channel.statusKnown ? "Не в эфире" : "Не определён"],
        ["Зрители", Number.isFinite(channel.viewerCount) ? formatNumber(channel.viewerCount) : "Нет данных"],
        ["Категория", channel.category || "Не определена"],
        ["Название эфира", channel.title || "Не указано"],
        ["Страница", snapshot.url]
      ];
      for (const [label, value] of entries) {
        const item = create("div", "profile-item");
        item.append(create("span", "", label), create("b", "", value));
        grid.append(item);
      }
      profile.append(grid);
      const socialLinks = Array.isArray(channel.socialLinks) ? channel.socialLinks : [];
      if (socialLinks.length) {
        const socials = create("div", "profile-socials");
        for (const item of socialLinks) {
          try {
            const url = new URL(item.url);
            if (!["http:", "https:"].includes(url.protocol)) continue;
            const link = create("a", "", item.label || url.hostname);
            link.href = url.href;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            socials.append(link);
          } catch (_) {}
        }
        if (socials.childElementCount) profile.append(socials);
      }
      renderChannelHistory(channel.channel);
    }

    const video = snapshot.video || {};
    const values = [
      ["Разрешение", video.available ? (video.width || 0) + " × " + (video.height || 0) : "—"],
      ["FPS · оценка", Number.isFinite(video.fpsEstimate) ? String(video.fpsEstimate) : "Н/Д"],
      ["Пропущено за замер", Number.isFinite(video.droppedSincePrevious) ? formatNumber(video.droppedSincePrevious) : "Н/Д"],
      ["Буфер", Number.isFinite(video.bufferSeconds) ? video.bufferSeconds.toFixed(1) + " с" : "Н/Д"]
    ];
    const metrics = byId("playerMetrics");
    metrics.replaceChildren();
    for (const [label, value] of values) {
      const item = create("article", "metric");
      item.append(create("span", "", label), create("b", "", value));
      metrics.append(item);
    }
    byId("playerCapturedAt").textContent = "Замер: " + new Date(snapshot.capturedAt).toLocaleTimeString("ru-RU");
    byId("playerStatus").textContent = video.available
      ? "Видео " + (video.paused ? "на паузе" : video.ended ? "завершено" : "воспроизводится") +
        " · readyState " + video.readyState + " · сетевое состояние " + video.networkState +
        ". FPS и пропущенные кадры рассчитаны по двум замерам с паузой около секунды."
      : video.message || "Видео не найдено на текущей странице.";
  }

  function renderChannelHistory(channel) {
    const root = byId("channelHistory");
    root.replaceChildren();
    const rows = state.samples.filter((sample) =>
      sample.type === "channel" && sample.channel === channel
    ).sort((a, b) => b.capturedAt - a.capturedAt).slice(0, 8);
    byId("historyEmpty").hidden = rows.length > 0;
    for (const sample of rows) {
      const title = sample.title || (sample.isLive ? "В эфире" : "Не в эфире");
      const meta = [sample.category || "", timeAgo(sample.capturedAt)].filter(Boolean).join(" · ");
      root.append(makeDataCard(title, meta,
        Number.isFinite(sample.viewerCount) ? formatNumber(sample.viewerCount) : "—", "зрителей"));
    }
  }

  async function storePlayerSample(snapshot) {
    const video = snapshot?.video || {};
    if (!video.available) return;
    const sample = {
      capturedAt: snapshot.capturedAt || Date.now(),
      channel: snapshot.channel?.channel || "",
      width: Number(video.width) || 0,
      height: Number(video.height) || 0,
      fpsEstimate: Number.isFinite(video.fpsEstimate) ? video.fpsEstimate : null,
      droppedSincePrevious: Number.isFinite(video.droppedSincePrevious) ? video.droppedSincePrevious : null,
      bufferSeconds: Number.isFinite(video.bufferSeconds) ? video.bufferSeconds : null,
      paused: Boolean(video.paused)
    };
    state.playerHistory.push(sample);
    state.playerHistory = state.playerHistory.slice(-60);
    await chrome.storage.local.set({ [PLAYER_HISTORY_KEY]: state.playerHistory });
    renderPlayerHistory();
  }

  function renderPlayerHistory() {
    const root = byId("playerHistory");
    if (!root) return;
    root.replaceChildren();
    byId("playerHistoryEmpty").hidden = state.playerHistory.length > 0;
    for (const sample of [...state.playerHistory].reverse().slice(0, 12)) {
      const resolution = sample.width && sample.height ? sample.width + " × " + sample.height : "Размер неизвестен";
      const details = [
        sample.channel || "Текущая страница",
        Number.isFinite(sample.fpsEstimate) ? sample.fpsEstimate + " FPS" : "",
        Number.isFinite(sample.droppedSincePrevious) ? sample.droppedSincePrevious + " пропусков" : "",
        timeAgo(sample.capturedAt)
      ].filter(Boolean).join(" · ");
      const buffer = Number.isFinite(sample.bufferSeconds) ? sample.bufferSeconds.toFixed(1) + " с буфера" : "Буфер Н/Д";
      root.append(makeDataCard(resolution, details, buffer, sample.paused ? "пауза" : "воспроизведение"));
    }
  }

  async function refreshData() {
    setStatus("Обновляю локальные данные…");
    try {
      await sendToTwitch({ type: "TT_CAPTURE_PAGE_DATA" });
    } catch (_) {}
    await loadData();
    setStatus("Локальные данные обновлены.");
  }

  const RADAR_SEARCH_DEBOUNCE_MS = 100;
  let radarSearchTimer = 0;
  let radarSearchComposing = false;

  function scheduleRadarSearchRender() {
    if (radarSearchComposing) return;
    if (radarSearchTimer) window.clearTimeout(radarSearchTimer);
    radarSearchTimer = window.setTimeout(() => {
      radarSearchTimer = 0;
      renderRadar();
    }, RADAR_SEARCH_DEBOUNCE_MS);
  }

  function bindEvents() {
    document.querySelectorAll(".nav-button").forEach((button) => {
      button.addEventListener("click", () => setPanel(button.dataset.panel));
    });
    const radarSearch = byId("radarSearch");
    radarSearch.addEventListener("input", scheduleRadarSearchRender);
    radarSearch.addEventListener("compositionstart", () => {
      radarSearchComposing = true;
      if (radarSearchTimer) window.clearTimeout(radarSearchTimer);
      radarSearchTimer = 0;
    });
    radarSearch.addEventListener("compositionend", () => {
      radarSearchComposing = false;
      scheduleRadarSearchRender();
    });
    byId("radarSort").addEventListener("change", renderRadar);
    byId("refreshData").addEventListener("click", refreshData);
    byId("addChannel").addEventListener("click", addChannel);
    byId("newChannel").addEventListener("keydown", (event) => {
      if (event.key === "Enter") addChannel();
    });
    byId("notificationsEnabled").addEventListener("change", async () => {
      state.workspace.notificationsEnabled = byId("notificationsEnabled").checked;
      await saveWorkspace();
    });
    byId("saveMultiview").addEventListener("click", saveMultiviewChannels);
    byId("launchMultiview").addEventListener("click", launchMultiview);
    byId("readPlayer").addEventListener("click", readPlayerSnapshot);
  }

  async function init() {
    const params = new URLSearchParams(location.search);
    const tabId = Number(params.get("tabId"));
    state.tabId = Number.isInteger(tabId) && tabId > 0 ? tabId : null;
    bindEvents();
    chrome.storage.onChanged.addListener(handleStorageChanges);
    await loadData();
    try {
      await sendToTwitch({ type: "TT_CAPTURE_PAGE_DATA" });
      // Background storage completes before the message reply. Re-read so the
      // first workspace view includes the samples just collected from Twitch.
      await loadData();
    } catch (_) {
      // Workspace can still be used without an open Twitch tab.
    }
  }

  init().catch((error) => {
    console.error("Twitch Tuner workspace could not start:", error);
    setStatus("Не удалось загрузить рабочую панель");
  });
})();