"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const popupSource = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");

function extractFunction(source, start, end) {
  const startIndex = source.indexOf(start);
  if (startIndex < 0) throw new Error("Function not found: " + start);
  const endIndex = source.indexOf(end, startIndex);
  if (endIndex < 0) throw new Error("Function boundary not found: " + end);
  return source.slice(startIndex, endIndex);
}

function makeControls({ blockTwitchAds = true } = {}) {
  const checkboxIds = [
    "enabled", "disableChat", "hideSidebar", "hideRecommendations", "hideCategories",
    "disablePreviews", "reduceAnimations", "pauseWhenHidden", "freezeProtection",
    "autoReloadOnFreeze", "autoQualityGuard", "blockTwitchAds", "chatCompact",
    "chatHideBadges", "chatHideAvatars", "hideRepeatedMessages", "viewerComparisonEnabled"
  ];
  const checked = {
    enabled: true,
    disableChat: false,
    hideSidebar: false,
    hideRecommendations: false,
    hideCategories: false,
    disablePreviews: true,
    reduceAnimations: true,
    pauseWhenHidden: false,
    freezeProtection: true,
    autoReloadOnFreeze: false,
    autoQualityGuard: false,
    blockTwitchAds,
    chatCompact: false,
    chatHideBadges: false,
    chatHideAvatars: false,
    hideRepeatedMessages: false,
    viewerComparisonEnabled: true
  };
  const elements = Object.create(null);
  for (const id of checkboxIds) elements[id] = { checked: checked[id] };
  elements.quality = { value: "auto" };
  elements.hiddenChannels = { value: "" };
  elements.chatFontSize = { value: "13" };
  elements.mutedUsers = { value: "" };
  elements.highlightedUsers = { value: "" };
  elements.mutedWords = { value: "" };
  elements.highlightedWords = { value: "" };
  elements.streamsChartsClientId = { value: "" };
  elements.streamschartsToken = { value: "" };
  elements.streamsChartsRefreshMinutes = { value: "360" };
  for (const id of ["autoReloadOnFreeze", "chatFontSizeValue", "saveState", "footerSaveState"]) {
    elements[id] ||= { disabled: false, textContent: "" };
  }
  return elements;
}

test("turning off Twitch ad blocking is persisted by the popup save queue", async () => {
  const controls = makeControls({ blockTwitchAds: false });
  const savedPatches = [];
  const broadcasts = [];
  const defaultSettings = {
    enabled: true, hideChat: false, blockChat: false, hideSidebar: false,
    hideRecommendations: false, hideCategories: false, disablePreviews: true,
    reduceAnimations: true, pauseWhenHidden: false, freezeProtection: true,
    autoReloadOnFreeze: false, quality: "auto", autoQualityGuard: false,
    blockTwitchAds: true, hiddenChannels: "", chatCompact: false, chatFontSize: 13,
    chatHideBadges: false, chatHideAvatars: false, mutedUsers: "", highlightedUsers: "",
    mutedWords: "", highlightedWords: "", hideRepeatedMessages: false,
    viewerComparisonEnabled: true, streamsChartsClientId: "", streamschartsToken: "",
    streamsChartsRefreshMinutes: 360
  };
  const context = vm.createContext({
    $: (id) => {
      if (!controls[id]) throw new Error("Unexpected control: " + id);
      return controls[id];
    },
    window: { clearTimeout() {}, setTimeout() { return 1; } },
    chrome: { storage: { local: { async set(patch) { savedPatches.push({ ...patch }); } } } },
    lastSavedSettings: { ...defaultSettings },
    saveQueue: Promise.resolve(),
    textSaveTimer: 0,
    saveStateTimer: 0,
    broadcastSettings: async (settings) => { broadcasts.push({ ...settings }); },
    updateMasterState() {}
  });

  const settingsSource = extractFunction(
    popupSource,
    "function getControlsSettings() {",
    "\nfunction updateMasterState"
  );
  const saveSource = extractFunction(
    popupSource,
    "function queueSave(",
    "\nfunction setTab"
  );
  vm.runInContext(settingsSource + "\n" + saveSource, context, { filename: "popup-settings.js" });

  const currentSettings = vm.runInContext("getControlsSettings()", context);
  const checkboxDeclaration = popupSource.match(/const CHECKBOX_IDS = \[([\s\S]*?)\];/);
  assert.ok(checkboxDeclaration, "popup checkbox registry should exist");
  const checkboxIds = vm.runInNewContext("[" + checkboxDeclaration[1] + "]");
  for (const id of checkboxIds) {
    if (id === "disableChat") {
      assert.ok("hideChat" in currentSettings && "blockChat" in currentSettings,
        "disableChat must be mapped to hideChat and blockChat");
    } else {
      assert.ok(id in currentSettings, "checkbox " + id + " must be included in the persisted settings snapshot");
    }
  }
  assert.equal(currentSettings.blockTwitchAds, false);

  const savePromise = vm.runInContext("queueSave(); saveQueue", context);
  await savePromise;

  assert.equal(savedPatches.length, 1);
  assert.equal(savedPatches[0].blockTwitchAds, false);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].blockTwitchAds, false);
});

