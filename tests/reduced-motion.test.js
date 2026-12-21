"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function readCss(file) {
  return fs.readFileSync(path.join(__dirname, "..", file), "utf8");
}

test("popup, workspace and Twitch page styles respect reduced motion", () => {
  for (const file of ["popup.css", "workspace.css", "styles.css"]) {
    const source = readCss(file);
    const mediaIndex = source.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    assert.notEqual(mediaIndex, -1, file + " must define a reduced-motion media query");
    const reducedMotionRules = source.slice(mediaIndex);
    assert.ok(
      reducedMotionRules.includes("animation: none !important"),
      file + " must disable non-essential animations"
    );
    assert.ok(
      reducedMotionRules.includes("scroll-behavior: auto !important"),
      file + " must avoid animated scrolling"
    );
  }
});

test("custom emote hover transitions are disabled for reduced motion", () => {
  const source = readCss("styles.css");
  const mediaIndex = source.lastIndexOf("@media (prefers-reduced-motion: reduce)");
  const reducedMotionRules = source.slice(mediaIndex);
  for (const selector of [".tt-custom-emote", "#tt-chat-paused-placeholder .tt-chat-paused-enable", "#tt-viewer-sources .tt-viewer-source"]) {
    assert.ok(reducedMotionRules.includes(selector), "missing reduced-motion rule for " + selector);
  }
  assert.ok(reducedMotionRules.includes("transition: none !important"));
});
