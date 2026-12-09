// AI Chat Capture — helpers for talking to the capture backend and for
// formatting captured conversations into the existing note (HTML) format.

// Hosted deployments can bake the API location in at build time (Vite exposes
// only VITE_* vars), or change it at runtime via the panel's ⚙ Settings —
// whichever is convenient, no code edit required.
const ENV_API_BASE =
  (typeof import.meta !== "undefined" && import.meta.env && import.meta.env.VITE_CAPTURE_API_BASE) || "";
const ENV_TOKEN =
  (typeof import.meta !== "undefined" && import.meta.env && import.meta.env.VITE_CAPTURE_TOKEN) || "";
const DEFAULT_API_BASE = ENV_API_BASE || "http://localhost:5001/api";
const DEFAULT_TOKEN = ENV_TOKEN || "tf-local-capture-token";
const CFG_KEY = "thoughtflow-ai-capture-cfg";
const APPLIED_KEY = "thoughtflow-ai-applied";
const APPLIED_CAP = 400;
const DIRECT_TURNS_KEY = "thoughtflow-ai-direct-turns";
const DIRECT_TURNS_CAP = 400;

export function getCaptureConfig() {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (raw) return { apiBase: DEFAULT_API_BASE, token: DEFAULT_TOKEN, ...JSON.parse(raw) };
  } catch {
    /* corrupted config → defaults */
  }
  return { apiBase: DEFAULT_API_BASE, token: DEFAULT_TOKEN };
}

export function saveCaptureConfig(patch) {
  const next = { ...getCaptureConfig(), ...patch };
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify(next));
  } catch {
    /* private mode */
  }
  return next;
}

