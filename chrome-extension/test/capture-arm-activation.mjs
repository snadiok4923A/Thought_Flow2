// Run: node chrome-extension/test/capture-arm-activation.mjs
// Regression for "the first conversation after turning Chat Capture ON is
// missed": activation must be one event-driven round trip that also wakes and
// initializes already-open AI tabs, and routing must stay on that board.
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
  { id: 42, url: "https://private.example/account", lastAccessed: 3000 },
];
const saved = {};
const aiMessages = [];
const deliveries = [];
let onMessage = null;
let onRemoved = null;

const chrome = {
  alarms: { create() {}, onAlarm: { addListener() {} } },
  runtime: {
    onInstalled: { addListener() {} },
    onMessage: { addListener(fn) { onMessage = fn; } },
  },
  tabs: {
    onUpdated: { addListener() {} },
    onRemoved: { addListener(fn) { onRemoved = fn; } },
    async query() { return [...tabs]; },
    async get(id) {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) throw new Error("tab closed");
      return tab;
    },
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
  scripting: {
    async executeScript({ func }) {
      // Existing engine present on already-open chats.
      if (func) return [{ result: true }];
      return [];
    },
  },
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
    async getSession() { return { enabled: true }; },
    async health() { return { ok: false }; },
  },
};
context.globalThis = context;
vm.runInNewContext(source, context, { filename: "background.js" });

const send = (msg, sender = {}) =>
  new Promise((resolve) => onMessage(msg, sender, resolve));

assert.equal(typeof onRemoved, "function", "board close is observable");

// No board armed yet: published site is the safe default.
assert.equal((await context.findThoughtFlowTab()).id, 22);

// Turning capture ON in thoughtFlow (tab 11) arms it in one message.
const armed = await send({ type: "TF_ARM_CAPTURE", active: true }, { tab: { id: 11 } });
assert.equal(armed.ok, true);
assert.equal(armed.active, true);
assert.equal(armed.tabId, 11);
assert.equal(saved.tfPinnedBoardTabId, 11, "the enabling board owns the destination");

// Already-open AI tabs were woken and told capture is live (no refresh needed);
// unrelated pages are never touched.
const chatgpt = aiMessages.find((m) => m.id === 40);
const gemini = aiMessages.find((m) => m.id === 41);
assert.ok(chatgpt && chatgpt.active === true, "already-open ChatGPT tab armed");
assert.ok(gemini && gemini.active === true, "already-open Gemini tab armed");
assert.ok(!aiMessages.some((m) => m.id === 42), "unrelated site untouched");
assert.ok(armed.aiTabs.some((t) => t.tabId === 40 && t.ready));

// Delivery follows the armed board only.
await context.deliverDirect({ question: "First Q", answer: "First A" });
assert.deepEqual(deliveries, [{ id: 11, question: "First Q" }]);

// A second board that explicitly enables capture becomes the destination.
const other = await send({ type: "TF_ARM_CAPTURE", active: true }, { tab: { id: 22 } });
assert.equal(other.ok, true);
await context.deliverDirect({ question: "Second Q", answer: "Second A" });
assert.deepEqual(deliveries.map((d) => d.id), [11, 22]);

// Closing the armed board invalidates the destination (no capture is lost to
// a dead tab) and falls back to another open ThoughtFlow tab.
tabs = tabs.filter((t) => t.id !== 22);
await onRemoved(22);
assert.equal(saved.tfPinnedBoardTabId, undefined);
assert.equal((await context.findThoughtFlowTab()).id, 11);
await context.deliverDirect({ question: "Third Q", answer: "Third A" });
assert.deepEqual(deliveries.map((d) => d.id), [11, 22, 11]);

// Turning capture OFF stops the AI engines immediately and drops the pin.
const beforeOff = aiMessages.length;
const disarmed = await send({ type: "TF_ARM_CAPTURE", active: false }, { tab: { id: 11 } });
assert.equal(disarmed.ok, true);
assert.equal(disarmed.active, false);
assert.equal(saved.tfPinnedBoardTabId, undefined);
const offMessages = aiMessages.slice(beforeOff);
assert.equal(offMessages.filter((m) => m.active === false).length, 2,
  "both open AI tabs are told to stop");
assert.ok(!offMessages.some((m) => m.active === true), "no engine stays armed");

// Arming without an identifiable board cannot hijack routing.
const orphan = await send({ type: "TF_ARM_CAPTURE", active: true }, {});
assert.equal(orphan.ok, false);
assert.equal(orphan.reason, "no-board-tab");

// Focus switching is gone: nothing can re-target capture except explicit ON.
assert.equal(context.onActivated, undefined);

// The manual destination UI is gone from the popup, and the page never needs
// to know about boards or hosting.
const popupHtml = fs.readFileSync(new URL("../popup/popup.html", import.meta.url), "utf8");
const popupJs = fs.readFileSync(new URL("../popup/popup.js", import.meta.url), "utf8");
assert.doesNotMatch(popupHtml, /boardTarget|Send to/i, "no manual destination dropdown");
assert.doesNotMatch(popupJs, /boardTarget|TF_PIN_BOARD/);
assert.doesNotMatch(popupJs, /GitHub Pages|localhost/, "no hosting jargon in the popup");

console.log("PASS capture ON arms in one round trip, wakes open AI tabs, pins the enabling board, OFF stops capture, close invalidates, popup simplified");