test("settings backup restores allowed Streams Charts refresh intervals", () => {
  const defaults = {
    enabled: true,
    hideChat: false,
    blockChat: false,
    blockTwitchAds: true,
    chatFontSize: 13,
    streamsChartsRefreshMinutes: 360,
    quality: "auto",
    hiddenChannels: ""
  };
  const context = vm.createContext({
    DEFAULTS: defaults,
    ALLOWED_QUALITY_MODES: new Set(["auto", "source", "720p"])
  });
  const sanitizerSource = extractFunction(
    popupSource,
    "function sanitizeImportedSettings(input) {",
    "\nasync function importSettingsBackup"
  );
  vm.runInContext(sanitizerSource + "\nthis.sanitizeImportedSettings = sanitizeImportedSettings;", context, {
    filename: "popup-import.js"
  });

  const restored = context.sanitizeImportedSettings({
    format: "twitch-tuner-settings",
    schemaVersion: 1,
    settings: { blockTwitchAds: false, streamsChartsRefreshMinutes: 720 }
  });
  assert.equal(restored.blockTwitchAds, false);
  assert.equal(restored.streamsChartsRefreshMinutes, 720);

  const invalid = context.sanitizeImportedSettings({
    settings: { streamsChartsRefreshMinutes: 30 }
  });
  assert.equal(invalid.streamsChartsRefreshMinutes, 360);

  const stringValue = context.sanitizeImportedSettings({
    settings: { streamsChartsRefreshMinutes: "1440" }
  });
  assert.equal(stringValue.streamsChartsRefreshMinutes, 360);

  const inconsistentChatSettings = context.sanitizeImportedSettings({
    settings: { hideChat: true, blockChat: false }
  });
  assert.equal(inconsistentChatSettings.hideChat, false);
  assert.equal(inconsistentChatSettings.blockChat, false);

  const consistentChatSettings = context.sanitizeImportedSettings({
    settings: { hideChat: true, blockChat: true }
  });
  assert.equal(consistentChatSettings.hideChat, true);
  assert.equal(consistentChatSettings.blockChat, true);
});


test("export flushes a pending debounced text setting before reading storage", async () => {
  const controls = makeControls({ blockTwitchAds: true });
  controls.mutedWords.value = "freshly typed filter";
  const savedPatches = [];
  const clearedTimers = [];
  const defaultSettings = {
    enabled: true, hideChat: false, blockChat: false, hideSidebar: false,
    hideRecommendations: false, hideCategories: false, disablePreviews: true,
    reduceAnimations: true, pauseWhenHidden: false, freezeProtection: true,
    autoReloadOnFreeze: false, quality: "auto", autoQualityGuard: false,
    blockTwitchAds: true, hiddenChannels: "", chatCompact: false, chatFontSize: 13,
    chatHideBadges: false, chatHideAvatars: false, mutedUsers: "", highlightedUsers: "",
    mutedWords: "", highlightedWords: "", hideRepeatedMessages: false,
    viewerComparisonEnabled: true, streamsChartsClientId: "", streamschartsToken: "",
    streamsChartsRefreshMinutes: 360
  };
  const context = vm.createContext({
    $: (id) => {
      if (!controls[id]) throw new Error("Unexpected control: " + id);
      return controls[id];
    },
    window: {
      clearTimeout(id) { if (id) clearedTimers.push(id); },
      setTimeout() { return 900; }
    },
    chrome: { storage: { local: { async set(patch) { savedPatches.push({ ...patch }); } } } },
    lastSavedSettings: { ...defaultSettings },
    saveQueue: Promise.resolve(),
    textSaveTimer: 73,
    saveStateTimer: 0,
    broadcastSettings: async () => {},
    updateMasterState() {}
  });

  const settingsSource = extractFunction(
    popupSource,
    "function getControlsSettings() {",
    "\nfunction updateMasterState"
  );
  const saveSource = extractFunction(
    popupSource,
    "function queueSave(",
    "\nfunction setTab"
  );
  const flushSource = extractFunction(
    popupSource,
    "async function flushPendingSettingsSave() {",
    "\nasync function exportSettingsBackup"
  );
  vm.runInContext(settingsSource + "\n" + saveSource + "\n" + flushSource, context, {
    filename: "popup-export-flush.js"
  });

  await vm.runInContext("flushPendingSettingsSave()", context);

  assert.ok(clearedTimers.includes(73), "pending debounce timer should be cancelled before export");
  assert.equal(vm.runInContext("textSaveTimer", context), 0);
  assert.equal(savedPatches.length, 1);
  assert.equal(savedPatches[0].mutedWords, "freshly typed filter");
});
