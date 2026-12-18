// ThoughtFlow AI Capture — background service worker (MV3).
// Receives completed Q+A pairs from content scripts and delivers them
// DIRECTLY to the open ThoughtFlow tab (no server, no queue, no MongoDB):
// background → thoughtflow-bridge content script → React app → node.
// The website must be open in a tab while chatting; if it is closed the
// pair is dropped and the content script retries after its cooldown.
// (Legacy server queue/heartbeat code below is kept for backward compat
// but is no longer on the capture path.)
// Conversation text is never written to console logs.

importScripts("hosted-config.js", "utils/debug.js", "utils/api.js");
// StudyFlow: the QuestionFlow companion handlers live in a second worker file.
// Firefox loads it from manifest.firefox.json background.scripts instead.
if (typeof importScripts === "function") importScripts("qf-background.js");

// NOTE: Chrome match patterns do NOT support ports — "http://localhost/*"
// matches localhost on ANY port (5173, 5174, …). Never use :5173 here.
const THOUGHTFLOW_URLS = [
  "https://snadiok4923a.github.io/Thought_Flow2/*",
  "http://localhost/*",
  "http://127.0.0.1/*",
];

function dbg(event, detail) {
  globalThis.TFDebug.log(event, detail);
}

// ---- Retry queue (retired) --------------------------------------------------
// Live-only mode never replays a whole conversation: there is no durable
// capture queue and no flush timer. Any legacy `retryQueue` value from older
// versions is left untouched on disk, read-only, for diagnostics.

async function bumpCounter() {
  // This is a LIVE session counter, not a historical archive.
  // The previous all-time local counter is preserved but no longer used.
  const { liveCapturedCount = 0 } = await chrome.storage.session.get("liveCapturedCount");
  const next = liveCapturedCount + 1;
  await chrome.storage.session.set({ liveCapturedCount: next });
  try {
    await chrome.action.setBadgeText({ text: String(next > 999 ? "999+" : next) });
    await chrome.action.setBadgeBackgroundColor({ color: "#7c3aed" });
  } catch {
    /* action may be unavailable during install */
  }
  return next;
}

// Automatically recover the content-script bridge when Brave/Chrome did not
// inject it after an extension reload, SPA navigation, or browser restart.
// This requires the MV3 "scripting" permission and existing host permissions.
function isThoughtFlowUrl(raw) {
  try {
    const url = new URL(raw || "");
    const local = url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    const hosted = url.protocol === "https:" &&
      url.hostname === "snadiok4923a.github.io";
    return (local || hosted) &&
      (url.pathname === "/Thought_Flow2" || url.pathname.startsWith("/Thought_Flow2/"));
  } catch {
    return false;
  }
}

async function ensureThoughtFlowBridge(tab) {
  if (!tab || typeof tab.id !== "number") return { ok: false, reason: "no-tab" };
  if (!isThoughtFlowUrl(tab.url)) return { ok: false, reason: "wrong-tab" };
  try {
    // Safe if the manifest already injected it: bridge has an idempotent guard.
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content/thoughtflow-bridge.js"],
    });
    return { ok: true };
  } catch (err) {
    const reason = (err && err.message) || "script injection blocked";
    dbg("bridge-injection-failed", reason);
    return { ok: false, reason };
  }
}

// Direct captures recover the bridge automatically, and popup diagnostics
// expose a useful failure reason instead of silently returning "Offline".
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "complete" && isThoughtFlowUrl(tab && tab.url)) {
    ensureThoughtFlowBridge(tab).catch(() => {});
  }
});

// ---- Direct delivery to the chosen ThoughtFlow board -----------------------
// Multiple ThoughtFlow tabs may be open: e.g. localhost AND GitHub Pages.
// Previously we used .find(), so whichever tab Chrome returned FIRST silently
// received ALL captures. Prefer the board the user most recently activated.
// Persist only its tab ID across MV3 service-worker sleeps (not chat text).
const PINNED_BOARD_TAB_KEY = "tfPinnedBoardTabId";
const ARMED_AT_KEY = "tfArmedAt";

