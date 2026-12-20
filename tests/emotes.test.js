"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createEmoteHarness() {
  let now = 1_800_000_000_000;
  const calls = new Map();
  const storage = {};
  const timers = new Map();
  let nextTimerId = 1;
  let bttvFailuresRemaining = 1;

  class FakeDate extends Date {
    static now() { return now; }
  }

  function responseFor(url) {
    const source = new URL(url).hostname;
    calls.set(source, (calls.get(source) || 0) + 1);

    if (source === "api.7tv.app") {
      return {
        ok: true,
        data: [{
          id: "seven-id",
          name: "SevenGlobal",
          host: { url: "//cdn.7tv.app/emote/seven-id", files: [{ name: "2x.webp", format: "WEBP" }] }
        }]
      };
    }

    if (source === "api.betterttv.net") {
      if (bttvFailuresRemaining > 0) {
        bttvFailuresRemaining -= 1;
        return { ok: false, message: "simulated temporary failure" };
      }
      return { ok: true, data: [{ id: "bttv-id", code: "BetterGlobal" }] };
    }

    if (source === "api.frankerfacez.com") {
      return {
        ok: true,
        data: {
          default_sets: ["1"],
          sets: {
            "1": {
              emoticons: [{
                id: 33,
                name: "FrankerGlobal",
                urls: { "2": "//cdn.frankerfacez.com/emoticon/33/2" }
              }]
            }
          }
        }
      };
    }

    throw new Error("Unexpected API host: " + source);
  }

  const chrome = {
    runtime: {
      lastError: undefined,
      sendMessage(message, callback) {
        if (message?.type !== "TT_FETCH_EMOTE_JSON") {
          callback({ ok: false, message: "unexpected message" });
          return;
        }
        setTimeout(() => callback(responseFor(message.url)), 2);
      }
    },
    storage: {
      local: {
        async get(key) {
          return storage[key] === undefined ? {} : { [key]: structuredClone(storage[key]) };
        },
        async set(values) {
          Object.assign(storage, structuredClone(values));
        }
      }
    }
  };

  const document = { dispatchEvent() {} };
  const window = {
    setTimeout(callback, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { callback, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  };
  const source = fs.readFileSync(path.join(__dirname, "..", "emotes.js"), "utf8");
  vm.runInNewContext(source, {
    chrome,
    document,
    window,
    location: { pathname: "/" },
    Date: FakeDate,
    Event,
    setTimeout,
    clearTimeout,
    console: { info() {}, warn() {}, error() {} },
    URL,
    Map,
    Set,
    Promise
  }, { filename: "emotes.js" });

  async function waitFor(predicate, message) {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > 1500) throw new Error(message || "timed out waiting for emote cache");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  return {
    api: window.TwitchTunerEmotes,
    storage,
    calls,
    async advance(ms) {
      now += ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        for (const [id, timer] of due) {
          if (!timers.has(id)) continue;
          timers.delete(id);
          await timer.callback();
        }
      }
    },
    waitFor
  };
}

test("partial global emote cache retries failed providers after five minutes", async () => {
  const harness = createEmoteHarness();

  await harness.api.initialize(true);
  await harness.waitFor(
    () => Boolean(harness.storage.tt_emote_engine_cache_v1?.global),
    "partial global cache was not written"
  );

  const firstCache = harness.storage.tt_emote_engine_cache_v1.global;
  assert.equal(firstCache.complete, false);
  assert.equal(firstCache.retryAt - firstCache.fetchedAt, 5 * 60 * 1000);
  assert.equal(harness.api.hasEmotes(), true);

  const firstCounts = Object.fromEntries(harness.calls);
  harness.api.initialize(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(Object.fromEntries(harness.calls), firstCounts);

  await harness.advance(5 * 60 * 1000 + 101);
  await harness.waitFor(
    () => harness.storage.tt_emote_engine_cache_v1?.global?.complete === true,
    "complete global cache was not written after retry"
  );

  const completeCache = harness.storage.tt_emote_engine_cache_v1.global;
  assert.equal(completeCache.retryAt - completeCache.fetchedAt, 6 * 60 * 60 * 1000);
  assert.equal(harness.calls.get("api.7tv.app"), 2);
  assert.equal(harness.calls.get("api.betterttv.net"), 2);
  assert.equal(harness.calls.get("api.frankerfacez.com"), 2);
});
