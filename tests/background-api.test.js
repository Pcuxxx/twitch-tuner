"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createHarness(fetchImpl, storageValues = {}) {
  const listeners = [];
  const storageChangeListeners = [];
  const writes = [];
  const local = { ...storageValues };
  const lastError = undefined;
  const chrome = {
    runtime: {
      lastError,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(listener) { listeners.push(listener); } }
    },
    storage: {
      local: {
        async get(keys) {
          if (keys === null) return { ...local };
          if (typeof keys === "string") return { [keys]: local[keys] };
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.map((key) => [key, local[key]]).filter(([, value]) => value !== undefined));
          }
          if (keys && typeof keys === "object") {
            return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [
              key, local[key] === undefined ? fallback : local[key]
            ]));
          }
          return {};
        },
        async set(values) {
          Object.assign(local, values);
          writes.push(values);
        },
        async remove(keys) {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete local[key];
        }
      },
      onChanged: { addListener(listener) { storageChangeListeners.push(listener); } }
    },
    notifications: {
      create: async () => {},
      onClicked: { addListener() {} }
    },
    declarativeNetRequest: {
      getDynamicRules: async () => [],
      updateDynamicRules: async () => {}
    }
  };

  const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  vm.runInNewContext(source, {
    chrome,
    fetch: fetchImpl,
    URL,
    AbortController,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    console: { warn() {}, error() {}, log() {} }
  }, { filename: "background.js" });

  function send(message) {
    return new Promise((resolve, reject) => {
      let pending = false;
      let settled = false;
      let timeout = 0;
      const respond = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(value);
      };

      for (const listener of listeners) {
        try {
          if (listener(message, {}, respond) === true) pending = true;
        } catch (error) {
          reject(error);
          return;
        }
      }

      if (!pending && !settled) {
        resolve(undefined);
        return;
      }

      timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("background message timed out"));
        }
      }, 1500);
    });
  }

  return {
    send,
    local,
    writes,
    async notifyStorageChanged(changes, area = "local") {
      for (const listener of storageChangeListeners) listener(changes, area);
    }
  };
}

