"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createDirectoryHarness(cardCount = 10) {
  let textReads = 0;
  let capturedSamples = [];

  function makeContainer(text, parent = null) {
    return {
      parentElement: parent,
      get innerText() {
        textReads += 1;
        return text;
      },
      get textContent() {
        textReads += 1;
        return text;
      },
      matches(selector) { return selector === "article" && text.includes("viewers"); },
      querySelector() { return null; }
    };
  }

  const anchors = [];
  for (let index = 0; index < cardCount; index += 1) {
    const grid = makeContainer("");
    const card = makeContainer("123 viewers", grid);
    const wrapper2 = makeContainer("", card);
    const wrapper1 = makeContainer("", wrapper2);
    anchors.push({
      parentElement: wrapper1,
      getAttribute(name) {
        if (name === "href") return "/streamer_" + index;
        if (name === "title") return "Streamer " + index;
        return "";
      },
      get textContent() { return "Streamer " + index; }
    });
  }

  const root = {
    querySelectorAll(selector) {
      if (selector === '[data-a-target="preview-card-title-link"],[data-a-target="preview-card-image-link"],a[data-a-target*="preview-card"]') {
        return [];
      }
      if (selector === 'a[href^="/"]') return anchors;
      if (selector === 'a[href*="/directory/category/"]') return [];
      return [];
    }
  };

  const documentListeners = new Map();
  const windowListeners = new Map();
  const location = {
    pathname: "/directory/games",
    origin: "https://www.twitch.tv",
    hostname: "www.twitch.tv",
    href: "https://www.twitch.tv/directory/games"
  };
  const document = {
    readyState: "complete",
    body: root,
    documentElement: root,
    querySelector(selector) {
      return selector === "main" ? root : null;
    },
    addEventListener(type, callback) {
      const current = documentListeners.get(type) || [];
      current.push(callback);
      documentListeners.set(type, current);
    }
  };

  const timers = [];
  const setTimer = (callback, delay = 0) => {
    const timer = { callback, delay, cleared: false, executed: false };
    timers.push(timer);
    return timers.length;
  };
  const clearTimer = (id) => {
    const timer = timers[id - 1];
    if (timer) timer.cleared = true;
  };
  const window = {
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    addEventListener(type, callback) {
      const current = windowListeners.get(type) || [];
      current.push(callback);
      windowListeners.set(type, current);
    }
  };

  const mutationObservers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      mutationObservers.push(this);
    }
    observe(rootNode, options) {
      this.rootNode = rootNode;
      this.options = options;
    }
    disconnect() { this.disconnected = true; }
  }

  const chrome = {
    runtime: {
      sendMessage(message) {
        if (message?.type === "TT_SAVE_OBSERVATIONS") capturedSamples = message.samples;
        return Promise.resolve({ ok: true });
      },
      onMessage: { addListener() {} }
    }
  };

  const source = fs.readFileSync(path.join(__dirname, "..", "features.js"), "utf8");
  vm.runInNewContext(source, {
    chrome,
    document,
    window,
    location,
    URL,
    URLSearchParams,
    Date,
    Map,
    Set,
    Promise,
    MutationObserver: FakeMutationObserver,
    console: { warn() {}, error() {}, log() {} },
    clearTimeout: clearTimer
  }, { filename: "features.js" });

  const captureTimer = timers.find((timer) => timer.delay === 1800);
  assert.ok(captureTimer, "directory capture timer should be scheduled");
  captureTimer.executed = true;
  captureTimer.callback();

  return {
    cardCount,
    get textReads() { return textReads; },
    get samples() { return capturedSamples; },
    get observerOptions() {
      return mutationObservers[0]?.options || null;
    },
    get observerCount() { return mutationObservers.length; },
    observerDisconnected(index) { return Boolean(mutationObservers[index]?.disconnected); },
    triggerDocumentClick(href) {
      const anchor = { getAttribute(name) { return name === "href" ? href : ""; } };
      for (const callback of documentListeners.get("click") || []) {
        callback({ target: { closest() { return anchor; } } });
      }
    },
    setPath(pathname) {
      location.pathname = pathname;
      location.href = "https://www.twitch.tv" + pathname;
    },
    runNextTimer(delay) {
      const timer = timers.find((item) => item.delay === delay && !item.cleared && !item.executed);
      assert.ok(timer, "expected pending timer with delay " + delay);
      timer.executed = true;
      timer.callback();
    },
    triggerMutation(target, type = "childList") {
      mutationObservers[0]?.callback([{ type, target, addedNodes: [] }]);
    },
    triggerMutations(records) {
      mutationObservers[0]?.callback(records);
    },
    pendingCaptureTimers() {
      return timers.filter((timer) => timer.delay === 1800 && !timer.cleared && !timer.executed).length;
    }
  };
}

