"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.classList = { toggle() {}, add() {}, remove() {} };
    this.value = "";
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this._textContent = "";
    this.listeners = {};
    this.childElementCount = 0;
  }
  set textContent(value) {
    this._textContent = String(value ?? "");
    this.children = [];
    this.childElementCount = 0;
  }
  get textContent() { return this._textContent; }
  append(...nodes) {
    this.children.push(...nodes);
    this.childElementCount = this.children.length;
  }
  replaceChildren(...nodes) {
    this.replaceChildrenCount = (this.replaceChildrenCount || 0) + 1;
    this.children = [...nodes];
    this.childElementCount = this.children.length;
    this._textContent = "";
  }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
}

function createWorkspaceHarness({ initialStorage = {}, captureSample = null } = {}) {
  const storage = structuredClone(initialStorage);
  const elements = new Map();
  const storageListeners = [];
  let captureCount = 0;

  const getElement = (id) => {
    if (!elements.has(id)) {
      const element = new FakeElement();
      element.id = id;
      elements.set(id, element);
    }
    return elements.get(id);
  };

  const tab = { id: 77, url: "https://www.twitch.tv/alice", active: true };
  const chrome = {
    runtime: { getManifest: () => ({ version: "1.6.2" }) },
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.map((key) => [key, storage[key]]).filter(([, value]) => value !== undefined));
          }
          if (keys === null) return structuredClone(storage);
          return {};
        },
        async set(values) {
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = { oldValue: storage[key], newValue: structuredClone(value) };
            storage[key] = structuredClone(value);
          }
          for (const listener of storageListeners) listener(changes, "local");
        }
      },
      onChanged: { addListener(listener) { storageListeners.push(listener); } }
    },
    tabs: {
      async get() { return tab; },
      async query() { return [tab]; },
      async sendMessage(_tabId, message) {
        if (message?.type === "TT_CAPTURE_PAGE_DATA") {
          captureCount += 1;
          if (captureSample) {
            const next = [...(storage.tt_observations_v1 || []), captureSample];
            const changes = {
              tt_observations_v1: {
                oldValue: storage.tt_observations_v1,
                newValue: structuredClone(next)
              }
            };
            storage.tt_observations_v1 = structuredClone(next);
            for (const listener of storageListeners) listener(changes, "local");
          }
          return { ok: true, saved: captureSample ? 1 : 0 };
        }
        return { ok: true };
      }
    }
  };

  const document = {
    getElementById: getElement,
    createElement: (tagName) => new FakeElement(tagName),
    querySelectorAll(selector) {
      if (selector !== "[data-channel-status]") return [];
      const found = [];
      const visit = (node) => {
        if (!node) return;
        if (node.dataset?.channelStatus) found.push(node);
        for (const child of node.children || []) visit(child);
      };
      for (const element of elements.values()) visit(element);
      return found;
    }
  };
  const window = {
    requestAnimationFrame(callback) { return setTimeout(callback, 0); },
    cancelAnimationFrame(id) { clearTimeout(id); },
    setTimeout,
    clearTimeout
  };

  const source = fs.readFileSync(path.join(__dirname, "..", "workspace.js"), "utf8");
  vm.runInNewContext(source, {
    chrome,
    document,
    window,
    location: { search: "?tabId=77" },
    URL,
    URLSearchParams,
    Date,
    Map,
    Set,
    Promise,
    Intl,
    console: { warn() {}, error() {}, log() {} },
    setTimeout,
    clearTimeout
  }, { filename: "workspace.js" });

  async function waitFor(predicate, message) {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > 1500) throw new Error(message || "workspace timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  return {
    storage, elements, waitFor,
    async writeStorage(key, value) {
      const oldValue = storage[key];
      storage[key] = structuredClone(value);
      const changes = { [key]: { oldValue, newValue: structuredClone(value) } };
      for (const listener of storageListeners) listener(changes, "local");
    },
    get captureCount() { return captureCount; }
  };
}

