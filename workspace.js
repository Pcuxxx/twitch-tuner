(() => {
  "use strict";

  const WORKSPACE_KEY = "tt_workspace_v1";
  const SAMPLES_KEY = "tt_observations_v1";
  const MAX_SAVED_CHANNELS = 100;
  const byId = (id) => document.getElementById(id);
  const state = {
    workspace: { channels: [], multiviewChannels: [], notificationsEnabled: true },
    samples: [],
    tabId: null
  };

  function normalizeChannel(value) {
    return String(value || "").trim().replace(/^@/, "").toLowerCase();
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
    const stored = await chrome.storage.local.get([WORKSPACE_KEY, SAMPLES_KEY]);
    const workspace = stored[WORKSPACE_KEY] && typeof stored[WORKSPACE_KEY] === "object"
      ? stored[WORKSPACE_KEY] : {};
    state.workspace = {
      channels: Array.isArray(workspace.channels) ? workspace.channels.filter((item) =>
        item && /^[a-z0-9_]{2,25}$/.test(normalizeChannel(item.name))
      ).slice(0, MAX_SAVED_CHANNELS) : [],
      multiviewChannels: Array.isArray(workspace.multiviewChannels)
        ? workspace.multiviewChannels.map(normalizeChannel).filter((name) => /^[a-z0-9_]{2,25}$/.test(name)).slice(0, 4) : [],
      notificationsEnabled: workspace.notificationsEnabled !== false
    };
    state.samples = Array.isArray(stored[SAMPLES_KEY]) ? stored[SAMPLES_KEY].filter((sample) =>
      sample && typeof sample === "object" && Number.isFinite(sample.capturedAt) &&
      ["channel", "category"].includes(sample.type)
    ).slice(-1200) : [];
    byId("workspaceVersion").textContent = "v" + chrome.runtime.getManifest().version;
    renderAll();
  }

  async function saveWorkspace() {
    await chrome.storage.local.set({ [WORKSPACE_KEY]: state.workspace });
    setStatus("Сохранено локально");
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
    return [...groups.entries()].map(([key, items]) => ({
      key,
      items: [...items].sort((a, b) => a.capturedAt - b.capturedAt),
      latest: [...items].sort((a, b) => b.capturedAt - a.capturedAt)[0]
    }));
  }

  function growthFor(items, latest) {
    const previous = [...items].reverse().find((item) =>
      item.capturedAt < latest.capturedAt - 60000 && Number.isFinite(item.viewerCount)
    );
    if (!previous || !Number.isFinite(latest.viewerCount)) return null;
    const difference = latest.viewerCount - previous.viewerCount;
    const percent = previous.viewerCount > 0 ? (difference / previous.viewerCount) * 100 : null;
    return { difference, percent, previousAt: previous.capturedAt };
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
        growthText = sign + formatNumber(row.growth.difference) + " зрителей";
        growthClass = row.growth.difference > 0 ? "growth-up" : row.growth.difference < 0 ? "growth-down" : "";
      }
      const meta = [latest.title || "Название не получено", latest.category || "", timeAgo(latest.capturedAt)]
        .filter(Boolean).join(" · ");
      root.append(makeDataCard(latest.channel || row.key, meta, formatNumber(latest.viewerCount), growthText, growthClass));
    }
  }

  function renderCategories() {
    const root = byId("categoryList");
    root.replaceChildren();
    const rows = groupLatest("category").sort((a, b) => b.latest.capturedAt - a.latest.capturedAt);
    byId("analyticsEmpty").hidden = rows.length > 0;
    byId("sampleCount").textContent = state.samples.length + " замеров";
    for (const row of rows.slice(0, 80)) {
      const latest = row.latest;
      const visibleChannels = Number.isFinite(latest.visibleChannelCount) ? latest.visibleChannelCount + " карточек" : "число карточек не определено";
      const viewers = Number.isFinite(latest.sampleViewerCount)
        ? formatNumber(latest.sampleViewerCount) + " зрителей на видимых карточках"
        : "число зрителей не найдено";
      root.append(makeDataCard(latest.name || row.key, visibleChannels + " · " + timeAgo(latest.capturedAt),
        Number.isFinite(latest.sampleViewerCount) ? formatNumber(latest.sampleViewerCount) : "—", viewers));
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
      identity.append(create("div", "data-title", channel.name), create("div", "data-meta", channel.lastStatus === "live" ? "Последний статус: эфир" : "Личный список"));
      const noteWrap = create("div", "data-main");
      noteWrap.append(create("label", "field-label", "Заметка"));
      const note = create("textarea");
      note.rows = 2;
      note.maxLength = 500;
      note.value = String(channel.note || "");
      note.setAttribute("aria-label", "Заметка для " + channel.name);
      noteWrap.append(note);
      const actions = create("div", "channel-actions");
      const notifyLabel = create("label");
      const notify = create("input");
      notify.type = "checkbox";
      notify.checked = channel.notify !== false;
      notifyLabel.append(notify, create("span", "", "Уведомлять"));
      const remove = create("button", "icon-button", "Удалить");
      remove.type = "button";
      actions.append(notifyLabel, remove);
      card.append(identity, noteWrap, actions);

      note.addEventListener("change", async () => {
        channel.note = note.value.trim().slice(0, 500);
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
      const snapshot = await sendToTwitch({ type: "TT_GET_PAGE_SNAPSHOT" });
      renderPlayerSnapshot(snapshot);
    } catch (error) {
      byId("channelProfile").replaceChildren(create("div", "profile-empty", error?.message || "Не удалось получить данные. Открой Twitch и обнови страницу."));
      byId("playerStatus").textContent = "Контентный модуль не ответил. Убедись, что вкладка Twitch обновлена после установки расширения.";
    } finally {
      button.disabled = false;
    }
  }

  function renderPlayerSnapshot(snapshot) {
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
      renderChannelHistory(channel.channel);
    }

    const video = snapshot.video || {};
    const values = [
      ["Разрешение", video.available ? (video.width || 0) + " × " + (video.height || 0) : "—"],
      ["Пропущенные кадры", video.droppedFrames === null || video.droppedFrames === undefined ? "Н/Д" : formatNumber(video.droppedFrames)],
      ["Буфер", Number.isFinite(video.bufferSeconds) ? video.bufferSeconds.toFixed(1) + " с" : "Н/Д"],
      ["Воспроизведение", video.available ? video.paused ? "Пауза" : video.ended ? "Завершено" : "Идёт" : "Нет плеера"]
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
      ? "Видео найдено · readyState " + video.readyState + " · сетевое состояние " + video.networkState + ". FPS не угадывается по одному замеру."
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
      root.append(makeDataCard(sample.isLive ? "В эфире" : "Не в эфире", timeAgo(sample.capturedAt),
        Number.isFinite(sample.viewerCount) ? formatNumber(sample.viewerCount) : "—", "зрителей"));
    }
  }

  async function refreshData() {
    setStatus("Обновляю локальные данные…");
    await loadData();
    try { await sendToTwitch({ type: "TT_CAPTURE_PAGE_DATA" }); } catch (_) {}
    setStatus("Данные обновлены. Новые замеры появятся после посещения каталога Twitch.");
  }

  function bindEvents() {
    document.querySelectorAll(".nav-button").forEach((button) => {
      button.addEventListener("click", () => setPanel(button.dataset.panel));
    });
    byId("radarSearch").addEventListener("input", renderRadar);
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
    await loadData();
    try {
      await sendToTwitch({ type: "TT_CAPTURE_PAGE_DATA" });
    } catch (_) {
      // Workspace can still be used without an open Twitch tab.
    }
  }

  init().catch((error) => {
    console.error("Twitch Tuner workspace could not start:", error);
    setStatus("Не удалось загрузить рабочую панель");
  });
})();