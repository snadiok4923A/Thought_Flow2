// Real-browser end-to-end test for the AI Chat Capture pipeline.
//
//   node chrome-extension/test/e2e/run-e2e.mjs
//
// What is REAL here: the unpacked extension (MV3 service worker, bridge and AI
// content scripts), real Chrome tabs, real navigation, real extension
// messaging, real timers, and the exact page-side postMessage protocol the
// ThoughtFlow app implements.
// What is simulated: the ChatGPT / Gemini DOM (served at their real hostnames
// by a local HTTPS server via --host-resolver-rules, because signing in to the
// live products is impossible from an automated profile) and the React
// node-creation step (replaced by an ack that records the delivered Q+A).
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, "..", "..");
const DEBUG_PORT = 9411;
const HTTPS_PORT = 8443;

const CHROME_CANDIDATES = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
];

const THOUGHTFLOW = "https://snadiok4923a.github.io/Thought_Flow2/";

// ---------------------------------------------------------------------------
// Page-side protocol (mirrors src/App.jsx + content/thoughtflow-bridge.js)
// ---------------------------------------------------------------------------

const HARNESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>ThoughtFlow harness</title></head>
<body>
<button id="on">Turn capture ON</button>
<button id="off">Turn capture OFF</button>
<pre id="log"></pre>
<script>
window.__e2e = { captures: [], arms: [], bridgeReady: 0, log: [] };
function note(s) { window.__e2e.log.push(s); document.getElementById('log').textContent += s + "\\n"; }

function arm(active) {
  const requestId = 'arm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { window.removeEventListener('message', rec); resolve({ timeout: true }); }, 1500);
    function rec(e) {
      if (e.source !== window) return;
      const d = e.data;
      if (!d || d.source !== 'thoughtflow-capture-armed' || d.requestId !== requestId) return;
      clearTimeout(timer); window.removeEventListener('message', rec); resolve(d.result || null);
    }
    window.addEventListener('message', rec);
    window.postMessage({ source: 'thoughtflow-capture-arm', active: !!active, requestId }, '*');
  });
}

document.getElementById('on').onclick = async () => {
  const started = Date.now();
  const result = await arm(true);
  window.__e2e.arms.push({ active: true, ms: Date.now() - started, result });
  note('ARM ' + JSON.stringify(result));
};
document.getElementById('off').onclick = () => {
  window.__e2e.arms.push({ active: false });
  arm(false);
  note('DISARM');
};

window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const d = e.data;
  if (!d || typeof d.source !== 'string') return;
  if (d.source === 'thoughtflow-bridge-ready') { window.__e2e.bridgeReady++; note('BRIDGE READY'); return; }
  if (d.source !== 'thoughtflow-capture-direct') return;
  const p = d.payload || {};
  window.__e2e.captures.push({ source: p.source, question: p.question, answer: p.answer, fingerprint: p.fingerprint });
  window.postMessage({ source: 'thoughtflow-capture-ack', requestId: d.requestId,
    result: { received: true, created: true } }, '*');
  note('CAPTURED ' + p.source + ' :: ' + String(p.question || '').slice(0, 48));
});
</script></body></html>`;

// ChatGPT markup: [data-message-author-role] + composer as selectors-chatgpt.js expects.
const CHATGPT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>ChatGPT</title></head>
<body><main id="thread"></main>
<form data-chatgpt-composer><div id="prompt-textarea" contenteditable="true" role="textbox"></div>
<button data-testid="send-button" type="button">Send</button></form>
<script>
window.__e2e = { sent: 0 };
window.__ask = function (question, answer, opts) {
  opts = opts || {};
  const box = document.querySelector('#prompt-textarea');
  box.textContent = question;
  box.dispatchEvent(new InputEvent('input', { bubbles: true }));
  document.querySelector('[data-testid="send-button"]').click();
  const thread = document.getElementById('thread');
  const user = document.createElement('article');
  user.setAttribute('data-testid', 'conversation-turn-' + (++window.__e2e.sent));
  user.innerHTML = '<div data-message-author-role="user" data-message-id="u' + Date.now() + '">' +
    '<div class="whitespace-pre-wrap">' + question + '</div></div>';
  thread.appendChild(user);
  const assist = document.createElement('article');
  assist.setAttribute('data-testid', 'conversation-turn-' + (++window.__e2e.sent));
  const body = document.createElement('div');
  body.setAttribute('data-message-author-role', 'assistant');
  body.setAttribute('data-message-id', 'a' + Date.now());
  body.innerHTML = '<div class="markdown"></div>';
  assist.appendChild(body);
  thread.appendChild(assist);
  if (opts.streaming !== false) {
    const stop = document.createElement('button');
    stop.setAttribute('data-testid', 'stop-button');
    stop.textContent = 'Stop';
    document.body.appendChild(stop);
    window.__stop = stop;
  }
  const md = body.querySelector('.markdown');
  md.textContent = answer.slice(0, 20);
  window.__md = md;
  box.textContent = '';
};
window.__finish = function (answer) {
  window.__md = window.__md || document.querySelector('.markdown');
  window.__md.textContent = answer;
  if (window.__stop) { window.__stop.remove(); window.__stop = null; }
};
</script></body></html>`;

