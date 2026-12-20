(() => {
  "use strict";

  const CACHE_KEY = "tt_emote_catalog_cache_v1";
  const FAVORITES_KEY = "tt_emote_favorites_v1";
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
  const MAX_GLOBAL_PER_SOURCE = 420;
  const MAX_CHANNEL_PER_SOURCE = 260;
  const MAX_FAVORITES = 300;
  const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6w6ki5h1ko";
  const $ = (id) => document.getElementById(id);
  const state = {
    global: [],
    channel: [],
    favorites: [],
    cache: { global: null, channels: {} },
    scope: "all",
    provider: "all",
    loadingGlobal: false,
    loadingChannel: false,
    channelName: ""
  };

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function validChannel(value) {
    const name = String(value || "").trim().replace(/^@/, "").toLowerCase();
    return /^[a-z0-9_]{2,25}$/.test(name) ? name : "";
  }

  function safeText(value, limit = 80) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  }

  async function fetchJson(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        ...options,
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
        headers: { Accept: "application/json", ...(options.headers || {}) }
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return await response.json();
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function sevenImageUrl(raw, id) {
    const emote = raw?.data && typeof raw.data === "object" ? raw.data : raw;
    const host = emote?.host;
    const files = Array.isArray(host?.files) ? host.files : [];
    const file = files.find((item) =>
      /3x/i.test(String(item?.name || "")) && /webp/i.test(String(item?.format || item?.name || ""))
    ) || files.find((item) => /2x/i.test(String(item?.name || "")) && /webp/i.test(String(item?.format || item?.name || "")));
    if (host?.url && file?.name) {
      return String(host.url).replace(/\/$/, "") + "/" + String(file.name).replace(/^\//, "");
    }
    return "https://cdn.7tv.app/emote/" + encodeURIComponent(id) + "/3x.webp";
  }

  function normalizeSeven(raw, scope) {
    const emote = raw?.data && typeof raw.data === "object" ? raw.data : raw?.emote || raw;
    const id = String(emote?.id || raw?.id || "");
    const name = safeText(raw?.name || emote?.name || raw?.alias, 80);
    if (!id || !name) return null;
    return {
      key: "7tv:" + id,
      id,
      name,
      provider: "7tv",
      url: sevenImageUrl(emote, id),
      animated: Boolean(emote?.animated || emote?.flags?.includes?.("ANIMATED")),
      scope,
      owner: safeText(emote?.owner?.display_name || emote?.owner?.username, 40)
    };
  }

  function normalizeBttv(raw, scope) {
    const id = String(raw?.id || "");
    const name = safeText(raw?.code || raw?.name, 80);
    if (!id || !name) return null;
    return {
      key: "bttv:" + id,
      id,
      name,
      provider: "bttv",
      url: "https://cdn.betterttv.net/emote/" + encodeURIComponent(id) + "/3x.webp",
      animated: Boolean(raw?.animated),
      scope,
      owner: safeText(raw?.user?.displayName || raw?.user?.name, 40)
    };
  }

  function normalizeFfz(raw, scope) {
    const id = String(raw?.id || "");
    const name = safeText(raw?.name, 80);
    if (!id || !name || raw?.hidden) return null;
    const urls = raw?.urls || {};
    const animated = raw?.animated && typeof raw.animated === "object" ? raw.animated : null;
    const path = animated?.["2"] || animated?.["1"] || urls["2"] || urls["1"];
    if (!path) return null;
    let url = String(path);
    if (url.startsWith("//")) url = "https:" + url;
    else if (url.startsWith("/")) url = "https://cdn.frankerfacez.com" + url;
    if (!/^https:\/\//i.test(url)) return null;
    return {
      key: "ffz:" + id,
      id,
      name,
      provider: "ffz",
      url,
      animated: Boolean(animated),
      scope,
      owner: safeText(raw?.owner?.display_name || raw?.owner?.name, 40)
    };
  }

  function getSevenEntries(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.emotes)) return payload.emotes;
    if (Array.isArray(payload?.data?.emotes)) return payload.data.emotes;
    return [];
  }

  function getFfzSetEmotes(payload, isGlobal) {
    const sets = payload?.sets && typeof payload.sets === "object" ? payload.sets : {};
    let ids = [];
    if (isGlobal && Array.isArray(payload?.default_sets)) ids = payload.default_sets.map(String);
    else if (Number.isFinite(Number(payload?.room?.set))) ids = [String(payload.room.set)];
    else if (Number.isFinite(Number(payload?.room?.set_id))) ids = [String(payload.room.set_id)];
    if (!ids.length) ids = Object.keys(sets);
    return ids.flatMap((id) => {
      const set = sets[id];
      if (!set) return [];
      return Array.isArray(set.emoticons) ? set.emoticons : Array.isArray(set.emotes) ? set.emotes : [];
    });
  }

  function uniqueEmotes(items, limit) {
    const found = new Map();
    for (const item of items) {
      if (!item || !item.key || !item.name || !item.url || found.has(item.key)) continue;
      found.set(item.key, item);
      if (found.size >= limit) break;
    }
    return [...found.values()];
  }

  async function loadGlobalFromNetwork() {
    const endpoints = [
      ["7tv", "https://api.7tv.app/v3/emote-sets/global"],
      ["bttv", "https://api.betterttv.net/3/cached/emotes/global"],
      ["ffz", "https://api.frankerfacez.com/v1/set/global"]
    ];
    const results = await Promise.allSettled(endpoints.map(([, url]) => fetchJson(url)));
    const emotes = [];
    const statuses = [];
    results.forEach((result, index) => {
      const [provider] = endpoints[index];
      if (result.status !== "fulfilled") {
        statuses.push(provider.toUpperCase() + ": недоступен");
        return;
      }
      const payload = result.value;
      let normalized = [];
      if (provider === "7tv") normalized = getSevenEntries(payload).map((item) => normalizeSeven(item, "global"));
      if (provider === "bttv") normalized = (Array.isArray(payload) ? payload : []).map((item) => normalizeBttv(item, "global"));
      if (provider === "ffz") normalized = getFfzSetEmotes(payload, true).map((item) => normalizeFfz(item, "global"));
      const cleaned = uniqueEmotes(normalized.filter(Boolean), MAX_GLOBAL_PER_SOURCE);
      emotes.push(...cleaned);
      statuses.push(provider.toUpperCase() + ": " + cleaned.length);
    });
    const combined = uniqueEmotes(emotes, MAX_GLOBAL_PER_SOURCE * 3);
    if (!combined.length) throw new Error("Ни один каталог не ответил. " + statuses.join(" · "));
    return { emotes: combined, statuses, fetchedAt: Date.now() };
  }

  async function resolveTwitchId(channel) {
    const query = 'query { user(login: "' + channel + '", lookupType: ALL) { id } }';
    const payload = await fetchJson("https://gql.twitch.tv/gql", {
      method: "POST",
      headers: {
        "Client-ID": TWITCH_CLIENT_ID,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ query })
    }, 9000);
    const body = Array.isArray(payload) ? payload[0] : payload;
    const id = String(body?.data?.user?.id || "");
    if (!/^\d{3,20}$/.test(id)) throw new Error("Twitch не вернул ID канала.");
    return id;
  }

  async function loadSevenChannel(twitchId) {
    const connection = await fetchJson("https://api.7tv.app/v3/users/twitch/" + encodeURIComponent(twitchId));
    let set = connection?.emote_set || connection?.user?.emote_set || null;
    if (!set && Array.isArray(connection?.user?.emote_sets)) set = connection.user.emote_sets[0];
    if (!set && Array.isArray(connection?.emote_sets)) set = connection.emote_sets[0];
    if (!set?.emotes && set?.id) {
      set = await fetchJson("https://api.7tv.app/v3/emote-sets/" + encodeURIComponent(set.id));
    }
    return (Array.isArray(set?.emotes) ? set.emotes : [])
      .map((item) => normalizeSeven(item, "channel")).filter(Boolean);
  }

  async function loadBttvChannel(twitchId) {
    const payload = await fetchJson("https://api.betterttv.net/3/cached/users/twitch/" + encodeURIComponent(twitchId));
    const entries = [
      ...(Array.isArray(payload?.channelEmotes) ? payload.channelEmotes : []),
      ...(Array.isArray(payload?.sharedEmotes) ? payload.sharedEmotes : [])
    ];
    return entries.map((item) => normalizeBttv(item, "channel")).filter(Boolean);
  }

  async function loadFfzChannel(channel) {
    const payload = await fetchJson("https://api.frankerfacez.com/v1/room/" + encodeURIComponent(channel));
    return getFfzSetEmotes(payload, false).map((item) => normalizeFfz(item, "channel")).filter(Boolean);
  }

  async function loadChannelFromNetwork(channel) {
    const results = await Promise.allSettled([
      loadFfzChannel(channel),
      resolveTwitchId(channel).then(async (id) => {
        const [seven, bttv] = await Promise.allSettled([
          loadSevenChannel(id),
          loadBttvChannel(id)
        ]);
        if (seven.status === "rejected" && bttv.status === "rejected") {
          throw new Error("7TV и BTTV не ответили для этого канала.");
        }
        return {
          seven: seven.status === "fulfilled" ? seven.value : [],
          bttv: bttv.status === "fulfilled" ? bttv.value : []
        };
      })
    ]);
    const emotes = [];
    const statuses = [];
    if (results[0].status === "fulfilled") {
      const ffz = uniqueEmotes(results[0].value, MAX_CHANNEL_PER_SOURCE);
      emotes.push(...ffz);
      statuses.push("FFZ: " + ffz.length);
    } else {
      statuses.push("FFZ: недоступен");
    }
    if (results[1].status === "fulfilled") {
      const seven = uniqueEmotes(results[1].value.seven, MAX_CHANNEL_PER_SOURCE);
      const bttv = uniqueEmotes(results[1].value.bttv, MAX_CHANNEL_PER_SOURCE);
      emotes.push(...seven, ...bttv);
      statuses.push("7TV: " + seven.length, "BTTV: " + bttv.length);
    } else {
      statuses.push("7TV/BTTV: не удалось определить ID канала");
    }
    return { emotes: uniqueEmotes(emotes, MAX_CHANNEL_PER_SOURCE * 3), statuses, fetchedAt: Date.now() };
  }

  async function saveCache() {
    try {
      await chrome.storage.local.set({ [CACHE_KEY]: state.cache });
    } catch (error) {
      console.warn("Twitch Tuner: не удалось сохранить кеш эмотов.", error);
    }
  }

  async function saveFavorites() {
    state.favorites = state.favorites.slice(0, MAX_FAVORITES);
    await chrome.storage.local.set({ [FAVORITES_KEY]: state.favorites });
    render();
  }

  function renderStatus(message, kind = "") {
    const node = $("emoteStatus");
    if (!node) return;
    node.textContent = message;
    node.dataset.state = kind;
  }

  function renderSummary(list) {
    const totals = { "7tv": 0, bttv: 0, ffz: 0 };
    list.forEach((item) => { if (totals[item.provider] !== undefined) totals[item.provider] += 1; });
    $("emoteSummary").textContent =
      list.length.toLocaleString("ru-RU") + " смайлов · 7TV " + totals["7tv"] +
      " · BTTV " + totals.bttv + " · FFZ " + totals.ffz;
  }

  function currentList() {
    if (state.scope === "favorites") return state.favorites;
    if (state.scope === "global") return state.global;
    if (state.scope === "channel") return state.channel;
    return [...state.global, ...state.channel];
  }

  function render() {
    const root = $("emoteGrid");
    if (!root) return;
    const query = $("emoteSearch").value.trim().toLowerCase();
    const filtered = currentList().filter((item) =>
      (state.provider === "all" || item.provider === state.provider) &&
      (!query || item.name.toLowerCase().includes(query) || item.owner.toLowerCase().includes(query))
    ).sort((a, b) => a.name.localeCompare(b.name, "en")).slice(0, 600);

    root.replaceChildren();
    renderSummary(filtered);
    $("emoteCount").textContent = filtered.length.toLocaleString("ru-RU");
    $("emoteEmpty").hidden = filtered.length > 0;
    $("emoteEmpty").textContent = state.scope === "channel" && !state.channel.length
      ? "Для этого канала пока нет загруженных смайлов. Проверь имя или попробуй обновить набор."
      : state.scope === "favorites" && !state.favorites.length
        ? "Избранное пока пустое. Нажми на звёздочку на карточке смайла."
        : "Ничего не найдено. Измени запрос или фильтр.";

    filtered.forEach((item, index) => {
      const card = element("article", "emote-card");
      card.style.setProperty("--card-index", String(index % 18));
      const preview = element("div", "emote-preview");
      const image = element("img", "emote-image");
      image.src = item.url;
      image.alt = item.name;
      image.loading = "lazy";
      image.decoding = "async";
      image.referrerPolicy = "no-referrer";
      image.addEventListener("error", () => {
        image.hidden = true;
        preview.classList.add("image-unavailable");
      }, { once: true });
      preview.append(image);

      const info = element("div", "emote-info");
      const name = element("b", "emote-name", item.name);
      name.title = item.name;
      const meta = element("span", "emote-meta",
        item.provider.toUpperCase() + (item.animated ? " · АНИМАЦИЯ" : " · СТАТИКА"));
      info.append(name, meta);

      const actions = element("div", "emote-actions");
      const copy = element("button", "emote-action emote-copy", "Копировать");
      copy.type = "button";
      copy.title = "Скопировать название " + item.name;
      copy.addEventListener("click", () => copyName(item.name, copy));
      const favorite = element("button", "emote-action emote-favorite",
        state.favorites.some((saved) => saved.key === item.key) ? "★" : "☆");
      favorite.type = "button";
      favorite.title = "Добавить или убрать из избранного";
      favorite.setAttribute("aria-label", favorite.title);
      favorite.addEventListener("click", () => toggleFavorite(item));
      actions.append(copy, favorite);
      card.append(preview, info, actions);
      root.append(card);
    });
  }

  async function copyName(name, button) {
    try {
      await navigator.clipboard.writeText(name);
    } catch (_) {
      const input = element("textarea");
      input.value = name;
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.append(input);
      input.select();
      try { document.execCommand("copy"); } catch (_) {}
      input.remove();
    }
    const original = button.textContent;
    button.textContent = "Скопировано";
    button.classList.add("copied");
    window.setTimeout(() => {
      button.textContent = original;
      button.classList.remove("copied");
    }, 1100);
  }

  async function toggleFavorite(item) {
    const index = state.favorites.findIndex((saved) => saved.key === item.key);
    if (index >= 0) state.favorites.splice(index, 1);
    else {
      state.favorites.unshift({
        key: item.key,
        id: item.id,
        name: item.name,
        provider: item.provider,
        url: item.url,
        animated: item.animated,
        scope: item.scope,
        owner: item.owner
      });
    }
    await saveFavorites();
  }

  function updateFilters(buttons, key, value) {
    state[key] = value;
    buttons.forEach((button) => {
      const active = button.dataset[key === "scope" ? "scope" : "provider"] === value;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    render();
  }

  async function refreshGlobal(force = false) {
    if (state.loadingGlobal) return;
    const cached = state.cache.global;
    if (!force && cached?.fetchedAt && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      state.global = Array.isArray(cached.emotes) ? cached.emotes : [];
      render();
      renderStatus("Глобальные каталоги загружены из кеша · " +
        new Date(cached.fetchedAt).toLocaleString("ru-RU"), "ok");
      return;
    }
    state.loadingGlobal = true;
    renderStatus(state.global.length ? "Обновляю каталоги. Старые смайлы пока доступны…" : "Загружаю 7TV, BTTV и FFZ…", "loading");
    $("refreshEmotes").disabled = true;
    try {
      const result = await loadGlobalFromNetwork();
      state.global = result.emotes;
      state.cache.global = result;
      await saveCache();
      render();
      renderStatus("Глобальные каталоги обновлены · " + result.statuses.join(" · "), "ok");
    } catch (error) {
      renderStatus(error?.message || "Не удалось загрузить каталоги эмотов.", "error");
    } finally {
      state.loadingGlobal = false;
      $("refreshEmotes").disabled = false;
    }
  }

  async function detectCurrentChannel() {
    try {
      const tabs = await chrome.tabs.query({ url: ["https://www.twitch.tv/*", "https://m.twitch.tv/*"] });
      const tab = tabs.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))[0];
      if (!tab?.url) return "";
      const url = new URL(tab.url);
      const first = decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] || "");
      const reserved = new Set(["directory", "downloads", "settings", "subscriptions", "inventory", "wallet",
        "drops", "turbo", "videos", "clips", "search", "jobs", "p", "popout", "moderator"]);
      return reserved.has(first.toLowerCase()) ? "" : validChannel(first);
    } catch (_) {
      return "";
    }
  }

  async function refreshChannel(force = false) {
    if (state.loadingChannel) return;
    const channel = validChannel($("emoteChannel").value);
    if (!channel) {
      renderStatus("Введи логин Twitch-канала латинскими буквами.", "error");
      $("emoteChannel").focus();
      return;
    }
    state.channelName = channel;
    const cached = state.cache.channels[channel];
    if (!force && cached?.fetchedAt && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      state.channel = Array.isArray(cached.emotes) ? cached.emotes : [];
      state.scope = "channel";
      selectScope("channel");
      render();
      renderStatus(channel + " · кеш от " + new Date(cached.fetchedAt).toLocaleString("ru-RU"), "ok");
      return;
    }

    state.loadingChannel = true;
    $("loadChannelEmotes").disabled = true;
    renderStatus("Загружаю наборы канала " + channel + "…", "loading");
    try {
      const result = await loadChannelFromNetwork(channel);
      state.channel = result.emotes;
      state.cache.channels[channel] = result;
      const channelKeys = Object.keys(state.cache.channels);
      if (channelKeys.length > 18) {
        channelKeys.sort((a, b) =>
          (state.cache.channels[b]?.fetchedAt || 0) - (state.cache.channels[a]?.fetchedAt || 0)
        );
        state.cache.channels = Object.fromEntries(channelKeys.slice(0, 18).map((key) => [key, state.cache.channels[key]]));
      }
      await saveCache();
      state.scope = "channel";
      selectScope("channel");
      render();
      renderStatus(channel + " · " + (result.statuses.join(" · ") || "набор пуст"), result.emotes.length ? "ok" : "warning");
    } catch (error) {
      renderStatus(error?.message || "Не удалось загрузить набор канала.", "error");
    } finally {
      state.loadingChannel = false;
      $("loadChannelEmotes").disabled = false;
    }
  }

  function selectScope(scope) {
    const buttons = [...document.querySelectorAll("[data-scope]")];
    buttons.forEach((button) => {
      const active = button.dataset.scope === scope;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  async function init() {
    const stored = await chrome.storage.local.get([CACHE_KEY, FAVORITES_KEY]);
    state.cache = stored[CACHE_KEY] && typeof stored[CACHE_KEY] === "object"
      ? { global: stored[CACHE_KEY].global || null, channels: stored[CACHE_KEY].channels || {} }
      : { global: null, channels: {} };
    state.favorites = Array.isArray(stored[FAVORITES_KEY])
      ? stored[FAVORITES_KEY].filter((item) => item && item.key && item.name && item.url).slice(0, MAX_FAVORITES)
      : [];

    document.querySelectorAll("[data-provider]").forEach((button) => {
      button.addEventListener("click", () => updateFilters(
        [...document.querySelectorAll("[data-provider]")], "provider", button.dataset.provider
      ));
    });
    document.querySelectorAll("[data-scope]").forEach((button) => {
      button.addEventListener("click", () => {
        state.scope = button.dataset.scope;
        selectScope(state.scope);
        render();
      });
    });
    $("emoteSearch").addEventListener("input", render);
    $("refreshEmotes").addEventListener("click", () => refreshGlobal(true));
    $("loadChannelEmotes").addEventListener("click", () => refreshChannel(true));
    $("emoteChannel").addEventListener("keydown", (event) => {
      if (event.key === "Enter") refreshChannel(true);
    });

    state.global = Array.isArray(state.cache.global?.emotes) ? state.cache.global.emotes : [];
    render();
    const detected = await detectCurrentChannel();
    if (!$("emoteChannel").value && detected) $("emoteChannel").value = detected;
  }

  window.TwitchTunerEmotes = { init, onOpen: () => refreshGlobal(false) };
})();
