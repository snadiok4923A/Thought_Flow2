// StudyFlow: QuestionFlow companion background (merged from the QuestionFlow extension).
// Loaded by background.js through importScripts (Chrome) or listed after it in the
// Firefox manifest. It shares the service-worker global scope with background.js,
// so it can reuse findThoughtFlowTab / ensureThoughtFlowBridge / sendToTabWithTimeout.
//
// QuestionFlow messages use the QF_ prefix. ThoughtFlow messages use TF_.
// Both feature sets live in one extension with one identity and one version.

const QF_SITE_PATTERNS = [
  "https://snadiok4923a.github.io/QuestionFlow/*",
  "http://localhost/*",
  "http://127.0.0.1/*",
];
const QF_CHATGPT_PATTERNS = ["https://chatgpt.com/*", "https://chat.openai.com/*"];
const QF_SITE_SCRIPT = "content/site-bridge.js";
const QF_CHAT_SCRIPT = "content/qf-chatgpt.js";
const QF_STATE_KEY = "qfSiteState";
const QF_BADGE_COLOR = "#BE185D";

function qfVersion() {
  try { return chrome.runtime.getManifest().version; } catch { return ""; }
}

function qfIsSiteUrl(raw) {
  try {
    const url = new URL(raw || "");
    const local = url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    const hosted = url.protocol === "https:" && url.hostname === "snadiok4923a.github.io";
    return (local || hosted) &&
      (url.pathname === "/QuestionFlow" || url.pathname.startsWith("/QuestionFlow/"));
  } catch { return false; }
}

function qfMostRecent(tabs) {
  return (tabs || [])
    .filter((tab) => typeof tab.id === "number")
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}

async function qfFindSiteTab() {
  try {
    const tabs = await chrome.tabs.query({ url: QF_SITE_PATTERNS });
    return qfMostRecent(tabs.filter((tab) => qfIsSiteUrl(tab.url)));
  } catch { return null; }
}

async function qfFindChatTab() {
  try {
    return qfMostRecent(await chrome.tabs.query({ url: QF_CHATGPT_PATTERNS }));
  } catch { return null; }
}

async function qfEnsureChatScript(tab) {
  if (!tab || typeof tab.id !== "number") return false;
  try {
    const pong = await chrome.tabs.sendMessage(tab.id, { type: "QF_PING" });
    if (pong && pong.ok) return true;
  } catch { /* not injected yet */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [QF_CHAT_SCRIPT] });
    const pong = await chrome.tabs.sendMessage(tab.id, { type: "QF_PING" });
    return Boolean(pong && pong.ok);
  } catch { return false; }
}

async function qfEnsureSiteScript(tab) {
  if (!tab || typeof tab.id !== "number") return false;
  try {
    const pong = await chrome.tabs.sendMessage(tab.id, { type: "QF_SITE_PING_V2" });
    if (pong?.ok && pong.protocol === 2) return true;
  } catch { /* not injected yet */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [QF_SITE_SCRIPT] });
    const pong = await chrome.tabs.sendMessage(tab.id, { type: "QF_SITE_PING_V2" });
    return Boolean(pong?.ok && pong.protocol === 2);
  } catch { return false; }
}

async function qfRepairOpenSiteTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: QF_SITE_PATTERNS });
    await Promise.all(tabs.filter((tab) => qfIsSiteUrl(tab.url)).map(qfEnsureSiteScript));
  } catch { /* optional */ }
}

async function qfBringToFront(tab) {
  if (!tab || typeof tab.id !== "number") return;
  try {
    await chrome.tabs.update(tab.id, { active: true });
    if (typeof tab.windowId === "number") await chrome.windows.update(tab.windowId, { focused: true });
  } catch { /* window may be closing */ }
}

async function qfReadState() {
  try {
    const stored = await chrome.storage.session.get(QF_STATE_KEY);
    return stored ? stored[QF_STATE_KEY] || null : null;
  } catch {
    try {
      const stored = await chrome.storage.local.get(QF_STATE_KEY);
      return stored ? stored[QF_STATE_KEY] || null : null;
    } catch { return null; }
  }
}