function channelSample(channel, capturedAt = Date.now()) {
  return {
    type: "channel",
    key: channel,
    channel,
    title: channel + " stream",
    pageTitle: channel,
    category: "Just Chatting",
    viewerCount: 123,
    isLive: true,
    statusKnown: true,
    capturedAt,
    sourcePath: "/"
  };
}

test("workspace first load displays the page capture collected during startup", async () => {
  const sample = channelSample("alice");
  const harness = createWorkspaceHarness({ captureSample: sample });
  await harness.waitFor(
    () => harness.elements.get("radarList")?.children.length === 1,
    "startup capture was not shown in the first workspace view"
  );

  assert.equal(harness.captureCount, 1);
  assert.equal(harness.elements.get("radarCount").textContent, "1 каналов");
  assert.equal(harness.elements.get("workspaceStatus").textContent, "1 локальных замеров");
  assert.equal(harness.elements.get("radarList").children.length, 1);
});

test("workspace receives external observations without replacing unsaved Multiview text", async () => {
  const harness = createWorkspaceHarness({ captureSample: channelSample("alice") });
  await harness.waitFor(() => harness.elements.get("radarList")?.children.length === 1);

  const editor = harness.elements.get("multiviewChannels");
  editor.value = "alice\nbob";

  const next = [...harness.storage.tt_observations_v1, channelSample("bob", Date.now() + 1)];
  // Trigger the same local storage change event that a second Twitch tab produces.
  await harness.writeStorage("tt_observations_v1", next);

  await harness.waitFor(() => harness.elements.get("radarList")?.children.length === 2);
  assert.equal(editor.value, "alice\nbob");
  assert.equal(harness.elements.get("workspaceStatus").textContent, "2 локальных замеров");
});


test("workspace normalizes duplicate and malformed saved channel records", async () => {
  const harness = createWorkspaceHarness({
    initialStorage: {
      tt_workspace_v1: {
        notificationsEnabled: true,
        channels: [
          {
            name: "@Alice",
            note: "n".repeat(700),
            group: "g".repeat(60),
            viewerThreshold: 9_999_999_999,
            notify: true
          },
          { name: "alice", note: "duplicate" },
          { name: "x", note: "invalid" }
        ],
        multiviewChannels: ["@alice", "ALICE", "bob", "bad name"]
      },
      tt_observations_v1: [],
      tt_player_history_v1: [],
      tt_channel_status_v1: {}
    }
  });

  await harness.waitFor(() => harness.elements.get("savedChannels")?.children.length === 1);
  const card = harness.elements.get("savedChannels").children[0];
  assert.equal(harness.elements.get("savedCount").textContent, "1 сохранено");
  assert.equal(card.children[0].children[0].textContent, "alice");
  assert.equal(card.children[1].children[1].value.length, 32);
  assert.equal(card.children[2].children[1].value.length, 500);
  assert.equal(card.children[3].children[1].value, "1000000000");
});


test("external channel status changes preserve an unsaved note input", async () => {
  const harness = createWorkspaceHarness({
    initialStorage: {
      tt_workspace_v1: {
        notificationsEnabled: true,
        channels: [{ name: "alice", note: "saved note", group: "friends", notify: true }]
      },
      tt_observations_v1: [],
      tt_player_history_v1: [],
      tt_channel_status_v1: {
        alice: { isLive: false, updatedAt: Date.now() - 1000, viewerCount: null, category: "" }
      }
    }
  });

  await harness.waitFor(() => harness.elements.get("savedChannels")?.children.length === 1);
  const card = harness.elements.get("savedChannels").children[0];
  const noteInput = card.children[2].children[1];
  noteInput.value = "text still being typed";
  const statusNode = card.children[0].children[1];

  await harness.writeStorage("tt_channel_status_v1", {
    alice: { isLive: true, updatedAt: Date.now(), viewerCount: 123, category: "Just Chatting" }
  });

  await harness.waitFor(() => statusNode.textContent === "Последний статус: эфир");
  assert.equal(harness.elements.get("savedChannels").children[0], card);
  assert.equal(card.children[2].children[1], noteInput);
  assert.equal(noteInput.value, "text still being typed");
});