// The destination is ONLY the board whose panel the user turned ON.
// Focusing another ThoughtFlow tab must never re-target capture (focus is not
// intent, and two open boards used to split deliveries unpredictably).
// When that tab closes, the pin is invalidated immediately.
chrome.tabs.onRemoved?.addListener(async (tabId) => {
  try {
    const { [PINNED_BOARD_TAB_KEY]: pinnedId } = await chrome.storage.session.get(PINNED_BOARD_TAB_KEY);
    if (pinnedId === tabId) {
      await chrome.storage.session.remove(PINNED_BOARD_TAB_KEY);
      dbg("board-target", "invalidated (capture board tab closed)");
    }
  } catch { /* storage unavailable */ }
});

async function getOpenThoughtFlowTabs() {
  try {
    return (await chrome.tabs.query({ url: THOUGHTFLOW_URLS }))
      .filter((tab) => typeof tab.id === "number" && isThoughtFlowUrl(tab.url));
  } catch { return []; }
}

async function findThoughtFlowTab() {
  const tabs = await getOpenThoughtFlowTabs();
  if (!tabs.length) return null;
  let pinnedId;
  try {
    pinnedId = (await chrome.storage.session.get(PINNED_BOARD_TAB_KEY))[PINNED_BOARD_TAB_KEY];
  } catch { /* use best fallback */ }
  const pinned = tabs.find((tab) => tab.id === pinnedId);
  if (pinned) return pinned;
  // Default to production when both are open and no board has been selected.
  // Unlike localhost, the hosted site is the user's published destination.
  const hosted = tabs.find((tab) => tab.url.startsWith("https://snadiok4923a.github.io/"));
  if (hosted) return hosted;
  return [...tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

// A bridge that holds the message port open for a page ack must never hang the
// service worker (or the content script's in-flight pair) indefinitely.
function sendToTabWithTimeout(tabId, message, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ __timeout: true });
    }, timeoutMs);
    chrome.tabs
      .sendMessage(tabId, message)
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ __error: error });
      });
  });
}

async function deliverDirect(payload, requiredBoardId = null) {
  const tab = await findThoughtFlowTab();
  if (!tab || typeof tab.id !== "number") return { delivered: false, reason: "website-off" };
  if(requiredBoardId!==null && tab.id!==requiredBoardId)return {delivered:false,reason:"board-changed"};
  const bridge = await ensureThoughtFlowBridge(tab);
  if (!bridge.ok) return { delivered: false, reason: "bridge-unavailable", detail: bridge.reason };
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const result = await sendToTabWithTimeout(
      tab.id,
      { type: "TF_CAPTURE_DIRECT", requestId, payload },
      12000
    );
    if (result && result.__timeout) {
      dbg("direct-timeout", "bridge did not acknowledge within 12s");
      return { delivered: false, reason: "bridge-timeout" };
    }
    if (result && result.__error) {
      dbg("direct-error", result.__error.message || "no bridge");
      return { delivered: false, reason: "bridge-unavailable" };
    }
    if (!result || !result.received) {
      return { delivered: false, reason: (result && result.reason) || "app-unavailable" };
    }
    return { delivered: true, result };
  } catch (err) {
    dbg("direct-error", (err && err.message) || "no bridge");
    return { delivered: false, reason: "bridge-unavailable" };
  }
}

