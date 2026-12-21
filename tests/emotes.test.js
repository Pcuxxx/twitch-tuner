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
  const storageChangeListeners = [];
  const location = { pathname: "/" };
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
        if (message?.type === "TT_SAVE_EMOTE_CACHE") {
          setTimeout(() => {
            const key = "tt_emote_engine_cache_v1";
            const oldValue = storage[key] === undefined ? undefined : structuredClone(storage[key]);
            storage[key] = structuredClone(message.cache);
            const changes = { [key]: { oldValue, newValue: structuredClone(storage[key]) } };
            for (const listener of storageChangeListeners) listener(changes, "local");
            callback({ ok: true });
          }, 2);
          return;
        }
        if (message?.type !== "TT_FETCH_EMOTE_JSON") {
          callback({ ok: false, message: "unexpected message" });
          return;
        }
        setTimeout(() => {
          try {
            callback(responseFor(message.url));
          } catch (error) {
            callback({ ok: false, message: error.message });
          }
        }, 2);
      }
    },
    storage: {
      onChanged: {
        addListener(listener) { storageChangeListeners.push(listener); }
      },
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
    location,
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
    setPath(pathname) { location.pathname = pathname; },
    notifyStorageChanged(cache) {
      const key = "tt_emote_engine_cache_v1";
      const oldValue = storage[key] === undefined ? undefined : structuredClone(storage[key]);
      storage[key] = structuredClone(cache);
      const changes = { [key]: { oldValue, newValue: structuredClone(storage[key]) } };
      for (const listener of storageChangeListeners) listener(changes, "local");
    },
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


function extractFunction(source, start, end) {
  const startIndex = source.indexOf(start);
  if (startIndex < 0) throw new Error("Function not found: " + start);
  const endIndex = source.indexOf(end, startIndex);
  if (endIndex < 0) throw new Error("Function boundary not found: " + end);
  return source.slice(startIndex, endIndex);
}

test("disabling custom emotes restores their original text in chat", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "emotes.js"), "utf8");
  const restoreSource = extractFunction(
    source,
    "  function restoreRenderedEmotes() {",
    "\n  function emoteNode"
  );
  const disableSource = extractFunction(
    source,
    "  function setEnabled(enabled){",
    "\n  window.TwitchTunerEmotes"
  );

  const replacements = [];
  const clearedTimers = [];
  const wrappers = [
    {
      dataset: { ttEmoteName: "KEKW" },
      querySelector() { return null; },
      getAttribute() { return "KEKW"; },
      replaceWith(node) { replacements.push(node); }
    },
    {
      dataset: {},
      querySelector(selector) {
        assert.equal(selector, ".tt-emote-accessible");
        return { textContent: "PogChamp" };
      },
      getAttribute() { return "PogChamp"; },
      replaceWith(node) { replacements.push(node); }
    }
  ];
  const state = { enabled: true, retryTimer: 17 };
  let rebuildCalls = 0;
  const context = vm.createContext({
    state,
    document: {
      querySelectorAll(selector) {
        assert.equal(selector, ".tt-custom-emote");
        return wrappers;
      },
      createTextNode(value) {
        return { nodeType: 3, nodeValue: value, textContent: value };
      }
    },
    window: { clearTimeout(id) { clearedTimers.push(id); } },
    rebuildIndex() { rebuildCalls += 1; },
    initialize() { throw new Error("initialize must not run while disabling"); },
    Boolean,
    String
  });

  vm.runInContext(
    restoreSource + "\n" + disableSource + "\nthis.disable = setEnabled;",
    context,
    { filename: "emote-disable.js" }
  );
  context.disable(false);

  assert.equal(state.enabled, false);
  assert.equal(state.retryTimer, 0);
  assert.deepEqual(clearedTimers, [17]);
  assert.deepEqual(replacements.map((node) => node.nodeValue), ["KEKW", "PogChamp"]);
  assert.equal(rebuildCalls, 1);
});