test("duplicate emote API requests from separate tabs share one network request", async () => {
  let fetchCount = 0;
  let lastInit = null;
  const harness = createHarness(async (_url, init) => {
    fetchCount += 1;
    lastInit = init;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify([{ id: "1", name: "Kappa" }]), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  const message = {
    type: "TT_FETCH_EMOTE_JSON",
    url: "https://api.7tv.app/v3/emote-sets/global",
    method: "GET"
  };
  const [first, second] = await Promise.all([
    harness.send(message),
    harness.send(message)
  ]);

  assert.equal(fetchCount, 1);
  assert.equal(first?.ok, true);
  assert.equal(second?.ok, true);
  assert.equal(lastInit.redirect, "error");
  assert.deepEqual(first.data, second.data);
});

test("oversized emote API bodies are rejected while streaming", async () => {
  let fetchCount = 0;
  const harness = createHarness(async () => {
    fetchCount += 1;
    return new Response("x".repeat(2_500_001), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  const result = await harness.send({
    type: "TT_FETCH_EMOTE_JSON",
    url: "https://api.7tv.app/v3/emote-sets/global",
    method: "GET"
  });

  assert.equal(fetchCount, 1);
  assert.equal(result?.ok, false);
  assert.match(result?.message || "", /слишком большой|не удалось/i);
});

test("emote API proxy rejects unknown hosts before fetch", async () => {
  let fetchCount = 0;
  const harness = createHarness(async () => {
    fetchCount += 1;
    throw new Error("fetch must not be called");
  });

  const result = await harness.send({
    type: "TT_FETCH_EMOTE_JSON",
    url: "https://attacker.example/v3/emote-sets/global",
    method: "GET"
  });

  assert.equal(fetchCount, 0);
  assert.equal(result?.ok, false);
});

test("concurrent external metric checks deduplicate calls and protect API credentials from redirects", async () => {
  const requestCounts = new Map();
  const requestOptions = new Map();
  const harness = createHarness(async (url, init) => {
    const parsedUrl = new URL(url);
    const key = parsedUrl.hostname + parsedUrl.pathname;
    requestCounts.set(key, (requestCounts.get(key) || 0) + 1);
    requestOptions.set(key, init);

    if (parsedUrl.hostname === "twitchtracker.com") {
      return new Response(JSON.stringify({ data: { average_viewers: 123 } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (key.includes("/streams-extra/")) {
      return new Response(JSON.stringify({ data: [{ time: new Date().toISOString(), viewers: 456 }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (key.includes("/api/v2/channels/")) {
      return new Response(JSON.stringify({ data: { streams_list: [{ id: "123456", date: new Date().toISOString() }] } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    throw new Error("Unexpected request URL: " + url);
  }, {
    streamsChartsClientId: "test-client",
    streamschartsToken: "test-token"
  });

  const message = { type: "TT_FETCH_EXTERNAL_METRICS", channel: "example_channel" };
  const [first, second] = await Promise.all([
    harness.send(message),
    harness.send(message)
  ]);

  assert.equal(first?.ok, true);
  assert.equal(second?.ok, true);
  assert.equal(first.tracker.value, 123);
  assert.equal(first.streamsCharts.value, 456);
  for (const [pathname, count] of requestCounts) assert.equal(count, 1, pathname);

  const trackerOptions = [...requestOptions.entries()].find(([key]) => key.startsWith("twitchtracker.com/"))?.[1];
  const authenticatedOptions = [...requestOptions.entries()].filter(([key]) =>
    key.includes("/api/v2/channels/") || key.includes("/streams-extra/")
  ).map(([, options]) => options);
  assert.equal(trackerOptions?.redirect, "follow");
  assert.equal(authenticatedOptions.length, 2);
  assert.ok(authenticatedOptions.every((options) => options.redirect === "error"));
  assert.ok(authenticatedOptions.every((options) => options.headers.Token === "test-token"));
});

test("changing external API settings invalidates in-flight request identity", async () => {
  let fetchCount = 0;
  const harness = createHarness(async (_url, init) => {
    fetchCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(JSON.stringify({ data: { average_viewers: 100 + fetchCount } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  const message = { type: "TT_FETCH_EXTERNAL_METRICS", channel: "example_channel" };
  const first = harness.send(message);
  await new Promise((resolve) => setTimeout(resolve, 8));
  await harness.notifyStorageChanged({ streamschartsToken: { oldValue: "", newValue: "new-token" } });
  const second = harness.send(message);
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult?.ok, true);
  assert.equal(secondResult?.ok, true);
  assert.equal(fetchCount, 2);
  assert.equal(harness.local["tt:viewer-metrics:tracker:example_channel"]?.data?.value, 102);
});


test("concurrent emote cache saves from separate tabs merge instead of overwriting", async () => {
  const now = Date.now();
  const entry = (name, fetchedAt, scope = "channel") => ({
    fetchedAt,
    complete: true,
    retryAt: fetchedAt + 6 * 60 * 60 * 1000,
    emotes: [{
      key: "ffz:" + name,
      id: name,
      name: name + "Emote",
      provider: "ffz",
      url: "https://cdn.frankerfacez.com/emoticon/" + name + "/2",
      animated: false,
      scope
    }]
  });
  const existing = {
    global: entry("global", now - 1000, "global"),
    channels: { alice: entry("alice", now - 1000) },
    twitchIds: { alice: { id: "123456", fetchedAt: now - 1000 } }
  };
  const harness = createHarness(async () => {
    throw new Error("No network request expected");
  }, { tt_emote_engine_cache_v1: existing });

  const first = {
    global: entry("stale", now - 5000, "global"),
    channels: { bob: entry("bob", now) },
    twitchIds: { bob: { id: "234567", fetchedAt: now } }
  };
  const second = {
    global: entry("stale", now - 4000, "global"),
    channels: { charlie: entry("charlie", now + 1) },
    twitchIds: { charlie: { id: "345678", fetchedAt: now + 1 } }
  };

  const [firstResult, secondResult] = await Promise.all([
    harness.send({ type: "TT_SAVE_EMOTE_CACHE", cache: first }),
    harness.send({ type: "TT_SAVE_EMOTE_CACHE", cache: second })
  ]);

  assert.equal(firstResult?.ok, true);
  assert.equal(secondResult?.ok, true);
  const saved = harness.local.tt_emote_engine_cache_v1;
  assert.equal(saved.global.emotes[0].name, "globalEmote", "a stale tab snapshot must not replace a fresher global cache");
  assert.deepEqual(Object.keys(saved.channels).sort(), ["alice", "bob", "charlie"]);
  assert.deepEqual(Object.keys(saved.twitchIds).sort(), ["alice", "bob", "charlie"]);
});
