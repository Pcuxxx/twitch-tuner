"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, "..", file), "utf8");
}

function extract(source, start, end) {
  const startIndex = source.indexOf(start);
  if (startIndex < 0) throw new Error("Source start not found: " + start);
  const endIndex = source.indexOf(end, startIndex);
  if (endIndex < 0) throw new Error("Source end not found: " + end);
  return source.slice(startIndex, endIndex);
}

function createWindowHarness() {
  const listeners = new Map();
  const window = {
    addEventListener(type, callback) {
      const current = listeners.get(type) || [];
      current.push(callback);
      listeners.set(type, current);
    },
    postMessage(data) {
      setTimeout(() => {
        const event = {
          source: window,
          origin: "https://www.twitch.tv",
          data
        };
        for (const callback of listeners.get("message") || []) callback(event);
      }, 0);
    },
    setTimeout,
    clearTimeout
  };
  return window;
}

function loadContentBridge(window, { enabled = true, blockTwitchAds = true } = {}) {
  const source = readSource("content.js");
  const snippet = extract(
    source,
    '  const ADBLOCK_CONFIG_CHANNEL = "twitch-tuner:adblock-config:v1";',
    "\n  let settings = { ...DEFAULTS };"
  );
  const chrome = {
    runtime: { lastError: undefined },
    storage: {
      local: {
        get(_keys, callback) {
          setTimeout(() => callback({ enabled, blockTwitchAds }), 0);
        }
      }
    }
  };
  vm.runInNewContext(snippet, {
    window,
    chrome,
    location: { origin: "https://www.twitch.tv" },
    Boolean
  }, { filename: "content-adblock-bridge.js" });
}

function loadPageBridge(window, startCalls) {
  const source = readSource("twitch-adblock.js");
  const snippet = extract(
    source,
    '  window.addEventListener("message", (event) => {',
    "\n})();"
  );
  vm.runInNewContext(snippet, {
    window,
    location: { origin: "https://www.twitch.tv" },
    CONFIG_CHANNEL: "twitch-tuner:adblock-config:v1",
    Number,
    startVaft() { startCalls.count += 1; }
  }, { filename: "page-adblock-bridge.js" });
}

test("adblock config is retried when the page-world listener starts later", async () => {
  const window = createWindowHarness();
  const startCalls = { count: 0 };
  loadContentBridge(window, { enabled: true, blockTwitchAds: true });

  // Simulate Chrome injecting the MAIN-world script after the isolated script.
  await new Promise((resolve) => setTimeout(resolve, 70));
  loadPageBridge(window, startCalls);
  await new Promise((resolve) => setTimeout(resolve, 260));

  assert.equal(startCalls.count, 1);
});

test("disabled adblock preference is acknowledged without starting VAFT", async () => {
  const window = createWindowHarness();
  const startCalls = { count: 0 };
  loadContentBridge(window, { enabled: true, blockTwitchAds: false });
  await new Promise((resolve) => setTimeout(resolve, 25));
  loadPageBridge(window, startCalls);
  await new Promise((resolve) => setTimeout(resolve, 230));

  assert.equal(startCalls.count, 0);
});


test("bundled VAFT is pinned to the reviewed upstream release", () => {
  const source = readSource("twitch-adblock.js");
  assert.ok(source.includes("upstream release: v68.23.3"));
  assert.ok(source.includes("upstream commit: 6931ee576ae0e7cf102cb74fc5068950ff08ad26"));
  assert.ok(source.includes("ourTwitchAdSolutionsVersion = 138"));
  assert.ok(source.includes("ourTwitchAdSolutionsVersionName = '68.23.3'"));
  assert.ok(!source.includes("@updateURL"));
  assert.ok(!source.includes("@downloadURL"));
  assert.ok(!source.includes("@grant"));
});
