// Run: node chrome-extension/test/two-board-routing.mjs
// Both localhost and GitHub Pages open. Captures must go to the board whose
// panel the user last turned ON — never the first tabs.query() result, and
// never re-targeted by focusing another ThoughtFlow tab.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../background.js", import.meta.url), "utf8");
const local = "http://localhost:5173/Thought_Flow2/";
const hosted = "https://snadiok4923a.github.io/Thought_Flow2/";
let tabs = [
  { id: 11, url: local, lastAccessed: 2000 },
  { id: 22, url: hosted, lastAccessed: 1000 },
];
const saved = {};
const deliveries = [];
let onMessage;
let onRemoved;
const chrome = {
  alarms: { create() {}, onAlarm: { addListener() {} } },
  runtime: {
    onInstalled: { addListener() {} },
    onMessage: { addListener(fn) { onMessage = fn; } },
  },
  tabs: {
    onUpdated: { addListener() {} },
    onRemoved: { addListener(fn) { onRemoved = fn; } },
    async get(id) { const t = tabs.find((tab) => tab.id === id); if (!t) throw Error("tab closed"); return t; },
    async query() { return [...tabs]; },
    async sendMessage(id, msg) {
      if (msg.type === "TF_CAPTURE_DIRECT") {
        deliveries.push({ id, question: msg.payload.question });
        return { received: true, created: true };
      }
      if (msg.type === "TF_GET_PANEL_STATE") {
        return { open: true, enabled: true, hasStartNode: true };
      }
      if (msg.type === "TF_CAPTURE_SESSION") {
        return { ok: true, active: msg.active, platform: "test" };
      }
      return { received: true };
    },
  },
  scripting: { async executeScript() {} },
  storage: {
    session: {
      async get(key) {
        if (key === null) return { ...saved };
        if (typeof key === "string") return { [key]: saved[key] };
        return Object.assign({}, key, saved);
      },
      async set(patch) { Object.assign(saved, patch); },
      async remove(key) { delete saved[key]; },
    },
    local: {
      async get() { return { capturedCount: 0 }; },
      async set() {},
    },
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
    async getSession() { return { enabled: true, rootNodeId: "root" }; },
    async health() { return { ok: false }; },
  },
};
context.globalThis = context;
vm.runInNewContext(source, context, { filename: "background.js" });
assert.equal(typeof context.findThoughtFlowTab, "function");
assert.equal(typeof context.deliverDirect, "function");

const send = (msg, sender = {}) => new Promise((resolve) => onMessage(msg, sender, resolve));

// Initial state: with nothing armed, prefer the published site rather than
// silently hijacking whichever tab Chrome returned first.
assert.equal((await context.findThoughtFlowTab()).id, 22);

// Turning capture ON in the hosted board arms exactly that tab.
const armedHosted = await send({ type: "TF_ARM_CAPTURE", active: true }, { tab: { id: 22 } });
assert.equal(armedHosted.ok, true);
assert.equal(armedHosted.tabId, 22);
assert.equal(saved.tfPinnedBoardTabId, 22);
await context.deliverDirect({ question: "New Q", answer: "New A" });
assert.deepEqual(deliveries, [{ id: 22, question: "New Q" }]);

// Health / popup must display the actual selected board.
const health = await new Promise((resolve) => onMessage({ type: "TF_HEALTH" }, {}, resolve));
assert.equal(health.connected, true);
assert.equal(health.target, "GitHub Pages");

// Turning capture ON in the other board is an explicit re-target.
const armedLocal = await send({ type: "TF_ARM_CAPTURE", active: true }, { tab: { id: 11 } });
assert.equal(armedLocal.ok, true);
assert.equal((await context.findThoughtFlowTab()).id, 11);
await context.deliverDirect({ question: "Second Q", answer: "Second A" });
assert.deepEqual(deliveries.map((x) => x.id), [22, 11]);

// Focus changes never re-target capture: there is no focus listener at all.
assert.equal(context.onActivated, undefined);
assert.equal((await context.findThoughtFlowTab()).id, 11, "still the armed board");

// If the armed board closes, the pin is invalidated and another open board
// receives the next capture instead of a dead tab.
tabs = tabs.filter((x) => x.id !== 11);
await onRemoved(11);
assert.equal(saved.tfPinnedBoardTabId, undefined);
assert.equal((await context.findThoughtFlowTab()).id, 22);
await context.deliverDirect({ question: "Third Q", answer: "Third A" });
assert.deepEqual(deliveries.map((x) => x.id), [22, 11, 22]);

// Turning capture OFF leaves no destination behind.
const disarmed = await send({ type: "TF_ARM_CAPTURE", active: false }, { tab: { id: 22 } });
assert.equal(disarmed.ok, true);
assert.equal(saved.tfPinnedBoardTabId, undefined);

// Legacy explicit pin (older popup / diagnostics) still works, one board only.
tabs = [
  { id: 11, url: local, lastAccessed: 500 },
  { id: 22, url: hosted, lastAccessed: 1500 },
];
const pinned = await send({ type: "TF_PIN_BOARD", tabId: 11 });
assert.equal(pinned.ok, true);
assert.equal((await context.findThoughtFlowTab()).id, 11);
const choices = await send({ type: "TF_LIST_BOARDS" });
assert.equal(choices.tabs.length, 2);
assert.equal(choices.pinnedId, 11);
assert.equal(choices.targetId, 11);
await send({ type: "TF_PIN_BOARD", tabId: null });
assert.equal((await context.findThoughtFlowTab()).id, 22);

// Browser/session restarts: prefer hosted when no selection exists, not
// arbitrary tab order.
tabs = [
  { id: 11, url: local, lastAccessed: 500 },
  { id: 22, url: hosted, lastAccessed: 1500 },
];
delete saved.tfPinnedBoardTabId;
assert.equal((await context.findThoughtFlowTab()).id, 22);
tabs.reverse();
assert.equal((await context.findThoughtFlowTab()).id, 22);

// One destination per Q+A, never duplicate writes to all open boards.
assert.equal(deliveries.length, 3);

console.log("PASS armed board owns routing, focus never re-targets, closed-tab fallback, health target, no fanout");