const GEMINI_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Gemini</title></head>
<body><div id="thread"></div>
<div id="composer"><div contenteditable="true" role="textbox"></div>
<button aria-label="Send message" type="button">Send</button></div>
<script>
window.__e2e = { sent: 0 };
window.__ask = function (question, answer, opts) {
  opts = opts || {};
  const box = document.querySelector('#composer [contenteditable="true"]');
  box.textContent = question;
  box.dispatchEvent(new InputEvent('input', { bubbles: true }));
  document.querySelector('#composer button').click();
  const thread = document.getElementById('thread');
  const q = document.createElement('user-query');
  q.innerHTML = '<div class="query-text"><p class="query-text-line">' + question + '</p></div>';
  thread.appendChild(q);
  const r = document.createElement('model-response');
  r.innerHTML = '<div class="model-response-text"></div>';
  thread.appendChild(r);
  window.__body = r.querySelector('.model-response-text');
  window.__body.textContent = answer.slice(0, 20);
  if (opts.streaming !== false) {
    const stop = document.createElement('button');
    stop.setAttribute('aria-label', 'Stop response');
    stop.textContent = 'Stop';
    document.body.appendChild(stop);
    window.__stop = stop;
  }
  box.textContent = '';
};
window.__finish = function (answer) {
  window.__body.textContent = answer;
  if (window.__stop) { window.__stop.remove(); window.__stop = null; }
};
</script></body></html>`;

function routeFor(host, pathname) {
  if (host === "snadiok4923a.github.io" && pathname.startsWith("/Thought_Flow2")) return HARNESS_HTML;
  if (host === "chatgpt.com" || host === "chat.openai.com") return CHATGPT_HTML;
  if (host === "gemini.google.com") return GEMINI_HTML;
  return null;
}

// ---------------------------------------------------------------------------
// Local HTTPS mock server (real navigation → content scripts really inject)
// ---------------------------------------------------------------------------

function makeCert(dir) {
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const openssl = process.platform === "win32" ? "openssl.exe" : "openssl";
  execFileSync(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

async function startServer(dir) {
  const server = https.createServer(makeCert(dir), (req, res) => {
    const host = String(req.headers.host || "").split(":")[0];
    const pathname = req.url.split("?")[0];
    const html = routeFor(host, pathname);
    if (!html) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(HTTPS_PORT, "127.0.0.1", resolve));
  return server;
}

// ---------------------------------------------------------------------------
// Minimal CDP client (Node has a global WebSocket)
// ---------------------------------------------------------------------------

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      for (const fn of this.listeners) fn(msg);
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(method + " timed out"));
        }
      }, 20000);
    });
  }
  on(fn) { this.listeners.add(fn); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) { last = err.message; }
    await sleep(150);
  }
  throw new Error("timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) if (fs.existsSync(candidate)) return candidate;
  throw new Error("No Chrome/Edge binary found");
}

async function openTab(browser, url) {
  const { targetId } = await browser.send("Target.createTarget", { url });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.send("Runtime.enable", {}, sessionId);
  return { targetId, sessionId };
}

async function evaluate(browser, sessionId, expression) {
  const res = await browser.send("Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true,
  }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text + " " +
      (res.exceptionDetails.exception?.description || ""));
  }
  return res.result.value;
}

async function main() {
  const chrome = findChrome();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tf-e2e-"));
  const server = await startServer(profile);
  const child = spawn(chrome, [
    "--headless=new",
    "--remote-debugging-port=" + DEBUG_PORT,
    "--user-data-dir=" + path.join(profile, "profile"),
    "--host-resolver-rules=" +
      "MAP chatgpt.com 127.0.0.1:" + HTTPS_PORT + "," +
      "MAP chat.openai.com 127.0.0.1:" + HTTPS_PORT + "," +
      "MAP gemini.google.com 127.0.0.1:" + HTTPS_PORT + "," +
      "MAP snadiok4923a.github.io 127.0.0.1:" + HTTPS_PORT,
    "--ignore-certificate-errors",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });

  const cleanup = () => {
    try { child.kill(); } catch { /* gone */ }
    try { server.close(); } catch { /* gone */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked */ }
  };
  process.on("exit", cleanup);

  const failures = [];
  try {
    const version = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      return res.ok ? res.json() : null;
    }, 20000, "chrome devtools");
    const browser = await CDP.connect(version.webSocketDebuggerUrl);
    await browser.send("Target.setDiscoverTargets", { discover: true });
    // Chrome 137+ ignores --load-extension; the CDP Extensions domain still loads unpacked extensions.
    const loaded = await browser.send("Extensions.loadUnpacked", { path: extDir });
    const extensionId = loaded.id;
    console.log("ok   extension loaded unpacked:", extensionId);
    await sleep(1500);

    // ---- 1. ThoughtFlow board (page-side protocol of src/App.jsx) ----
    const board = await openTab(browser, THOUGHTFLOW);
    await waitFor(() => evaluate(browser, board.sessionId,
      "document.readyState === 'complete' && !!window.__e2e"), 20000, "board page");
    // Extension smoke: is our extension loaded and can it inject at all?
    const { targetInfos: bootTargets } = await browser.send("Target.getTargets");
    const bootWorker = bootTargets.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
    if (bootWorker) {
      const { sessionId: swSession } = await browser.send("Target.attachToTarget", { targetId: bootWorker.targetId, flatten: true });
      const info = await evaluate(browser, swSession, `(async () => {
        const m = chrome.runtime.getManifest();
        const tabs = await chrome.tabs.query({});
        const tf = tabs.find((t) => (t.url || '').includes('Thought_Flow2'));
        let injected = 'no-tab';
        if (tf) {
          try { await chrome.scripting.executeScript({ target: { tabId: tf.id }, files: ['content/thoughtflow-bridge.js'] }); injected = 'ok'; }
          catch (e) { injected = 'error: ' + e.message; }
        }
        return JSON.stringify({ keys: Object.keys(m), name: m.name, version: m.version, blocks: (m.content_scripts || []).length, tabs: tabs.map((t) => t.url), injected });
      })()`);
      console.log("     extension smoke:", info);
      await sleep(800);
    } else {
      console.log("     extension smoke: our service worker is not running");
    }
    await waitFor(() => evaluate(browser, board.sessionId, "window.__e2e.bridgeReady"), 15000, "bridge ready");
    console.log("ok   bridge content script injected into the ThoughtFlow board");

    // ---- 2. An AI tab that already exists BEFORE capture is turned ON ----
    const chatgpt = await openTab(browser, "https://chatgpt.com/");
    await waitFor(() => evaluate(browser, chatgpt.sessionId,
      "document.readyState === 'complete' && typeof window.__ask === 'function'"), 20000, "chatgpt page");
    await sleep(1500);
    console.log("ok   existing ChatGPT tab opened before arming");

    // ---- 3. Website ON → single arm round trip ----
    await evaluate(browser, board.sessionId, "document.getElementById('on').click()");
    const arm = await waitFor(async () => {
      const arms = await evaluate(browser, board.sessionId, "window.__e2e.arms");
      return arms && arms.length ? arms[0] : null;
    }, 8000, "arm acknowledgement");
    console.log("     arm result:", JSON.stringify(arm));
    if (!arm.result || arm.result.ok !== true) failures.push("ON did not acknowledge success: " + JSON.stringify(arm));

    // ---- 4. First live question on the already-open ChatGPT tab ----
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('What is a linked list?', 'A linked list is a chain of nodes linked by pointers. It allows insertion at a known position.')");
    await sleep(700);
    await evaluate(browser, chatgpt.sessionId,
      "window.__finish('A linked list is a chain of nodes linked by pointers. It allows O(1) insertion at a known position, and access is O(n).')");
    const first = await waitFor(async () => {
      const c = await evaluate(browser, board.sessionId, "window.__e2e.captures");
      return c && c.length ? c : null;
    }, 20000, "first ChatGPT capture");
    console.log("     delivered:", JSON.stringify(first[0]));
    if (first[0].source !== "chatgpt") failures.push("wrong source tag: " + first[0].source);
    if (!/linked list/i.test(first[0].question || "")) failures.push("wrong question delivered");
    if (!/O\(n\)/.test(first[0].answer || "")) failures.push("answer was not the complete final text: " + first[0].answer);

    // ---- 5. Consecutive conversation on the same ChatGPT tab ----
    await evaluate(browser, chatgpt.sessionId,
      "history.pushState({}, '', '/c/second-conversation'); document.getElementById('thread').innerHTML = '';");
    await sleep(600);
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('Explain a binary tree.', 'A binary tree is a tree where each node has at most two children.')");
    await sleep(700);
    await evaluate(browser, chatgpt.sessionId,
      "window.__finish('A binary tree is a tree where each node has at most two children, called left and right.')");
    const second = await waitFor(async () => {
      const c = await evaluate(browser, board.sessionId, "window.__e2e.captures");
      return c && c.length >= 2 ? c : null;
    }, 20000, "second ChatGPT capture");
    if (!/binary tree/i.test(second[1].question || "")) failures.push("consecutive conversation not captured: " + JSON.stringify(second[1]));

    // ---- 6. A Gemini tab opened AFTER capture was armed ----
    const gemini = await openTab(browser, "https://gemini.google.com/app/1");
    await waitFor(() => evaluate(browser, gemini.sessionId,
      "document.readyState === 'complete' && typeof window.__ask === 'function'"), 20000, "gemini page");
    await sleep(1500);
    await evaluate(browser, gemini.sessionId,
      "window.__ask('What is a stack?', 'A stack is a last-in-first-out data structure.')");
    await sleep(700);
    await evaluate(browser, gemini.sessionId,
      "window.__finish('A stack is a last-in-first-out data structure with push and pop operations.')");
    const third = await waitFor(async () => {
      const c = await evaluate(browser, board.sessionId, "window.__e2e.captures");
      return c && c.length >= 3 ? c : null;
    }, 20000, "first Gemini capture (new tab)");
    if (third[2].source !== "gemini") failures.push("wrong Gemini source: " + third[2].source);
    if (!/stack/i.test(third[2].question || "")) failures.push("Gemini question wrong");
    if (!/push and pop/.test(third[2].answer || "")) failures.push("Gemini answer truncated: " + third[2].answer);

    // ---- 7. Gemini consecutive conversation ----
    await evaluate(browser, gemini.sessionId,
      "history.pushState({}, '', '/app/2'); document.getElementById('thread').innerHTML = '';");
    await sleep(600);
    await evaluate(browser, gemini.sessionId,
      "window.__ask('What is a queue?', 'A queue is first-in-first-out.')");
    await sleep(700);
    await evaluate(browser, gemini.sessionId,
      "window.__finish('A queue is a first-in-first-out data structure with enqueue and dequeue.')");
    await waitFor(async () => {
      const c = await evaluate(browser, board.sessionId, "window.__e2e.captures");
      return c && c.length >= 4 ? c : null;
    }, 20000, "second Gemini capture");

    // ---- 8. OFF stops capture ----
    await evaluate(browser, board.sessionId, "document.getElementById('off').click()");
    await sleep(800);
    await evaluate(browser, chatgpt.sessionId,
      "history.pushState({}, '', '/c/while-off'); document.getElementById('thread').innerHTML = '';");
    await sleep(400);
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('Should not be captured.', 'This answer must never reach the board.')");
    await sleep(500);
    await evaluate(browser, chatgpt.sessionId, "window.__finish('This answer must never reach the board.')");
    await sleep(6000);
    const afterOff = await evaluate(browser, board.sessionId, "window.__e2e.captures");
    if (afterOff.length !== 4) failures.push("capture continued while OFF (count=" + afterOff.length + ")");

    const pageLog = await evaluate(browser, board.sessionId, "window.__e2e.log");
    console.log("     page protocol log:", JSON.stringify(pageLog));

    // ---- 9. Extension diagnostics: which stage reported what ----
    const { targetInfos } = await browser.send("Target.getTargets");
    const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
    if (worker) {
      const { sessionId } = await browser.send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
      await sleep(300);
      const events = await evaluate(browser, sessionId,
        "new Promise((r) => chrome.storage.local.get('tfDebugLog', (v) => r((v.tfDebugLog || []).map((e) => e.e + (e.d ? ':' + e.d : '')))))");
      console.log("     worker events:", JSON.stringify(events));
    } else {
      console.log("     worker events: service worker target not found");
    }

    if (failures.length) {
      console.error("\nFAILURES:");
      for (const f of failures) console.error(" - " + f);
      process.exitCode = 1;
    } else {
      console.log("\nPASS real-browser pipeline: ON arms, existing tab captures, consecutive conversations capture, new Gemini tab captures, OFF stops");
    }
  } catch (error) {
    console.error("E2E ERROR:", error.message);
    if (stderr) console.error(stderr.split("\n").filter(Boolean).slice(-6).join("\n"));
    process.exitCode = 1;
  } finally {
    cleanup();
  }
}

main();
