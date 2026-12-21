(() => {
  "use strict";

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
    autoQualityGuard: false,
    quality: "auto",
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
    blockTwitchAds: true
  };

  const QUALITY_MODES = new Set(["auto", "source", "2160p", "1440p", "1080p60", "1080p", "720p60", "720p", "540p", "480p", "360p", "240p", "160p"]);
  const MESSAGE_SELECTOR = '[data-a-target="chat-line-message"], [data-test-selector="chat-line-message"]';
  const CHAT_CONTAINER_SELECTORS = [
    '[data-a-target="chat-scroller"]',
    '[data-test-selector="chat-scrollable-area__message-container"]',
    '.chat-scrollable-area__message-container',
    '[role="log"]'
  ];
  const CHAT_PANEL_SELECTORS = [
    '[data-a-target="chat-room-component-layout"]',
    '[data-a-target="chat-room-component"]',
    '#live-page-chat',
    '.chat-shell',
    'aside[aria-label*="Chat"]',
    'aside[aria-label*="Чат"]'
  ];
  const WATCHDOG_INTERVAL_MS = 5000;
  const FREEZE_THRESHOLD_MS = 18000;
  const RECOVERY_GRACE_MS = 14000;

  const ADBLOCK_CONFIG_CHANNEL = "twitch-tuner:adblock-config:v1";
  const ADBLOCK_CONFIG_RETRY_MS = 120;
  const ADBLOCK_CONFIG_MAX_ATTEMPTS = 18;
  let adBlockConfigSequence = 0;
  let pendingAdBlockConfig = null;
  let adBlockConfigTimer = 0;

  function dispatchAdBlockConfig() {
    const pending = pendingAdBlockConfig;
    if (!pending) return;
    pending.attempts += 1;
    try {
      window.postMessage({
        channel: ADBLOCK_CONFIG_CHANNEL,
        type: "config",
        requestId: pending.requestId,
        enabled: pending.enabled
      }, location.origin);
    } catch (_) {}

    if (pending.attempts >= ADBLOCK_CONFIG_MAX_ATTEMPTS) {
      if (pendingAdBlockConfig === pending) pendingAdBlockConfig = null;
      adBlockConfigTimer = 0;
      return;
    }
    adBlockConfigTimer = window.setTimeout(() => {
      adBlockConfigTimer = 0;
      if (pendingAdBlockConfig === pending) dispatchAdBlockConfig();
    }, ADBLOCK_CONFIG_RETRY_MS);
  }

  function sendAdBlockConfig(enabled) {
    if (adBlockConfigTimer) window.clearTimeout(adBlockConfigTimer);
    adBlockConfigTimer = 0;
    pendingAdBlockConfig = {
      requestId: ++adBlockConfigSequence,
      enabled: Boolean(enabled),
      attempts: 0
    };
    dispatchAdBlockConfig();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    const pending = pendingAdBlockConfig;
    if (!pending || !data || data.channel !== ADBLOCK_CONFIG_CHANNEL ||
        data.type !== "ack" || data.requestId !== pending.requestId) return;
    pendingAdBlockConfig = null;
    if (adBlockConfigTimer) window.clearTimeout(adBlockConfigTimer);
    adBlockConfigTimer = 0;
  });
  // Send the preference before Twitch creates its page-world player worker.
  try {
    chrome.storage.local.get(["enabled", "blockTwitchAds"], (stored) => {
      const storageError = chrome.runtime.lastError;
      sendAdBlockConfig(storageError ? true : stored.enabled !== false && stored.blockTwitchAds !== false);
    });
  } catch (_) { sendAdBlockConfig(true); }

  let settings = { ...DEFAULTS };
  let root = document.documentElement;
  let styleElement = null;
  let watchdogTimer = 0;
  let trackedVideo = null;
  let lastPlaybackTime = Number.NaN;
  let lastProgressAt = 0;
  let lastFrameCount = Number.NaN;
  let lastFrameProgressAt = 0;
  let lastFrameSample = null;
  let recoveryAttempted = false;
  let recoveryAttemptedAt = 0;
  let recoveryTimelineRecovered = false;
  let recoveryFramesRecovered = false;
  let recoveryNeedsFrames = false;
  let recoveryAlerted = false;
  let recoveryInProgress = false;
  let recoveryToast = null;
  let autoReloadTimer = 0;
  let highDropStreak = 0;
  let autoQualityChanging = false;
  let lastAutoQualityChangeAt = 0;
  let qualityToastTimer = 0;
  let qualityToast = null;
  let pausedVideo = null;
  let shouldResumeVideo = false;
  let resourceMetricsCache = null;
  let resourceMetricsCacheAt = 0;
  const RESOURCE_METRICS_CACHE_MS = 10000;

  // Chat processing is opt-in and limited to Twitch's message-list container.
  let chatObserver = null;
  let chatHostObserver = null;
  let chatDiscoveryObserver = null;
  let chatDiscoveryTimer = 0;
  let observedChatRoot = null;
  let chatPlaceholderHost = null;
  let chatPlaceholderNode = null;
  let chatPlaceholderObserver = null;
  let chatPlaceholderParentObserver = null;
  let chatPlaceholderDiscoveryObserver = null;
  let chatPlaceholderDiscoveryTimer = 0;
  const recentChatMessages = new Map();
  const chatQueue = new Set();
  const CHAT_QUEUE_LIMIT = 240;
  const CHAT_BATCH_SIZE = 60;
  let chatFrame = 0;
  let chatProcessingRevision = 0;
  let previewListenersAttached = false;
  let mediaListenersAttached = false;
  let bridgeRequestSequence = 0;
  const bridgePending = new Map();
  const PLAYER_BRIDGE_CHANNEL = "twitch-tuner:player-bridge:v1";
  let chatFilters = { mutedUsers: new Set(), highlightedUsers: new Set(), mutedWords: [], highlightedWords: [] };

  function refreshChatFilterCache() {
    chatFilters = {
      mutedUsers: new Set(parseList(settings.mutedUsers, 100, 25).map((name) => name.replace(/^@/, ""))),
      highlightedUsers: new Set(parseList(settings.highlightedUsers, 100, 25).map((name) => name.replace(/^@/, ""))),
      mutedWords: parseList(settings.mutedWords, 100, 70),
      highlightedWords: parseList(settings.highlightedWords, 100, 70)
    };
  }

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  function requestPlayerBridge(action, payload = {}, timeoutMs = 1800) {
    const requestId = `tt-${Date.now().toString(36)}-${(++bridgeRequestSequence).toString(36)}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        bridgePending.delete(requestId);
        resolve({ ok: false, message: "Контроллер плеера Twitch не ответил. Возможно, Twitch обновил свою внутреннюю реализацию." });
      }, timeoutMs);
      bridgePending.set(requestId, (result) => {
        window.clearTimeout(timer);
        resolve(result);
      });
      window.postMessage({
        channel: PLAYER_BRIDGE_CHANNEL,
        kind: "request",
        requestId,
        action,
        ...payload
      }, window.location.origin);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.channel !== PLAYER_BRIDGE_CHANNEL || message.kind !== "response") return;
    const resolve = bridgePending.get(message.requestId);
    if (!resolve) return;
    bridgePending.delete(message.requestId);
    resolve(message.result || { ok: false, message: "Пустой ответ от контроллера плеера." });
  });

  function setClass(name, enabled) {
    if (!root) root = document.documentElement;
    root?.classList.toggle(name, Boolean(enabled));
  }

  function parseList(value, maxItems = 100, maxLength = 70) {
    return [...new Set(String(value || "")
      .split(/[\n,;]+/)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part && part.length <= maxLength))].slice(0, maxItems);
  }

  function applyPageClasses() {
    const active = Boolean(settings.enabled);
    setClass("tt-hide-chat", active && settings.hideChat);
    setClass("tt-hide-sidebar", active && settings.hideSidebar);
    setClass("tt-hide-recommendations", active && settings.hideRecommendations);
    setClass("tt-hide-categories", active && settings.hideCategories);
    setClass("tt-reduce-animations", active && settings.reduceAnimations);
    setClass("tt-chat-compact", active && settings.chatCompact);
    setClass("tt-chat-hide-badges", active && settings.chatHideBadges);
    setClass("tt-chat-hide-avatars", active && settings.chatHideAvatars);
    setClass("tt-chat-filter-active", active && chatNeedsProcessing());
    syncDisabledChatPlaceholder();
    if (root) {
      if (active) {
        const size = Math.min(18, Math.max(11, Number(settings.chatFontSize) || 13));
        root.style.setProperty("--tt-chat-font-size", `${size}px`);
      } else {
        root.style.removeProperty("--tt-chat-font-size");
      }
    }
  }

  function validChannels() {
    return parseList(settings.hiddenChannels, 100, 25)
      .map((name) => name.replace(/^@/, ""))
      .filter((name) => /^[a-z0-9_]{2,25}$/.test(name));
  }

  function updateChannelFilterStyle() {
    if (!root) root = document.documentElement;
    if (!root) return;
    if (!styleElement) {
      styleElement = document.getElementById("twitch-tuner-dynamic-style");
      if (!styleElement) {
        styleElement = document.createElement("style");
        styleElement.id = "twitch-tuner-dynamic-style";
        (document.head || root).appendChild(styleElement);
      }
    }
    if (!settings.enabled) {
      styleElement.textContent = "";
      return;
    }
    const rules = [];
    for (const channel of validChannels()) {
      const link = `a[href="/${channel}"], a[href="/${channel}/"]`;
      rules.push(`${link}{display:none!important}`);
      rules.push(`:is([data-a-target="preview-card"],[data-a-target="side-nav-card"],.side-nav-card,article,li):has(${link}){display:none!important}`);
    }
    styleElement.textContent = rules.join("\n");
  }

  function isMainPlayerVideo(video) {
    if (!(video instanceof HTMLVideoElement)) return false;
    if (video.matches(".video-player__video,[data-a-target='player-video']") || video.closest(
      ".video-player__container,.video-player,.persistent-player,[data-a-target='video-player'],[data-a-target='player-overlay-click-handler']"
    )) return true;
    if (video.closest("[data-a-target='preview-card'],[data-a-target='side-nav-card'],.side-nav-card,article,li")) return false;
    const rect = video.getBoundingClientRect();
    return rect.width >= 360 && rect.height >= 200;
  }

  function stopPreviewVideo(video) {
    if (!settings.enabled || !settings.disablePreviews || !(video instanceof HTMLVideoElement) || isMainPlayerVideo(video)) return;
    const card = video.closest("[data-a-target='preview-card'],[data-a-target='side-nav-card'],.side-nav-card,article");
    if (!card) return;
    try { video.pause(); } catch (_) { /* Card was removed during rerender. */ }
  }

  function stopExistingPreviews() {
    if (!settings.enabled || !settings.disablePreviews) return;
    document.querySelectorAll("video").forEach(stopPreviewVideo);
  }

  function handlePreviewPlay(event) {
    if (event.target instanceof HTMLVideoElement) stopPreviewVideo(event.target);
  }

  function syncPreviewListeners() {
    const shouldAttach = Boolean(settings.enabled && settings.disablePreviews);
    if (shouldAttach && !previewListenersAttached) {
      document.addEventListener("play", handlePreviewPlay, true);
      previewListenersAttached = true;
    } else if (!shouldAttach && previewListenersAttached) {
      document.removeEventListener("play", handlePreviewPlay, true);
      previewListenersAttached = false;
    }
  }

  function getMainPlayerVideo() {
    const primarySelectors = ".video-player__video,[data-a-target='player-video'],.persistent-player video";
    for (const video of document.querySelectorAll(primarySelectors)) {
      if (video instanceof HTMLVideoElement && isMainPlayerVideo(video)) return video;
    }
    return null;
  }

  function getPlayerVideo() {
    if (trackedVideo?.isConnected && isMainPlayerVideo(trackedVideo)) return trackedVideo;
    const primary = getMainPlayerVideo();
    if (primary) return primary;
    let best = null;
    let bestArea = 0;
    for (const video of document.querySelectorAll("video")) {
      if (!(video instanceof HTMLVideoElement) || !isMainPlayerVideo(video)) continue;
      const rect = video.getBoundingClientRect();
      if (rect.width < 220 || rect.height < 124) continue;
      const style = getComputedStyle(video);
      if (style.visibility === "hidden" || style.display === "none") continue;
      const area = rect.width * rect.height;
      if (area > bestArea) { best = video; bestArea = area; }
    }
    return best;
  }

  function readFrameStats(video) {
    try {
      if (typeof video.getVideoPlaybackQuality === "function") {
        const quality = video.getVideoPlaybackQuality();
        if (Number.isFinite(quality?.totalVideoFrames)) {
          return {
            total: quality.totalVideoFrames,
            dropped: Number.isFinite(quality.droppedVideoFrames) ? quality.droppedVideoFrames : null
          };
        }
      }
      if (Number.isFinite(video.webkitDecodedFrameCount)) {
        return { total: video.webkitDecodedFrameCount, dropped: null };
      }
    } catch (_) { /* Hardware decoder stats are not exposed by every driver. */ }
    return null;
  }

  function getBufferAhead(video) {
    try {
      const now = video.currentTime;
      for (let i = 0; i < video.buffered.length; i += 1) {
        const start = video.buffered.start(i);
        const end = video.buffered.end(i);
        if (now >= start - 0.15 && now <= end + 0.15) return Math.max(0, end - now);
      }
    } catch (_) { /* The buffered ranges can change during a quality switch. */ }
    return 0;
  }

  function samplePerformance(video, now = Date.now()) {
    if (!video || !video.isConnected) return null;
    const frame = readFrameStats(video);
    if (!frame) return null;
    const previous = lastFrameSample;
    let fps = null;
    let dropRate = null;
    let deltaFrames = null;
    let deltaDropped = null;
    const sampleReady = previous && previous.video === video && now - previous.at >= 1500;
    if (sampleReady) {
      const seconds = (now - previous.at) / 1000;
      deltaFrames = Math.max(0, frame.total - previous.total);
      deltaDropped = frame.dropped !== null && previous.dropped !== null
        ? Math.max(0, frame.dropped - previous.dropped) : null;
      if (seconds > 0) {
        const presentedFrames = deltaDropped === null ? deltaFrames : Math.max(0, deltaFrames - deltaDropped);
        fps = Math.round((presentedFrames / seconds) * 10) / 10;
      }
      if (deltaFrames > 0 && deltaDropped !== null) {
        dropRate = Math.round((deltaDropped / deltaFrames) * 1000) / 10;
      }
    }
    if (!previous || previous.video !== video || sampleReady) {
      lastFrameSample = { video, at: now, total: frame.total, dropped: frame.dropped };
    }
    const lifetimeDropRate = frame.dropped !== null && frame.total > 0
      ? Math.round((frame.dropped / frame.total) * 1000) / 10 : null;
    const snapshot = {
      fps,
      dropRate,
      deltaFrames,
      deltaDropped,
      totalFrames: frame.total,
      droppedFrames: frame.dropped,
      lifetimeDropRate,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      bufferAhead: Math.round(getBufferAhead(video) * 10) / 10,
      readyState: video.readyState,
      networkState: video.networkState,
      paused: video.paused,
      currentTime: Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 10) / 10 : null,
      sampledAt: now
    };
    return snapshot;
  }

  function resetRecovery(video) {
    clearRecoveryNotice();
    recoveryAttempted = false;
    recoveryAttemptedAt = 0;
    recoveryTimelineRecovered = false;
    recoveryFramesRecovered = false;
    recoveryNeedsFrames = false;
    recoveryAlerted = false;
    trackedVideo = video;
    lastPlaybackTime = video.currentTime;
    lastProgressAt = Date.now();
    const frame = readFrameStats(video);
    lastFrameCount = frame ? frame.total : Number.NaN;
    lastFrameProgressAt = Date.now();
    lastFrameSample = null;
  }

  function stopWatchdog() {
    if (watchdogTimer) window.clearTimeout(watchdogTimer);
    watchdogTimer = 0;
  }

  function scheduleWatchdog() {
    const needsSampling = settings.freezeProtection || settings.autoQualityGuard;
    if (watchdogTimer || !settings.enabled || !needsSampling || document.visibilityState !== "visible") return;
    watchdogTimer = window.setTimeout(watchdogTick, WATCHDOG_INTERVAL_MS);
  }

  function clearRecoveryNotice() {
    if (autoReloadTimer) window.clearTimeout(autoReloadTimer);
    autoReloadTimer = 0;
    recoveryToast?.remove();
    recoveryToast = null;
  }

  function showQualityNotice(message) {
    qualityToast?.remove();
    if (qualityToastTimer) window.clearTimeout(qualityToastTimer);
    const notice = document.createElement("div");
    notice.id = "tt-quality-notice";
    notice.textContent = message;
    (document.body || document.documentElement).appendChild(notice);
    qualityToast = notice;
    qualityToastTimer = window.setTimeout(() => {
      qualityToast?.remove();
      qualityToast = null;
      qualityToastTimer = 0;
    }, 6500);
  }

  function nextLowerQuality(height) {
    if (height > 1440) return "1440p";
    if (height > 1080) return "1080p60";
    if (height > 720) return "720p60";
    if (height > 480) return "480p";
    return null;
  }

  function maybeAutoLowerQuality(video, stats) {
    if (!settings.enabled || !settings.autoQualityGuard || autoQualityChanging || !stats ||
        !Number.isFinite(stats.dropRate) || !Number.isFinite(stats.deltaFrames)) {
      highDropStreak = 0;
      return;
    }
    if (stats.deltaFrames < 60) { highDropStreak = 0; return; }
    if (stats.dropRate >= 8) highDropStreak += 1;
    else highDropStreak = 0;
    if (highDropStreak < 3 || Date.now() - lastAutoQualityChangeAt < 180000) return;

    const target = nextLowerQuality(video.videoHeight);
    if (!target) { highDropStreak = 0; return; }
    // Don't interfere with a menu the viewer opened themselves.
    if (visibleElement(['[data-a-target="player-settings-menu"]', '[role="menu"]'])) return;

    autoQualityChanging = true;
    highDropStreak = 0;
    applyQuality(target).then((result) => {
      if (result?.ok && !/Уже выбрано/i.test(result.message || "")) {
        lastAutoQualityChangeAt = Date.now();
        showQualityNotice(`Twitch Tuner: ${result.message} из-за пропусков кадров.`);
      } else {
        // A missing menu or unsupported Twitch layout must not lock out another attempt for 3 minutes.
        lastAutoQualityChangeAt = Date.now() - 150000;
      }
    }).catch(() => {
      lastAutoQualityChangeAt = Date.now() - 150000;
    }).finally(() => { autoQualityChanging = false; });
  }

  function showRecoveryNotice(message) {
    if (recoveryToast?.isConnected) return;
    const notice = document.createElement("section");
    notice.id = "tt-recovery-notice";
    notice.setAttribute("role", "alert");
    const title = document.createElement("strong");
    title.className = "tt-recovery-title";
    title.textContent = "Трансляция перестала обновляться";
    const detail = document.createElement("p");
    detail.className = "tt-recovery-detail";
    detail.textContent = message;
    const actions = document.createElement("div");
    actions.className = "tt-recovery-actions";
    const reload = document.createElement("button");
    reload.type = "button";
    reload.className = "tt-recovery-primary";
    reload.textContent = "Перезагрузить Twitch";
    reload.addEventListener("click", () => location.reload(), { once: true });
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "tt-recovery-secondary";
    dismiss.textContent = "Скрыть";
    dismiss.addEventListener("click", clearRecoveryNotice, { once: true });
    actions.append(reload, dismiss);
    notice.append(title, detail, actions);
    (document.body || document.documentElement).appendChild(notice);
    recoveryToast = notice;

    if (settings.autoReloadOnFreeze) {
      const key = `twitch-tuner:auto-reload:${location.pathname}`;
      let previous = 0;
      try { previous = Number(sessionStorage.getItem(key) || 0); } catch (_) { /* storage may be blocked */ }
      if (Date.now() - previous < 5 * 60 * 1000) {
        detail.textContent += " Автообновление временно заблокировано защитой от цикла.";
      } else {
        detail.textContent += " Автообновление через 12 секунд.";
        autoReloadTimer = window.setTimeout(() => {
          try { sessionStorage.setItem(key, String(Date.now())); } catch (_) { /* ignore */ }
          location.reload();
        }, 12000);
      }
    }
  }

  async function attemptSoftRecovery(video, manual = false) {
    if (!(video instanceof HTMLVideoElement) || !video.isConnected) {
      return { ok: false, message: "Не найден активный видеоплеер." };
    }
    if (!manual && (video.paused || video.ended || document.visibilityState !== "visible")) {
      return { ok: false, message: "Видео не находится в активном воспроизведении." };
    }
    recoveryAttempted = true;
    recoveryAttemptedAt = Date.now();
    recoveryTimelineRecovered = false;
    recoveryFramesRecovered = false;
    const initial = readFrameStats(video);
    recoveryNeedsFrames = Boolean(initial && video.videoWidth > 0 && video.videoHeight > 0);
    recoveryInProgress = true;
    try {
      if (!video.paused) video.pause();
      await sleep(180);
      await video.play();
      lastPlaybackTime = video.currentTime;
      lastProgressAt = Date.now();
      const frames = readFrameStats(video);
      lastFrameCount = frames ? frames.total : Number.NaN;
      lastFrameProgressAt = Date.now();
      return { ok: true, message: "Отправлена команда мягкого восстановления. Проверяю, ожил ли видеопоток." };
    } catch (_) {
      return { ok: false, message: "Браузер не разрешил повторный запуск. Используй ручную перезагрузку Twitch." };
    } finally {
      recoveryInProgress = false;
      scheduleWatchdog();
    }
  }

  function watchdogTick() {
    watchdogTimer = 0;
    const needsSampling = settings.freezeProtection || settings.autoQualityGuard;
    if (!settings.enabled || !needsSampling || document.visibilityState !== "visible") return;
    const video = getPlayerVideo();
    if (!video || !video.isConnected || video.paused || video.ended || video.seeking) {
      if (video && video !== trackedVideo) resetRecovery(video);
      return;
    }
    if (video !== trackedVideo) resetRecovery(video);

    const now = Date.now();
    const playerStats = samplePerformance(video, now);
    maybeAutoLowerQuality(video, playerStats);

    // Quality monitoring can run without the freeze watchdog, independently.
    if (!settings.freezeProtection) {
      scheduleWatchdog();
      return;
    }

    const currentTime = video.currentTime;
    if (Number.isFinite(currentTime) && Number.isFinite(lastPlaybackTime) && currentTime > lastPlaybackTime + 0.08) {
      lastPlaybackTime = currentTime;
      lastProgressAt = now;
      if (recoveryAttempted) recoveryTimelineRecovered = true;
    } else if (!Number.isFinite(lastPlaybackTime)) {
      lastPlaybackTime = currentTime;
      lastProgressAt = now;
    }

    const frame = Number.isFinite(playerStats?.totalFrames)
      ? { total: playerStats.totalFrames, dropped: playerStats.droppedFrames }
      : null;
    const framesAvailable = Boolean(frame && video.videoWidth > 0 && video.videoHeight > 0);
    if (framesAvailable) {
      if (!Number.isFinite(lastFrameCount)) {
        lastFrameCount = frame.total;
        lastFrameProgressAt = now;
      } else if (frame.total > lastFrameCount) {
        lastFrameCount = frame.total;
        lastFrameProgressAt = now;
        if (recoveryAttempted) recoveryFramesRecovered = true;
      } else if (frame.total < lastFrameCount) {
        lastFrameCount = frame.total;
        lastFrameProgressAt = now;
      }
    }
    const recovered = recoveryAttempted && recoveryTimelineRecovered && (!recoveryNeedsFrames || recoveryFramesRecovered);
    if (recovered) {
      resetRecovery(video);
      scheduleWatchdog();
      return;
    }
    if (recoveryAttempted && now - recoveryAttemptedAt >= RECOVERY_GRACE_MS && !recoveryAlerted) {
      recoveryAlerted = true;
      showRecoveryNotice("Мягкое восстановление не помогло. Проверь буфер и сетевые показатели или перезагрузи страницу.");
      scheduleWatchdog();
      return;
    }

    const timelineStalled = now - lastProgressAt >= FREEZE_THRESHOLD_MS;
    const framesStalled = framesAvailable && now - lastFrameProgressAt >= FREEZE_THRESHOLD_MS;
    if ((timelineStalled || framesStalled) && !recoveryAttempted) {
      attemptSoftRecovery(video).catch(() => {});
      return;
    }
    scheduleWatchdog();
  }

  function handlePlayerMediaEvent(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    if (!isMainPlayerVideo(video)) { stopPreviewVideo(video); return; }

    if (event.type === "pause" || event.type === "ended") {
      if (!recoveryInProgress) stopWatchdog();
      return;
    }
    if (event.type === "playing" || event.type === "play") {
      if (video !== trackedVideo) resetRecovery(video);
      trackedVideo = video;
      scheduleWatchdog();
      return;
    }
    if (event.type === "timeupdate") {
      if (video !== trackedVideo) resetRecovery(video);
      if (!Number.isFinite(lastPlaybackTime) || video.currentTime > lastPlaybackTime + 0.08) {
        lastPlaybackTime = video.currentTime;
        lastProgressAt = Date.now();
        if (recoveryAttempted) recoveryTimelineRecovered = true;
      }
      if (!video.paused) scheduleWatchdog();
      return;
    }
    if (event.type === "waiting" || event.type === "stalled" || event.type === "error") {
      if (video !== trackedVideo) resetRecovery(video);
      scheduleWatchdog();
      return;
    }
    if (event.type === "seeked" || event.type === "loadedmetadata") {
      resetRecovery(video);
      if (!video.paused) scheduleWatchdog();
    }
  }

  function syncMediaListeners() {
    const shouldAttach = Boolean(settings.enabled && (settings.freezeProtection || settings.autoQualityGuard));
    const names = ["play", "playing", "pause", "ended", "timeupdate", "waiting", "stalled", "error", "seeked", "loadedmetadata"];
    if (shouldAttach && !mediaListenersAttached) {
      for (const name of names) document.addEventListener(name, handlePlayerMediaEvent, true);
      mediaListenersAttached = true;
    } else if (!shouldAttach && mediaListenersAttached) {
      for (const name of names) document.removeEventListener(name, handlePlayerMediaEvent, true);
      mediaListenersAttached = false;
    }
  }

  function resourceMetrics(force = false) {
    const now = Date.now();
    if (!force && resourceMetricsCache && now - resourceMetricsCacheAt < RESOURCE_METRICS_CACHE_MS) {
      return { ...resourceMetricsCache };
    }

    // Only the most recent entries are useful for a live stream. Bound the work so a
    // long-running Twitch tab does not make every popup refresh scan an ever-growing list.
    const entries = performance.getEntriesByType("resource").slice(-250);
    const media = entries.filter((entry) =>
      /(?:ttvnw\.net|twitchcdn\.net|video-weaver|usher\.ttvnw\.net)/i.test(entry.name) && entry.duration > 0
    );
    const median = (values) => {
      if (!values.length) return null;
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
    };
    const mediaDurations = media.slice(-30).map((entry) => entry.duration);
    const mediaTtfb = media.slice(-30)
      .map((entry) => entry.responseStart > entry.requestStart ? entry.responseStart - entry.requestStart : null)
      .filter(Number.isFinite);
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;

    resourceMetricsCache = {
      browserRtt: Number.isFinite(connection?.rtt) && connection.rtt > 0 ? connection.rtt : null,
      effectiveType: connection?.effectiveType || null,
      downlink: Number.isFinite(connection?.downlink) && connection.downlink > 0 ? connection.downlink : null,
      mediaRequests: media.length,
      mediaMedianDuration: median(mediaDurations),
      mediaMedianTtfb: median(mediaTtfb)
    };
    resourceMetricsCacheAt = now;
    return { ...resourceMetricsCache };
  }

  function getPlayerDiagnostic() {
    const video = getPlayerVideo();
    if (!video) {
      lastFrameSample = null;
      return { ok: false, state: "not-found", message: "Видеоплеер не найден. Открой активную трансляцию." };
    }

    const now = Date.now();
    if (video !== trackedVideo) resetRecovery(video);

    // Keep progress timestamps fresh when the popup asks for telemetry, even if the
    // freeze watchdog itself is disabled. This is a read-only sample: no media commands.
    const currentTime = video.currentTime;
    if (Number.isFinite(currentTime) && Number.isFinite(lastPlaybackTime) && currentTime > lastPlaybackTime + 0.08) {
      lastPlaybackTime = currentTime;
      lastProgressAt = now;
    } else if (!Number.isFinite(lastPlaybackTime)) {
      lastPlaybackTime = currentTime;
      lastProgressAt = now;
    }

    const stats = samplePerformance(video, now) || {};
    const frame = Number.isFinite(stats.totalFrames)
      ? { total: stats.totalFrames, dropped: stats.droppedFrames }
      : null;
    if (frame) {
      if (!Number.isFinite(lastFrameCount) || frame.total < lastFrameCount || frame.total > lastFrameCount) {
        lastFrameCount = frame.total;
        lastFrameProgressAt = now;
      }
    }
    const stalledFor = lastProgressAt ? Math.max(0, Math.round((now - lastProgressAt) / 1000)) : 0;
    const framesWithoutProgress = lastFrameProgressAt ? Math.max(0, Math.round((now - lastFrameProgressAt) / 1000)) : 0;
    let state = "playing";
    if (document.visibilityState !== "visible") state = "tab-hidden";
    else if (video.ended) state = "ended";
    else if (video.paused) state = "paused";
    else if (video.readyState < 3) state = "buffering";
    else if (stats.dropRate !== null && stats.dropRate >= 5) state = "dropped-frames";
    else if (framesWithoutProgress >= 18 && stats.totalFrames > 0) state = "no-new-frames";
    if (recoveryAlerted) state = "frozen";

    let recommendation = "Показатели пока не указывают на явную проблему.";
    if (Number.isFinite(stats.dropRate) && stats.dropRate >= 5 && stats.bufferAhead >= 3) {
      recommendation = "Буфер есть, но кадры теряются: возможна нагрузка на декодирование или отрисовку. Попробуй снизить качество на один шаг и закрыть тяжёлые вкладки.";
    } else if (video.readyState < 3 || stats.bufferAhead < 1.5) {
      recommendation = "Запас видео мал: вероятнее проблема сети или CDN. Проверь сетевые показатели и попробуй Auto или 720p.";
    } else if (Number.isFinite(stats.dropRate) && stats.dropRate >= 2) {
      recommendation = "Есть умеренные пропуски. Понаблюдай за следующим замером; при росте потерь снизь качество.";
    }

    return {
      ok: true,
      state,
      recommendation,
      message: `Плеер: ${state}. ${stats.width || video.videoWidth}×${stats.height || video.videoHeight || 0}; пропуски: ${stats.droppedFrames ?? "н/д"}; буфер: ${stats.bufferAhead ?? 0} с.`,
      ...stats,
      framesWithoutProgress,
      stalledFor,
      sampledAt: now,
      network: resourceMetrics()
    };
  }

  async function testTwitchLatency() {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    const started = performance.now();
    try {
      const response = await fetch(`${location.origin}/favicon.ico?tt-check=${Date.now()}`, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal
      });
      return { ok: response.ok, ms: Math.round(performance.now() - started), status: response.status };
    } catch (error) {
      return { ok: false, ms: Math.round(performance.now() - started), error: error?.name === "AbortError" ? "timeout" : "network" };
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function findChatPanel() {
    for (const selector of CHAT_PANEL_SELECTORS) {
      const candidates = document.querySelectorAll(selector);
      for (const candidate of candidates) {
        if (candidate.isConnected && candidate.getClientRects().length) return candidate;
      }
    }
    const messageList = findChatContainer();
    if (messageList) {
      let node = messageList.parentElement;
      for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
        if (node.matches('aside, [data-a-target*="chat-room-component"], .chat-shell, #live-page-chat')) return node;
      }
      return messageList.parentElement?.parentElement || null;
    }
    return null;
  }

  function stopChatPlaceholderDiscovery() {
    chatPlaceholderDiscoveryObserver?.disconnect();
    chatPlaceholderDiscoveryObserver = null;
    if (chatPlaceholderDiscoveryTimer) window.clearTimeout(chatPlaceholderDiscoveryTimer);
    chatPlaceholderDiscoveryTimer = 0;
  }

  function clearChatPlaceholder() {
    stopChatPlaceholderDiscovery();
    chatPlaceholderObserver?.disconnect();
    chatPlaceholderObserver = null;
    chatPlaceholderParentObserver?.disconnect();
    chatPlaceholderParentObserver = null;
    chatPlaceholderNode?.remove();
    chatPlaceholderNode = null;
    chatPlaceholderHost?.classList.remove("tt-chat-paused-host");
    chatPlaceholderHost = null;
  }

  function createChatPlaceholder() {
    const card = document.createElement("section");
    card.id = "tt-chat-paused-placeholder";
    card.className = "tt-chat-paused-placeholder";
    card.setAttribute("role", "status");
    card.setAttribute("aria-live", "polite");

    const icon = document.createElement("img");
    icon.className = "tt-chat-paused-icon";
    icon.src = chrome.runtime.getURL("icons/icon48.png");
    icon.alt = "";
    icon.draggable = false;

    const title = document.createElement("b");
    title.className = "tt-chat-paused-title";
    title.textContent = "Чат приостановлен";

    const copy = document.createElement("p");
    copy.className = "tt-chat-paused-copy";
    copy.textContent = "Чат отключён в настройках расширения. Трансляция продолжает работать; вернуть сообщения можно одной кнопкой.";

    const hint = document.createElement("small");
    hint.className = "tt-chat-paused-hint";
    hint.textContent = "Чат можно вернуть в любой момент.";

    const enable = document.createElement("button");
    enable.className = "tt-chat-paused-enable";
    enable.type = "button";
    enable.textContent = "Включить чат";
    enable.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      enable.disabled = true;
      enable.textContent = "Включаем…";
      try {
        await chrome.storage.local.set({ hideChat: false, blockChat: false });
        hint.textContent = "Настройки обновлены. Если сообщения не появились, обнови вкладку Twitch.";
      } catch (error) {
        console.warn("Twitch Tuner: не удалось включить чат из панели.", error);
        enable.disabled = false;
        enable.textContent = "Повторить";
        hint.textContent = "Не удалось изменить настройку. Открой панель Twitch Tuner.";
      }
    });

    card.append(icon, title, copy, hint, enable);
    return card;
  }

  function watchForChatPanel() {
    if (chatPlaceholderDiscoveryObserver || !document.documentElement) return;
    const scope = document.getElementById("root") || document.body || document.documentElement;
    chatPlaceholderDiscoveryObserver = new MutationObserver(() => {
      if (findChatPanel()) syncDisabledChatPlaceholder();
    });
    chatPlaceholderDiscoveryObserver.observe(scope, { childList: true, subtree: true });
    chatPlaceholderDiscoveryTimer = window.setTimeout(stopChatPlaceholderDiscovery, 12000);
  }

  function syncDisabledChatPlaceholder() {
    if (!settings.enabled || !settings.hideChat) {
      if (chatPlaceholderHost || chatPlaceholderNode || chatPlaceholderDiscoveryObserver) clearChatPlaceholder();
      return;
    }

    const host = findChatPanel();
    if (!host) {
      if (chatPlaceholderHost && !chatPlaceholderHost.isConnected) clearChatPlaceholder();
      watchForChatPanel();
      return;
    }
    stopChatPlaceholderDiscovery();
    if (chatPlaceholderHost === host && chatPlaceholderNode?.isConnected) return;
    clearChatPlaceholder();
    chatPlaceholderHost = host;
    chatPlaceholderNode = createChatPlaceholder();
    host.classList.add("tt-chat-paused-host");
    host.append(chatPlaceholderNode);

    // Observe only direct children: if Twitch replaces the chat shell, restore the card.
    chatPlaceholderObserver = new MutationObserver(() => {
      if (!host.isConnected) {
        syncDisabledChatPlaceholder();
      } else if (chatPlaceholderNode && !chatPlaceholderNode.isConnected) {
        host.append(chatPlaceholderNode);
      }
    });
    chatPlaceholderObserver.observe(host, { childList: true });

    if (host.parentElement) {
      chatPlaceholderParentObserver = new MutationObserver(() => {
        if (!host.isConnected) syncDisabledChatPlaceholder();
      });
      chatPlaceholderParentObserver.observe(host.parentElement, { childList: true });
    }
  }

  function chatNeedsProcessing() {
    if (!settings.enabled || settings.hideChat || document.visibilityState !== "visible") return false;
    return Boolean(
      window.TwitchTunerEmotes?.hasEmotes() ||
      chatFilters.mutedUsers.size || chatFilters.highlightedUsers.size || chatFilters.mutedWords.length ||
      chatFilters.highlightedWords.length || settings.hideRepeatedMessages
    );
  }

  function findChatContainer() {
    for (const selector of CHAT_CONTAINER_SELECTORS) {
      const found = document.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  function getMessageUser(message) {
    const target = message.querySelector('[data-a-target="chat-message-username"], [data-test-selector="chat-message-username"]');
    return (target?.textContent || message.getAttribute("data-a-user") || "").trim().replace(/:$/, "").toLowerCase();
  }

  function getMessageText(message) {
    const target = message.querySelector('[data-a-target="chat-message-text"], [data-test-selector="chat-message-text"]');
    return (target?.textContent || message.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function rememberRecentChatMessage(key, now = Date.now()) {
    const last = recentChatMessages.get(key) || 0;
    // Map.set() does not refresh insertion order. Move a repeated key to the
    // end so size-based pruning removes genuinely least-recently-used entries.
    recentChatMessages.delete(key);
    recentChatMessages.set(key, now);
    if (recentChatMessages.size > 200) {
      for (const [entry, timestamp] of recentChatMessages) {
        if (now - timestamp > 20000 || recentChatMessages.size > 180) recentChatMessages.delete(entry);
        if (recentChatMessages.size <= 180) break;
      }
    }
    return last;
  }

  function recentChatMessageKey(channel, user, text) {
    return String(channel || "").toLowerCase() + "\u0000" + user + "\u0000" + text;
  }


  function processChatMessage(message) {
    if (!(message instanceof HTMLElement) || !message.matches(MESSAGE_SELECTOR)) return;
    const user = getMessageUser(message);
    const text = getMessageText(message);
    const signature = `${user}\u0000${text}\u0000${chatProcessingRevision}`;
    if (message.dataset.ttProcessed === signature) return;
    message.dataset.ttProcessed = signature;
    message.classList.remove("tt-chat-filtered", "tt-chat-highlighted");

    const { mutedUsers, highlightedUsers, mutedWords, highlightedWords } = chatFilters;
    if (user && mutedUsers.has(user)) {
      message.classList.add("tt-chat-filtered");
      return;
    }
    if (mutedWords.some((word) => text.includes(word))) {
      message.classList.add("tt-chat-filtered");
      return;
    }
    if (highlightedUsers.has(user) || highlightedWords.some((word) => text.includes(word))) {
      message.classList.add("tt-chat-highlighted");
    }
    if (settings.hideRepeatedMessages && user && text) {
      const key = recentChatMessageKey(getCurrentChannelLogin(), user, text);
      const now = Date.now();
      const last = rememberRecentChatMessage(key, now);
      if (now - last < 10000) message.classList.add("tt-chat-filtered");
    }
    window.TwitchTunerEmotes?.renderMessage(message);
  }

  function scheduleChatBatch() {
    if (chatFrame || document.visibilityState !== "visible" || !chatQueue.size) return;
    chatFrame = window.requestAnimationFrame(processChatBatch);
  }

  function processChatBatch() {
    chatFrame = 0;
    if (document.visibilityState !== "visible") return;
    let processed = 0;
    for (const message of chatQueue) {
      chatQueue.delete(message);
      if (message.isConnected) processChatMessage(message);
      processed += 1;
      if (processed >= CHAT_BATCH_SIZE) break;
    }
    if (chatQueue.size) scheduleChatBatch();
  }

  function enqueueChatMessage(message) {
    if (!(message instanceof HTMLElement) || !message.matches(MESSAGE_SELECTOR)) return;
    chatQueue.delete(message);
    chatQueue.add(message);
    while (chatQueue.size > CHAT_QUEUE_LIMIT) {
      chatQueue.delete(chatQueue.values().next().value);
    }
    scheduleChatBatch();
  }

  function queueChatSubtree(node) {
    if (!(node instanceof Element)) return;
    if (node.matches(MESSAGE_SELECTOR)) {
      enqueueChatMessage(node);
      return;
    }
    const messages = node.querySelectorAll(MESSAGE_SELECTOR);
    const start = Math.max(0, messages.length - 80);
    for (let index = start; index < messages.length; index += 1) enqueueChatMessage(messages[index]);
  }

  function clearChatQueue() {
    if (chatFrame) window.cancelAnimationFrame(chatFrame);
    chatFrame = 0;
    chatQueue.clear();
  }

  function detachChatTools() {
    clearChatQueue();
    chatObserver?.disconnect();
    chatObserver = null;
    chatHostObserver?.disconnect();
    chatHostObserver = null;
    chatDiscoveryObserver?.disconnect();
    chatDiscoveryObserver = null;
    if (chatDiscoveryTimer) window.clearTimeout(chatDiscoveryTimer);
    chatDiscoveryTimer = 0;
    observedChatRoot = null;
  }

  function attachChatTools() {
    if (document.visibilityState !== "visible" || !chatNeedsProcessing()) { detachChatTools(); return; }
    const target = findChatContainer();
    if (target) {
      if (target === observedChatRoot && chatObserver) return;
      detachChatTools();
      observedChatRoot = target;
      chatObserver = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === "characterData") {
            const message = record.target.parentElement?.closest(MESSAGE_SELECTOR);
            if (message) enqueueChatMessage(message);
            continue;
          }
          for (const node of record.addedNodes) queueChatSubtree(node);
        }
      });
      chatObserver.observe(target, { childList: true, subtree: true, characterData: true });

      // Watch only the chat host's direct children for Twitch replacing the message list.
      // This avoids a persistent observer on the entire site root.
      const host = target.parentElement;
      if (host) {
        chatHostObserver = new MutationObserver(() => {
          const current = findChatContainer();
          if (current && (current !== observedChatRoot || current.parentElement !== host)) {
            detachChatTools();
            attachChatTools();
          } else if (!observedChatRoot?.isConnected) {
            detachChatTools();
            attachChatTools();
          }
        });
        chatHostObserver.observe(host, { childList: true });
      }

      // Process only the newest visible messages; old chat history is not rescanned.
      const existing = target.querySelectorAll(MESSAGE_SELECTOR);
      for (let i = Math.max(0, existing.length - 40); i < existing.length; i += 1) enqueueChatMessage(existing[i]);
      return;
    }

    if (chatDiscoveryObserver || !document.documentElement) return;
    const discoveryRoot = document.getElementById("root") || document.body || document.documentElement;
    chatDiscoveryObserver = new MutationObserver(() => {
      const next = findChatContainer();
      if (next) attachChatTools();
    });
    chatDiscoveryObserver.observe(discoveryRoot, { childList: true, subtree: true });
    chatDiscoveryTimer = window.setTimeout(() => {
      chatDiscoveryObserver?.disconnect();
      chatDiscoveryObserver = null;
      chatDiscoveryTimer = 0;
    }, 12000);
  }

  document.addEventListener("tt-emotes-updated", () => {
    chatProcessingRevision += 1;
    if (!settings.enabled || settings.hideChat) return;
    attachChatTools();
    const target = findChatContainer();
    if (!target) return;
    const existing = target.querySelectorAll(MESSAGE_SELECTOR);
    for (let index = Math.max(0, existing.length - 120); index < existing.length; index += 1) {
      enqueueChatMessage(existing[index]);
    }
  });

  function onVisibilityChange() {
    if (document.visibilityState !== "visible") {
      stopWatchdog();
      detachChatTools();
    }
    if (document.visibilityState === "visible") {
      attachChatTools();
      if (shouldResumeVideo && pausedVideo?.isConnected && pausedVideo.paused) {
        const video = pausedVideo;
        pausedVideo = null;
        shouldResumeVideo = false;
        video.play().catch(() => {});
      } else {
        pausedVideo = null;
        shouldResumeVideo = false;
        const video = getPlayerVideo();
        if (video && !video.paused) scheduleWatchdog();
      }
      return;
    }
    if (!settings.enabled || !settings.pauseWhenHidden || shouldResumeVideo) return;
    const video = getMainPlayerVideo();
    if (!video || video.paused) return;
    shouldResumeVideo = true;
    pausedVideo = video;
    video.pause();
  }

  document.addEventListener("visibilitychange", onVisibilityChange, { passive: true });
  window.addEventListener("popstate", () => window.setTimeout(() => {
    attachChatTools();
    syncDisabledChatPlaceholder();
    syncViewerSources();
    window.TwitchTunerEmotes?.syncChannel();
  }, 700), { passive: true });
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('a[href^="/"]')) {
      if (chatNeedsProcessing()) window.setTimeout(attachChatTools, 900);
      if (settings.enabled && settings.hideChat) window.setTimeout(syncDisabledChatPlaceholder, 900);
      if (settings.enabled && settings.viewerComparisonEnabled) window.setTimeout(syncViewerSources, 900);
      window.setTimeout(() => window.TwitchTunerEmotes?.syncChannel(), 900);
    }
  }, { capture: true, passive: true });

  async function applyQuality(mode) {
    if (!QUALITY_MODES.has(mode)) return { ok: false, message: "Выбери доступное качество." };
    return requestPlayerBridge("set-quality", { mode });
  }

  function getAvailableQualities() {
    return requestPlayerBridge("get-qualities");
  }

  async function getChatStatus() {
    const container = findChatContainer();
    const rule = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "TT_GET_RULE_STATUS" }, (response) => resolve(response || { chatBlocked: false }));
    }).catch(() => ({ chatBlocked: false }));
    return {
      found: Boolean(container),
      blocked: Boolean(rule.chatBlocked),
      hidden: Boolean(settings.hideChat),
      processing: Boolean(chatObserver),
      message: rule.chatBlocked
        ? "Правило блокировки IRC включено. Уже открытое соединение отключится после обновления вкладки."
        : !container ? "Панель чата пока не найдена."
        : "Панель чата найдена. Состояние WebSocket Twitch не раскрывает странице напрямую."
    };
  }


  // External audience figures are placed beside Twitch's native counter.
  // The original Twitch DOM node is never edited, hidden, replaced or moved.
  const VIEWER_COUNTER_SELECTORS = [
    '[data-a-target="animated-channel-viewers-count"]',
    '[data-a-target="channel-viewers-count"]',
    '[data-test-selector="channel-viewers-count"]',
    '[data-a-target="live-channel-viewers-count"]'
  ];
  const VIEWER_ROUTE_DENYLIST = new Set([
    "directory", "downloads", "jobs", "p", "search", "settings",
    "subscriptions", "wallet", "inventory", "videos", "moderator"
  ]);
  const VIEWER_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
  const VIEWER_DISCOVERY_TIMEOUT_MS = 15000;
  let viewerSourcesNode = null;
  let viewerSourcesHost = null;
  let viewerSourcesObserver = null;
  let viewerSourcesObservedRoot = null;
  let viewerSourcesDiscoveryObserver = null;
  let viewerSourcesDiscoveryTimer = 0;
  let viewerSourcesSyncTimer = 0;
  let viewerSourcesRefreshTimer = 0;
  let viewerSourcesInFlight = false;
  let viewerSourcesChannel = "";

  function getCurrentChannelLogin() {
    const parts = location.pathname.split("/").filter(Boolean);
    const channel = String(parts[0] || "").toLowerCase();
    if (!/^[a-z0-9_]{2,25}$/.test(channel) || VIEWER_ROUTE_DENYLIST.has(channel)) return "";
    if (parts.length > 1 && parts[1] !== "") return "";
    return channel;
  }

  function findNativeViewerCounter() {
    for (const selector of VIEWER_COUNTER_SELECTORS) {
      const counter = document.querySelector(selector);
      if (counter && !counter.closest("#tt-viewer-sources")) return counter;
    }
    return null;
  }

  function makeViewerSource(source, label, period, url) {
    const link = document.createElement("a");
    link.className = "tt-viewer-source tt-viewer-source--" + source;
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.dataset.source = source;
    link.title = label;

    const sourceLabel = document.createElement("span");
    sourceLabel.className = "tt-viewer-source__label";
    sourceLabel.textContent = source === "tracker" ? "TT" : "SC";

    const value = document.createElement("strong");
    value.className = "tt-viewer-source__value";
    value.textContent = "—";

    const suffix = document.createElement("span");
    suffix.className = "tt-viewer-source__period";
    suffix.textContent = period;
    link.append(sourceLabel, value, suffix);
    return link;
  }

  function createViewerSourcesNode(channel) {
    const group = document.createElement("span");
    group.id = "tt-viewer-sources";
    group.className = "tt-viewer-sources";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Дополнительная статистика аудитории");
    group.append(
      makeViewerSource(
        "tracker",
        "TwitchTracker · среднее число зрителей за последние 30 дней, не live-счётчик",
        "30D",
        "https://twitchtracker.com/" + encodeURIComponent(channel)
      ),
      makeViewerSource(
        "streamscharts",
        "Streams Charts · последний доступный 5-минутный срез; значение может быть не текущим live-счётчиком",
        "5M",
        "https://streamscharts.com/channels/" + encodeURIComponent(channel)
      )
    );
    return group;
  }

  function formatViewerSourceValue(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0
      ? Math.round(number).toLocaleString("ru-RU")
      : "—";
  }

  function describeMetricTime(timestamp) {
    if (!Number.isFinite(Number(timestamp))) return "время обновления неизвестно";
    return new Date(Number(timestamp)).toLocaleString("ru-RU", {
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
    });
  }

  function paintViewerSource(source, result) {
    if (!viewerSourcesNode) return;
    const link = viewerSourcesNode.querySelector('[data-source="' + source + '"]');
    const valueNode = link?.querySelector(".tt-viewer-source__value");
    if (!link || !valueNode) return;

    const available = Boolean(result?.available);
    valueNode.textContent = available ? formatViewerSourceValue(result.value) : "—";
    link.classList.toggle("is-unavailable", !available);
    link.classList.toggle("is-stale", Boolean(result?.stale || result?.status === "stale"));
    link.classList.toggle("has-value", available);

    if (source === "tracker") {
      link.title = available
        ? "TwitchTracker · среднее число зрителей за 30 дней, не live · данные получены " + describeMetricTime(result.updatedAt)
        : "TwitchTracker · " + (result?.message || "данные недоступны");
    } else {
      link.title = available
        ? "Streams Charts · последний 5-минутный срез от " + describeMetricTime(result.sampleAt) +
          (result.stale ? " · значение устарело" : "") +
          " · запрос выполнен " + describeMetricTime(result.updatedAt)
        : "Streams Charts · " + (result?.message || "данные недоступны");
    }
  }

  function paintViewerSources(data) {
    if (!viewerSourcesNode || !data?.ok) return;
    paintViewerSource("tracker", data.tracker);
    paintViewerSource("streamscharts", data.streamsCharts);
  }

  function requestViewerSources() {
    if (!viewerSourcesNode || !viewerSourcesChannel || viewerSourcesInFlight ||
        document.visibilityState !== "visible") return;

    const requestedChannel = viewerSourcesChannel;
    viewerSourcesInFlight = true;
    chrome.runtime.sendMessage({
      type: "TT_FETCH_EXTERNAL_METRICS",
      channel: requestedChannel
    }, (response) => {
      const runtimeError = chrome.runtime.lastError;
      viewerSourcesInFlight = false;

      // SPA navigation can change channels while the previous request is still in flight.
      if (requestedChannel !== viewerSourcesChannel) {
        requestViewerSources();
        return;
      }

      if (runtimeError || !response?.ok || response.channel !== requestedChannel) {
        paintViewerSource("tracker", {
          available: false,
          message: "Не удалось связаться с модулем статистики."
        });
        paintViewerSource("streamscharts", {
          available: false,
          message: "Не удалось связаться с модулем статистики."
        });
        return;
      }

      paintViewerSources(response);
    });
  }

  function stopViewerSourcesRefresh() {
    if (viewerSourcesRefreshTimer) window.clearTimeout(viewerSourcesRefreshTimer);
    viewerSourcesRefreshTimer = 0;
  }

  function scheduleViewerSourcesRefresh() {
    stopViewerSourcesRefresh();
    if (!viewerSourcesNode || document.visibilityState !== "visible") return;
    viewerSourcesRefreshTimer = window.setTimeout(() => {
      requestViewerSources();
      scheduleViewerSourcesRefresh();
    }, VIEWER_REFRESH_INTERVAL_MS);
  }

  function stopViewerSourcesObservers() {
    if (viewerSourcesObserver) viewerSourcesObserver.disconnect();
    if (viewerSourcesDiscoveryObserver) viewerSourcesDiscoveryObserver.disconnect();
    if (viewerSourcesDiscoveryTimer) window.clearTimeout(viewerSourcesDiscoveryTimer);
    viewerSourcesObserver = null;
    viewerSourcesObservedRoot = null;
    viewerSourcesDiscoveryObserver = null;
    viewerSourcesDiscoveryTimer = 0;
  }

  function ensureViewerSourcesObserver(nativeCounter) {
    const host = nativeCounter?.parentElement;
    const rootNode = host?.parentElement?.parentElement || host?.parentElement || host;
    if (!rootNode || (viewerSourcesObserver && viewerSourcesObservedRoot === rootNode)) return;

    if (viewerSourcesObserver) viewerSourcesObserver.disconnect();
    viewerSourcesObservedRoot = rootNode;
    viewerSourcesObserver = new MutationObserver(() => {
      const currentCounter = findNativeViewerCounter();
      const currentHost = currentCounter?.parentElement;
      const needsSync = !currentCounter ||
        !viewerSourcesNode?.isConnected ||
        currentHost !== viewerSourcesHost ||
        getCurrentChannelLogin() !== viewerSourcesChannel;
      if (needsSync) queueViewerSourcesSync();
    });
    // Observe only the small channel-header subtree, not the entire Twitch application.
    viewerSourcesObserver.observe(rootNode, { childList: true, subtree: true });
  }

  function ensureViewerSourcesDiscovery() {
    if (viewerSourcesDiscoveryObserver || !document.documentElement) return;
    viewerSourcesDiscoveryObserver = new MutationObserver(() => {
      if (!findNativeViewerCounter()) return;
      viewerSourcesDiscoveryObserver?.disconnect();
      viewerSourcesDiscoveryObserver = null;
      if (viewerSourcesDiscoveryTimer) window.clearTimeout(viewerSourcesDiscoveryTimer);
      viewerSourcesDiscoveryTimer = 0;
      syncViewerSources();
    });
    // This broad observer exists only while the page header is first loading.
    viewerSourcesDiscoveryObserver.observe(document.documentElement, { childList: true, subtree: true });
    viewerSourcesDiscoveryTimer = window.setTimeout(() => {
      viewerSourcesDiscoveryObserver?.disconnect();
      viewerSourcesDiscoveryObserver = null;
      viewerSourcesDiscoveryTimer = 0;
    }, VIEWER_DISCOVERY_TIMEOUT_MS);
  }

  function queueViewerSourcesSync(delay = 450) {
    if (viewerSourcesSyncTimer) window.clearTimeout(viewerSourcesSyncTimer);
    viewerSourcesSyncTimer = window.setTimeout(() => {
      viewerSourcesSyncTimer = 0;
      syncViewerSources();
    }, delay);
  }

  function syncViewerSources() {
    const channel = getCurrentChannelLogin();
    const enabled = Boolean(settings.enabled && settings.viewerComparisonEnabled && channel);
    if (!enabled) {
      stopViewerSourcesRefresh();
      stopViewerSourcesObservers();
      viewerSourcesNode?.remove();
      viewerSourcesNode = null;
      viewerSourcesHost = null;
      viewerSourcesChannel = "";
      return;
    }

    const nativeCounter = findNativeViewerCounter();
    if (!nativeCounter?.parentElement) {
      viewerSourcesNode?.remove();
      viewerSourcesNode = null;
      viewerSourcesHost = null;
      stopViewerSourcesRefresh();
      if (viewerSourcesObserver) viewerSourcesObserver.disconnect();
      viewerSourcesObserver = null;
      viewerSourcesObservedRoot = null;
      ensureViewerSourcesDiscovery();
      return;
    }

    if (viewerSourcesDiscoveryObserver) {
      viewerSourcesDiscoveryObserver.disconnect();
      viewerSourcesDiscoveryObserver = null;
    }
    if (viewerSourcesDiscoveryTimer) window.clearTimeout(viewerSourcesDiscoveryTimer);
    viewerSourcesDiscoveryTimer = 0;

    ensureViewerSourcesObserver(nativeCounter);
    const host = nativeCounter.parentElement;
    const channelChanged = viewerSourcesChannel !== channel;
    const nodeNeedsCreate = !viewerSourcesNode ||
      !viewerSourcesNode.isConnected ||
      viewerSourcesHost !== host ||
      channelChanged;

    if (nodeNeedsCreate) {
      viewerSourcesNode?.remove();
      viewerSourcesNode = createViewerSourcesNode(channel);
      viewerSourcesHost = host;
      viewerSourcesChannel = channel;
      // This inserts our sibling after Twitch's counter wrapper. The Twitch node itself
      // is never edited, hidden, replaced, reparented or assigned new text.
      host.insertAdjacentElement("afterend", viewerSourcesNode);
      requestViewerSources();
    }

    if (document.visibilityState === "visible" && !viewerSourcesRefreshTimer) {
      if (!nodeNeedsCreate) requestViewerSources();
      scheduleViewerSourcesRefresh();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      queueViewerSourcesSync(0);
    } else {
      stopViewerSourcesRefresh();
    }
  }, { passive: true });

  async function applySettings(next) {
    const changed = {};
    for (const [key, value] of Object.entries(next)) {
      if (!Object.is(settings[key], value)) changed[key] = value;
    }
    if (!Object.keys(changed).length) return;
    settings = { ...settings, ...changed };
    if ("enabled" in changed || "blockTwitchAds" in changed) {
      sendAdBlockConfig(settings.enabled && settings.blockTwitchAds);
    }
    if ("enabled" in changed || "hideChat" in changed) {
      window.TwitchTunerEmotes?.setEnabled(settings.enabled && !settings.hideChat);
    }
    if (!root) root = document.documentElement;
    const filterSettingsChanged = ["mutedUsers", "highlightedUsers", "mutedWords", "highlightedWords", "hideRepeatedMessages"].some((key) => key in changed);
    if (filterSettingsChanged) refreshChatFilterCache();
    applyPageClasses();
    if ("hiddenChannels" in changed || "enabled" in changed) updateChannelFilterStyle();
    if ("disablePreviews" in changed || "enabled" in changed) {
      syncPreviewListeners();
      if (settings.enabled && settings.disablePreviews) stopExistingPreviews();
    }
    if (["freezeProtection", "autoQualityGuard", "enabled"].some((key) => key in changed)) syncMediaListeners();
    if (["mutedUsers", "highlightedUsers", "mutedWords", "highlightedWords", "hideRepeatedMessages", "hideChat", "enabled"].some((key) => key in changed)) {
      if (filterSettingsChanged) detachChatTools();
      attachChatTools();
    }
    if ("pauseWhenHidden" in changed || "enabled" in changed) onVisibilityChange();
    if (["viewerComparisonEnabled", "enabled"].some((key) => key in changed)) {
      syncViewerSources();
    }
    if ("freezeProtection" in changed || "autoQualityGuard" in changed || "enabled" in changed) {
      const needsSampling = settings.freezeProtection || settings.autoQualityGuard;
      if (!settings.enabled || !needsSampling) {
        stopWatchdog();
        if (!settings.freezeProtection) clearRecoveryNotice();
      } else {
        const video = getPlayerVideo();
        if (video && !video.paused && document.visibilityState === "visible") {
          if (video !== trackedVideo) resetRecovery(video);
          scheduleWatchdog();
        }
      }
    }
    if ("autoQualityGuard" in changed && !settings.autoQualityGuard) highDropStreak = 0;
    if ("autoReloadOnFreeze" in changed && recoveryToast?.isConnected) {
      clearRecoveryNotice();
      showRecoveryNotice("Мягкое восстановление не помогло. Можно перезагрузить Twitch.");
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TT_APPLY_SETTINGS" && message.settings && typeof message.settings === "object") {
      applySettings(message.settings).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (message?.type === "TT_GET_PLAYER_STATUS") { sendResponse(getPlayerDiagnostic()); return false; }
    if (message?.type === "TT_RECOVER_PLAYER") {
      attemptSoftRecovery(getPlayerVideo(), true).then(sendResponse).catch(() => sendResponse({ ok: false, message: "Не удалось восстановить плеер." }));
      return true;
    }
    if (message?.type === "TT_GET_QUALITIES") {
      getAvailableQualities().then(sendResponse).catch(() => sendResponse({ ok: false, message: "Не удалось получить список качества." }));
      return true;
    }
    if (message?.type === "TT_APPLY_QUALITY") {
      if (!settings.enabled) { sendResponse({ ok: false, message: "Сначала включи Twitch Tuner." }); return false; }
      applyQuality(String(message.mode || settings.quality)).then(sendResponse).catch(() => sendResponse({ ok: false, message: "Не удалось изменить качество." }));
      return true;
    }
    if (message?.type === "TT_RUN_NETWORK_TEST") {
      Promise.all([testTwitchLatency(), Promise.resolve(resourceMetrics(true)), getChatStatus()])
        .then(([twitch, media, chat]) => sendResponse({ ok: true, twitch, media, chat }))
        .catch(() => sendResponse({ ok: false, message: "Не удалось собрать сетевую диагностику." }));
      return true;
    }
    if (message?.type === "TT_GET_CHAT_STATUS") {
      getChatStatus().then(sendResponse);
      return true;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const externalMetricsChanged = ["streamsChartsClientId", "streamschartsToken", "streamsChartsRefreshMinutes"]
      .some((key) => Object.prototype.hasOwnProperty.call(changes, key));
    const next = {};
    for (const [key, change] of Object.entries(changes)) {
      // Keep API credentials in chrome.storage/background only, never in page content-script state.
      if (["streamsChartsClientId", "streamschartsToken", "streamsChartsRefreshMinutes"].includes(key)) continue;
      next[key] = change.newValue;
    }
    applySettings(next);
    if (externalMetricsChanged && settings.enabled && settings.viewerComparisonEnabled) requestViewerSources();
  });

  async function loadSettings() {
    try { settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) }; }
    catch (error) { console.warn("Twitch Tuner: не удалось загрузить настройки.", error); }
    refreshChatFilterCache();
    sendAdBlockConfig(settings.enabled && settings.blockTwitchAds);
    window.TwitchTunerEmotes?.initialize(settings.enabled && !settings.hideChat);
    applyPageClasses();
    syncPreviewListeners();
    syncMediaListeners();
    syncDisabledChatPlaceholder();
    updateChannelFilterStyle();
    stopExistingPreviews();
    syncViewerSources();
    attachChatTools();
    const video = getPlayerVideo();
    if (settings.enabled && (settings.freezeProtection || settings.autoQualityGuard) && video && !video.paused && document.visibilityState === "visible") {
      resetRecovery(video);
      scheduleWatchdog();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { root = document.documentElement; loadSettings(); }, { once: true });
  } else {
    loadSettings();
  }
})();
