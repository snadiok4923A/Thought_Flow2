// Run: node chrome-extension/test/completion-triggered-delivery.mjs
// Live capture must deliver as soon as the platform reports the answer is
// finished ("stop generating" disappears) instead of always waiting for the
// conservative no-signal window, and it must never deliver mid-stream.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const coreSource = fs.readFileSync(
  new URL("../content/capture-core.js", import.meta.url),
  "utf8"
);

let now = 1000;
let nextId = 0;
const timers = new Map();
let mutate = null;
const sent = [];
const logs = [];
let messages = [];
let streaming = false;
let sentAt = 0;

const schedule = (fn, delay) => {
  const id = ++nextId;
  timers.set(id, { fn, at: now + delay });
  return id;
};
function advance(ms) {
  const until = now + ms;
  for (let i = 0; i < 20000; i++) {
    const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at);
    if (!due.length) break;
    const [id, task] = due[0];
    timers.delete(id);
    now = task.at;
    task.fn();
  }
  now = until;
}

const events = new Map();
function type(text) {
  const target = { closest() { return { value: text }; } };
  for (const cb of events.get("input") || []) cb({ target });
}

const ctx = {
  document: {
    documentElement: {},
    hidden: false,
    addEventListener(kind, cb) {
      if (!events.has(kind)) events.set(kind, []);
      events.get(kind).push(cb);
    },
    querySelector() { return null; },
  },
  location: { host: "chatgpt.com" },
  sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  Date: { now: () => now },
  MutationObserver: class {
    constructor(cb) { mutate = cb; }
    observe() {}
  },
  setTimeout: schedule,
  clearTimeout(id) { timers.delete(id); },
  setInterval() {},
  TFDebug: { log(event, detail) { logs.push({ event, detail }); } },
  chrome: {
    storage: {
      local: { get(_k, cb) { cb({ tfSeen: [] }); }, set() {} },
      sync: { get(_k, cb) { cb({ captureEnabled: true, stabilityMs: 2000 }); } },
      onChanged: { addListener() {} },
    },
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        if (msg.type === "TF_TRY_SEND") {
          sent.push(msg.payload);
          sentAt = now;
        }
        cb({ accepted: true });
      },
    },
  },
};
ctx.globalThis = ctx;
vm.runInNewContext(coreSource, ctx);
ctx.TFCapture.start({
  platform: "chatgpt",
  label: "ChatGPT",
  isSupportedPage: () => true,
  collectMessages() { return messages.map((m) => ({ ...m })); },
  getConversationId() { return "conv-1"; },
  isStreaming: () => streaming,
  probeStrategy: () => "test",
});

const question = "Write a Python function that flattens nested lists.";
const partial = "Here is a short Python function:";
const complete = [
  "Here is a short Python function:",
  "",
  "```python",
  "def flatten(items):",
  "    out = []",
  "    for item in items:",
  "        if isinstance(item, list):",
  "            out.extend(flatten(item))",
  "        else:",
  "            out.append(item)",
  "    return out",
  "```",
  "",
  "| Input | Output |",
  "| --- | --- |",
  "| [1,[2,[3]]] | [1,2,3] |",
].join("\n");

// Baseline: empty conversation.
advance(200);
assert.equal(sent.length, 0);

// The question is submitted; the answer starts streaming.
type(question);
streaming = true;
messages = [
  { role: "user", text: question, id: "u1" },
  { role: "assistant", text: partial, id: "a1" },
];
mutate();
advance(5000);
assert.equal(sent.length, 0, "a streaming answer is never delivered yet");

// The answer grows while still streaming — still nothing.
const grown = partial + "\n\n```python\ndef flatten(items):\n    ...\n```";
messages[1] = { role: "assistant", text: grown, id: "a1" };
mutate();
advance(5000);
assert.equal(sent.length, 0, "growth during streaming is not a delivery");

// Platform reports completion → short settle, then a fast delivery.
messages[1] = { role: "assistant", text: complete, id: "a1" };
streaming = false;
mutate();
const completionAt = now;
advance(600);
assert.equal(sent.length, 0, "a brief post-stream settle is still respected");

advance(1400);
assert.equal(sent.length, 1, "the finished answer is delivered after the short settle");
const latency = sentAt - completionAt;
assert.ok(latency <= 1000, `delivery after genuine completion should be sub-second, took ${latency} ms`);

assert.equal(sent[0].question, question);
assert.equal(sent[0].answer, complete, "the complete answer is delivered, not the streamed fragment");
assert.ok(sent[0].answer.includes("out.extend(flatten(item))"), "code block preserved");
assert.ok(sent[0].answer.includes("| Input | Output |"), "table preserved");
assert.ok(sent[0].answer.includes("```"), "fences preserved");
const fp = sent[0].fingerprint;
assert.ok(logs.some((l) => l.event === "stream-complete"));

// Re-rendering the finished turn must not re-deliver.
mutate();
advance(20000);
assert.equal(sent.length, 1, "no duplicate node for the same completed turn");

// A late token after delivery updates the SAME turn, never a second node.
messages[1] = { role: "assistant", text: complete + "\n\nEdge cases: cyclic input.", id: "a1" };
mutate();
advance(20000);
assert.equal(sent.length, 2);
assert.equal(sent[1].fingerprint, fp, "same conversation turn → same node update");
assert.ok(sent[1].answer.includes("Edge cases: cyclic input."));

// Diagnostics never contain conversation text.
for (const entry of logs) {
  assert.doesNotMatch(String(entry.detail || ""), /flatten|cyclic|Python function/);
}

console.log(`MEASURED completion → delivery: ${latency} ms`);
console.log("PASS streaming answers wait, completion delivers the complete Q+A in under a second, rerender and growth reuse one turn");