function qfPaintBadge(state) {
  try {
    chrome.action.setBadgeBackgroundColor({ color: QF_BADGE_COLOR });
    const text = state && state.running && state.index ? String(state.index) : "";
    chrome.action.setBadgeText({ text });
  } catch { /* no toolbar in this context */ }
}

async function qfSaveState(state) {
  try {
    await chrome.storage.session.set({ [QF_STATE_KEY]: state });
  } catch {
    try { await chrome.storage.local.set({ [QF_STATE_KEY]: state }); } catch { /* storage unavailable */ }
  }
  qfPaintBadge(state);
}

async function qfStatus() {
  const chat = await qfFindChatTab();
  let ready = false;
  if (chat && await qfEnsureChatScript(chat)) {
    try {
      const pong = await chrome.tabs.sendMessage(chat.id, { type: "QF_PING" });
      ready = Boolean(pong?.ok && pong.composer && !pong.stopControl);
    } catch { /* connected is separate from composer readiness */ }
  }
  return {
    ok: true,
    version: qfVersion(),
    chatGptOpen: Boolean(chat),
    chatGptTitle: chat && chat.title ? chat.title : "",
    ready,
  };
}

async function qfFill(payload) {
  const chat = await qfFindChatTab();
  if (!chat) return { ok: false, error: "no-chatgpt-tab" };
  if (!(await qfEnsureChatScript(chat))) return { ok: false, error: "chatgpt-unreachable" };
  let result;
  try {
    result = await chrome.tabs.sendMessage(chat.id, { type: "QF_FILL", payload });
  } catch { return { ok: false, error: "chatgpt-unreachable" }; }
  if (result && result.ok) await qfBringToFront(chat);
  return result || { ok: false, error: "no-response" };
}

function qfTransportError(error) {
  const text = String((error && error.message) || error || "");
  if (/extension context invalidated/i.test(text)) return "extension-reloaded-check-chat";
  if (/receiving end does not exist|could not establish connection/i.test(text)) return "chatgpt-script-missing-check-chat";
  return "chatgpt-unreachable-check-chat";
}

// First automatic request requires a single ChatGPT tab; later ones stay pinned.
async function qfAutoRequest(type, payload, sender) {
  if (!qfIsSiteUrl(sender && sender.url) || sender.frameId !== 0) {
    return { ok: false, error: "invalid-site-origin" };
  }
  const tabs = await chrome.tabs.query({ url: QF_CHATGPT_PATTERNS });
  let chat = typeof payload.tabId === "number" ? tabs.find((t) => t.id === payload.tabId) : null;
  if (!chat && type === "QF_AUTO_SUBMIT" && tabs.length === 1) chat = tabs[0];
  if (!chat && tabs.length === 1) chat = tabs[0];
  if (!chat || typeof chat.id !== "number") return { ok: false, error: "open-exactly-one-chatgpt-tab-or-restore-original" };
  if ((type === "QF_AUTO_SUBMIT" || type === "QF_NEW_CHAT" || type === "QF_READ_ANSWER") && !(await qfEnsureChatScript(chat))) {
    return { ok: false, error: "chatgpt-unreachable" };
  }
  const ask = async () => {
    try {
      const result = await chrome.tabs.sendMessage(chat.id, { type, payload });
      return result ? { ...result, tabId: chat.id, extensionVersion: qfVersion() } : { ok: false, error: "no-confirmation-check-chat" };
    } catch (error) {
      return { ok: false, error: qfTransportError(error) };
    }
  };
  const first = await ask();
  if (first.ok || type !== "QF_AUTO_STATUS") return first;
  if (!(await qfEnsureChatScript(chat))) return first;
  return ask();
}

async function qfSendCommand(command) {
  const site = await qfFindSiteTab();
  if (!site) return { ok: false, error: "no-site-tab" };
  if (!(await qfEnsureSiteScript(site))) return { ok: false, error: "site-unreachable" };
  try {
    await chrome.tabs.sendMessage(site.id, { type: "QF_COMMAND", command });
    return { ok: true };
  } catch { return { ok: false, error: "site-unreachable" }; }
}

async function qfPopupStatus() {
  const site = await qfFindSiteTab();
  const chat = await qfFindChatTab();
  return {
    ok: true,
    version: qfVersion(),
    siteOpen: Boolean(site),
    chatGptOpen: Boolean(chat),
    chatGptTitle: chat && chat.title ? chat.title : "",
    state: await qfReadState(),
  };
}