async function api(path, { method = "GET", body, cfg } = {}) {
  const config = cfg || getCaptureConfig();
  const res = await fetch(config.apiBase.replace(/\/$/, "") + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Capture-Token": config.token,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`capture api ${method} ${path} → HTTP ${res.status}`);
  return res.json();
}

export const fetchCaptureSync = (cfg) => api("/ai-capture/sync", { cfg });
export const putCaptureSession = (patch, cfg) =>
  api("/ai-capture/session", { method: "PUT", body: patch, cfg });
export const ackCaptureItem = (id, nodeId, cfg) =>
  api(`/ai-capture/${encodeURIComponent(id)}/ack`, { method: "POST", body: { nodeId }, cfg });

// ---- Formatting ------------------------------------------------------------

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function textToHtml(s) {
  return escapeHtml(s).replace(/\r\n?|\n/g, "<br>");
}

const SOURCE_LABELS = {
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  arena: "Arena",
  lmsys: "Arena",
  grok: "Grok",
  claude: "Claude",
  deepseek: "DeepSeek",
  perplexity: "Perplexity",
  copilot: "Copilot",
  qwen: "Qwen",
  kimi: "Kimi",
  poe: "Poe",
  you: "You.com",
  duckduckgo: "DuckDuckGo",
  meta: "Meta AI",
  mistral: "Mistral",
  felo: "Felo",
  z: "GLM (Z.ai)",
  minimax: "MiniMax",
  manual: "Manual",
  generic: "AI Chat",
};

// Human label for any backend source tag — known sites get their brand name,
// unknown future sites get a prettified fallback (no frontend release needed).
export function sourceLabel(source) {
  const s = String(source || "").toLowerCase().trim();
  if (SOURCE_LABELS[s]) return SOURCE_LABELS[s];
  if (!s) return "AI Chat";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Keep only the actual question and answer; never add platform/speaker
// labels to the Notes editor. Separate the two messages with a blank line.
// Preserve semantic rich answers when available; old extension versions and
// manual capture retain exactly the previous escaped-text behavior.

// Incoming HTML is untrusted, even if the content script already filtered it.
// Rebuild allowed semantic tags in an inert template. No page classes, style,
// events, scripts, remote images or arbitrary attributes cross into Notes.
export function sanitizeCaptureAnswerHtml(html, doc = globalThis.document) {
  if (typeof html !== "string" || !html.trim() || html.length > 500000 || !doc?.createElement) return "";
  const allowed = new Set("p div span br hr h1 h2 h3 h4 h5 h6 strong b em i u s del strike sub sup mark blockquote ul ol li dl dt dd pre code table caption thead tbody tfoot tr th td a".split(" "));
  const blocked = new Set("script style iframe object embed link meta base template form input textarea select button svg math canvas video audio noscript".split(" "));
  try {
    const input = doc.createElement("template");
    const output = doc.createElement("div");
    input.innerHTML = html;
    let count = 0;
    function copy(node, parent, depth) {
      if (++count > 100000 || depth > 150) throw Error("capture markup too large");
      if (node.nodeType === 3) {
        parent.appendChild(doc.createTextNode(node.nodeValue || ""));
        return;
      }
      if (node.nodeType !== 1 || node.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
      const tag = node.localName.toLowerCase();
      if (blocked.has(tag) || node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return;
      let target = parent;
      if (allowed.has(tag)) {
        target = doc.createElement(tag);
        if (tag === "a") {
          try {
            const url = new URL(node.getAttribute("href") || "");
            if (["https:", "http:", "mailto:"].includes(url.protocol)) {
              target.setAttribute("href", url.href);
              target.setAttribute("rel", "noopener noreferrer");
              target.setAttribute("target", "_blank");
            }
          } catch { /* preserve link label without an unsafe URL */ }
        }
        const attrs = tag === "td" || tag === "th" ? ["colspan", "rowspan"] : tag === "ol" ? ["start"] : tag === "li" ? ["value"] : [];
        for (const attr of attrs) {
          const value = node.getAttribute(attr);
          if (value && /^\d{1,4}$/.test(value)) target.setAttribute(attr, value);
        }
        parent.appendChild(target);
      }
      for (const child of Array.from(node.childNodes)) copy(child, target, depth + 1);
    }
    for (const child of Array.from(input.content.childNodes)) copy(child, output, 0);
    return output.textContent.trim() ? output.innerHTML : "";
  } catch {
    return "";
  }
}

export function buildCaptureNoteHtml({ question, answer, answerHtml }) {
  const rich = sanitizeCaptureAnswerHtml(answerHtml);
  const body = rich ? `<div class="tf-captured-answer">${rich}</div>` : `<p>${textToHtml(answer)}</p>`;
  return `<p>${textToHtml(question)}</p><p><br></p>` + body;
}

const TITLE_MAX = 80;

// Node title = the user's question. Very long questions are shortened for the
// node chip; the full exact question always stays inside the note.
export function shortenQuestionTitle(question) {
  const q = String(question || "").replace(/\s+/g, " ").trim();
  if (q.length <= TITLE_MAX) return q;
  return q.slice(0, TITLE_MAX - 1).trimEnd() + "…";
}

// Session/direction vocabulary: website + extension use 'right' | 'below',
// the tree layer uses 'right' | 'down'.
export function normalizeCaptureDirection(dir) {
  return dir === "below" || dir === "down" ? "below" : "right";
}

export function toTreeDirection(dir) {
  return normalizeCaptureDirection(dir) === "right" ? "right" : "down";
}

// ---- Direct capture turn ledger --------------------------------------------
// The extension identifies a turn by conversation + question (never by answer
// text or DOM ids), so a streamed answer that keeps growing arrives as the
// SAME turn. This ledger remembers what was written to which node, letting a
// longer final answer update that node instead of creating a second one.
export function loadDirectTurnLedger() {
  try {
    const raw = localStorage.getItem(DIRECT_TURNS_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

export function saveDirectTurnLedger(map) {
  try {
    const entries = Object.entries(map);
    const trimmed =
      entries.length > DIRECT_TURNS_CAP ? Object.fromEntries(entries.slice(-DIRECT_TURNS_CAP)) : map;
    localStorage.setItem(DIRECT_TURNS_KEY, JSON.stringify(trimmed));
  } catch {
    /* private mode / quota — in-memory ledger still guards this session */
  }
}

// create → new node; update → same node, answer grew while streaming;
// duplicate → already captured (or the user edited the note — never overwrite).
export function decideDirectCapture({ question, answer, nextNoteHtml, ledgerEntry, nodeNotes }) {
  if (!ledgerEntry || !ledgerEntry.nodeId || typeof nodeNotes !== "string") {
    return { action: "create" };
  }
  const sameText = ledgerEntry.question === question && ledgerEntry.answer === answer;
  const expected = typeof ledgerEntry.renderedNote === "string"
    ? ledgerEntry.renderedNote
    : buildCaptureNoteHtml({ question: ledgerEntry.question, answer: ledgerEntry.answer });
  // A formatting-only completion can repair an unchanged note, never replace
  // user edits. Old/plain payload retries cannot downgrade an existing rich note.
  if (sameText && (!nextNoteHtml || nextNoteHtml === expected)) return { action: "duplicate" };
  return nodeNotes === expected ? { action: "update" } : { action: "duplicate" };
}

// ---- Applied-item ledger ---------------------------------------------------
// Maps server capture id → created node id, persisted in localStorage so a
// lost ack (or a page reload before the ack landed) can never duplicate a node.
export function loadAppliedCaptureMap() {
  try {
    const raw = localStorage.getItem(APPLIED_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

export function saveAppliedCaptureMap(map) {
  try {
    const entries = Object.entries(map);
    const trimmed =
      entries.length > APPLIED_CAP ? Object.fromEntries(entries.slice(-APPLIED_CAP)) : map;
    localStorage.setItem(APPLIED_KEY, JSON.stringify(trimmed));
  } catch {
    /* private mode / quota — in-memory map still guards this session */
  }
}


// Existing Photos tab stores local image objects. Never accept remote URLs,
// SVG/HTML data URLs, arbitrary metadata or unbounded image payloads.
export function mergeCapturedPhotos(existing = [], incoming, delivered = []) {
  const images = Array.isArray(existing) ? existing.slice() : [];
  const keys = new Set(Array.isArray(delivered) ? delivered.slice(0,64) : []);
  const before = images.length;
  if (!Array.isArray(incoming)) return {images,photoKeys:[...keys],added:0};
  for (const item of incoming.slice(0,4)) {
    const url = item?.url;
    if (typeof url !== "string" || url.length > 3000000) continue;
    const match = /^data:image\/(png|webp|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match || match[2].length % 4 !== 0) continue;
    // Validate the actual raster magic header, not just the claimed MIME.
    let header;
    try { header = atob(match[2].slice(0,16)); } catch { continue; }
    if (match[1] === "png" && !header.startsWith("\x89PNG\r\n\x1a\n")) continue;
    if (match[1] === "jpeg" && !header.startsWith("\xff\xd8\xff")) continue;
    if (match[1] === "webp" && !(header.startsWith("RIFF") && header.slice(8,12)==="WEBP")) continue;
    let a=2166136261,b=5381;
    for(let i=0;i<url.length;i++){a=Math.imul(a^url.charCodeAt(i),16777619);b=Math.imul(b,33)^url.charCodeAt(i);}
    const key=(a>>>0).toString(36)+"-"+(b>>>0).toString(36)+"-"+url.length;
    if(keys.has(key))continue; // repeated delivery, including a user-deleted photo
    if(keys.size>=64)break;
    keys.add(key);
    if(images.some(img=>img.url===url))continue;
    const size=Math.floor(match[2].length*3/4)-(match[2].endsWith("==")?2:match[2].endsWith("=")?1:0);
    const ext=match[1]==="jpeg"?"jpg":match[1];
    // Enhanced copies remain optional, validated raster data; identity is the
    // original image so repeated captures never create an extra attachment.
    let enhancedUrl;
    const candidate=item?.enhancedUrl;
    if(typeof candidate==="string" && candidate.length+url.length<=3000000){
      const enhanced=/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(candidate);
      if(enhanced && enhanced[1].length%4===0){
        try{if(atob(enhanced[1].slice(0,16)).startsWith("\x89PNG\r\n\x1a\n"))enhancedUrl=candidate;}catch{}
      }
    }
    images.push({id:"capture-photo-"+key,name:"Captured "+(typeof item.name === "string" && item.name.startsWith("Captured diagram")?"diagram":"image")+"."+ext,url,...(enhancedUrl?{enhancedUrl}:{}),size,sizeFormatted:size>=1024?(size/1024).toFixed(1)+" KB":size+" B",date:new Date().toLocaleDateString()});
  }
  return {images,photoKeys:[...keys],added:images.length-before};
}

// Use the explicit Start node whenever it has been set. Editor selection is
// only a default for the first enable; a missing locked node never falls back.
export function captureStartId(state, selectedId = null) {
  return state?.startNodeId ?? selectedId ?? null;
}