async function handleCapture(payload, requiredBoardId = null) {
  const settings = await TFApi.getSettings();
  if (!settings.captureEnabled) {
    dbg("reject", "extension capture OFF (popup)");
    return { drop: true, reason: "extension-off" };
  }

  const direct = await deliverDirect(payload, requiredBoardId);
  if (!direct.delivered) {
    // Transient (no tab, blocked bridge, or the page never acked). Report the
    // REAL reason so diagnostics are actionable; the content script retries
    // after its cooldown so opening the website promptly still works.
    dbg("reject", direct.reason || "website-off");
    return { drop: true, reason: direct.reason || "website-off", detail: direct.detail };
  }
  const r = direct.result || {};
  if (r.created || r.updated || r.duplicate) {
    dbg("direct-ok", r.created ? "node created" : r.updated ? "node updated" : "duplicate acknowledged");
    if (r.created) await bumpCounter();
    return { accepted: true, duplicate: !!r.duplicate, updated: !!r.updated };
  }
  // Tab received it but the website dropped it (panel OFF / no start node /
  // no board open). Transient — content script retries after cooldown.
  dbg("direct-dropped", r.reason || "website-off");
  return { drop: true, reason: r.reason || "website-off" };
}

// Recover the shared capture engine on already-open AI tabs after an
// extension update/reload. One pipeline handles all supported platforms.
const AI_GENERIC_HOSTS = new Set([
  "arena.ai","www.arena.ai","lmarena.ai","www.lmarena.ai",
  "chat.lmsys.org","grok.com","grok.x.ai","x.ai","claude.ai",
  "chat.deepseek.com","deepseek.com","www.perplexity.ai","perplexity.ai",
  "copilot.microsoft.com","www.poe.com","poe.com","you.com","chat.you.com",
  "duck.ai","meta.ai","www.meta.ai","chat.mistral.ai","chat.qwen.ai",
  "kimi.com","www.kimi.com","felo.ai","chat.z.ai","chat.minimax.io",
]);

function captureFilesForUrl(raw) {
  let host;
  try {
    const url = new URL(raw || "");
    if (url.protocol !== "https:") return null;
    host = url.hostname.toLowerCase();
  } catch { return null; }
  const base = ["utils/debug.js","content/capture-core.js","content/selectors-generic.js"];
  if (host === "chatgpt.com" || host === "chat.openai.com") {
    return [...base,"content/selectors-chatgpt.js",
      "content/selectors-universal.js","content/universal.js"];
  }
  if (host === "gemini.google.com") {
    return [...base,"content/selectors-gemini.js",
      "content/selectors-universal.js","content/universal.js"];
  }
  if (AI_GENERIC_HOSTS.has(host)) {
    return [...base,"content/selectors-universal.js","content/universal.js"];
  }
  return null; // other hosts must be enabled explicitly via popup
}

async function ensureAICapture(tab) {
  const files = captureFilesForUrl(tab?.url);
  if (!files || typeof tab?.id !== "number") return { ready: false, reason: "unsupported-tab" };
  try {
    const probe = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: "ISOLATED",
      func: () => !!(globalThis.__tfUniversalCaptureStarted &&
        globalThis.TF_SELECTORS?.collectMessages && globalThis.TFCapture?.start),
    });
    if (probe?.[0]?.result === true) return { ready: true, repaired: false };
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: "ISOLATED", files,
    });
    dbg("ai-capture-repaired", "universal detector reinstalled after extension reload");
    return { ready: true, repaired: true };
  } catch (error) {
    dbg("ai-capture-repair-failed", error?.message || "injection failed");
    return { ready: false, reason: error?.message || "injection failed" };
  }
}

// ---- Event-driven activation ------------------------------------------------
// Turning Chat Capture ON in the website does not wait for polling, a
// heartbeat, or a 2.5 s tick: the bridge forwards one message here, the
// service worker (woken by that message) makes the chosen board the ONLY
// destination, repairs/initialize every already-open AI tab, and tells each
// one "capture is live" immediately. The AI engine in turn answers a ready
// ping, so the website only shows Connected when the pipeline is real.
async function broadcastSession(active) {
  let tabs = [];
  try {
    tabs = (await chrome.tabs.query({})) || [];
  } catch {
    return [];
  }
  const results = [];
  await Promise.all(tabs.map(async (tab) => {
    if (typeof tab.id !== "number" || !captureFilesForUrl(tab.url)) return;
    const ensured = await ensureAICapture(tab);
    let ack = null;
    try {
      ack = await chrome.tabs.sendMessage(tab.id, { type: "TF_CAPTURE_SESSION", active: !!active });
    } catch {
      /* document mid-navigation — the manifest script covers the next load */
    }
    results.push({ tabId: tab.id, ready: !!ensured.ready && !!ack, platform: ack?.platform || "unknown" });
  }));
  return results;
}

