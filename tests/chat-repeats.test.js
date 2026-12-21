"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, "..", file), "utf8");
}

test("repeated-message cache refreshes insertion order before pruning", () => {
  const source = readSource("content.js");
  const start = source.indexOf("  function rememberRecentChatMessage(");
  const end = source.indexOf("\n  function processChatMessage", start);
  assert.notEqual(start, -1, "recent message helper must exist");
  assert.notEqual(end, -1, "recent message helper must end before processing");

  const recentChatMessages = new Map();
  for (let index = 0; index < 200; index += 1) {
    recentChatMessages.set("message-" + index, index + 1);
  }

  const context = vm.createContext({ recentChatMessages, Date });
  vm.runInContext(
    source.slice(start, end) + "\nthis.rememberRecentChatMessage = rememberRecentChatMessage;",
    context,
    { filename: "recent-chat-cache.js" }
  );

  // Refresh the first (oldest) key. It must move to the end of Map iteration.
  assert.equal(context.rememberRecentChatMessage("message-0", 201), 1);
  assert.equal([...recentChatMessages.keys()].at(-1), "message-0");

  // Add a new key to cross the 200-entry cap and trigger trimming to 180.
  assert.equal(context.rememberRecentChatMessage("message-200", 202), 0);
  assert.equal(recentChatMessages.size, 180);
  assert.equal(recentChatMessages.get("message-0"), 201);

  // The refreshed entry is still present and its next repeat is recognized.
  assert.equal(context.rememberRecentChatMessage("message-0", 203), 201);
  assert.equal(recentChatMessages.size, 180);
});
