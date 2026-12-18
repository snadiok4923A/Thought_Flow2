import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { probeCaptureBridge, getCaptureBridgeInfo, needsExtensionUpdate, extensionDownloadUrl } from "../src/utils/extensionSetup.js";

test("bridge setup recognizes missing, legacy, live, and stale extensions", async () => {
  const attrs = new Map();
  const fakeWindow = new EventTarget();
  fakeWindow.location = { origin: "https://example.test" };
  let answer = true;
  let version;
  fakeWindow.postMessage = (data) => {
    if (!answer) return;
    const event = new Event("message");
    Object.assign(event, { source: fakeWindow, origin: fakeWindow.location.origin,
      data: { source: "thoughtflow-setup-pong", nonce: data.nonce, version } });
    queueMicrotask(() => fakeWindow.dispatchEvent(event));
  };
  globalThis.window = fakeWindow;
  globalThis.document = { documentElement: {
    getAttribute: (name) => attrs.get(name),
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
  } };
  try {
    assert.equal(await probeCaptureBridge(10), false);
    attrs.set("data-thoughtflow-bridge", "ready");
    assert.equal(await probeCaptureBridge(10), true);
    attrs.set("data-thoughtflow-bridge-probe", "1");
    assert.deepEqual(await getCaptureBridgeInfo(10), { connected: true, version: null });
    version = "1.3.2";
    assert.deepEqual(await getCaptureBridgeInfo(10), { connected: true, version: "1.3.2" });
    assert.equal(await probeCaptureBridge(10), true);
    answer = false;
    assert.equal(await probeCaptureBridge(10), false);
    assert.equal(attrs.has("data-thoughtflow-bridge"), false);
    answer = true;
    assert.equal(await probeCaptureBridge(10), true);
    assert.equal(attrs.get("data-thoughtflow-bridge"), "ready");
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test("public ZIP includes the manifest and scripts, excludes tests and hosted credentials", () => {
  execFileSync(process.execPath, ["scripts/build-extension-download.mjs"]);
  const zip = fs.readFileSync("public/StudyFlow.zip");
  const entries = new Map();
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const len = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const dataStart = offset + 30 + nameLen + zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString();
    entries.set(name, zip.subarray(dataStart, dataStart + len));
    offset = dataStart + len;
  }
  assert.equal(zip.readUInt32LE(offset), 0x02014b50);
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), entries.size);
  const prefix = "StudyFlow/";
  const manifest = JSON.parse(entries.get(prefix + "manifest.json").toString());
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "StudyFlow");
  assert.ok(manifest.key, "fixed extension key for one stable identity");
  assert.ok(manifest.content_scripts.some((s) => s.js.includes("content/site-bridge.js")), "QuestionFlow site bridge included");
  assert.ok(manifest.content_scripts.some((s) => s.js.includes("content/qf-chatgpt.js")), "QuestionFlow ChatGPT automation included");
  assert.ok(manifest.content_scripts.some((s) => s.js.includes("content/thoughtflow-bridge.js")), "ThoughtFlow bridge included");
  assert.ok(entries.has(prefix + "qf-background.js"), "QuestionFlow background handlers included");
  assert.ok(entries.has(prefix + "manifest.firefox.json"), "Firefox manifest included");
  const qfZip = fs.readFileSync("../QuestionFlow/public/StudyFlow.zip");
  const hash = (buffer) => createHash("sha256").update(buffer).digest("hex");
  assert.equal(hash(zip), hash(qfZip), "both websites ship the identical StudyFlow.zip");
  assert.equal(fs.existsSync("public/thoughtflow-capture.zip"), false, "old package removed");
  for (const script of [manifest.background.service_worker, ...manifest.content_scripts.flatMap((s) => s.js), manifest.action.default_popup]) {
    assert.ok(entries.has(prefix + script), script);
  }
  assert.ok([...entries.keys()].every((name) => !name.startsWith(prefix + "test/")));
  assert.equal(entries.get(prefix + "hosted-config.js").toString(), 'globalThis.TF_HOSTED_CONFIG = { apiBase: "", token: "" };\n');
});


test("extension update check handles legacy, older, equal, and newer versions", () => {
  for (const [installed, latest, expected] of [
    [null, "1.3.2", true], ["1.3.1", "1.3.2", true],
    ["1.3.2", "1.3.2", false], ["1.3.10", "1.3.2", false],
    ["1.3", "1.3.0", false], ["1.2.99", "1.3.0", true],
    ["invalid", "1.3.2", true], ["1.3.2", "invalid", false],
  ]) assert.equal(needsExtensionUpdate(installed, latest), expected);
  assert.equal(extensionDownloadUrl("/Thought_Flow2/", "1.3.2"), "/Thought_Flow2/StudyFlow.zip?v=1.3.2");
});