async function qfOpenSite() {
  const site = await qfFindSiteTab();
  if (site) {
    const ready = await qfEnsureSiteScript(site);
    await qfBringToFront(site);
    return { ok: true, focused: true, ready };
  }
  try {
    await chrome.tabs.create({ url: "https://snadiok4923a.github.io/QuestionFlow/" });
    return { ok: true, created: true };
  } catch { return { ok: false, error: "could-not-open" }; }
}

// ---- QuestionFlow -> ThoughtFlow chapter notes relay ------------------------
// The QuestionFlow page asks the extension to create or append a chapter note.
// The extension forwards the request to the open ThoughtFlow tab's bridge and
// returns the ThoughtFlow page acknowledgement. No note text is stored here.
async function qfNotesRelay(type, payload) {
  const tab = await findThoughtFlowTab();
  if (!tab || typeof tab.id !== "number") return { ok: false, error: "no-thoughtflow-tab" };
  const bridge = await ensureThoughtFlowBridge(tab);
  if (!bridge.ok) return { ok: false, error: "bridge-unavailable", detail: bridge.reason };
  const requestId = `notes-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = await sendToTabWithTimeout(tab.id, { type, requestId, payload }, 15000);
  if (!result || result.__timeout) return { ok: false, error: "bridge-timeout" };
  if (result.__error) return { ok: false, error: "bridge-unavailable" };
  if (type === "TF_NOTES_PING") {
    return {
      ok: Boolean(result.received && result.ok),
      ready: Boolean(result.received && result.ok),
      hasBoard: Boolean(result.hasBoard),
      boardTitle: result.boardTitle || "",
      version: qfVersion(),
    };
  }
  if (type === "TF_NOTES_LIST") {
    return {
      ok: Boolean(result.received && result.ok),
      nodes: Array.isArray(result.nodes) ? result.nodes : [],
      reason: result.reason || result.error,
    };
  }
  return {
    ok: Boolean(result.ok),
    action: result.action,
    chapterKey: result.chapterKey,
    nodeId: result.nodeId,
    entryCount: result.entryCount,
    reason: result.reason || result.error,
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;
  if (!message.type.startsWith("QF_")) return;
  const respond = (promise) => {
    promise
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: (error && error.message) || "extension-error" }));
  };
  switch (message.type) {
    case "QF_STATUS": respond(qfStatus()); return true;
    case "QF_AUTO_SUBMIT":
    case "QF_AUTO_STATUS":
    case "QF_AUTO_RELEASE":
    case "QF_NEW_CHAT":
    case "QF_READ_ANSWER":
      respond(qfAutoRequest(message.type, message.payload || {}, sender)); return true;
    case "QF_FILL": respond(qfFill(message.payload || {})); return true;
    case "QF_FOCUS":
      respond(qfFindChatTab().then((tab) => tab ? (qfBringToFront(tab), { ok: true }) : { ok: false, error: "no-chatgpt-tab" }));
      return true;
    case "QF_SITE_STATE": respond(qfSaveState(message.state || null).then(() => ({ ok: true }))); return true;
    case "QF_POPUP_STATUS": respond(qfPopupStatus()); return true;
    case "QF_COMMAND": respond(qfSendCommand(String(message.command || ""))); return true;
    case "QF_OPEN_SITE": respond(qfOpenSite()); return true;
    case "QF_NOTES_STATUS": respond(qfNotesRelay("TF_NOTES_PING", null)); return true;
    case "QF_NOTES_ENSURE_CHAPTER": respond(qfNotesRelay("TF_NOTES_ENSURE_CHAPTER", message.payload || {})); return true;
    case "QF_NOTES_DELIVER": respond(qfNotesRelay("TF_NOTES_DELIVER", message.payload || {})); return true;
    case "QF_NOTES_LIST": respond(qfNotesRelay("TF_NOTES_LIST", null)); return true;
    default: return;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  qfPaintBadge(null);
  void qfRepairOpenSiteTabs();
});

chrome.runtime.onStartup.addListener(() => {
  qfPaintBadge(null);
  void qfRepairOpenSiteTabs();
});
