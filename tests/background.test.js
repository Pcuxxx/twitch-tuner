"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function clone(value) {
  return structuredClone(value);
}

function createBackgroundHarness({ failFirstWrite = false, initialState = {}, holdNotifications = false } = {}) {
  const state = clone(initialState);
  const listeners = [];
  let failedWrite = false;
  const notificationCalls = [];
  const notificationResolvers = [];

  const chrome = {
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(listener) { listeners.push(listener); }
      }
    },
    storage: {
      local: {
        async get(keys) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          if (keys === null) return clone(state);
          const names = Array.isArray(keys)
            ? keys
            : typeof keys === "string"
              ? [keys]
              : Object.keys(keys || {});
          const result = {};
          for (const key of names) {
            if (Object.prototype.hasOwnProperty.call(state, key)) result[key] = clone(state[key]);
          }
          return result;
        },
        async set(values) {
          const samples = values.tt_observations_v1 || [];
          const channel = samples[0]?.channel || "";
          if (failFirstWrite && !failedWrite) {
            failedWrite = true;
            throw new Error("simulated storage write failure");
          }
          // Force the first channel's write to finish after the second channel's write.
          const delay = channel === "alpha" ? 30 : 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          Object.assign(state, clone(values));
        },
        async remove(keys) {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key];
        }
      },
      onChanged: { addListener() {} }
    },
    notifications: {
      create(id, options) {
        notificationCalls.push({ id, options });
        if (!holdNotifications) return Promise.resolve();
        return new Promise((resolve) => notificationResolvers.push(resolve));
      },
      onClicked: { addListener() {} }
    },
    declarativeNetRequest: {
      getDynamicRules: async () => [],
      updateDynamicRules: async () => {}
    }
  };

  const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  vm.runInNewContext(source, { chrome, console: { warn() {}, error() {}, log() {} } }, {
    filename: "background.js"
  });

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
      if (!pending && !settled) resolve(undefined);
      timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("background message timed out"));
        }
      }, 1000);
    });
  }

  return {
    send,
    state,
    notificationCalls,
    releaseNotifications() {
      while (notificationResolvers.length) notificationResolvers.shift()();
    }
  };
}

function sample(channel) {
  return {
    type: "channel",
    key: channel,
    channel,
    title: "Test stream",
    pageTitle: channel,
    category: "Just Chatting",
    viewerCount: 123,
    isLive: true,
    statusKnown: false,
    capturedAt: Date.now(),
    sourcePath: "/"
  };
}

test("concurrent Twitch tabs do not overwrite each other's observations", async () => {
  const harness = createBackgroundHarness();
  const [alpha, beta] = await Promise.all([
    harness.send({ type: "TT_SAVE_OBSERVATIONS", samples: [sample("alpha")] }),
    harness.send({ type: "TT_SAVE_OBSERVATIONS", samples: [sample("beta")] })
  ]);

  assert.equal(alpha?.ok, true);
  assert.equal(beta?.ok, true);
  const channels = new Set((harness.state.tt_observations_v1 || []).map((item) => item.channel));
  assert.deepEqual([...channels].sort(), ["alpha", "beta"]);
});

test("a failed observation write does not block later saves", async () => {
  const harness = createBackgroundHarness({ failFirstWrite: true });
  const first = await harness.send({ type: "TT_SAVE_OBSERVATIONS", samples: [sample("alpha")] });
  const second = await harness.send({ type: "TT_SAVE_OBSERVATIONS", samples: [sample("beta")] });

  assert.equal(first?.ok, false);
  assert.equal(second?.ok, true);
  const channels = (harness.state.tt_observations_v1 || []).map((item) => item.channel);
  assert.deepEqual(channels, ["beta"]);
});

