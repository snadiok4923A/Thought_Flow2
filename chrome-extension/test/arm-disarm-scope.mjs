// Run: node chrome-extension/test/arm-disarm-scope.mjs
// Regression for "capture silently stopped although the panel still said ON":
// the bridge sends TF_ARM_CAPTURE { active:false } from pagehide, which fires
// in EVERY ThoughtFlow tab (second board, reload, install/setup tab, SPA route
// change). Only the board that owns capture may disarm it.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../background.js", import.meta.url), "utf8");
const local = "http://localhost:5173/Thought_Flow2/";
const hosted = "https://snadiok4923a.github.io/Thought_Flow2/";

let tabs = [
  { id: 11, url: local, lastAccessed: 2000 },
  { id: 22, url: hosted, lastAccessed: 1000 },
  { id: 40, url: "https://chatgpt.com/c/abc", lastAccessed: 3000 },
  { id: 41, url: "https://gemini.google.com/app/1", lastAccessed: 3000 },
];
const saved = {};
const aiMessages = [];
const deliveries = [];
let onMessage = null;
let onRemoved = null;

const chrome = {
  alarms: { create() {}, onAlarm: { addListener() {} } },
  runtime: { onInstalled: { addListener() {} }, onMessage: { addListener(fn) { onMessage = fn; } } },
  tabs: {
    onUpdated: { addListener() {} },
    onRemoved: { addListener(fn) { onRemoved = fn; } },
    async query() { return [...tabs]; },
    async sendMessage(id, msg) {
      if (msg.type === "TF_CAPTURE_SESSION") {
        aiMessages.push({ id, active: msg.active });
        return { ok: true, active: msg.active, platform: "test" };
      }
      if (msg.type === "TF_CAPTURE_DIRECT") {
        deliveries.push({ id, question: msg.payload.question });
        return { received: true, created: true };
      }
      return { received: true };
    },
  },
  scripting: { async executeScript({ func }) { return func ? [{ result: true }] : []; } },
  storage: {
    session: {
      async get(key) {
        if (typeof key === "string") return { [key]: saved[key] };
        return Object.assign({}, key, saved);
      },
      async set(patch) { Object.assign(saved, patch); },
      async remove(key) { delete saved[key]; },
    },
    local: { async get() { return {}; }, async set() {} },
  },
  action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
};
const context = {
  chrome, URL, Date, console, setTimeout, clearTimeout,
  importScripts() {},
  TFDebug: { log() {} },
  TFApi: {
    async putSession() {},
    async getSettings() { return { captureEnabled: true }; },
    async setSettings() {},
    async getSession() { return { enabled: true }; },
    async health() { return { ok: false }; },
  },
};
context.globalThis = context;
vm.runInNewContext(source, context, { filename: "background.js" });

const send = (msg, sender = {}) => new Promise((resolve) => onMessage(msg, sender, resolve));

// Arm from the localhost board.
const armed = await send({ type: "TF_ARM_CAPTURE", active: true }, { tab: { id: 11 } });
assert.equal(armed.ok, true);
assert.equal(saved.tfPinnedBoardTabId, 11);
assert.equal(aiMessages.filter((m) => m.active === true).length, 2);

// An UNRELATED board tab (the hosted one) navigating/closing must not disarm.
const before = aiMessages.length;
const ignored = await send({ type: "TF_ARM_CAPTURE", active: false }, { tab: { id: 22 } });
assert.equal(ignored.ok, true);
assert.equal(ignored.ignored, true, "disarm from a non-owning board is ignored");
assert.equal(ignored.active, true, "capture stays ON");
assert.equal(saved.tfPinnedBoardTabId, 11, "destination unchanged");
assert.equal(aiMessages.length, before, "no AI engine is told to stop");

// Delivery still reaches the owning board after that stray pagehide.
await context.deliverDirect({ question: "After stray pagehide", answer: "Still captured" });
assert.deepEqual(deliveries.map((d) => d.id), [11]);

// The owning board turning capture OFF still disarms everything.
const off = await send({ type: "TF_ARM_CAPTURE", active: false }, { tab: { id: 11 } });
assert.equal(off.active, false);
assert.equal(saved.tfPinnedBoardTabId, undefined);
assert.equal(aiMessages.filter((m) => m.active === false).length, 2);

// After the owning board is gone, a disarm from any remaining board is valid.
await send({ type: "TF_ARM_CAPTURE", active: true }, { tab: { id: 11 } });
tabs = tabs.filter((t) => t.id !== 11);
await onRemoved(11);
const afterRemoval = await send({ type: "TF_ARM_CAPTURE", active: false }, { tab: { id: 22 } });
assert.equal(afterRemoval.active, false, "a disarm is accepted once the owning board is gone");

console.log("PASS disarming is scoped to the board that owns capture; other ThoughtFlow tabs can no longer stop it");