test("late channel emote response is cached without replacing the active channel", async () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "emotes.js"), "utf8");
  const start = source.indexOf("  async function loadChannel(channel) {");
  const end = source.indexOf("\n  async function syncChannel()", start);
  assert.notEqual(start, -1, "loadChannel implementation must exist");
  assert.notEqual(end, -1, "loadChannel implementation boundary must exist");

  const resolvers = new Map();
  const state = {
    channel: "alice",
    channelEmotes: [],
    channelRequests: new Map(),
    cache: { channels: {}, global: null, twitchIds: {} }
  };
  const context = vm.createContext({
    state,
    MAX_CHANNEL: 420,
    CACHE_TTL: 6 * 60 * 60 * 1000,
    PARTIAL_CACHE_RETRY_MS: 5 * 60 * 1000,
    Date,
    Promise,
    Map,
    console: { warn() {} },
    cacheIsFresh() { return false; },
    ffzChannel(channel) {
      return new Promise((resolve) => resolvers.set(channel, resolve));
    },
    twitchId() { return Promise.reject(new Error("not needed for this isolated test")); },
    unique(items) {
      const byKey = new Map();
      for (const item of items) if (item?.key && !byKey.has(item.key)) byKey.set(item.key, item);
      return [...byKey.values()];
    },
    saveCache: async () => {},
    schedulePartialCacheRetry() {},
    rebuildIndex() {}
  });

  vm.runInContext(
    source.slice(start, end) + "\nthis.loadChannel = loadChannel;",
    context,
    { filename: "emote-channel-race.js" }
  );

  const aliceRequest = context.loadChannel("alice");
  state.channel = "bob";
  const bobRequest = context.loadChannel("bob");

  // The newer page's request completes first and becomes the visible set.
  resolvers.get("bob")([{
    key: "ffz:bob", id: "bob", name: "BobEmote", provider: "ffz",
    url: "https://cdn.frankerfacez.com/emoticon/bob/2", scope: "channel"
  }]);
  await bobRequest;
  assert.deepEqual(Array.from(state.channelEmotes, (item) => item.name), ["BobEmote"]);

  // The old request completes afterwards. It should populate only Alice's cache.
  resolvers.get("alice")([{
    key: "ffz:alice", id: "alice", name: "AliceEmote", provider: "ffz",
    url: "https://cdn.frankerfacez.com/emoticon/alice/2", scope: "channel"
  }]);
  await aliceRequest;

  assert.deepEqual(Array.from(state.channelEmotes, (item) => item.name), ["BobEmote"]);
  assert.equal(state.cache.channels.alice.emotes[0].name, "AliceEmote");
  assert.equal(state.cache.channels.bob.emotes[0].name, "BobEmote");
});


test("emote tabs consume fresh channel cache updates from other tabs without refetching", async () => {
  const harness = createEmoteHarness();
  await harness.api.initialize(true);
  await harness.waitFor(
    () => Boolean(harness.storage.tt_emote_engine_cache_v1?.global),
    "global emote cache was not written"
  );

  const before = Object.fromEntries(harness.calls);
  const externalCache = structuredClone(harness.storage.tt_emote_engine_cache_v1);
  const fetchedAt = externalCache.global.fetchedAt + 1;
  externalCache.channels.alice = {
    fetchedAt,
    complete: true,
    retryAt: fetchedAt + 6 * 60 * 60 * 1000,
    emotes: [{
      key: "ffz:alice",
      id: "33",
      name: "AliceFromOtherTab",
      provider: "ffz",
      url: "https://cdn.frankerfacez.com/emoticon/33/2",
      animated: false,
      scope: "channel"
    }]
  };
  externalCache.twitchIds.alice = { id: "123456", fetchedAt };

  harness.notifyStorageChanged(externalCache);
  harness.setPath("/alice");
  await harness.api.syncChannel();

  assert.deepEqual(Object.fromEntries(harness.calls), before,
    "a fresh cache entry shared by another tab should avoid all provider requests");
});
