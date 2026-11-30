// Real-app end-to-end test: the ACTUAL built ThoughtFlow app (dist/) served at
// its real origin, the real unpacked extension, real ChatGPT/Gemini DOM shapes.
// This exercises the whole chain down to node creation:
//   website ON → bridge → background → session → content script → detection →
//   TF_TRY_SEND → background → bridge → React handler → node.
//
//   node chrome-extension/test/e2e/run-e2e-app.mjs
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = process.env.TF_EXT_DIR ? path.resolve(process.env.TF_EXT_DIR) : path.resolve(here, "..", "..");
const distDir = path.resolve(here, "..", "..", "..", "dist");
const DEBUG_PORT = 9413;
const HTTPS_PORT = 8444;

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const THOUGHTFLOW = "https://snadiok4923a.github.io/Thought_Flow2/";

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

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

function makeCert(dir) {
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

async function startServer(dir) {
  const server = https.createServer(makeCert(dir), (req, res) => {
    const host = String(req.headers.host || "").split(":")[0];
    const pathname = decodeURIComponent(req.url.split("?")[0]);
    if (host === "chatgpt.com" || host === "chat.openai.com") {
      res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
      res.end(CHATGPT_HTML);
      return;
    }
    if (host === "gemini.google.com") {
      res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
      res.end(GEMINI_HTML);
      return;
    }
    let rel = pathname.replace(/^\/Thought_Flow2\/?/, "");
    if (!rel || rel.endsWith("/")) rel = "index.html";
    let file = path.join(distDir, rel);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(distDir, "index.html");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(HTTPS_PORT, "127.0.0.1", resolve));
  return server;
}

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
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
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
    await sleep(200);
  }
  throw new Error("timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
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
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  }
  return res.result.value;
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tf-app-e2e-"));
  const server = await startServer(profile);
  const child = spawn(CHROME, [
    "--headless=new",
    "--remote-debugging-port=" + DEBUG_PORT,
    "--user-data-dir=" + path.join(profile, "profile"),
    "--host-resolver-rules=" +
      "MAP chatgpt.com 127.0.0.1:" + HTTPS_PORT + "," +
      "MAP chat.openai.com 127.0.0.1:" + HTTPS_PORT + "," +
      "MAP gemini.google.com 127.0.0.1:" + HTTPS_PORT + "," +
      "MAP snadiok4923a.github.io 127.0.0.1:" + HTTPS_PORT,
    "--ignore-certificate-errors",
    "--no-first-run", "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--window-size=1400,900",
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
    const pageErrors = [];
    try {
      const version = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      return res.ok ? res.json() : null;
      }, 20000, "chrome devtools");
    const browser = await CDP.connect(version.webSocketDebuggerUrl);
    await browser.send("Target.setDiscoverTargets", { discover: true });

    // ---- ChatGPT tab opened BEFORE the extension even exists (install/update case) ----
    const chatgpt = await openTab(browser, "https://chatgpt.com/");
    await waitFor(() => evaluate(browser, chatgpt.sessionId,
      "document.readyState === 'complete' && typeof window.__ask === 'function'"), 20000, "chatgpt");
    const loaded = await browser.send("Extensions.loadUnpacked", { path: extDir });
    const extensionId = loaded.id;
    await sleep(1200);

    // ---- Real ThoughtFlow app ----
    const board = await openTab(browser, THOUGHTFLOW);
    browser.on((msg) => {
      if (msg.sessionId !== board.sessionId) return;
      if (msg.method === "Runtime.exceptionThrown") {
        pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        pageErrors.push(msg.params.args.map((a) => a.value || a.description || "").join(" "));
      }
    });
    await waitFor(() => evaluate(browser, board.sessionId,
      "document.readyState === 'complete' && !!document.querySelector('input[placeholder^=\"Try typing\"]')"), 25000, "app welcome");

    // Start a board: type a concept and submit (root node becomes active).
    await evaluate(browser, board.sessionId, `(() => {
      const input = document.querySelector('input[placeholder^="Try typing"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Data Structures');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('form button[type="submit"]').click();
      return true;
    })()`);
    await waitFor(() => evaluate(browser, board.sessionId, "document.querySelectorAll('[id^=\"node-\"]').length >= 1"), 10000, "root node");

    // Turn Chat Capture ON through the real panel button.
    await waitFor(() => evaluate(browser, board.sessionId,
      "!!document.querySelector('[aria-label=\"Turn AI Capture on\"]')"), 10000, "capture panel");
    await evaluate(browser, board.sessionId, "document.querySelector('[aria-label=\"Turn AI Capture on\"]').click()");
    const onState = await waitFor(() => evaluate(browser, board.sessionId, `(() => {
      const off = document.querySelector('[aria-label="Turn AI Capture off"]');
      if (!off) return null;
      const panel = off.closest('.fixed');
      return { enabled: true, text: panel ? panel.innerText.replace(/\\s+/g, ' ').trim() : '' };
    })()`), 10000, "capture ON");
    console.log("ok   real panel enabled:", JSON.stringify(onState));

    const nodeCount = () => evaluate(browser, board.sessionId, "document.querySelectorAll('[id^=\"node-\"]').length");
    const nodeTitles = () => evaluate(browser, board.sessionId,
      "Array.from(document.querySelectorAll('[id^=\"node-\"]')).map((n) => (n.innerText || '').split('\\n')[0].trim())");
    const before = await nodeCount();
    console.log("     root node count:", before);

    // ---- 1. First question on the pre-existing ChatGPT tab ----
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('What is a linked list?', 'A linked list is a chain of nodes linked by pointers.')");
    await sleep(800);
    await evaluate(browser, chatgpt.sessionId,
      "window.__finish('A linked list is a chain of nodes linked by pointers, with O(1) insertion and O(n) access.')");
    let captured = false;
    try {
      await waitFor(async () => (await nodeCount()) > before, 20000, "node from ChatGPT");
      captured = true;
    } catch { /* reported below */ }
    const titles1 = await nodeTitles();
    console.log("     titles after ChatGPT question:", JSON.stringify(titles1), "panel:", JSON.stringify(await evaluate(browser, board.sessionId, "document.querySelector('.fixed.bottom-4.left-4')?.innerText.replace(/\\s+/g,' ').slice(0,180)")));
    if (!captured) failures.push("ChatGPT conversation did not create a node");

    // ---- 1b. ChatGPT's / → /c/<id> route change DURING the answer ----
    await evaluate(browser, chatgpt.sessionId,
      "history.pushState({}, '', '/c/mid-stream'); document.getElementById('thread').innerHTML = '';");
    await sleep(500);
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('What is a graph?', 'A graph is a set of nodes and edges.') ");
    await sleep(300);
    // The conversation id changes while the answer is still streaming.
    await evaluate(browser, chatgpt.sessionId, "history.pushState({}, '', '/c/mid-stream-id-42')");
    await sleep(700);
    await evaluate(browser, chatgpt.sessionId,
      "window.__finish('A graph is a set of nodes connected by edges, directed or undirected.') ");
    const midStreamOk = await waitFor(async () => (await nodeCount()) > before + 1, 20000, "mid-stream route change node")
      .then(() => true).catch(() => false);
    if (!midStreamOk) failures.push("a conversation id change during streaming lost the first answer");

    // ---- 2. Consecutive conversation on the same ChatGPT tab ----
    await evaluate(browser, chatgpt.sessionId,
      "history.pushState({}, '', '/c/second'); document.getElementById('thread').innerHTML = '';");
    await sleep(700);
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('Explain a binary tree.', 'A binary tree has at most two children per node.')");
    await sleep(800);
    await evaluate(browser, chatgpt.sessionId,
      "window.__finish('A binary tree has at most two children per node, called left and right.')");
    const secondOk = await waitFor(async () => (await nodeCount()) > before + 1, 20000, "second node")
      .then(() => true).catch(() => false);
    if (!secondOk) failures.push("consecutive ChatGPT conversation did not create a node");

    // ---- 3. New Gemini tab, opened after arming ----
    const gemini = await openTab(browser, "https://gemini.google.com/app/1");
    await waitFor(() => evaluate(browser, gemini.sessionId,
      "document.readyState === 'complete' && typeof window.__ask === 'function'"), 20000, "gemini");
    await sleep(1500);
    await evaluate(browser, gemini.sessionId,
      "window.__ask('What is a stack?', 'A stack is last-in-first-out.')");
    await sleep(800);
    await evaluate(browser, gemini.sessionId,
      "window.__finish('A stack is a last-in-first-out structure with push and pop.')");
    const geminiOk = await waitFor(async () => (await nodeCount()) > before + 3, 20000, "Gemini node")
      .then(() => true).catch(() => false);
    if (!geminiOk) failures.push("Gemini conversation did not create a node");

    const finalTitles = await nodeTitles();
    console.log("     final node titles:", JSON.stringify(finalTitles));

    // ---- 3b. An UNRELATED ThoughtFlow tab opening then closing must not disarm capture ----
    const otherBoard = await openTab(browser, THOUGHTFLOW);
    await sleep(2500);
    await browser.send("Target.closeTarget", { targetId: otherBoard.targetId });
    await sleep(2000);
    const beforeUnrelated = await nodeCount();
    await evaluate(browser, chatgpt.sessionId,
      "history.pushState({}, '', '/c/after-other-board-closed'); document.getElementById('thread').innerHTML = '';");
    await sleep(600);
    await evaluate(browser, chatgpt.sessionId,
      "window.__ask('What is a heap?', 'A heap is a partially ordered tree.') ");
    await sleep(800);
    await evaluate(browser, chatgpt.sessionId,
      "window.__finish('A heap is a partially ordered tree used for priority queues.') ");
    const stillCaptures = await waitFor(async () => (await nodeCount()) > beforeUnrelated, 15000, "capture after unrelated board closed")
      .then(() => true).catch(() => false);
    if (!stillCaptures) failures.push("capture stopped after an unrelated ThoughtFlow tab closed (session was disarmed by pagehide)");

    // ---- 4. OFF stops capture ----
    await evaluate(browser, board.sessionId, "document.querySelector('[aria-label=\"Turn AI Capture off\"]').click()");
    await sleep(1000);
    const countAtOff = await nodeCount();
    await evaluate(browser, chatgpt.sessionId,
      "history.pushState({}, '', '/c/off'); document.getElementById('thread').innerHTML = '';");
    await sleep(500);
    await evaluate(browser, chatgpt.sessionId, "window.__ask('Not captured.', 'This must not appear.')");
    await sleep(600);
    await evaluate(browser, chatgpt.sessionId, "window.__finish('This must not appear, ever.')");
    await sleep(8000);
    const countAfterOff = await nodeCount();
    if (countAfterOff !== countAtOff) failures.push("capture continued after OFF (" + countAtOff + " → " + countAfterOff + ")");

    // ---- 5. Extension diagnostics ----
    const workerTargets = (await browser.send("Target.getTargets")).targetInfos
      .filter((t) => t.type === "service_worker" && t.url.includes(extensionId));
    if (workerTargets.length) {
      const { sessionId } = await browser.send("Target.attachToTarget", { targetId: workerTargets[0].targetId, flatten: true });
      await sleep(300);
      const events = await evaluate(browser, sessionId,
        "new Promise((r) => chrome.storage.local.get('tfDebugLog', (v) => r((v.tfDebugLog || []).map((e) => e.e + (e.d ? ':' + e.d : '')))))");
      console.log("     worker events:", JSON.stringify(events));
    }
    if (pageErrors.length) console.log("     page errors:", JSON.stringify(pageErrors.slice(0, 6)));

    if (failures.length) {
      console.error("\nFAILURES:");
      for (const f of failures) console.error(" - " + f);
      process.exitCode = 1;
    } else {
      console.log("\nPASS real app: ON → ChatGPT + Gemini conversations created nodes, OFF stopped capture");
    }
  } catch (error) {
    console.error("E2E ERROR:", error.message);
    if (pageErrors.length) console.error("page errors:", JSON.stringify(pageErrors.slice(0, 6)));
    if (stderr) console.error(stderr.split("\n").filter(Boolean).slice(-5).join("\n"));
    process.exitCode = 1;
  } finally {
    cleanup();
  }
}

main();