async function armCapture(senderTabId, active) {
  if (!active) {
    // pagehide fires in EVERY ThoughtFlow tab (closing a second board, a reload,
    // the install/setup tab, an SPA route change). Only the board that actually
    // owns capture may disarm it — otherwise an unrelated tab going away used to
    // kill capture on all AI tabs while the panel still showed ON/Connected.
    let pinnedId;
    try {
      pinnedId = (await chrome.storage.session.get(PINNED_BOARD_TAB_KEY))[PINNED_BOARD_TAB_KEY];
    } catch { /* session storage unavailable */ }
    if (typeof pinnedId === "number" && typeof senderTabId === "number" &&
        senderTabId !== pinnedId) {
      const open = await getOpenThoughtFlowTabs();
      if (open.some((tab) => tab.id === pinnedId)) {
        dbg("capture-disarm-ignored", "another ThoughtFlow tab went away");
        return { ok: true, active: true, ignored: true, tabId: pinnedId };
      }
    }
    await chrome.storage.session.remove(PINNED_BOARD_TAB_KEY);
    await chrome.storage.session.set({ [ARMED_AT_KEY]: null });
    const aiTabs = await broadcastSession(false);
    dbg("capture-disarmed", "live capture OFF — no destination");
    return { ok: true, active: false, aiTabs };
  }
  if (typeof senderTabId !== "number") return { ok: false, reason: "no-board-tab" };
  // One switch is enough for the user: enabling capture in the website also
  // clears the extension's master switch, so "ON" can never be a false claim.
  try {
    const settings = await TFApi.getSettings();
    if (!settings.captureEnabled) await TFApi.setSettings({ captureEnabled: true });
  } catch {
    /* stored settings unavailable: the website gate still applies */
  }
  await chrome.storage.session.set({
    [PINNED_BOARD_TAB_KEY]: senderTabId,
    [ARMED_AT_KEY]: Date.now(),
  });
  const aiTabs = await broadcastSession(true);
  dbg("capture-armed", `${aiTabs.filter((t) => t.ready).length}/${aiTabs.length} AI tabs ready`);
  // Readiness is reported so the website never claims a working pipeline when
  // the open AI tab did not actually acknowledge the live session.
  return {
    ok: true,
    active: true,
    tabId: senderTabId,
    aiTabs,
    captureReady: aiTabs.some((tab) => tab.ready),
  };
}

// The manifest normally installs scripts on navigation, but an already-open
// chat can survive an extension reload. Repair it without requiring a reload.
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "complete" && captureFilesForUrl(tab?.url || info.url)) {
    ensureAICapture({ id: tabId, url: tab?.url || info.url }).catch(() => {});
  }
});

// ---- Heartbeat: proves extension ↔ API connectivity for the website --------
async function heartbeat() {
  try {
    await TFApi.putSession({ extensionHeartbeat: Date.now() });
  } catch {
    /* API offline — website will show Connected: No */
  }
}