test("observation saves do not overwrite channel notes edited in the workspace", async () => {
  const harness = createBackgroundHarness({
    initialState: {
      tt_workspace_v1: {
        channels: [{ name: "alpha", note: "before", notify: true }],
        notificationsEnabled: true
      }
    }
  });
  const saving = harness.send({
    type: "TT_SAVE_OBSERVATIONS",
    samples: [{ ...sample("alpha"), statusKnown: true }]
  });

  // Simulate an edit from workspace.js after the background worker has read
  // the old preferences but before it finishes persisting the observation.
  await new Promise((resolve) => setTimeout(resolve, 8));
  harness.state.tt_workspace_v1.channels[0].note = "edited during observation save";

  const result = await saving;
  assert.equal(result?.ok, true);
  assert.equal(
    harness.state.tt_workspace_v1.channels[0].note,
    "edited during observation save"
  );
  assert.equal(harness.state.tt_channel_status_v1.alpha.isLive, true);
});


test("parallel workspace windows merge edits to different fields of the same channel", async () => {
  const base = {
    channels: [{
      name: "alpha",
      note: "old note",
      group: "old group",
      viewerThreshold: 500,
      notify: true,
      addedAt: 123
    }],
    multiviewChannels: ["alpha", "beta"],
    notificationsEnabled: true
  };
  const nextA = clone(base);
  const nextB = clone(base);
  nextA.channels[0].note = "new note from window A";
  nextB.channels[0].group = "new group from window B";

  const harness = createBackgroundHarness({ initialState: { tt_workspace_v1: base } });
  const [first, second] = await Promise.all([
    harness.send({ type: "TT_SAVE_WORKSPACE", base, workspace: nextA }),
    harness.send({ type: "TT_SAVE_WORKSPACE", base, workspace: nextB })
  ]);

  assert.equal(first?.ok, true);
  assert.equal(second?.ok, true);
  const saved = harness.state.tt_workspace_v1;
  assert.equal(saved.channels[0].note, "new note from window A");
  assert.equal(saved.channels[0].group, "new group from window B");
  assert.equal(saved.channels[0].viewerThreshold, 500);
  assert.deepEqual(saved.multiviewChannels, ["alpha", "beta"]);
});

test("parallel workspace removal and channel addition preserve both user actions", async () => {
  const base = {
    channels: [
      { name: "alice", note: "", group: "", viewerThreshold: 0, notify: true, addedAt: 1 },
      { name: "bob", note: "", group: "", viewerThreshold: 0, notify: true, addedAt: 2 }
    ],
    multiviewChannels: [],
    notificationsEnabled: true
  };
  const removeAlice = clone(base);
  removeAlice.channels = removeAlice.channels.filter((item) => item.name !== "alice");
  const addCharlie = clone(base);
  addCharlie.channels.unshift({
    name: "charlie", note: "new", group: "", viewerThreshold: 0, notify: true, addedAt: 3
  });

  const harness = createBackgroundHarness({ initialState: { tt_workspace_v1: base } });
  const [removed, added] = await Promise.all([
    harness.send({ type: "TT_SAVE_WORKSPACE", base, workspace: removeAlice }),
    harness.send({ type: "TT_SAVE_WORKSPACE", base, workspace: addCharlie })
  ]);

  assert.equal(removed?.ok, true);
  assert.equal(added?.ok, true);
  const names = harness.state.tt_workspace_v1.channels.map((item) => item.name).sort();
  assert.deepEqual(names, ["bob", "charlie"]);
});


test("failed workspace save does not block the next window update", async () => {
  const base = {
    channels: [{
      name: "alpha",
      note: "old note",
      group: "old group",
      viewerThreshold: 0,
      notify: true,
      addedAt: 123
    }],
    multiviewChannels: [],
    notificationsEnabled: true
  };
  const failedNext = clone(base);
  failedNext.channels[0].note = "not saved";
  const successfulNext = clone(base);
  successfulNext.channels[0].group = "saved after retry";

  const harness = createBackgroundHarness({
    failFirstWrite: true,
    initialState: { tt_workspace_v1: base }
  });
  const first = await harness.send({ type: "TT_SAVE_WORKSPACE", base, workspace: failedNext });
  const second = await harness.send({ type: "TT_SAVE_WORKSPACE", base, workspace: successfulNext });

  assert.equal(first?.ok, false);
  assert.equal(second?.ok, true);
  assert.equal(harness.state.tt_workspace_v1.channels[0].note, "old note");
  assert.equal(harness.state.tt_workspace_v1.channels[0].group, "saved after retry");
});


