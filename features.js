(() => {
  "use strict";

  const CHANNEL_SAMPLE_LIMIT = 60;
  const DIRECTORY_SELECTORS = [
    '[data-a-target="preview-card-title-link"]',
    '[data-a-target="preview-card-image-link"]',
    'a[data-a-target*="preview-card"]'
  ].join(",");
  const VIEWER_SELECTORS = [
    '[data-a-target="animated-channel-viewers-count"]',
    '[data-a-target="channel-viewers-count"]',
    '[data-test-selector="channel-viewers-count"]',
    '[data-a-target="live-channel-viewers-count"]',
    '[data-a-target="preview-card-live-tag"]'
  ];
  const IGNORED_CAPTURE_MUTATION_SELECTOR = [
    '[data-a-target="chat-scroller"]',
    '[data-test-selector="chat-scrollable-area__message-container"]',
    '.chat-scrollable-area__message-container',
    '[role="log"]',
    '#live-page-chat',
    '.chat-shell',
    'aside[aria-label*="Chat"]',
    'aside[aria-label*="Чат"]',
    '.video-player',
    '[data-a-target="video-player"]'
  ].join(",");

  const RESERVED_PATHS = new Set([
    "directory", "downloads", "jobs", "settings", "subscriptions",
    "inventory", "wallet", "friends", "videos", "search", "p",
    "turbo", "drops", "following", "about", "login", "signup",
    "browse", "clip", "clips", "moderator", "moderation", "creator-dashboard",
    "collections"
  ]);

  function normalizeChannel(value) {
    return String(value || "").trim().replace(/^@/, "").toLowerCase();
  }

  function decodePathSegment(value) {
    try { return decodeURIComponent(String(value || "")); }
    catch (_) { return ""; }
  }

  function channelFromPath(pathname = location.pathname) {
    let path = "";
    try {
      path = new URL(String(pathname || "/"), location.origin).pathname;
    } catch (_) {
      return "";
    }
    const first = path.split("/").filter(Boolean)[0] || "";
    const name = normalizeChannel(first);
    if (!/^[a-z0-9_]{2,25}$/.test(name) || RESERVED_PATHS.has(name)) return "";
    return name;
  }

  function parseCount(text) {
    const value = String(text || "").replace(/\s+/g, " ").trim();
    const match = value.match(/([\d.,]+)\s*([kmb])?\s*(?:viewers?|зрител(?:ей|я)?)/i);
    if (!match) return null;
    let numberText = match[1];
    if (/[kmb]/i.test(match[2] || "")) {
      numberText = numberText.replace(",", ".");
    } else {
      numberText = numberText.replace(/[,.](?=\d{3}(?:\D|$))/g, "");
    }
    const number = Number.parseFloat(numberText);
    if (!Number.isFinite(number)) return null;
    const multiplier = ({ k: 1e3, m: 1e6, b: 1e9 })[(match[2] || "").toLowerCase()] || 1;
    return Math.max(0, Math.round(number * multiplier));
  }

  function visible(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  }

  function parseBareCount(text) {
    const match = String(text || "").trim().match(/^([\d.,]+)\s*([kmb])?$/i);
    if (!match) return null;
    let numberText = match[1];
    if (match[2]) numberText = numberText.replace(",", ".");
    else numberText = numberText.replace(/[,.](?=\d{3}(?:\D|$))/g, "");
    const number = Number.parseFloat(numberText);
    if (!Number.isFinite(number)) return null;
    const multiplier = ({ k: 1e3, m: 1e6, b: 1e9 })[(match[2] || "").toLowerCase()] || 1;
    return Math.max(0, Math.round(number * multiplier));
  }

  function findViewerNode(root = document) {
    for (const selector of VIEWER_SELECTORS) {
      const node = root.querySelector(selector);
      if (node && visible(node)) return node;
    }
    return null;
  }

  function readCategory() {
    const link = document.querySelector('a[href*="/directory/category/"]');
    return link?.textContent?.trim() || "";
  }

  function readSocialLinks() {
    const allowed = /(^|\.)(youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|discord\.gg|discord\.com)$/i;
    const root = document.querySelector("main") || document.body;
    const links = [];
    for (const anchor of root.querySelectorAll("a[href]")) {
      try {
        const url = new URL(anchor.href);
        const host = url.hostname.replace(/^www\./i, "").toLowerCase();
        if (!allowed.test(host) || links.some((item) => item.url === url.href)) continue;
        const label = (anchor.textContent || "").trim() || host;
        links.push({ label: label.slice(0, 40), url: url.href });
        if (links.length >= 8) break;
      } catch (_) {}
    }
    return links;
  }

  function readChannelPage() {
    const channel = channelFromPath();
    if (!channel) return null;
    const viewerNode = findViewerNode();
    const viewerCount = parseCount(viewerNode?.textContent || "") ??
      (viewerNode ? parseBareCount(viewerNode.textContent) : null);
    const titleNode = document.querySelector('[data-a-target="stream-title"], h1');
    const offlineNode = document.querySelector('[data-a-target="offline-channel-page"], [data-a-target="offline-channel-banner"], [data-a-target="offline-channel-content"]');
    const titleText = document.title || "";
    const liveKnown = Boolean(viewerNode || offlineNode || /\bLIVE\b/i.test(titleText));
    const isLive = (Boolean(viewerNode) && !offlineNode) || /\bLIVE\b/i.test(titleText);
    return {
      type: "channel",
      key: channel,
      channel,
      title: (titleNode?.textContent || "").trim().slice(0, 180),
      pageTitle: titleText.slice(0, 180),
      category: readCategory().slice(0, 100),
      viewerCount,
      isLive,
      statusKnown: liveKnown,
      socialLinks: readSocialLinks(),
      capturedAt: Date.now(),
      sourcePath: location.pathname
    };
  }

  function getCardContainer(anchor, cache) {
    const cached = cache?.get(anchor);
    if (cached) return cached;

    let node = anchor;
    for (let depth = 0; depth < 6 && node?.parentElement; depth += 1) {
      const text = node.innerText || node.textContent || "";
      if (/(?:viewers?|зрител(?:ей|я)?)/i.test(text) && text.length < 1800) {
        cache?.set(anchor, node);
        return node;
      }
      if (node.matches?.("article")) {
        cache?.set(anchor, node);
        return node;
      }
      node = node.parentElement;
    }

    const result = anchor.parentElement || anchor;
    cache?.set(anchor, result);
    return result;
  }

  function collectChannelCards(root) {
    // Cache card discovery and text only for this scan. Twitch replaces card DOM
    // nodes as the directory updates, so references must not survive this pass.
    const cardCache = new WeakMap();
    const cardTextCache = new WeakMap();
    const readCardText = (card) => {
      if (cardTextCache.has(card)) return cardTextCache.get(card);
      const text = card.innerText || card.textContent || "";
      cardTextCache.set(card, text);
      return text;
    };
    let anchors = [...root.querySelectorAll(DIRECTORY_SELECTORS)];
    if (!anchors.length) {
      const fallbackAnchors = [];
      for (const anchor of root.querySelectorAll('a[href^="/"]')) {
        if (!channelFromPath(anchor.getAttribute("href") || "")) continue;
        const card = getCardContainer(anchor, cardCache);
        const cardText = readCardText(card);
        if (!/(?:viewers?|зрител(?:ей|я)?|live)/i.test(cardText)) continue;
        fallbackAnchors.push(anchor);
        // Keep the first 180 eligible cards, but do not inspect the rest of the DOM.
        if (fallbackAnchors.length >= 180) break;
      }
      anchors = fallbackAnchors;
    }
    const found = new Map();
    for (const anchor of anchors) {
      const href = anchor.getAttribute("href") || "";
      const channel = channelFromPath(href);
      if (!channel || found.has(channel)) continue;
      const card = getCardContainer(anchor, cardCache);
      const text = readCardText(card).replace(/\s+/g, " ").trim();
      const viewerCount = parseCount(text);
      const liveTag = card.querySelector('[data-a-target="preview-card-live-tag"]');
      const title = (anchor.getAttribute("title") || anchor.getAttribute("aria-label") || anchor.textContent || "").trim();
      if (viewerCount === null && !liveTag) continue;
      found.set(channel, {
        type: "channel",
        key: channel,
        channel,
        title: title.slice(0, 120),
        viewerCount: viewerCount ?? 0,
        isLive: true,
        statusKnown: true,
        capturedAt: Date.now(),
        sourcePath: location.pathname
      });
      if (found.size >= CHANNEL_SAMPLE_LIMIT) break;
    }
    return [...found.values()];
  }

  function collectCategoryCards(root) {
    const links = [...root.querySelectorAll('a[href*="/directory/category/"]')];
    const found = new Map();
    for (const link of links) {
      const match = (link.getAttribute("href") || "").match(/\/directory\/category\/([^/?#]+)/i);
      if (!match) continue;
      const slug = decodePathSegment(match[1]).toLowerCase();
      if (!/^[a-z0-9_-]{2,100}$/.test(slug) || found.has(slug)) continue;
      const card = getCardContainer(link);
      const text = (card.innerText || card.textContent || "").replace(/\s+/g, " ").trim();
      const viewerCount = parseCount(text);
      const label = (link.getAttribute("title") || link.textContent || slug).trim().slice(0, 100);
      found.set(slug, {
        type: "category",
        key: slug,
        name: label || slug,
        sampleViewerCount: viewerCount,
        visibleChannelCount: null,
        capturedAt: Date.now(),
        sourcePath: location.pathname
      });
      if (found.size >= 40) break;
    }
    return [...found.values()];
  }

  function collectDirectorySamples() {
    if (!/^\/directory(?:\/|$)/i.test(location.pathname)) return [];
    const root = document.querySelector("main") || document.body;
    const channels = collectChannelCards(root);
    const categories = collectCategoryCards(root);
    const categoryMatch = location.pathname.match(/^\/directory\/category\/([^/?#]+)/i);
    if (categoryMatch) {
      const slug = decodePathSegment(categoryMatch[1]).toLowerCase();
      if (/^[a-z0-9_-]{2,100}$/.test(slug)) {
        const heading = document.querySelector("h1");
        const visibleViewers = channels.reduce((sum, item) => sum + (item.viewerCount || 0), 0);
        categories.push({
          type: "category",
          key: slug,
          name: (heading?.textContent || slug).trim().slice(0, 100),
          sampleViewerCount: visibleViewers || null,
          visibleChannelCount: channels.length,
          capturedAt: Date.now(),
          sourcePath: location.pathname
        });
      }
    }
    return [...channels, ...categories].slice(0, 100);
  }

  function sendObservations(samples) {
    if (!samples.length || !chrome?.runtime?.sendMessage) return Promise.resolve(null);
    return chrome.runtime.sendMessage({ type: "TT_SAVE_OBSERVATIONS", samples }).catch(() => null);
  }

  function capturePage() {
    const requests = [];
    const channelSample = readChannelPage();
    if (channelSample) requests.push(sendObservations([channelSample]));
    const directorySamples = collectDirectorySamples();
    if (directorySamples.length) requests.push(sendObservations(directorySamples));
    return Promise.all(requests);
  }

  function getVideoSnapshot() {
    const videos = [...document.querySelectorAll("video")].filter(visible);
    videos.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight));
    const video = videos[0];
    if (!video) return { available: false, message: "На этой странице не найден активный видеоплеер." };
    let quality = null;
    try {
      if (typeof video.getVideoPlaybackQuality === "function") quality = video.getVideoPlaybackQuality();
    } catch (_) {}
    const bufferedEnd = video.buffered?.length ? video.buffered.end(video.buffered.length - 1) : video.currentTime;
    return {
      available: true,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      currentTime: Number.isFinite(video.currentTime) ? Number(video.currentTime.toFixed(2)) : null,
      paused: Boolean(video.paused),
      ended: Boolean(video.ended),
      readyState: video.readyState,
      networkState: video.networkState,
      bufferSeconds: Number.isFinite(bufferedEnd) ? Math.max(0, Number((bufferedEnd - video.currentTime).toFixed(2))) : null,
      totalFrames: Number.isFinite(quality?.totalVideoFrames) ? quality.totalVideoFrames : null,
      droppedFrames: Number.isFinite(quality?.droppedVideoFrames) ? quality.droppedVideoFrames : null
    };
  }

  function getPageSnapshot() {
    const channel = readChannelPage();
    return {
      ok: true,
      url: location.href,
      title: document.title || "",
      channel,
      video: getVideoSnapshot(),
      capturedAt: Date.now()
    };
  }

  function closeMultiview() {
    const current = document.getElementById("tt-multiview");
    if (current) current.remove();
  }

  function openMultiview(rawChannels) {
    const channels = [...new Set((Array.isArray(rawChannels) ? rawChannels : [])
      .map(normalizeChannel).filter((name) => /^[a-z0-9_]{2,25}$/.test(name)))].slice(0, 4);
    if (channels.length < 2) return { ok: false, message: "Добавь хотя бы два корректных имени канала." };
    closeMultiview();

    const overlay = document.createElement("section");
    overlay.id = "tt-multiview";
    overlay.className = "tt-multiview";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Twitch Tuner Multiview");

    const bar = document.createElement("header");
    bar.className = "tt-multiview__bar";
    const title = document.createElement("div");
    title.className = "tt-multiview__title";
    title.textContent = "Twitch Tuner / Multiview";
    const note = document.createElement("div");
    note.className = "tt-multiview__note";
    note.textContent = "Плееры открываются без звука. Включай звук вручную только у нужного окна.";
    const close = document.createElement("button");
    close.className = "tt-multiview__close";
    close.type = "button";
    close.textContent = "Закрыть";
    close.addEventListener("click", closeMultiview);
    bar.append(title, note, close);

    const grid = document.createElement("div");
    grid.className = "tt-multiview__grid";
    grid.dataset.count = String(channels.length);
    const parent = location.hostname;
    for (const channel of channels) {
      const card = document.createElement("article");
      card.className = "tt-multiview__card";
      const label = document.createElement("div");
      label.className = "tt-multiview__channel";
      label.textContent = channel;
      const frame = document.createElement("iframe");
      const params = new URLSearchParams({
        channel,
        parent,
        muted: "true",
        autoplay: "true",
        controls: "true"
      });
      frame.src = "https://player.twitch.tv/?" + params.toString();
      frame.title = "Трансляция " + channel;
      frame.allow = "autoplay; fullscreen";
      frame.allowFullscreen = true;
      frame.loading = "lazy";
      frame.referrerPolicy = "strict-origin-when-cross-origin";
      card.append(label, frame);
      grid.append(card);
    }

    overlay.append(bar, grid);
    document.documentElement.append(overlay);
    close.focus();
    return { ok: true, channels };
  }

  let captureTimer = 0;
  let pageObserver = null;
  let pageObserverTimer = 0;

  function stopPageObserver() {
    if (pageObserverTimer) window.clearTimeout(pageObserverTimer);
    pageObserverTimer = 0;
    const observer = pageObserver;
    pageObserver = null;
    observer?.disconnect();
  }

  function scheduleCapture(delay = 1800) {
    if (captureTimer) clearTimeout(captureTimer);
    captureTimer = window.setTimeout(() => {
      captureTimer = 0;
      capturePage().catch(() => {});
    }, delay);
  }

  function shouldCaptureMutation(record) {
    const target = record?.target;
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (element?.closest?.(IGNORED_CAPTURE_MUTATION_SELECTOR)) return false;
    return true;
  }

  function observePageBriefly() {
    // Rebind on every route change. A previous observer may still be watching
    // a detached or stale page root from the last SPA route.
    stopPageObserver();
    const isDirectory = /^\/directory(?:\/|$)/i.test(location.pathname);
    if ((!isDirectory && !channelFromPath()) || !document.body) return;
    const root = document.querySelector("main") || document.body;
    const observer = new MutationObserver((records) => {
      if (records.some(shouldCaptureMutation)) scheduleCapture(1800);
    });
    pageObserver = observer;
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    pageObserverTimer = window.setTimeout(() => {
      if (pageObserver !== observer) return;
      pageObserver = null;
      pageObserverTimer = 0;
      observer.disconnect();
    }, 14000);
  }

  document.addEventListener("click", (event) => {
    const anchor = event.target?.closest?.("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href") || "";
    if (/^\/(?:directory(?:\/|$)|[a-z0-9_]{2,25}(?:\/|$))/i.test(href)) {
      window.setTimeout(() => {
        scheduleCapture(1600);
        observePageBriefly();
      }, 700);
    }
  }, true);
  window.addEventListener("popstate", () => {
    scheduleCapture(1400);
    window.setTimeout(observePageBriefly, 600);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TT_GET_PAGE_SNAPSHOT") {
      sendResponse(getPageSnapshot());
      return false;
    }
    if (message?.type === "TT_CAPTURE_PAGE_DATA") {
      capturePage()
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (message?.type === "TT_OPEN_MULTIVIEW") {
      sendResponse(openMultiview(message.channels));
      return false;
    }
    if (message?.type === "TT_CLOSE_MULTIVIEW") {
      closeMultiview();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      scheduleCapture();
      observePageBriefly();
    }, { once: true });
  } else {
    scheduleCapture();
    observePageBriefly();
  }
})();