test("directory fallback keeps DOM text reads linear across catalogue sizes", () => {
  for (const cardCount of [10, 30, 60]) {
    const harness = createDirectoryHarness(cardCount);
    assert.equal(harness.samples.length, cardCount);
    assert.ok(harness.samples.every((item) => item.type === "channel"));
    // The card tree is deliberately three ancestors deep. Discovery and text
    // are cached only for this pass, so every card costs exactly six reads.
    assert.equal(
      harness.textReads,
      cardCount * 6,
      `expected ${cardCount * 6} reads for ${cardCount} cards, got ${harness.textReads}`
    );
  }
});


test("directory fallback stops scanning after 180 eligible candidates", () => {
  const harness = createDirectoryHarness(500);
  assert.equal(harness.samples.length, 60);
  // Only the first 180 candidates are needed. Later links are never traversed.
  assert.equal(harness.textReads, 180 * 6);
});


test("chat and player mutations do not reschedule the page capture debounce", () => {
  const harness = createDirectoryHarness(1);
  const chatTarget = {
    nodeType: 1,
    closest(selector) {
      return selector.includes('[data-a-target="chat-scroller"]') ? this : null;
    }
  };
  const playerTarget = {
    nodeType: 1,
    closest(selector) {
      return selector.includes(".video-player") ? this : null;
    }
  };

  assert.equal(harness.observerOptions?.childList, true);
  assert.equal(harness.observerOptions?.subtree, true);
  assert.equal(harness.observerOptions?.characterData, true);

  harness.triggerMutation(chatTarget);
  harness.triggerMutation(playerTarget);
  const chatTextNode = {
    nodeType: 3,
    parentElement: {
      closest(selector) {
        return selector.includes('[role="log"]') ? this : null;
      }
    }
  };
  harness.triggerMutation(chatTextNode, "characterData");
  assert.equal(harness.pendingCaptureTimers(), 0);

  const channelTarget = {
    nodeType: 1,
    closest() { return null; }
  };
  harness.triggerMutation(channelTarget);
  assert.equal(harness.pendingCaptureTimers(), 1);

  const mixedBatch = [
    { type: "childList", target: chatTarget, addedNodes: [] },
    { type: "characterData", target: { nodeType: 3, parentElement: channelTarget }, addedNodes: [] }
  ];
  harness.triggerMutations(mixedBatch);
  assert.equal(harness.pendingCaptureTimers(), 1, "an unrelated mutation in the same batch must still schedule capture");
});


test("brief page observer rebinds after quick Twitch SPA navigation", () => {
  const harness = createDirectoryHarness(1);
  assert.equal(harness.observerCount, 1);
  assert.equal(harness.observerDisconnected(0), false);

  harness.triggerDocumentClick("/streamer_one");
  harness.setPath("/streamer_one");
  harness.runNextTimer(700);

  assert.equal(harness.observerCount, 2, "new route must receive a fresh observer");
  assert.equal(harness.observerDisconnected(0), true, "previous route observer must be disconnected");
  assert.equal(harness.observerDisconnected(1), false, "new route observer must stay active");
});
