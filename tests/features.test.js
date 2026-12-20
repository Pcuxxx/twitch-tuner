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

  const document = {
    readyState: "complete",
    body: root,
    documentElement: root,
    querySelector(selector) {
      return selector === "main" ? root : null;
    },
    addEventListener() {}
  };

  const timers = [];
  const window = {
    setTimeout(callback, delay = 0) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timers.length;
    },
    clearTimeout(id) {
      const timer = timers[id - 1];
      if (timer) timer.cleared = true;
    },
    addEventListener() {}
  };

  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; }
    observe() {}
    disconnect() {}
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
    location: {
      pathname: "/directory/games",
      origin: "https://www.twitch.tv",
      hostname: "www.twitch.tv",
      href: "https://www.twitch.tv/directory/games"
    },
    URL,
    URLSearchParams,
    Date,
    Map,
    Set,
    Promise,
    MutationObserver: FakeMutationObserver,
    console: { warn() {}, error() {}, log() {} },
    clearTimeout
  }, { filename: "features.js" });

  const captureTimer = timers.find((timer) => timer.delay === 1800);
  assert.ok(captureTimer, "directory capture timer should be scheduled");
  captureTimer.callback();

  return {
    cardCount,
    get textReads() { return textReads; },
    get samples() { return capturedSamples; }
  };
}

test("directory fallback reuses each card container during capture", () => {
  const harness = createDirectoryHarness(10);
  assert.equal(harness.samples.length, 10);
  assert.ok(harness.samples.every((item) => item.type === "channel"));
  // The card tree is deliberately three ancestors deep. A cache should make
  // each ancestor's visible text be read only during the first lookup.
  assert.equal(
    harness.textReads,
    harness.cardCount * 6,
    "expected six text/layout reads per card after caching, got " + harness.textReads
  );
});
