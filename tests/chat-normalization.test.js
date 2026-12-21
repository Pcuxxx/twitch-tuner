"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, "..", file), "utf8");
}

function extractFunction(source, start, end) {
  const startIndex = source.indexOf(start);
  if (startIndex < 0) throw new Error("Function not found: " + start);
  const endIndex = source.indexOf(end, startIndex);
  if (endIndex < 0) throw new Error("Function boundary not found: " + end);
  return source.slice(startIndex, endIndex);
}

test("chat filter normalization does not depend on browser locale", () => {
  const source = readSource("content.js");
  const snippets = [
    extractFunction(source, "  function parseList(", "\n  function applyPageClasses"),
    extractFunction(source, "  function getMessageUser(", "\n  function getMessageText"),
    extractFunction(source, "  function getMessageText(", "\n  function processChatMessage")
  ];
  const context = vm.createContext({});
  vm.runInContext(
    'String.prototype.toLocaleLowerCase = function () { throw new Error("locale-dependent conversion used"); };',
    context
  );
  vm.runInContext(
    snippets.join("\n") +
      "\nthis.parseList = parseList; this.getMessageUser = getMessageUser; this.getMessageText = getMessageText;",
    context,
    { filename: "chat-normalization.js" }
  );

  assert.deepEqual(Array.from(context.parseList("I, i, Twitch")), ["i", "twitch"]);
  const message = {
    querySelector(selector) {
      if (selector.includes("chat-message-username")) return { textContent: "IStreamer:" };
      if (selector.includes("chat-message-text")) return { textContent: "I said I" };
      return null;
    },
    getAttribute() { return ""; },
    textContent: "fallback"
  };
  assert.equal(context.getMessageUser(message), "istreamer");
  assert.equal(context.getMessageText(message), "i said i");
});