// ---- One-click diagnostics for the popup ------------------------------------
async function diagnose() {
  const settings = await TFApi.getSettings();
  // Direct mode: is a ThoughtFlow tab open, and what does its panel say?
  const tab = await findThoughtFlowTab();
  const bridge = tab ? await ensureThoughtFlowBridge(tab) : { ok: false, reason: "no ThoughtFlow tab" };
  let panel = null;
  if (tab) {
    try {
      const requestId = `panel-${Date.now()}`;
      panel = await chrome.tabs.sendMessage(tab.id, { type: "TF_GET_PANEL_STATE", requestId });
    } catch {
      panel = null;
    }
  }
  // Legacy server check (kept for backward compat; not on the direct path).
  let api = null;
  try {
    const h = await TFApi.health();
    const real = !!h && (h.ok === true || h.status === "ok");
    api = real
      ? { ok: true, storage: h.storage, status: h.status || "ok" }
      : { ok: false, status: "wrong service", url: settings.apiBase + "/health" };
  } catch (err) {
    api = { ok: false, status: err && err.status, url: err && err.url };
  }
  let session = null;
  try {
    session = await TFApi.getSession();
  } catch {
    session = null;
  }
  const gate = !settings.captureEnabled
    ? "popup Capture is OFF"
    : !tab
      ? "no ThoughtFlow tab open (direct mode needs the website open)"
      : !panel
        ? "website panel unreadable (reload the ThoughtFlow tab)"
        : !panel.enabled
          ? "website panel is OFF"
          : !panel.hasStartNode
            ? "no start node selected in ThoughtFlow"
            : "OK";
  const { retryQueue = [] } = await chrome.storage.local.get("retryQueue");
  const { tfDebugLog = [] } = await chrome.storage.local.get("tfDebugLog");
  return { settings, api, session, panel, bridge, gate, queue: retryQueue.length, events: tfDebugLog.slice(-15).reverse() };
}

// ---- Messaging ---------------------------------------------------------------

function diagramCropPixels(r,v,w,h){
  if(!r||!v||![r.x,r.y,r.width,r.height,v.width,v.height,w,h].every(Number.isFinite))return null;
  if(v.width<=0||v.height<=0||w<=0||h<=0||r.width<32||r.height<32||r.x<0||r.y<0||r.x+r.width>v.width+.01||r.y+r.height>v.height+.01)return null;
  const sx=w/v.width,sy=h/v.height;
  if(Math.abs(sx/sy-1)>.04||sx<.5||sx>5)return null;
  const x=Math.floor(r.x*sx),y=Math.floor(r.y*sy);
  return {x,y,width:Math.min(w-x,Math.ceil((r.x+r.width)*sx)-x),height:Math.min(h-y,Math.ceil((r.y+r.height)*sy)-y)};
}
function diagramHost(raw){
  return /^https:\/\/(?:chatgpt\.com|chat\.openai\.com|gemini\.google\.com)(?:\/|$)/i.test(String(raw||""));
}
const diagramGrants=new Map();
let diagramBusy=false;
async function beginDiagramCrop(sender){
  const tab=sender.tab;
  if(!tab?.id||sender.frameId!==0||!diagramHost(sender.url)||sender.url!==tab.url)return {ok:false,reason:"Open ChatGPT or Gemini."};
  const settings=await TFApi.getSettings();
  if(!settings.captureEnabled)return {ok:false,reason:"Turn AI Capture ON."};
  const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
  if(active?.id!==tab.id||!(await chrome.windows.get(tab.windowId)).focused)return {ok:false,reason:"Keep the AI tab visible."};
  const board=await findThoughtFlowTab();
  if(!board?.id)return {ok:false,reason:"Open ThoughtFlow first."};
  if(diagramBusy)return {ok:false,reason:"Another screenshot is in progress."};
  for(const [id,g] of diagramGrants)if(g.expires<Date.now())diagramGrants.delete(id);
  const token=crypto.randomUUID();
  diagramGrants.set(tab.id,{token,url:tab.url,windowId:tab.windowId,boardId:board.id,expires:Date.now()+60000});
  return {ok:true,token};
}
async function cropDiagramRegion(msg,sender){
  const tab=sender.tab,g=diagramGrants.get(tab?.id);
  if(!g||g.token!==msg.token||g.expires<Date.now()||sender.frameId!==0||!diagramHost(sender.url)||g.url!==tab.url||g.windowId!==tab.windowId)return {ok:false,reason:"Selection expired."};
  diagramGrants.delete(tab.id);
  if(diagramBusy)return {ok:false,reason:"Another screenshot is in progress."};
  diagramBusy=true;
  let bitmap;
  try{
    const active=async()=>{
      const [t]=await chrome.tabs.query({active:true,windowId:g.windowId});
      return (await chrome.windows.get(g.windowId)).focused&&t?.id===tab.id&&t.url===g.url;
    };
    if(!await active())return {ok:false,reason:"Keep the AI tab visible."};
    const png=await chrome.tabs.captureVisibleTab(g.windowId,{format:"png"});
    if(!await active())return {ok:false,reason:"Tab changed; screenshot discarded."};
    bitmap=await createImageBitmap(await(await fetch(png)).blob());
    const r=diagramCropPixels(msg.rect,msg.viewport,bitmap.width,bitmap.height);
    if(!r)return {ok:false,reason:"Invalid visible selection."};
    const scale=Math.min(1,3200/Math.max(r.width,r.height));
    const canvas=new OffscreenCanvas(Math.max(1,Math.round(r.width*scale)),Math.max(1,Math.round(r.height*scale)));
    canvas.getContext("2d").drawImage(bitmap,r.x,r.y,r.width,r.height,0,0,canvas.width,canvas.height);
    const blob=await canvas.convertToBlob({type:"image/png"});
    if(blob.size>2249900)return {ok:false,reason:"Select just the diagram; area is too large."};
    const bytes=new Uint8Array(await blob.arrayBuffer());let binary="";
    for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
    const board=await findThoughtFlowTab();
    if(board?.id!==g.boardId)return {ok:false,reason:"Capture board changed."};
    if(!msg.turn?.fingerprint||typeof msg.turn.question!=="string"||typeof msg.turn.answer!=="string")return {ok:false,reason:"No matching captured answer."};
    const result=await handleCapture({...msg.turn,photoOnly:true,photos:[{url:"data:image/png;base64,"+btoa(binary),name:"Captured diagram.png"}]},g.boardId);
    return result?.accepted?{ok:true,duplicate:result.duplicate}:{ok:false,reason:result?.reason||"Attachment failed."};
  }catch{return {ok:false,reason:"Screenshot unavailable. Open the extension on this AI tab and try again."};}
  finally{bitmap?.close();diagramBusy=false;}
}


