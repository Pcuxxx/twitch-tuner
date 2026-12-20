(() => {
  "use strict";

  const CHANNEL = "twitch-tuner:player-bridge:v1";
  let cachedPlayer = null;
  let cachedPlayerHost = null;

  function isPlayerCore(value) {
    return Boolean(
      value &&
      typeof value.getQualities === "function" &&
      typeof value.getQuality === "function" &&
      typeof value.setQuality === "function"
    );
  }

  function findPlayerCore() {
    if (cachedPlayer && cachedPlayerHost?.isConnected) {
      try {
        const currentQualities = cachedPlayer.getQualities();
        const currentVideo = typeof cachedPlayer.getHTMLVideoElement === "function"
          ? cachedPlayer.getHTMLVideoElement()
          : null;
        if (Array.isArray(currentQualities) && currentQualities.length &&
            (!currentVideo || currentVideo.isConnected)) {
          return cachedPlayer;
        }
      } catch (_) {
        // Twitch can replace the player while keeping its outer React host mounted.
      }
      cachedPlayer = null;
      cachedPlayerHost = null;
    }

    const roots = [
      document.querySelector(".video-player"),
      document.querySelector('[data-a-target="video-player"]'),
      document.querySelector(".video-player__container")
    ].filter(Boolean);

    for (const root of roots) {
      let host = root;
      for (let ancestor = 0; host && ancestor < 5; ancestor += 1, host = host.parentElement) {
        let fiberKey = "";
        try {
          fiberKey = Object.keys(host).find((key) => key.startsWith("__reactFiber$")) || "";
        } catch (_) {
          continue;
        }
        if (!fiberKey) continue;

        let fiber = host[fiberKey];
        for (let depth = 0; fiber && depth < 48; depth += 1, fiber = fiber.return) {
          const props = fiber.memoizedProps;
          const state = fiber.memoizedState;
          const stateNode = fiber.stateNode;
          const candidates = [
            props?.mediaPlayerInstance,
            state?.mediaPlayerInstance,
            stateNode?.mediaPlayerInstance
          ];
          const player = candidates.find(isPlayerCore);
          if (player) {
            cachedPlayer = player;
            cachedPlayerHost = root;
            return player;
          }
        }
      }
    }
    return null;
  }

  function qualityHeight(quality) {
    const direct = Number(quality?.height || quality?.verticalResolution);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const match = String(quality?.name || quality?.group || "").match(/(?:^|\D)(2160|1440|1080|900|720|540|480|360|240|160)p?/i);
    return match ? Number(match[1]) : 0;
  }

  function qualityFrameRate(quality) {
    const direct = Number(quality?.framerate ?? quality?.frameRate ?? quality?.fps);
    if (Number.isFinite(direct) && direct > 0) return direct;
    return /(?:^|\D)60(?:\D|$)/i.test(String(quality?.name || "")) ? 60 : 30;
  }

  function isSourceQuality(quality) {
    return String(quality?.group || "").toLowerCase() === "chunked" ||
      /source|источник|оригинал/i.test(String(quality?.name || ""));
  }

  function publicQuality(quality) {
    if (!quality || typeof quality !== "object") return null;
    const name = String(quality.name || quality.group || "Неизвестное качество").slice(0, 64);
    const group = String(quality.group || "").slice(0, 64);
    const height = qualityHeight(quality);
    const framerate = qualityFrameRate(quality);
    const bitrate = Number(quality.bitrate);
    return {
      name,
      group,
      height,
      framerate,
      bitrate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : 0,
      isSource: isSourceQuality(quality)
    };
  }

  function getQualityList(player) {
    try {
      const raw = player.getQualities();
      if (!Array.isArray(raw)) return [];
      return raw.map((entry) => ({ raw: entry, view: publicQuality(entry) }))
        .filter((entry) => entry.view && entry.view.name);
    } catch (_) {
      return [];
    }
  }

  function compareQuality(a, b) {
    const heightDelta = qualityHeight(b) - qualityHeight(a);
    if (heightDelta) return heightDelta;
    const frameDelta = qualityFrameRate(b) - qualityFrameRate(a);
    if (frameDelta) return frameDelta;
    return (Number(b?.bitrate) || 0) - (Number(a?.bitrate) || 0);
  }

  function pickQuality(entries, mode) {
    const available = entries.filter((entry) => entry.view && !/^(auto|авто)$/i.test(entry.view.name));
    if (!available.length) return null;

    if (mode === "source") {
      return available.find((entry) => entry.view.isSource) ||
        [...available].sort((a, b) => compareQuality(a.raw, b.raw))[0];
    }

    const match = mode.match(/^(\d{3,4})p(60)?$/);
    if (!match) return null;
    const height = Number(match[1]);
    const prefer60 = Boolean(match[2]);
    const sorted = [...available].sort((a, b) => compareQuality(a.raw, b.raw));
    const exact = sorted.filter((entry) => qualityHeight(entry.raw) === height);
    if (exact.length) {
      if (prefer60) exact.sort((a, b) => qualityFrameRate(b.raw) - qualityFrameRate(a.raw) || compareQuality(a.raw, b.raw));
      return exact[0];
    }
    const lower = sorted.filter((entry) => qualityHeight(entry.raw) > 0 && qualityHeight(entry.raw) < height);
    if (lower.length) return lower[0];
    return [...sorted].sort((a, b) => compareQuality(b.raw, a.raw))[0];
  }

  function getQualitySnapshot() {
    const player = findPlayerCore();
    if (!player) {
      return { ok: false, message: "Контроллер плеера Twitch пока недоступен. Дождись запуска видео и повтори." };
    }
    const qualities = getQualityList(player).map((entry) => entry.view);
    let current = null;
    try {
      current = publicQuality(player.getQuality());
    } catch (_) {
      // The player can exist before its first quality is selected.
    }
    let auto = false;
    try {
      auto = typeof player.isAutoQualityMode === "function"
        ? Boolean(player.isAutoQualityMode())
        : false;
    } catch (_) {
      auto = false;
    }
    return {
      ok: true,
      qualities,
      current,
      auto,
      canSetAuto: typeof player.setAutoQualityMode === "function"
    };
  }

  async function setQuality(mode) {
    if (typeof mode !== "string" || !/^(auto|source|\d{3,4}p(?:60)?)$/.test(mode)) {
      return { ok: false, message: "Выбрано неизвестное качество." };
    }

    const player = findPlayerCore();
    if (!player) {
      return { ok: false, message: "Контроллер плеера Twitch не найден. Меню плеера не открывалось." };
    }

    if (mode === "auto") {
      const autoEntry = getQualityList(player).find((entry) => /^(auto|авто)$/i.test(entry.view.name));
      if (typeof player.setAutoQualityMode === "function") {
        await Promise.resolve(player.setAutoQualityMode(true));
      } else if (autoEntry) {
        await Promise.resolve(player.setQuality(autoEntry.raw, true));
      } else {
        return { ok: false, message: "Этот плеер не предоставляет прямое переключение в Auto." };
      }
      await new Promise((resolve) => window.setTimeout(resolve, 300));
      let confirmed = false;
      try {
        confirmed = typeof player.isAutoQualityMode === "function"
          ? Boolean(player.isAutoQualityMode())
          : true;
      } catch (_) {
        confirmed = false;
      }
      return {
        ok: true,
        verified: confirmed,
        message: confirmed ? "Включено автоматическое качество." : "Команда Auto отправлена; Twitch ещё не подтвердил переключение."
      };
    }

    const entries = getQualityList(player);
    const selected = pickQuality(entries, mode);
    if (!selected) {
      return { ok: false, message: "Twitch пока не предоставил список доступных вариантов качества." };
    }

    try {
      if (typeof player.setAutoQualityMode === "function") {
        await Promise.resolve(player.setAutoQualityMode(false));
      }
      await Promise.resolve(player.setQuality(selected.raw));
      await new Promise((resolve) => window.setTimeout(resolve, 350));
      let current = null;
      try {
        current = player.getQuality();
      } catch (_) {
        // Keep the command result even if the player is between quality states.
      }
      const verified = Boolean(
        current &&
        (current.group === selected.raw.group ||
          current.name === selected.raw.name ||
          (qualityHeight(current) === qualityHeight(selected.raw) &&
            qualityFrameRate(current) === qualityFrameRate(selected.raw)))
      );
      const selectedName = selected.view.name;
      return {
        ok: true,
        verified,
        selected: selected.view,
        message: verified
          ? "Выбрано качество: " + selectedName + "."
          : "Команда отправлена: " + selectedName + ". Twitch ещё применяет изменение."
      };
    } catch (error) {
      return {
        ok: false,
        message: "Twitch отклонил смену качества" + (error?.message ? ": " + String(error.message).slice(0, 90) : ".")
      };
    }
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    const request = event.data;
    if (!request || request.channel !== CHANNEL || request.kind !== "request") return;
    if (typeof request.requestId !== "string" || request.requestId.length > 80) return;

    let result;
    try {
      if (request.action === "get-qualities") result = getQualitySnapshot();
      else if (request.action === "set-quality") result = await setQuality(request.mode);
      else result = { ok: false, message: "Неизвестная команда управления плеером." };
    } catch (error) {
      result = { ok: false, message: error?.message ? String(error.message).slice(0, 120) : "Ошибка управления плеером." };
    }

    window.postMessage({
      channel: CHANNEL,
      kind: "response",
      requestId: request.requestId,
      result
    }, window.location.origin);
  });
})();