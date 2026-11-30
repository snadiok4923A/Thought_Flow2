// Run: node chrome-extension/test/bridge-arm-relay.mjs
// The website's Chat Capture ON/OFF must reach the background in one round
// trip (no polling), and leaving the page must invalidate the destination.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(
  new URL("../content/thoughtflow-bridge.js", import.meta.url),
  "utf8"
);

const posted = [];
const pageListeners = new Map();
const runtimeMessages = [];
let onMessage = null;
let armResult = { ok: true, active: true, tabId: 5 };

const addListener = (type, fn) => {
  pageListeners.set(type, (pageListeners.get(type) || []).concat(fn));
};
const fire = (type, event) => {
  for (const fn of pageListeners.get(type) || []) fn(event);
};

const ctx = {
  setTimeout() { return 1; },
  clearTimeout() {},
  Date,
  JSON,
  Map,
  window: {
    location: { origin: "http://localhost:5173" },
    postMessage(message) { posted.push(message); },
    addEventListener: addListener,
  },
  document: {
    documentElement: { setAttribute() {}, removeAttribute() {} },
  },
  chrome: {
    runtime: {
      id: "test-extension",
      onMessage: { addListener(fn) { onMessage = fn; } },
      sendMessage(message, cb) {
        runtimeMessages.push(message);
        if (cb) cb(armResult);
      },
    },
  },
};
ctx.globalThis = ctx;
vm.runInNewContext(source, ctx);

assert.equal(typeof onMessage, "function");
assert.ok(posted.some((m) => m.source === "thoughtflow-bridge-ready"));

// Turn capture ON in the website → one message to the background, ack to page.
const page = ctx.window;
fire("message", {
  source: page,
  data: { source: "thoughtflow-capture-arm", requestId: "arm-1", active: true },
});
assert.equal(runtimeMessages.at(-1).type, "TF_ARM_CAPTURE");
assert.equal(runtimeMessages.at(-1).active, true);
const armed = posted.find((m) => m.source === "thoughtflow-capture-armed" && m.requestId === "arm-1");
assert.ok(armed, "the page receives an acknowledgement");
assert.equal(armed.result.ok, true);

// Turning it OFF is forwarded the same way.
fire("message", {
  source: page,
  data: { source: "thoughtflow-capture-arm", requestId: "arm-2", active: false },
});
assert.equal(runtimeMessages.at(-1).type, "TF_ARM_CAPTURE");
assert.equal(runtimeMessages.at(-1).active, false);

// A dead extension context answers honestly instead of hanging the panel.
delete ctx.chrome.runtime.id;
fire("message", {
  source: page,
  data: { source: "thoughtflow-capture-arm", requestId: "arm-3", active: true },
});
const failed = posted.find((m) => m.requestId === "arm-3");
assert.equal(failed.result.ok, false);
assert.equal(failed.result.reason, "extension-unavailable");
ctx.chrome.runtime.id = "test-extension";

// Leaving the page disarms capture, so a stale board cannot receive a capture
// meant for a panel that is gone.
const before = runtimeMessages.length;
fire("pagehide");
assert.equal(runtimeMessages.at(-1).type, "TF_ARM_CAPTURE");
assert.equal(runtimeMessages.at(-1).active, false);
assert.equal(runtimeMessages.length, before + 1);

// bfcache restore announces readiness again so the app can re-arm.
const readyCount = posted.filter((m) => m.source === "thoughtflow-bridge-ready").length;
fire("pageshow", { persisted: true });
assert.equal(
  posted.filter((m) => m.source === "thoughtflow-bridge-ready").length,
  readyCount + 1
);
fire("pageshow", { persisted: false });
assert.equal(
  posted.filter((m) => m.source === "thoughtflow-bridge-ready").length,
  readyCount + 1,
  "a normal load is not re-announced"
);

// Messages from other frames are ignored.
const beforeForeign = runtimeMessages.length;
fire("message", {
  source: {},
  data: { source: "thoughtflow-capture-arm", requestId: "arm-x", active: true },
});
assert.equal(runtimeMessages.length, beforeForeign);

console.log("PASS bridge arms/disarms in one round trip, acks the page, disarms on pagehide, re-arms after bfcache");