test("workspace groups samples with one sort and preserves latest, growth and status semantics", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "workspace.js"), "utf8");
  const start = source.indexOf("  function groupLatest(type) {");
  const end = source.indexOf("\n  function makeDataCard", start);
  assert.notEqual(start, -1, "workspace grouping helpers must exist");
  assert.notEqual(end, -1, "workspace grouping helpers must end before card rendering");

  const state = {
    samples: [
      { type: "channel", key: "alice", channel: "alice", capturedAt: 100000, viewerCount: 100, statusKnown: true, isLive: false },
      { type: "channel", key: "alice", channel: "alice", capturedAt: 130000, viewerCount: 120, statusKnown: true, isLive: false },
      { type: "category", key: "just-chatting", capturedAt: 150000, sampleViewerCount: 50 },
      { type: "channel", key: "bob", channel: "bob", capturedAt: 160000, viewerCount: 40, statusKnown: false },
      { type: "channel", key: "alice", channel: "alice", capturedAt: 200000, viewerCount: 150, statusKnown: true, isLive: true },
      { type: "channel", key: "alice", channel: "alice", capturedAt: 200000, viewerCount: 999, statusKnown: false, isLive: true }
    ]
  };
  const context = vm.createContext({ state, Number, Map });
  vm.runInContext(
    'let sortCount = 0; const originalSort = Array.prototype.sort; ' +
      'Array.prototype.sort = function (...args) { sortCount += 1; return originalSort.apply(this, args); }; ' +
      'this.getSortCount = () => sortCount;',
    context
  );
  vm.runInContext(
    source.slice(start, end) +
      "\nthis.groupLatest = groupLatest; this.growthFor = growthFor; this.previousKnownStatus = previousKnownStatus;",
    context,
    { filename: "workspace-aggregation.js" }
  );

  const groups = context.groupLatest("channel");
  assert.equal(context.getSortCount(), 2, "each channel should need exactly one chronological sort");
  assert.deepEqual(Array.from(groups, (group) => group.key), ["alice", "bob"]);

  const alice = groups[0];
  assert.deepEqual(Array.from(alice.items, (item) => item.capturedAt), [100000, 130000, 200000, 200000]);
  assert.equal(alice.latest.viewerCount, 150, "equal timestamps must keep the first latest sample, as before");
  assert.deepEqual(
    { ...context.growthFor(alice.items, alice.latest) },
    { difference: 30, percent: 25, previousAt: 130000 }
  );
  assert.equal(context.previousKnownStatus(alice.items, alice.latest.capturedAt).isLive, false);
  assert.equal(context.previousKnownStatus(groups[1].items, groups[1].latest.capturedAt), null);
});


test("Radar search debounces rapid input and waits for IME composition to finish", async () => {
  const harness = createWorkspaceHarness();
  await harness.waitFor(() => harness.elements.has("radarList"));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const search = harness.elements.get("radarSearch");
  const list = harness.elements.get("radarList");
  const initialRenders = list.replaceChildrenCount || 0;

  search.value = "a";
  search.listeners.input();
  search.value = "al";
  search.listeners.input();
  search.value = "ali";
  search.listeners.input();

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(list.replaceChildrenCount, initialRenders + 1, "rapid keystrokes should produce one render");

  const beforeComposition = list.replaceChildrenCount;
  search.listeners.compositionstart();
  search.value = "алис";
  search.listeners.input();
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(list.replaceChildrenCount, beforeComposition, "intermediate IME input must not rerender");

  search.listeners.compositionend();
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(list.replaceChildrenCount, beforeComposition + 1, "composition end should schedule one render");
});
