// Direct bridge: ThoughtFlow website tab ↔ extension background.
//
// Runs ONLY on the ThoughtFlow site (see manifest.json). The extension
// background sends TF_CAPTURE_DIRECT to this tab; this script forwards
// it to the React app via window.postMessage and relays the app's ack
// (created / dropped) back to the background.
//
// No server, no queue, no MongoDB — the website must be open in a tab
// while chatting. If the tab is closed, the background drops the pair
// and the content script retries after its cooldown.

// Idempotent: static manifest injection and scripting.executeScript recovery
// may both run. Install message listeners only once in the isolated world.
(function () {
  // StudyFlow runs on both websites. This bridge only belongs to ThoughtFlow.
  // ThoughtFlow is served under /Thought_Flow2/ on localhost and GitHub Pages.
  const sitePath = String((globalThis.location && globalThis.location.pathname) || "");
  if (sitePath && !/^\/Thought_Flow2(?:\/|$)/.test(sitePath)) return;
  if (globalThis.__tfBridgeStarted) {
    document.documentElement.setAttribute("data-thoughtflow-bridge", "ready");
    window.postMessage({ source: "thoughtflow-bridge-ready" }, "*");
    return;
  }
  globalThis.__tfBridgeStarted = true;
// Chrome extension content scripts run in an isolated JavaScript world.
// Use a DOM attribute (shared with the page) for presence detection.
document.documentElement.setAttribute("data-thoughtflow-bridge", "ready");
document.documentElement.setAttribute("data-thoughtflow-bridge-probe", "1");
document.documentElement.setAttribute("data-companion-extension", "ready");
document.documentElement.setAttribute("data-companion-protocol", "1");
try { document.documentElement.setAttribute("data-companion-version", chrome.runtime.getManifest().version); } catch {}
window.postMessage({ source: "thoughtflow-bridge-ready" }, "*");

// ---- Session arming (no chat content is exchanged) --------------------------
// The website tells the extension the moment Chat Capture turns ON or OFF, so
// the service worker wakes immediately, pins THIS tab as the only destination
// and initializes every already-open AI tab. One round trip — no polling, no
// heartbeat wait, no stale session adoption.
window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== "thoughtflow-capture-arm") return;
  const requestId = data.requestId || `arm-${Date.now()}`;
  const reply = (result) => {
    try {
      window.postMessage({ source: "thoughtflow-capture-armed", requestId, result }, "*");
    } catch {
      /* page is navigating away */
    }
  };
  let alive = false;
  try {
    alive = !!chrome.runtime.id;
  } catch {
    /* invalidated extension context */
  }
  if (!alive) {
    reply({ ok: false, reason: "extension-unavailable" });
    return;
  }
  try {
    chrome.runtime.sendMessage(
      { type: "TF_ARM_CAPTURE", active: data.active !== false },
      (result) => reply(result || { ok: false, reason: "no-response" })
    );
  } catch {
    reply({ ok: false, reason: "extension-unavailable" });
  }
});

// Reload/close/navigate disables the destination so a stale board can never
// receive a capture meant for the panel that just went away.
window.addEventListener("pagehide", () => {
  try {
    if (chrome.runtime.id) chrome.runtime.sendMessage({ type: "TF_ARM_CAPTURE", active: false });
  } catch {
    /* extension gone */
  }
});

// bfcache restore: this listener is alive again, so let the app re-arm the
// session it still has enabled.
window.addEventListener("pageshow", (event) => {
  if (!event || !event.persisted) return;
  try {
    window.postMessage({ source: "thoughtflow-bridge-ready" }, "*");
  } catch {
    /* ignore */
  }
});

// Setup-only liveness check; no chat data or permissions are exchanged.
window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const data = event.data;
  if (data?.source === "companion-probe" && typeof data.nonce === "string") {
    try {
      if (!chrome.runtime.id) return;
      const version = chrome.runtime.getManifest?.()?.version || "";
      window.postMessage({
        source: "companion-status",
        nonce: data.nonce,
        protocol: 1,
        version,
        site: "thoughtflow",
        active: true,
        capabilities: { capture: true, automation: false, notes: true }
      }, window.location.origin);
    } catch { /* invalidated extension context */ }
    return;
  }
  if (data?.source !== "thoughtflow-setup-ping" || typeof data.nonce !== "string") return;
  try {
    if (!chrome.runtime.id) return; // extension disabled/uninstalled
    const version = chrome.runtime.getManifest?.()?.version || null;
    window.postMessage({ source: "thoughtflow-setup-pong", nonce: data.nonce, version }, window.location.origin);
  } catch {
    /* invalidated extension context */
  }
});

// The page ack must be bounded: if the React app has not mounted its listener
// (reloading, wrong route, crashed render) the port would otherwise stay open
// forever and the content script would wait on an in-flight pair.
const ACK_TIMEOUT_MS = 8000;
const pending = new Map(); // requestId -> { sendResponse, timer }

function awaitAck(requestId, sendResponse) {
  const timer = setTimeout(() => {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    try {
      entry.sendResponse({ received: false, reason: "app-timeout" });
    } catch {
      /* port already closed */
    }
  }, ACK_TIMEOUT_MS);
  pending.set(requestId, { sendResponse, timer });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "TF_CAPTURE_DIRECT") {
    const requestId = msg.requestId || String(Date.now());
    awaitAck(requestId, sendResponse);
    window.postMessage(
      { source: "thoughtflow-capture-direct", requestId, payload: msg.payload },
      "*"
    );
    // Keep the message channel open until the page acks.
    return true;
  }
  if (msg.type === "TF_GET_PANEL_STATE") {
    const requestId = msg.requestId || `panel-${Date.now()}`;
    awaitAck(requestId, sendResponse);
    window.postMessage({ source: "thoughtflow-panel-query", requestId }, "*");
    return true;
  }
  if (msg.type === "TF_SET_DIRECTION") {
    const requestId = msg.requestId || `dir-${Date.now()}`;
    awaitAck(requestId, sendResponse);
    window.postMessage(
      { source: "thoughtflow-set-direction", requestId, direction: msg.direction },
      "*"
    );
    return true;
  }
  // QuestionFlow chapter notes: relay one note message from the extension
  // background to the ThoughtFlow page and return its acknowledgement.
  if (msg.type === "TF_NOTES_PING" || msg.type === "TF_NOTES_ENSURE_CHAPTER" || msg.type === "TF_NOTES_DELIVER" || msg.type === "TF_NOTES_LIST") {
    const requestId = msg.requestId || `notes-${Date.now()}`;
    awaitAck(requestId, sendResponse);
    const source = msg.type === "TF_NOTES_PING" ? "questionflow-notes-ping"
      : msg.type === "TF_NOTES_ENSURE_CHAPTER" ? "questionflow-notes-ensure-chapter"
      : msg.type === "TF_NOTES_LIST" ? "questionflow-notes-list-chapters"
      : "questionflow-notes-deliver";
    window.postMessage({ source, requestId, payload: msg.payload }, window.location.origin);
    return true;
  }
});


window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || (data.source !== "thoughtflow-capture-ack" && data.source !== "questionflow-notes-ack")) return;
  const entry = pending.get(data.requestId);
  if (entry) {
    pending.delete(data.requestId);
    clearTimeout(entry.timer);
    try {
      entry.sendResponse(data.result || { received: true });
    } catch {
      /* port closed by the sender */
    }
  }
});



})();