test("slow browser notifications do not block observation saves from another Twitch tab", async () => {
  const harness = createBackgroundHarness({
    holdNotifications: true,
    initialState: {
      tt_workspace_v1: {
        channels: [
          { name: "alpha", note: "", group: "", viewerThreshold: 0, notify: true, addedAt: 1 },
          { name: "beta", note: "", group: "", viewerThreshold: 0, notify: true, addedAt: 2 }
        ],
        multiviewChannels: [],
        notificationsEnabled: true
      },
      tt_channel_status_v1: {
        alpha: { isLive: false, viewerCount: 50, category: "Just Chatting", updatedAt: Date.now() - 1000 }
      }
    }
  });
  const alpha = { ...sample("alpha"), statusKnown: true, isLive: true };
  const firstSave = harness.send({ type: "TT_SAVE_OBSERVATIONS", samples: [alpha] });

  const started = Date.now();
  while (!harness.notificationCalls.length && Date.now() - started < 500) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(harness.notificationCalls.length, 1, "live notification should be requested");
  assert.ok(harness.state.tt_observations_v1.some((item) => item.channel === "alpha"),
    "the first observation must already be persisted while its notification is pending");
  assert.equal(harness.state.tt_channel_status_v1.alpha.isLive, true);

  const secondSave = harness.send({ type: "TT_SAVE_OBSERVATIONS", samples: [sample("beta")] });
  let secondSavedBeforeNotificationRelease = false;
  try {
    const secondResult = await Promise.race([
      secondSave.then((result) => ({ completed: true, result })),
      new Promise((resolve) => setTimeout(() => resolve({ completed: false }), 200))
    ]);
    secondSavedBeforeNotificationRelease = Boolean(secondResult.completed && secondResult.result?.ok);
  } finally {
    // Always release the held API promise so a failing regression test cannot
    // leave the first background message waiting until its timeout.
    harness.releaseNotifications();
  }

  const [firstResult, secondResult] = await Promise.all([firstSave, secondSave]);
  assert.equal(firstResult?.ok, true);
  assert.equal(secondResult?.ok, true);
  assert.equal(secondSavedBeforeNotificationRelease, true,
    "second tab save must complete before the pending browser notification resolves");
  assert.ok(harness.state.tt_observations_v1.some((item) => item.channel === "beta"));
});


test("out-of-order channel observations cannot replace newer samples or roll back status", async () => {
  const now = Date.now();
  const newerCapturedAt = now - 1000;
  const staleCapturedAt = now - 2000;
  const newerSample = {
    ...sample("alpha"),
    capturedAt: newerCapturedAt,
    title: "Most recent snapshot",
    isLive: false,
    statusKnown: true,
    viewerCount: 77
  };
  const newerStatus = {
    isLive: false,
    viewerCount: 77,
    category: "Just Chatting",
    updatedAt: newerCapturedAt
  };
  const harness = createBackgroundHarness({
    initialState: {
      tt_workspace_v1: {
        channels: [{ name: "alpha", note: "", group: "", viewerThreshold: 0, notify: true, addedAt: 1 }],
        multiviewChannels: [],
        notificationsEnabled: true
      },
      tt_observations_v1: [newerSample],
      tt_channel_status_v1: { alpha: newerStatus }
    }
  });

  const result = await harness.send({
    type: "TT_SAVE_OBSERVATIONS",
    samples: [{
      ...sample("alpha"),
      capturedAt: staleCapturedAt,
      title: "Delayed old snapshot",
      isLive: true,
      statusKnown: true,
      viewerCount: 999
    }]
  });

  assert.equal(result?.ok, true);
  assert.equal(harness.state.tt_observations_v1.length, 1);
  assert.equal(harness.state.tt_observations_v1[0].capturedAt, newerCapturedAt);
  assert.equal(harness.state.tt_observations_v1[0].title, "Most recent snapshot");
  assert.deepEqual(harness.state.tt_channel_status_v1.alpha, newerStatus);
  assert.equal(harness.notificationCalls.length, 0,
    "a delayed stale live snapshot must not trigger a false live notification");
});