async function captureDiagramElement(msg,sender){
  const tab=sender.tab;
  if(!tab?.id||sender.frameId!==0||!diagramHost(sender.url)||sender.url!==tab.url)return {ok:false,reason:"Unsupported AI tab."};
  const settings=await TFApi.getSettings();
  if(!settings.captureEnabled)return {ok:false,reason:"Turn AI Capture ON."};
  const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
  if(active?.id!==tab.id||!(await chrome.windows.get(tab.windowId)).focused)return {ok:false,reason:"Keep the AI tab visible."};
  const board=await findThoughtFlowTab();
  if(!board?.id)return {ok:false,reason:"Open ThoughtFlow first."};
  if(diagramBusy)return {ok:false,reason:"Another screenshot is in progress."};
  const token=crypto.randomUUID();
  diagramGrants.set(tab.id,{token,url:tab.url,windowId:tab.windowId,boardId:board.id,expires:Date.now()+5000});
  // Same crop, focus, board and existing-note checks as the manual workflow.
  return cropDiagramRegion({...msg,token},sender);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "TF_ARM_CAPTURE") {
    // Sent by the ThoughtFlow bridge when the panel is turned ON/OFF. Uses
    // sender.tab.id, never a client-supplied id, so routing cannot be spoofed
    // or pointed at a background tab that merely received focus.
    armCapture(sender?.tab?.id, msg.active !== false)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "arm-failed" }));
    return true;
  }

  if(msg.type==="TF_CAPTURE_DIAGRAM_ELEMENT"){
    captureDiagramElement(msg,sender).then(sendResponse).catch(()=>sendResponse({ok:false,reason:"Open the extension icon once on this tab, then retry."}));
    return true;
  }
  if(msg.type==="TF_BEGIN_DIAGRAM_CROP"){
    beginDiagramCrop(sender).then(sendResponse).catch(()=>sendResponse({ok:false,reason:"Unable to start selection."}));
    return true;
  }
  if(msg.type==="TF_CROP_DIAGRAM_REGION"){
    cropDiagramRegion(msg,sender).then(sendResponse).catch(()=>sendResponse({ok:false,reason:"Capture failed."}));
    return true;
  }
  if (msg.type === "TF_TRY_SEND") {
    // Incoming live Q+A always goes to the selected ThoughtFlow board.
    // There is no Notes-to-ChatGPT outbound request or special Notes job.
    // Older tabs/extensions may still include automatic image payloads.
    // Only the authorized region-crop handler may deliver photoOnly/photos.
    const { photos: ignoredPhotos, photoOnly: ignoredPhotoOnly, ...textPayload } = msg.payload || {};
    handleCapture(textPayload)
      .then(sendResponse)
      .catch((error) => {
        dbg("send-fatal", error?.message || "error");
        sendResponse({ drop: true, reason: "error" });
      });
    return true;
  }

  if (msg.type === "TF_LIST_BOARDS") {
    (async () => {
      const tabs = await getOpenThoughtFlowTabs();
      const target = await findThoughtFlowTab();
      let pinnedId = null;
      try {
        pinnedId = (await chrome.storage.session.get(PINNED_BOARD_TAB_KEY))[PINNED_BOARD_TAB_KEY] ?? null;
      } catch { /* optional */ }
      sendResponse({
        ok: true,
        tabs: tabs.map((tab) => ({
          id: tab.id, label: tab.url.startsWith("https:") ? "GitHub Pages" : "localhost",
        })),
        targetId: target?.id ?? null,
        pinnedId,
      });
    })().catch(() => sendResponse({ ok: false, tabs: [] }));
    return true;
  }

  if (msg.type === "TF_PIN_BOARD") {
    (async () => {
      const id = msg.tabId;
      if (id === null) {
        await chrome.storage.session.remove(PINNED_BOARD_TAB_KEY);
        sendResponse({ ok: true });
        return;
      }
      const tabs = await getOpenThoughtFlowTabs();
      const tab = tabs.find((t) => t.id === id);
      if (!tab) { sendResponse({ ok: false, reason: "board-tab-closed" }); return; }
      await chrome.storage.session.set({ [PINNED_BOARD_TAB_KEY]: tab.id });
      sendResponse({ ok: true, target: tab.url.startsWith("https:") ? "GitHub Pages" : "localhost" });
    })().catch((error) => sendResponse({ ok: false, reason: error?.message || "not set" }));
    return true;
  }

  if (msg.type === "TF_HEALTH") {
    // Direct mode first: an open ThoughtFlow tab with the bridge counts
    // as connected (no server needed). Fall back to server health for
    // backward compat with hosted/localhost deployments.
    (async () => {
      const tab = await findThoughtFlowTab();
      if (tab) {
        const bridge = await ensureThoughtFlowBridge(tab);
        return sendResponse(bridge.ok
          ? { connected: true, storage: "direct", ok: true, status: "ok",
              target: tab.url.startsWith("https:") ? "GitHub Pages" : "localhost" }
          : { connected: false, reason: bridge.reason });
      }
      try {
        const h = await TFApi.health();
        const real = !!h && (h.ok === true || h.status === "ok");
        return sendResponse(real ? { connected: true, ...h } : { connected: false });
      } catch {
        return sendResponse({ connected: false });
      }
    })();
    return true;
  }

  if (msg.type === "TF_GET_PANEL_STATE") {
    (async () => {
      const tab = await findThoughtFlowTab();
      if (!tab) return sendResponse({ open: false });
      try {
        const requestId = `panel-${Date.now()}`;
        const result = await chrome.tabs.sendMessage(tab.id, {
          type: "TF_GET_PANEL_STATE",
          requestId,
        });
        return sendResponse(result || { open: false });
      } catch {
        return sendResponse({ open: false });
      }
    })();
    return true;
  }

  if (msg.type === "TF_SET_DIRECTION_DIRECT") {
    (async () => {
      const tab = await findThoughtFlowTab();
      if (!tab) return sendResponse({ ok: false });
      try {
        const requestId = `dir-${Date.now()}`;
        const result = await chrome.tabs.sendMessage(tab.id, {
          type: "TF_SET_DIRECTION",
          requestId,
          direction: msg.direction,
        });
        return sendResponse(result || { ok: false });
      } catch {
        return sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === "TF_DIAGNOSE") {
    diagnose().then(sendResponse);
    return true;
  }

  if (msg.type === "TF_STATS") {
    chrome.storage.session.get({ liveCapturedCount: 0 })
      .then(({ liveCapturedCount }) => sendResponse({ captured: liveCapturedCount }))
      .catch(() => sendResponse({ captured: null }));
    return true;
  }

  if (msg.type === "TF_GET_SESSION") {
    TFApi.getSession()
      .then((s) => sendResponse(s))
      .catch(() => sendResponse(null));
    return true;
  }

  if (msg.type === "TF_PUT_SESSION") {
    TFApi.putSession(msg.patch || {})
      .then((s) => sendResponse(s))
      .catch(() => sendResponse(null));
    return true;
  }

  if (msg.type === "TF_GET_SETTINGS") {
    TFApi.getSettings().then(sendResponse);
    return true;
  }

  if (msg.type === "TF_SET_SETTINGS") {
    (async () => {
      await TFApi.setSettings(msg.patch || {});
      const next = await TFApi.getSettings();
      // Mirror the extension master switch to the AI engines immediately.
      if (Object.prototype.hasOwnProperty.call(msg.patch || {}, "captureEnabled")) {
        let pinnedId;
        try {
          pinnedId = (await chrome.storage.session.get(PINNED_BOARD_TAB_KEY))[PINNED_BOARD_TAB_KEY];
        } catch { /* no session yet */ }
        if (!next.captureEnabled) await broadcastSession(false);
        else if (typeof pinnedId === "number") await broadcastSession(true);
      }
      sendResponse(next);
    })().catch((error) => sendResponse({ captureEnabled: true, error: error?.message }));
    return true;
  }
});

// Periodic retry for queued captures + connectivity heartbeat.
chrome.alarms.create("tf-retry", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "tf-retry") {
    // LIVE-ONLY MODE: never replay previously stored pending conversations.
    // Existing legacy data is left untouched for safety, but is not imported.
    heartbeat();
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  // Even if settings seeding fails temporarily, do not abort tab repair.
  try {
    await TFApi.setSettings({}); // seed defaults
  } catch (error) {
    dbg("settings-init-failed", error?.message || "defaults unavailable");
  }
  dbg("background", "installed");
  heartbeat();
  // On update, users may already have active Gemini/ChatGPT/other AI tabs.
  // Chrome doesn't necessarily reinject declarative content scripts until
  // those tabs navigate. Repair supported tabs now.
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.all((tabs || []).map((tab) => {
      if (isThoughtFlowUrl(tab.url)) return ensureThoughtFlowBridge(tab);
      if (captureFilesForUrl(tab.url)) return ensureAICapture(tab);
      return undefined;
    }));
  } catch (error) {
    dbg("ai-capture-repair-failed", error?.message || "tab discovery");
  }
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#7c3aed" });
  } catch {
    /* ignore badge errors */
  }
});

// Service worker startup / wake: drop a destination that no longer exists so a
// stale pin can never swallow a capture after a browser restart.
(async () => {
  try {
    const { [PINNED_BOARD_TAB_KEY]: pinnedId } = await chrome.storage.session.get(PINNED_BOARD_TAB_KEY);
    if (typeof pinnedId === "number") {
      const open = await getOpenThoughtFlowTabs();
      if (!open.some((tab) => tab.id === pinnedId)) {
        await chrome.storage.session.remove(PINNED_BOARD_TAB_KEY);
        dbg("board-target", "stale pin removed on worker start");
      }
    }
  } catch { /* session storage unavailable before first wake */ }
})();

dbg("background", "service worker started");
heartbeat();
