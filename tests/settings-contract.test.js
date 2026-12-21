"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, "..", file), "utf8");
}

function extractObject(source, marker) {
  const markerIndex = source.indexOf(marker);
  assert.notEqual(markerIndex, -1, "missing settings declaration: " + marker);
  const start = source.indexOf("{", markerIndex);
  assert.notEqual(start, -1, "settings object opening brace is missing");

  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === "\\") {
        escaped = true;
        continue;
      }
      if (character === quote) quote = "";
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error("Unclosed settings object: " + marker);
}

function loadDefaults(file, marker) {
  const expression = extractObject(readSource(file), marker);
  return vm.runInNewContext("(" + expression + ")", {}, { filename: file + ":DEFAULTS" });
}

function asPlainObject(value) {
  return Object.fromEntries(Object.entries(value));
}

test("popup and background expose identical persisted settings defaults", () => {
  const popupDefaults = asPlainObject(loadDefaults("popup.js", "const DEFAULTS ="));
  const backgroundDefaults = asPlainObject(loadDefaults("background.js", "const DEFAULTS = Object.freeze"));
  assert.deepEqual(popupDefaults, backgroundDefaults);
});

test("content defaults match shared settings without exposing Streams Charts credentials", () => {
  const popupDefaults = asPlainObject(loadDefaults("popup.js", "const DEFAULTS ="));
  const contentDefaults = asPlainObject(loadDefaults("content.js", "const DEFAULTS ="));
  const contentKeys = new Set(Object.keys(contentDefaults));

  for (const [key, value] of Object.entries(contentDefaults)) {
    assert.ok(Object.prototype.hasOwnProperty.call(popupDefaults, key),
      "content setting is missing from popup defaults: " + key);
    assert.deepEqual(value, popupDefaults[key], "default mismatch for " + key);
  }

  const intentionallyExcluded = [
    "streamsChartsClientId",
    "streamschartsToken",
    "streamsChartsRefreshMinutes"
  ];
  for (const key of intentionallyExcluded) {
    assert.equal(contentKeys.has(key), false,
      key + " must not be copied into the Twitch content script");
  }

  for (const key of Object.keys(popupDefaults)) {
    if (intentionallyExcluded.includes(key)) continue;
    assert.equal(contentKeys.has(key), true,
      "shared runtime setting is missing from content defaults: " + key);
  }
});
