// Real-browser regression test for node positioning on creation.
//
//   npm run build && node scripts/e2e-node-positioning.mjs
//
// The app is served from dist/ over HTTP and driven with real CDP mouse input:
// create a child through a plus button, drag it, create another child from the
// same parent, and compare the exact inline `left`/`top` of every node.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const distDir = path.join(root, "dist");
const PORT = 5199;
const DEBUG_PORT = 9415;
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const URL_APP = `http://127.0.0.1:${PORT}/Thought_Flow2/`;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const server = http.createServer((req, res) => {
    let rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/Thought_Flow2\/?/, "");
    if (!rel || rel.endsWith("/")) rel = "index.html";
    let file = path.join(distDir, rel);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(distDir, "index.html");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(PORT, "127.0.0.1", () => resolve(server)));
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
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
}

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) { last = error.message; }
    await sleep(120);
  }
  throw new Error("timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

async function main() {
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    console.error("dist/ missing — run npm run build first");
    process.exit(1);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tf-pos-"));
  const server = await startServer();
  const child = spawn(CHROME, [
    "--headless=new",
    "--remote-debugging-port=" + DEBUG_PORT,
    "--user-data-dir=" + path.join(profile, "profile"),
    "--no-first-run", "--no-default-browser-check",
    "--window-size=1600,1000",
    "about:blank",
  ], { stdio: "ignore" });
  const cleanup = () => {
    try { child.kill(); } catch { /* gone */ }
    try { server.close(); } catch { /* gone */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked */ }
  };
  process.on("exit", cleanup);

  const failures = [];
  const check = (ok, message) => {
    console.log((ok ? "ok   " : "FAIL ") + message);
    if (!ok) failures.push(message);
  };

  try {
    const version = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      return res.ok ? res.json() : null;
    }, 20000, "chrome");
    const browser = await CDP.connect(version.webSocketDebuggerUrl);
    const { targetId } = await browser.send("Target.createTarget", { url: URL_APP });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    await browser.send("Runtime.enable", {}, sessionId);
    await browser.send("Page.enable", {}, sessionId);

    const evaluate = async (expression) => {
      const res = await browser.send("Runtime.evaluate", {
        expression, awaitPromise: true, returnByValue: true,
      }, sessionId);
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      return res.result.value;
    };

    const coords = () => evaluate(`(() => {
      const out = {};
      document.querySelectorAll('[id^="node-"]').forEach((el) => {
        out[el.id.replace('node-', '')] = {
          left: el.style.left, top: el.style.top,
          x: Math.round(el.getBoundingClientRect().left),
          y: Math.round(el.getBoundingClientRect().top),
        };
      });
      return out;
    })()`);
    const count = () => evaluate("document.querySelectorAll('[id^=\"node-\"]').length");
    const saved = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v.left + "," + v.top]));

    const clickPlus = async (nodeId, direction) => {
      const label = direction === "bottom" ? "below" : `to the ${direction}`;
      await evaluate(`document.querySelector('#node-${nodeId} button[title^="Create connected blank node ${label}"]').click()`);
      await sleep(280);
    };

    // Real pointer drag, in screen pixels.
    const drag = async (nodeId, dx, dy) => {
      const box = await evaluate(`(() => {
        const card = document.querySelector('#node-${nodeId} > div');
        const r = card.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, buttons: 0 }, sessionId);
      await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 }, sessionId);
      for (let step = 1; step <= 6; step++) {
        await browser.send("Input.dispatchMouseEvent", {
          type: "mouseMoved", x: box.x + (dx * step) / 6, y: box.y + (dy * step) / 6, button: "left", buttons: 1,
        }, sessionId);
        await sleep(16);
      }
      await browser.send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x: box.x + dx, y: box.y + dy, button: "left", buttons: 0, clickCount: 1,
      }, sessionId);
      await sleep(300);
    };

    const key = async (keyName, modifiers = 0) => {
      await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: keyName, modifiers }, sessionId);
      await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, modifiers }, sessionId);
      await sleep(350);
    };

    // ---- start a board ----
    await waitFor(() => evaluate("!!document.querySelector('input[placeholder^=\"Try typing\"]')"), 25000, "welcome");
    await evaluate(`(() => {
      const input = document.querySelector('input[placeholder^="Try typing"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Data Structures');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('form button[type="submit"]').click();
    })()`);
    await waitFor(() => evaluate("!!document.querySelector('#node-root')"), 10000, "root node");

    // ---- A. right side: create, drag, create again ----
    await clickPlus("root", "right");
    const firstRight = Object.keys(await coords()).find((id) => id !== "root");
    check(!!firstRight, "right-side plus created a child");
    const rightCreated = (await coords())[firstRight];
    await drag(firstRight, 260, 150);
    const rightDragged = (await coords())[firstRight];
    check(rightDragged.left !== rightCreated.left || rightDragged.top !== rightCreated.top,
      "the child could be dragged to a new position");
    const beforeRight = saved(await coords());
    await clickPlus("root", "right");
    const afterRight = saved(await coords());
    const movedRight = Object.keys(beforeRight).filter((id) => beforeRight[id] !== afterRight[id]);
    check(movedRight.length === 0,
      "creating a second right child left existing coordinates untouched" +
      (movedRight.length ? " (moved: " + movedRight.map((id) => id + " " + beforeRight[id] + "→" + afterRight[id]).join(", ") + ")" : ""));

    // ---- B. bottom side: create, drag, create again ----
    const beforeBottomIds = new Set(Object.keys(afterRight));
    await clickPlus("root", "bottom");
    const bottomId = Object.keys(await coords()).find((id) => !beforeBottomIds.has(id));
    check(!!bottomId, "bottom-side plus created a child");
    const bottomCreated = (await coords())[bottomId];
    await drag(bottomId, -140, 170);
    const bottomDragged = (await coords())[bottomId];
    check(bottomDragged.left !== bottomCreated.left || bottomDragged.top !== bottomCreated.top,
      "the bottom child could be dragged to a new position");
    const beforeBottom = saved(await coords());
    await clickPlus("root", "bottom");
    const afterBottom = saved(await coords());
    const movedBottom = Object.keys(beforeBottom).filter((id) => beforeBottom[id] !== afterBottom[id]);
    check(movedBottom.length === 0,
      "creating a second bottom child left existing coordinates untouched" +
      (movedBottom.length ? " (moved: " + movedBottom.map((id) => id + " " + beforeBottom[id] + "→" + afterBottom[id]).join(", ") + ")" : ""));

    // ---- C. new nodes must not land on top of an existing node ----
    const all = await coords();
    const positions = Object.values(all).map((v) => v.left + "," + v.top);
    check(new Set(positions).size === positions.length,
      "no two nodes share the same coordinates after repeated creation");

    // ---- D. nested branch: drag a grandchild, then create a sibling ----
    const beforeGrandchild = new Set(Object.keys(await coords()));
    await clickPlus(firstRight, "right");
    const grandchild = Object.keys(await coords()).find((id) => !beforeGrandchild.has(id));
    check(!!grandchild, "nested branch child created");
    await drag(grandchild, 90, -160);
    const beforeNested = saved(await coords());
    await clickPlus(firstRight, "right");
    const afterNested = saved(await coords());
    const movedNested = Object.keys(beforeNested).filter((id) => beforeNested[id] !== afterNested[id]);
    check(movedNested.length === 0,
      "creating a sibling in a nested branch left the dragged grandchild in place" +
      (movedNested.length ? " (moved: " + movedNested.join(", ") + ")" : ""));

    // ---- E. rapid consecutive creation ----
    const rapidBefore = saved(await coords());
    // Three quick successive clicks (each its own input event, like a user).
    for (let i = 0; i < 3; i++) {
      await evaluate(`document.querySelector('#node-root button[title^="Create connected blank node to the right"]').click()`);
      await sleep(70);
    }
    await sleep(700);
    const rapidAfter = await coords();
    check(Object.keys(rapidAfter).length >= Object.keys(rapidBefore).length + 3,
      "three rapid clicks on the same plus button created three nodes");
    const rapidMoved = Object.keys(rapidBefore).filter((id) => rapidBefore[id] !== saved(rapidAfter)[id]);
    check(rapidMoved.length === 0,
      "rapid creation left earlier coordinates untouched" + (rapidMoved.length ? " (moved: " + rapidMoved.join(", ") + ")" : ""));
    const byPosition = new Map();
    for (const [id, v] of Object.entries(rapidAfter)) {
      const key = v.left + "," + v.top;
      byPosition.set(key, [...(byPosition.get(key) || []), id]);
    }
    const stacked = [...byPosition.entries()].filter(([, ids]) => ids.length > 1);
    check(stacked.length === 0,
      "nodes created by rapid clicks do not stack on each other" +
      (stacked.length ? " (stacked: " + JSON.stringify(stacked) + ")" : ""));

    // ---- F. Undo/Redo after a drag + create ----
    const undoBefore = await coords();
    const undoId = Object.keys(undoBefore)[Object.keys(undoBefore).length - 1];
    await drag(undoId, 120, 120);
    const draggedForUndo = (await coords())[undoId];
    await clickPlus("root", "bottom");
    const countAfterCreate = await count();
    await key("z", 2); // Ctrl+Z
    const afterUndo = await coords();
    const undoneCoords = afterUndo[undoId];
    check(Object.keys(afterUndo).length === countAfterCreate - 1, "undo removed the last created node");
    check(undoneCoords && undoneCoords.left === draggedForUndo.left && undoneCoords.top === draggedForUndo.top,
      "undo kept the most recent manual position (snapshot was not stale)");
    await key("z", 2 | 8); // Ctrl+Shift+Z (redo)
    const afterRedo = await coords();
    check(Object.keys(afterRedo).length === countAfterCreate, "redo restored the created node");

    // ---- G. group drag: both selected nodes move, then survive a creation ----
    const leafIds = Object.keys(await coords()).filter((id) => id !== "root");
    const groupA = leafIds[leafIds.length - 1];
    const groupB = leafIds[leafIds.length - 2];
    check(!!groupA && !!groupB, "at least two non-root nodes exist for a group drag");
    const shiftClick = (id) => evaluate(`(() => {
      const el = document.querySelector('#node-${id} > div');
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true, detail: 1 }));
    })()`);
    await shiftClick(groupA);
    await sleep(200);
    await shiftClick(groupB);
    await sleep(200);
    const groupBefore = await coords();
    await drag(groupA, 130, 100);
    const groupAfter = await coords();
    const movedA = groupBefore[groupA].left !== groupAfter[groupA].left || groupBefore[groupA].top !== groupAfter[groupA].top;
    const movedB = groupBefore[groupB].left !== groupAfter[groupB].left || groupBefore[groupB].top !== groupAfter[groupB].top;
    check(movedA && movedB, "dragging one selected node moved the whole group");
    const beforeGroupCreate = saved(await coords());
    await clickPlus("root", "right");
    const afterGroupCreate = saved(await coords());
    const groupMoved = Object.keys(beforeGroupCreate).filter((id) => beforeGroupCreate[id] !== afterGroupCreate[id]);
    check(groupMoved.length === 0,
      "creating a node after a group drag left every group coordinate untouched" +
      (groupMoved.length ? " (moved: " + groupMoved.join(", ") + ")" : ""));
  } catch (error) {
    console.error("E2E ERROR:", error.message);
    failures.push(error.message);
  } finally {
    cleanup();
  }

  if (failures.length) {
    console.error("\n" + failures.length + " FAILURE(S)");
    process.exit(1);
  }
  console.log("\nPASS node positioning: manual coordinates survive every creation path");
  process.exit(0);
}

main();
