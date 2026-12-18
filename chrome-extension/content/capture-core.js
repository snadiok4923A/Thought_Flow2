// Shared capture engine for the ThoughtFlow AI Capture extension.
// Platform-specific selectors live in selectors-chatgpt.js / selectors-gemini.js;
// this file only handles pairing, streaming/stability detection, baseline
// (no retro-capture), duplicate prevention and sending.
//
// Contract: globalThis.TF_SELECTORS = {
//   platform, label, isSupportedPage(), getConversationId(),
//   collectMessages(): [{role:'user'|'assistant', text, id}],
//   isStreaming(), probeStrategy?()
// }
//
// Diagnostics: every stage logs a short content-free event via TFDebug
// (console + chrome.storage ring buffer → popup "Diagnostics").

(function () {
  const SCAN_DEBOUNCE_MS = 200;
  const DEFAULT_STABILITY_MS = 2000;
  const SEEN_CAP = 600;
  const LIVE_INTENT_TTL_MS = 180000; // user input only, never chat history
  const LIVE_TURN_TTL_MS = 600000; // allow updates to one live answer
  const SUBMISSION_INTENT_TTL_MS = 120000; // for a new ChatGPT conversation URL
  // Web sessionStorage is scoped to this ChatGPT browser tab/origin and lives
  // across full document navigation; unlike JS variables, it survives the
  // transition from / to /c/<id>. Only a question fingerprint is stored.
  const CHATGPT_SEND_SESSION_KEY = "thoughtflow:chatgpt:recent-send:v1";
  // A platform that reports "generating" and then stops is a genuine
  // completion signal. Once the indicator goes idle, a short static window is
  // enough, instead of the conservative no-signal stability window.
  const COMPLETION_SETTLE_MS = 650;
  const COMPLETION_SIGNAL_TTL_MS = 15000;

  function dbg(event, detail) {
    try {
      globalThis.TFDebug.log(event, detail);
    } catch {
      console.info("[ThoughtFlow Capture]", event, detail || "");
    }
  }

  // Non-crypto fingerprint used only for client-side dedupe;
  // the backend re-hashes with SHA-256.
  function hash(str) {
    let h1 = 5381;
    let h2 = 52711;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = ((h1 << 5) + h1) ^ c;
      h2 = ((h2 << 5) + h2) ^ c;
    }
    return (h1 >>> 0).toString(36) + "-" + (h2 >>> 0).toString(36);
  }

  const normalize = (s) => String(s || "").replace(/\s+/g, " ").trim();

  // Stable turn identity: the same question at the same position in the same
  // conversation is ONE turn for its whole lifetime. DOM message ids are
  // remounted by the chat UIs and the answer grows while streaming, so neither
  // may be part of the identity — that used to create duplicate nodes and
  // stranded partial answers.
  function pairFingerprint(platform, convId, p) {
    return hash(
      [platform, convId || "", String(p.qOccurrence || 0), normalize(p.question)].join("\u0000")
    );
  }

  // A speaker heading ("ChatGPT said:") is interface chrome, never an answer.
  // Saving it produced notes with only the question and that label while the
  // real answer was still rendering — and a label never grows, so no update
  // could ever repair the note.
  const SPEAKER_LABEL_ONLY =
    /^(?:you|chatgpt|gemini|claude|assistant|user|model|ai)\s+said$/i;

  function isSpeakerLabelOnly(text) {
    return SPEAKER_LABEL_ONLY.test(normalize(text).replace(/[\s:]+$/, ""));
  }


  // Serialize semantic answer content, never the provider's raw page HTML.
  // DOM references remain local to the content script; only safe strings are
  // sent for an eligible LIVE reply. Plain text still owns turn identity.
  function richAnswer(roots, fallbackText, platform = "") {
    if (!roots?.length) return "";
    const allowed = new Set("p div span br hr h1 h2 h3 h4 h5 h6 strong b em i u s del strike sub sup mark blockquote ul ol li dl dt dd pre code table caption thead tbody tfoot tr th td a".split(" "));
    const drop = new Set("script style iframe object embed link meta base template form input textarea select button svg canvas video audio noscript".split(" "));
    const escape = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    const normalizeCoverage = (s) => String(s || "").replace(/(?:chatgpt|gemini|assistant|model|you)\s+said\s*:/gi,"").replace(/\s+/g,"");
    const gemini = platform === "gemini";
    const coverage = normalizeCoverage(fallbackText);
    const tableRoles = { table: "table", rowgroup: "tbody", row: "tr", columnheader: "th", rowheader: "th", cell: "td", gridcell: "td" };
    const sourceSelector = 'source-inline-chip, source-chip, citation-chip, [class*="citation" i], [class*="source-chip" i], [data-test-id*="citation" i], [data-testid*="citation" i], [aria-label*="source" i]';
    function sourceLabel(node) {
      if (!gemini || !node.getClientRects?.().length) return "";
      const label = String(node.innerText || "").trim();
      if (!label || label.length > 300 || !coverage.includes(normalizeCoverage(label))) return "";
      if (/^(?:copy|copy code|copy table|show sources|sources|share|more|expand|collapse|like|dislike|regenerate|read aloud|listen)$/i.test(label)) return "";
      // Gemini source chips may be buttons, sometimes aria-hidden but visibly
      // rendered. Keep their visible label, never their interactive behavior.
      const marked = node.closest?.(sourceSelector);
      const domainLabel = /(?:^|[\s(])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[\/\s)]|$)/i.test(label);
      return marked || domainLabel ? label : "";
    }
    let chars = 0;
    let structured = false;
    function walk(node, depth = 0) {
      if (depth > 150 || ++chars > 100000) throw Error("rich content too large");
      if (node.nodeType === 3) return escape(node.nodeValue);
      if (node.nodeType !== 1) return "";
      const originalTag = String(node.localName || "").toLowerCase();
      if (node.hidden || node.matches?.(".sr-only, .visually-hidden, [role='toolbar'], [data-testid='copy-turn-action-button'], [data-testid='copy-code-button']")) return "";
      if (gemini && (originalTag === "button" || node.getAttribute("aria-hidden") === "true")) {
        const label = sourceLabel(node);
        if (label) return "<span>" + escape(label) + "</span>";
      }
      if (drop.has(originalTag) || node.getAttribute("aria-hidden") === "true") return "";
      // Gemini can use custom wrappers or accessible role-based tables.
      // Convert explicit semantics, not guessed columns from flattened text.
      const role = node.getAttribute("role") || "";
      const tag = gemini && !allowed.has(originalTag) && Object.hasOwn(tableRoles, role)
        ? tableRoles[role]
        : gemini && (originalTag === "div" || originalTag === "span") && Object.hasOwn(tableRoles, role)
          ? tableRoles[role] : originalTag;
      // Some providers show accessible MathML and visual math simultaneously.
      // Keep the readable TeX annotation once instead of duplicating glyphs.
      if (node.matches?.(".katex")) {
        const tex = node.querySelector("annotation[encoding='application/x-tex']")?.textContent;
        if (tex) { structured = true; return "<code>" + escape(tex) + "</code>"; }
      }
      let children = Array.from(node.childNodes || [], (child) => walk(child, depth + 1)).join("");
      if (!allowed.has(tag)) return children;
      if (/^(p|br|table|pre|code|h[1-6]|strong|b|em|i|ul|ol|blockquote|a|dl|hr)$/.test(tag)) structured = true;
      if (tag === "br" || tag === "hr") return "<" + tag + ">";
      let attrs = "";
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        try {
          const url = new URL(href, location.href);
          if (["http:","https:","mailto:"].includes(url.protocol)) attrs = ' href="' + escape(url.href) + '"';
        } catch { /* text remains */ }
      }
      if (tag === "td" || tag === "th" || tag === "ol" || tag === "li") {
        for (const key of tag === "ol" ? ["start"] : tag === "li" ? ["value"] : ["colspan","rowspan"]) {
          const value = node.getAttribute(key);
          if (value && /^\d{1,4}$/.test(value)) attrs += " " + key + '="' + value + '"';
        }
      }
      return "<" + tag + attrs + ">" + children + "</" + tag + ">";
    }
    try {
      const unique = Array.from(new Set(roots)).filter((root) => root?.nodeType === 1 &&
        !roots.some((other) => other !== root && other?.contains?.(root)));
      if (!unique.length) return "";
      const html = unique.map((root) => walk(root)).join("");
      if (!structured || !html || html.length > 500000) return "";
      // A partial/mismatched DOM snapshot is worse than the complete text.
      // Check coverage without whitespace (table cells render with different
      // tabs/newlines). Ignore common UI text and list numbering only.
      const template = document.createElement("template");
      template.innerHTML = html;
      const visible = normalizeCoverage(template.content.textContent);
      if (!visible) return "";
      // Require each meaningful source line in order. Browser innerText may
      // include list markers or standalone Copy controls; tolerate only those
      // presentation differences. Never accept a rich snapshot just because
      // its character count looks close to the complete answer.
      let cursor = 0;
      for (const line of String(fallbackText || "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || /^(?:copy|copy code|copy table|(?:chatgpt|gemini|assistant|model|you) said:?)$/i.test(trimmed)) continue;
        const exact = normalizeCoverage(trimmed);
        let offset = visible.indexOf(exact, cursor);
        let length = exact.length;
        if (offset < 0) {
          const withoutMarker = normalizeCoverage(trimmed.replace(/^(?:[•●▪◦*-]|\d+[.)])\s+/, ""));
          if (withoutMarker && withoutMarker !== exact) {
            offset = visible.indexOf(withoutMarker, cursor);
            length = withoutMarker.length;
          }
        }
        if (offset < 0) return "";
        cursor = offset + length;
      }
      return html;
    } catch { return ""; }
  }


  function fullDiagramRect(rect,viewport){
    if(!rect||!viewport||![rect.left,rect.top,rect.right,rect.bottom,viewport.width,viewport.height].every(Number.isFinite))return null;
    const x=rect.left,y=rect.top,width=rect.right-x,height=rect.bottom-y;
    if(width<120||height<80||x<0||y<0||rect.right>viewport.width||rect.bottom>viewport.height)return null;
    return {x,y,width,height};
  }

  function diagramCandidates(roots){
    const elements=new Set(),out=[];
    const selector="img,svg,canvas,iframe,[role='img']";
    for(const root of roots||[]){
      if(root?.nodeType!==1||!root.isConnected)continue;
      if(root.matches(selector))elements.add(root);
      for(const el of root.querySelectorAll(selector))elements.add(el);
    }
    for(const el of elements){
      if(el.closest("button,[role='button'] svg,[role='toolbar'],[hidden],[aria-hidden='true'],.katex,.MathJax,.sr-only,table"))continue;
      if(el.localName==="img"&&(!el.complete||!el.naturalWidth||!el.naturalHeight))continue;
      if(el.localName==="canvas"&&(!el.width||!el.height))continue;
      const rect=el.getBoundingClientRect();
      if(rect.width<120||rect.height<80)continue;
      const css=el.ownerDocument.defaultView.getComputedStyle(el);
      if(css.visibility==="hidden"||css.display==="none"||Number(css.opacity)===0)continue;
      out.push(el);
      if(out.length>=80)break;
    }
    // Prefer the outer explicitly visual element when it encloses other media.
    return out.filter(el=>!out.some(other=>other!==el&&other.contains(el)));
  }

  function visibleDiagramRect(el){
    if(!el?.isConnected)return null;
    const doc=el.ownerDocument,win=doc.defaultView;
    const box=el.getBoundingClientRect(),r=fullDiagramRect(box,{width:win.innerWidth,height:win.innerHeight});
    if(!r)return null;
    for(let p=el.parentElement;p&&p!==doc.documentElement;p=p.parentElement){
      const style=win.getComputedStyle(p);
      const clipX=/hidden|clip|scroll|auto/.test(style.overflowX),clipY=/hidden|clip|scroll|auto/.test(style.overflowY);
      if(clipX||clipY){
        const b=p.getBoundingClientRect(),left=b.left+p.clientLeft,top=b.top+p.clientTop;
        if(clipX&&(box.left<left-1||box.right>left+p.clientWidth+1))return null;
        if(clipY&&(box.top<top-1||box.bottom>top+p.clientHeight+1))return null;
      }
    }
    // Avoid an obscured visual (composer, modal, another overlay, etc.).
    for(const [fx,fy] of [[.5,.5],[.08,.08],[.92,.08],[.08,.92],[.92,.92]]){
      const hit=doc.elementFromPoint(r.x+r.width*fx,r.y+r.height*fy);
      if(!hit||!(el===hit||el.contains(hit)))return null;
    }
    return r;
  }

  function start(selectors) {
    if (!selectors || typeof selectors.collectMessages !== "function") return;
    if (!selectors.isSupportedPage()) return;

    // A legacy setting may still exist in chrome.storage.sync, but live-only
    // mode intentionally never replays a failed auto-capture later.
    const SEND_RETRY_COOLDOWN_MS = 30000;

    const state = {
      settings: { captureEnabled: true, stabilityMs: DEFAULT_STABILITY_MS },
      seen: new Set(),
      stats: new Map(), // fp -> { lastSig, stableSince }
      convId: null,
      baselineDone: false,
      submittedQuestions: [], // explicit ChatGPT send intent, for navigation only
      liveInputs: [], // current tab's typed prompts: hashes + baseline identities only
      liveTurns: new Map(), // only Q+A turns initiated while this capture was active
      oldTurnsLogged: new Set(),
      scanTimer: null,
      lastScanSig: "",
      waitingLogged: new Set(),
      inflight: new Set(), // sends awaiting a server response
      retryAfter: new Map(), // fp -> next short-lived retry in THIS active chat only
      deliveryAttempts: new Map(), // bounded, in-memory transient failures only
      sentAnswers: new Map(), // fp -> answer signature already delivered
      wakeTimer: null, // precise wake-up when the next settle/retry deadline is known
      sessionActive: true, // website panel armed via direct messaging (no polling)
      streaming: false, // previously observed streaming state (transition detection)
      completedAt: 0, // timestamp of the last streaming → idle transition
    };

    dbg("content-loaded", selectors.label + " @ " + location.host);

    // ---- seen list (client-side duplicate guard) ----
    chrome.storage.local.get(["tfSeen"], (r) => {
      (r.tfSeen || []).forEach((f) => state.seen.add(f));
      dbg("seen-list-loaded", state.seen.size + " fingerprints");
    });

    function remember(fp) {
      state.seen.add(fp);
      chrome.storage.local.set({ tfSeen: Array.from(state.seen).slice(-SEEN_CAP) });
    }

    // ---- settings ----
    chrome.storage.sync.get(
      { captureEnabled: true, stabilityMs: DEFAULT_STABILITY_MS, retryCooldownMs: SEND_RETRY_COOLDOWN_MS },
      (items) => {
        const wasEnabled = state.settings.captureEnabled;
        state.settings = items;
        dbg("settings", `enabled=${items.captureEnabled} stabilityMs=${items.stabilityMs}`);
        if (!wasEnabled && items.captureEnabled) {
          state.baselineDone = false;
          state.liveInputs = [];
          state.liveTurns.clear();
        } // Never import earlier conversations when capture is re-enabled
      }
    );
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      const before = state.settings.captureEnabled;
      if (changes.captureEnabled) {
        state.settings.captureEnabled = changes.captureEnabled.newValue;
        if(!state.settings.captureEnabled)hideDiagramControls();
      }
      if (changes.stabilityMs) state.settings.stabilityMs = changes.stabilityMs.newValue || DEFAULT_STABILITY_MS;
      if (changes.retryCooldownMs)
        state.settings.retryCooldownMs = changes.retryCooldownMs.newValue || SEND_RETRY_COOLDOWN_MS;
      if (before === false && state.settings.captureEnabled) {
        state.baselineDone = false;
        state.liveInputs = [];
        state.liveTurns.clear();
        state.deliveryAttempts.clear();
        state.retryAfter.clear();
        state.submittedQuestions = [];
        dbg("settings", "capture re-enabled → live questions only");
      }
    });

    // When ChatGPT sends the FIRST message in a new conversation, it often
    // changes from / to /c/<id> after the user hits Send. The URL switch
    // resets baselineDone; if the first scan sees a completed answer, it is
    // incorrectly treated as old history and silently skipped. Remember
    // only deliberate Send/Enter actions, and permit just the LAST matching
    // Q+A to bypass that initial baseline.
    function submissionKey(value) {
      return normalize(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    }

    // In a new ChatGPT conversation, navigation sometimes replaces the
    // entire document. Without this marker, the new content script sees the
    // first completed Q+A as "old history" and skips it during baselining.
    // A short-lived hash persists across that navigation in this SAME tab.
    function restoreSubmittedQuestion() {
      if (selectors.platform !== "chatgpt") return;
      try {
        const json = sessionStorage.getItem(CHATGPT_SEND_SESSION_KEY);
        if (!json) return;
        const entry = JSON.parse(json);
        const now = Date.now();
        if (!entry || typeof entry.key !== "string" || !entry.key ||
            !Number.isFinite(entry.at) || now < entry.at ||
            now - entry.at >= SUBMISSION_INTENT_TTL_MS ||
            // Reloading the SAME already-open chat is not a live Send.
            // Only / -> /c/<new-id> navigation may recover an outbound Send.
            (typeof entry.fromPath === "string" &&
              entry.fromPath === (location.pathname || "/"))) {
          sessionStorage.removeItem(CHATGPT_SEND_SESSION_KEY);
          return;
        }
        state.submittedQuestions.push({ key: entry.key, at: entry.at });
        dbg("submission-restored", "recent ChatGPT Send across navigation");
      } catch (error) {
        // Browsers with blocked web storage still use the current page's
        // in-memory Send marker, without affecting Gemini or other providers.
        dbg("submission-storage-unavailable", error?.name || "storage");
      }
    }

    function consumeSubmittedQuestion(question) {
      if (selectors.platform !== "chatgpt") return;
      const key = submissionKey(question);
      state.submittedQuestions = state.submittedQuestions.filter((x) => x.key !== key);
      try {
        const raw = sessionStorage.getItem(CHATGPT_SEND_SESSION_KEY);
        const data = raw ? JSON.parse(raw) : null;
        if (data?.key === key) sessionStorage.removeItem(CHATGPT_SEND_SESSION_KEY);
      } catch { /* web storage unavailable */ }
    }

    // Only fresh user-composed questions qualify for automatic capture.
    // Merely opening a historical thread or restoring it after reload cannot
    // authorize captures, even when messages arrive in several DOM batches.
    function registerLiveInput(question) {
      const raw = normalize(question);
      const key = submissionKey(raw);
      if (!state.settings.captureEnabled || !key) return;
      const now = Date.now();
      const { pairs } = collectPairs();
      const known = new Set(pairs.map((p) => pairFingerprint(selectors.platform, state.convId, p)));
      state.liveInputs = state.liveInputs.filter((i) => now - i.at < LIVE_INTENT_TTL_MS);
      state.liveInputs.push({ key, at: now, known });
      if (state.liveInputs.length > 12) state.liveInputs.shift();
    }

    // Same input signal is used on Gemini, ChatGPT, Claude, DeepSeek, etc.
    // Only an ephemeral key is retained in memory, not prompt/answer text.
    if (document.addEventListener) {
      document.addEventListener("input", (event) => {
        const el = event.target?.closest?.(
          'textarea, input:not([type="hidden"]), [contenteditable="true"], [role="textbox"]'
        );
        if (!el) return;
        registerLiveInput(el.value || el.innerText || el.textContent || "");
      }, true);
    }

    function liveTurnEligible(p, fp, idx, lastIdx, now) {
      const acceptedAt = state.liveTurns.get(fp);
      if (acceptedAt && now - acceptedAt <= LIVE_TURN_TTL_MS) return true;
      if (idx !== lastIdx) return false;
      const key = submissionKey(p.question);
      const intent = state.liveInputs.find((i) =>
        i.key === key && now >= i.at && now - i.at < LIVE_INTENT_TTL_MS &&
        !i.known.has(fp)
      );
      if (!intent) return false;
      // One typed question can unlock only ONE new turn. Its answer may
      // continue growing, but history in a different route cannot reuse it.
      state.liveInputs = state.liveInputs.filter((i) => i !== intent);
      for (const [turn, at] of state.liveTurns) {
        if (now - at > LIVE_TURN_TTL_MS || state.liveTurns.size > 64) {
          state.liveTurns.delete(turn);
        }
      }
      state.liveTurns.set(fp, now);
      dbg("live-turn", `q=${p.question.length}c platform=${selectors.platform}`);
      return true;
    }

    function markSubmittedQuestion(question) {
      const raw = normalize(question);
      const key = submissionKey(raw);
      if (!key || selectors.platform !== "chatgpt" || !state.settings.captureEnabled) return;
      registerLiveInput(raw);
      const now = Date.now();
      state.submittedQuestions = state.submittedQuestions
        .filter((item) => now - item.at < SUBMISSION_INTENT_TTL_MS);
      state.submittedQuestions.push({ key, at: now });
      if (state.submittedQuestions.length > 8) state.submittedQuestions.shift();
      dbg("submission-observed", `q=${raw.length}c`);
      try {
        sessionStorage.setItem(CHATGPT_SEND_SESSION_KEY,
          JSON.stringify({ key, at: now, fromPath: location.pathname || "/" }));
        dbg("submission-saved", "fingerprint persisted in this ChatGPT tab");
      } catch (error) {
        dbg("submission-storage-unavailable", error?.name || "storage");
      }
    }

    function isRecentlySubmitted(question, idx, lastIdx, now) {
      if (selectors.platform !== "chatgpt" || idx !== lastIdx) return false;
      const key = submissionKey(question);
      return !!key && state.submittedQuestions.some((item) =>
        item.key === key && now - item.at >= 0 &&
        now - item.at < SUBMISSION_INTENT_TTL_MS
      );
    }

    // User sends a message manually from ChatGPT using the Send button or
    // Enter. Capture BEFORE ChatGPT clears the composer. This also handles
    // Notes-originated requests, which explicitly mark intent before click.
    function readChatGPTComposer() {
      const el = document.querySelector?.(
        'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"], ' +
        '#prompt-textarea, [data-testid="composer-input"], .ProseMirror[contenteditable="true"]'
      );
      return el ? (el.value || el.innerText || el.textContent || "") : "";
    }

    if (selectors.platform === "chatgpt" && document.addEventListener) {
      document.addEventListener("click", (event) => {
        const send = event.target?.closest?.(
          'button[data-testid="send-button"], button[data-testid="composer-send-button"], ' +
          'button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"], ' +
          'form[data-chatgpt-composer] button[type="submit"]'
        );
        if (send) markSubmittedQuestion(readChatGPTComposer());
      }, true);
      // The 2026 Chat/Work composer may use a form submit without any
      // legacy send-button identifier.
      document.addEventListener("submit", (event) => {
        if (event.target?.matches?.('form[data-chatgpt-composer]'))
          markSubmittedQuestion(readChatGPTComposer());
      }, true);
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing ||
            event.altKey || event.ctrlKey || event.metaKey) return;
        const inComposer = event.target?.closest?.(
          '#prompt-textarea, [data-testid="composer-input"], .ProseMirror[contenteditable="true"], ' +
          'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]'
        );
        if (inComposer) markSubmittedQuestion(readChatGPTComposer());
      }, true);
    }

    // Other platforms (Gemini, Claude, DeepSeek, …) have no dedicated submit
    // hook, so a question typed before this script finished starting used to
    // have no live intent and was silently treated as history. Register the
    // composer text at submit time as well as on input.
    function genericComposerText() {
      const el = document.querySelector?.(
        'textarea, [contenteditable="true"][role="textbox"], ' +
        '[contenteditable="true"], [role="textbox"]'
      );
      return el ? (el.value || el.innerText || el.textContent || "") : "";
    }

    if (selectors.platform !== "chatgpt" && document.addEventListener) {
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing ||
            event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.target?.closest?.('textarea, [contenteditable="true"], [role="textbox"]')) {
          const text = genericComposerText();
          if (text) registerLiveInput(text);
        }
      }, true);
      document.addEventListener("click", (event) => {
        const send = event.target?.closest?.(
          'button[type="submit"], [data-testid*="send" i], [aria-label*="send" i]'
        );
        if (!send) return;
        const text = genericComposerText();
        if (text) registerLiveInput(text);
      }, true);
    }

    // ---- pairing: user → assistant, in document order ----
    // One assistant reply can be rendered as several rows (a markdown body plus
    // a separate code block, or a turn re-mounted in parts). Keeping only the
    // last row truncated the saved answer — merge the rows instead.
    function mergeAssistantText(previous, next) {
      const aRaw = String(previous || "");
      const bRaw = String(next || "");
      if (!aRaw.trim()) return bRaw;
      if (!bRaw.trim()) return aRaw;
      const a = aRaw.trim();
      const b = bRaw.trim();
      if (a === b) return aRaw;
      if (a.includes(b)) return aRaw; // shorter re-render of the same body
      if (b.includes(a)) return bRaw; // the same body grew in place
      return a + "\n\n" + b; // reply split across containers
    }

    function collectPairs() {
      const msgs = selectors.collectMessages().filter((m) => m && m.text);
      const pairs = [];
      // Occurrence of an identical question within the conversation keeps
      // repeated questions separate while staying stable under virtualization.
      const occurrences = new Map();
      let cur = null;
      const finish = () => {
        if (cur && cur.question && cur.answer) pairs.push(cur);
        cur = null;
      };
      for (const m of msgs) {
        if (m.role === "user") {
          finish();
          const qKey = normalize(m.text).toLowerCase();
          const occurrence = occurrences.get(qKey) || 0;
          occurrences.set(qKey, occurrence + 1);
          cur = { question: m.text, qid: m.id || "", answer: "", aid: "", qOccurrence: occurrence, richRoots: [], visualRoots: [] };
        } else if (m.role === "assistant" && cur) {
          const previous = cur.answer;
          const merged = mergeAssistantText(previous, m.text);
          const roots = Array.isArray(m.richRoots) ? m.richRoots : [];
          if (!previous || merged === m.text && merged !== previous) cur.richRoots = roots.slice();
          else if (merged !== previous) cur.richRoots = [...cur.richRoots, ...roots];
          else if (merged === m.text && !cur.richRoots.length) cur.richRoots = roots.slice();
          cur.visualRoots.push(...(Array.isArray(m.mediaRoots) ? m.mediaRoots : roots));
          cur.answer = merged;
          cur.aid = m.id || "";
        }
      }
      finish();
      return { pairs, msgCount: msgs.length };
    }

    function shortLiveRetry(fp, reason) {
      // A brief website render/reload can reject a valid LIVE Q+A as "busy"
      // or time out. Dropping it forever is incorrect, but storing history
      // for later replay violates live-only mode. Retry only in this active
      // tab (at most twice, within 20 seconds), never to disk.
      const retryable = new Set(["busy", "bridge-timeout", "app-timeout",
        "bridge-unavailable", "error"]);
      if (!retryable.has(reason)) return false;
      const now = Date.now();
      const attempt = state.deliveryAttempts.get(fp) || { count: 0, firstAt: now };
      if (attempt.count >= 2 || now - attempt.firstAt > 20000) return false;
      attempt.count++;
      state.deliveryAttempts.set(fp, attempt);
      state.retryAfter.set(fp, now + 1200);
      dbg("live-retry", `${reason} attempt=${attempt.count}/2`);
      return true;
    }

    function send(pair, fp, convId) {
      // Never mark a pair as "seen" before the server durably accepts (or
      // queues, or definitively rejects) it — otherwise a transient drop
      // (website panel OFF, network blip) would lose the answer forever.
      state.inflight.add(fp);
      const signature = pair.answerSig;
      const settle = (resp) => {
        state.inflight.delete(fp);
        const err = chrome.runtime.lastError;
        if (err) {
          // Lost runtime channels after extension reload should not replay
          // older chats. No persistent retry is attempted.
          remember(fp);
          state.deliveryAttempts.delete(fp);
          dbg("live-drop", (err.message || "runtime error") + " — no backlog retry");
          return;
        }
        if (!resp) {
          remember(fp);
          dbg("live-drop", "background did not respond — no backlog retry");
          return;
        }
        if (resp.drop) {
          if (shortLiveRetry(fp, resp.reason)) return;
          state.deliveryAttempts.delete(fp);
          if (resp.reason === "auth" || resp.reason === "invalid") {
            // Permanent (bad token / bad payload) — never retry, but don't loop either.
            remember(fp);
            dbg("send-dropped", `${resp.reason} (permanent — not retrying)`);
          } else {
            // Live-only: nothing is queued for later replay. Forget the turn
            // instead of marking it seen, so re-asking the same question after
            // the panel comes back is not silently skipped.
            state.liveTurns.delete(fp);
            state.retryAfter.delete(fp);
            dbg("live-drop", (resp.reason || "unavailable") + " — no backlog retry");
          }
          return;
        }
        remember(fp);
        state.deliveryAttempts.delete(fp);
        state.retryAfter.delete(fp);
        state.sentAnswers.set(fp, signature || hash(normalize(pair.answer) + (pair.answerHtml ? "\u0001" + pair.answerHtml : "")));
        consumeSubmittedQuestion(pair.question);
        if (resp.queued) dbg("send-ok", "queued (API offline)");
        else if (resp.duplicate) dbg("send-ok", "duplicate");
        else dbg("send-ok", "accepted");
      };
      const payload = {
        source: selectors.platform,
        conversationId: convId || "",
        question: pair.question,
        answer: pair.answer,
        ...(pair.answerHtml ? { answerHtml: pair.answerHtml } : {}),
        messageIds: [pair.qid, pair.aid].filter(Boolean),
        fingerprint: fp,
        // direction + parentNodeId are intentionally omitted: the server fills
        // them from the website session (panel/popup), which owns that state.
      };
      dbg("send", `q=${pair.question.length}c a=${pair.answer.length}c fp=${fp}`);
      const dispatch = () => {
        if (!state.sessionActive || !state.settings.captureEnabled || state.convId !== convId || !state.liveTurns.has(fp)) {
          state.inflight.delete(fp);
          return;
        }
        try {
          chrome.runtime.sendMessage({ type: "TF_TRY_SEND", payload }, settle);
      } catch {
        state.inflight.delete(fp);
        remember(fp);
        dbg("live-drop", "extension reloading — no backlog retry");
        }
      };
      // Automatic capture is text/rich HTML only. Photos are added exclusively
      // by the explicit Capture visible diagram action (or manual file import).
      dispatch();
    }

    function tick() {
      try {
        if (!selectors.isSupportedPage()) return;

        // StudyFlow ownership lock: a ChatGPT turn driven by QuestionFlow belongs
        // to QuestionFlow and must not also become a ThoughtFlow capture node.
        try {
          if (globalThis.__studyflowQfTurn && Date.now() < globalThis.__studyflowQfTurn.until) return;
        } catch { /* optional lock */ }

        // Capture stopped by the website: do no work at all until re-armed.
        if (!state.sessionActive) return;

        // Conversation switch (or first load) → baseline the existing thread so
        // old conversations are never retro-captured.
        const convId = selectors.getConversationId() || "";
        if (state.convId === null) {
          state.convId = convId;
          state.baselineDone = false;
        } else if (convId !== state.convId) {
          dbg("conversation-switch", (state.convId || "(new)") + " → " + (convId || "(new)"));
          state.convId = convId;
          state.baselineDone = false;
          state.stats.clear();
          state.sentAnswers.clear();
          state.liveTurns.clear();
          state.deliveryAttempts.clear();
          state.retryAfter.clear();
          state.oldTurnsLogged.clear();
        }

        const { pairs, msgCount } = collectPairs();
        try { updateDiagramControls(pairs, convId); } catch (error) {
          // Visual detection must never interrupt automatic text capture.
          hideDiagramControls();
          dbg("diagram-ui-error", error?.message || "visual controls unavailable");
        }
        const streaming = selectors.isStreaming();
        // Completion detection: a true → false transition is the platform
        // saying "this answer is finished". Recorded so the settle window can
        // be short and still safe.
        if (state.streaming && !streaming) {
          state.completedAt = Date.now();
          dbg("stream-complete", "answer finished streaming — settling");
        }
        state.streaming = streaming;
        const enabled = state.settings.captureEnabled;
        // Conservative window used when NO completion signal was observed
        // (e.g. an answer that rendered in one piece, or an indicator ChatGPT
        // removed between sections). Do not capture a tiny early fragment
        // while the full answer may still be pending. When the platform does
        // signal completion, the shorter completion deadline below applies.
        // Gemini and other platforms keep their existing settings.
        const baseStabilityMs = state.settings.stabilityMs || DEFAULT_STABILITY_MS;
        const stabilityMs = selectors.platform === "chatgpt"
          ? Math.max(8000, baseStabilityMs)
          : baseStabilityMs;
        const now = Date.now();

        // Throttled scan heartbeat — only when the observable state changes.
        const strategy = selectors.probeStrategy ? selectors.probeStrategy() : "-";
        const scanSig = `${msgCount}|${pairs.length}|${streaming}|${enabled}|${strategy}`;
        if (scanSig !== state.lastScanSig) {
          state.lastScanSig = scanSig;
          dbg("scan", `msgs=${msgCount} pairs=${pairs.length} streaming=${streaming} capture=${enabled} strategy=${strategy}`);
        }

        // An empty conversation has no existing Q+A pairs to baseline.
        // Without this, the first newly completed exchange is lost.
        if (!pairs.length) {
          state.baselineDone = true;
          return;
        }

        const lastIdx = pairs.length - 1;

        pairs.forEach((p, idx) => {
          // A common ChatGPT false-positive is a one-word assistant fragment
          // that merely echoes the question ("Another" → "another") while
          // a multi-part response is still rendering. Don't mark it seen,
          // and don't create a node until meaningful assistant text appears.
          if (selectors.platform === "chatgpt" &&
              normalize(p.question).toLowerCase() === normalize(p.answer).toLowerCase() &&
              p.answer.length <= 160) {
            dbg("answer-echo-wait", `q=${p.question.length}c a=${p.answer.length}c`);
            return;
          }
          // The assistant container can exist before its body renders, with
          // only ChatGPT's speaker heading inside. That is not an answer:
          // wait for real text instead of saving a question-only note.
          if (!normalize(p.answer) || isSpeakerLabelOnly(p.answer)) {
            dbg("answer-label-wait", `q=${p.question.length}c a=${p.answer.length}c`);
            return;
          }
          const fp = pairFingerprint(selectors.platform, state.convId, p);
          const submittedNow = isRecentlySubmitted(p.question, idx, lastIdx, now);
          const fpWasLive = state.liveTurns.has(fp);
          const live = submittedNow || liveTurnEligible(p, fp, idx, lastIdx, now);
          if (!enabled) return;
          if (!live) {
            if (idx === lastIdx && !state.oldTurnsLogged.has(fp)) {
              state.oldTurnsLogged.add(fp);
              dbg("history-ignored", `q=${p.question.length}c — no live input`);
            }
            return; // do not store or retry historical Q+A
          }
          if (!fpWasLive) state.liveTurns.set(fp, now);
          p.answerHtml = richAnswer(p.richRoots, p.answer, selectors.platform);
          const answerSig = hash(normalize(p.answer) + (p.answerHtml ? "\u0001" + p.answerHtml : ""));
          p.answerSig = answerSig;
          const sentSig = state.sentAnswers.get(fp);
          if (state.seen.has(fp)) {
            // An answer that grew after an earlier capture is the SAME turn,
            // not a new one: resend it (once settled) so the app updates its
            // existing node rather than creating a duplicate.
            if (!sentSig || sentSig === answerSig) {
              state.stats.delete(fp);
              return;
            }
          }
          // A send is already in flight for this pair — wait for its response.
          if (state.inflight.has(fp)) return;
          // Last attempt dropped (transient) — wait for the cooldown to expire.
          const retryAt = state.retryAfter.get(fp);
          if (retryAt && now < retryAt) return;
          if (retryAt && now >= retryAt) state.retryAfter.delete(fp);

          const sig = hash(normalize(p.question) + "\u0001" + answerSig);
          let st = state.stats.get(fp);
          if (!st || st.lastSig !== sig) {
            const first = !st;
            st = { lastSig: sig, stableSince: now };
            state.stats.set(fp, st);
            if (first && p.answer) {
              dbg("answer-seen", `q=${p.question.length}c a=${p.answer.length}c (waiting for completion)`);
            }
          }

          // Settled = text unchanged for stabilityMs AND (not streaming OR
          // text static for 3× stabilityMs — a stuck streaming indicator
          // can never block capture forever).
          const stableFor = now - st.stableSince;
          const stuckStreaming = streaming && stableFor >= stabilityMs * 3;
          // Completion-triggered settle: the platform already declared the
          // answer finished, so a short static window is enough. Any extra
          // token moves stableSince forward and the answer is delivered again
          // as an UPDATE to the same node. Without a completion signal the
          // conservative window stays (never truncate a silent answer).
          const freshCompletion = !streaming && state.completedAt > 0 &&
            now - state.completedAt < COMPLETION_SIGNAL_TTL_MS;
          const completionDeadline = freshCompletion
            ? Math.max(st.stableSince, state.completedAt) + Math.min(stabilityMs, COMPLETION_SETTLE_MS)
            : Infinity;
          st.deadline = streaming
            ? st.stableSince + stabilityMs * 3
            : Math.min(st.stableSince + stabilityMs, completionDeadline);
          const settled = now >= st.deadline;

          // A freshly typed question is the ONLY automatic exception to the
          // conversation baseline. Streaming old history does not count as live.
          if (!state.baselineDone && !live) return;

          if (settled) {
            state.stats.delete(fp);
            if (streaming && stuckStreaming) dbg("streaming-override", "indicator stuck — text static, capturing");
            send(p, fp, state.convId);
          }
          // else: still streaming or text still changing → wait.
        });

        state.baselineDone = true;

        // Wake the scanner exactly when the least-settled pair (or the next
        // cooldown-retry) could be due — instead of waiting for the next
        // random DOM mutation or the 3 s safety interval on a quiet page.
        let wakeIn = Infinity;
        for (const st of state.stats.values()) {
          const target = typeof st.deadline === "number"
            ? st.deadline
            : st.stableSince + stabilityMs;
          const remaining = target - now;
          if (remaining < wakeIn) wakeIn = remaining;
        }
        for (const t of state.retryAfter.values()) {
          const remaining = t - now;
          if (remaining >= 0 && remaining < wakeIn) wakeIn = remaining;
        }
        if (Number.isFinite(wakeIn)) {
          const delay = Math.max(60, Math.min(wakeIn + 40, 4000));
          if (state.wakeTimer) clearTimeout(state.wakeTimer);
          state.wakeTimer = setTimeout(() => {
            state.wakeTimer = null;
            tick();
          }, delay);
        }
      } catch (e) {
        dbg("scan-error", (e && e.message) || "DOM error");
      }
    }

    function schedule() {
      if (state.scanTimer) clearTimeout(state.scanTimer);
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        tick();
      }, SCAN_DEBOUNCE_MS);
    }

    // ---- Direct session control (website panel ⇄ background) -----------------
    // Event-driven, no polling: the background pushes the panel state the
    // moment it changes. ON re-opens the conversation baseline so the very
    // next submitted question is a live turn (even one typed before enabling),
    // while old history still never qualifies. OFF stops all work instantly.
    function applySession(active) {
      const next = active !== false;
      if (next === state.sessionActive) return { ok: true, active: next };
      state.sessionActive = next;
      state.baselineDone = false;
      state.stats.clear();
      state.retryAfter.clear();
      state.deliveryAttempts.clear();
      state.completedAt = 0;
      if (!next) {
        cancelDiagramPicker?.();
        hideDiagramControls();
        // OFF: forget typed intents so nothing is delivered after the user
        // stopped capture.
        state.liveInputs = [];
        state.liveTurns.clear();
        dbg("session-paused", "live capture off");
      } else {
        dbg("session-active", "live capture armed");
        tick();
      }
      return { ok: true, active: next };
    }


    let cancelDiagramPicker=null;
    function pickDiagramRegion(token){
      if(diagramBusyLocal)return {ok:false,reason:"A diagram capture is in progress."};
      if(!state.sessionActive||!state.settings.captureEnabled||selectors.isStreaming())return {ok:false,reason:"Turn capture ON and wait for the reply."};
      const conv=selectors.getConversationId()||"";
      if(conv!==state.convId)return {ok:false,reason:"Open the captured conversation."};
      const {pairs}=collectPairs(),pair=pairs[pairs.length-1];
      if(!pair)return {ok:false,reason:"No captured answer found."};
      const fp=pairFingerprint(selectors.platform,conv,pair);
      if(!state.sentAnswers.has(fp)||state.inflight.has(fp))return {ok:false,reason:"Capture a new answer first."};
      cancelDiagramPicker?.();
      if(diagramUI)diagramUI.host.style.display="none";
      const host=document.createElement("div");
      Object.assign(host.style,{position:"fixed",inset:"0",zIndex:"2147483647",cursor:"crosshair",touchAction:"none"});
      const shadow=host.attachShadow({mode:"closed"}),guide=document.createElement("div"),box=document.createElement("div");
      Object.assign(guide.style,{position:"absolute",top:"10px",left:"50%",transform:"translateX(-50%)",background:"#18181b",color:"#fff",font:"14px system-ui",padding:"10px 14px",border:"1px solid #a855f7",borderRadius:"8px",maxWidth:"90vw",pointerEvents:"none"});
      guide.textContent="Drag around the actual diagram · attaches to latest captured answer · Esc cancels";
      Object.assign(box.style,{position:"absolute",border:"2px solid #a855f7",background:"rgba(168,85,247,.12)",boxSizing:"border-box",pointerEvents:"none",display:"none"});
      shadow.append(guide,box);document.documentElement.append(host);
      let start=null,closed=false,timer;
      function clean(){
        if(closed)return;closed=true;clearTimeout(timer);host.remove();
        window.removeEventListener("keydown",key,true);window.removeEventListener("resize",clean);
        document.removeEventListener("visibilitychange",visibility);cancelDiagramPicker=null;
        // Keep controls out of the screenshot until the explicit crop completes.
        if(diagramUI)diagramUI.host.style.display="";
      }
      function visibility(){if(document.hidden)clean();}
      function key(e){if(e.key==="Escape"){e.preventDefault();e.stopPropagation();clean();}}
      function bounds(e){return {x:Math.min(start.x,e.clientX),y:Math.min(start.y,e.clientY),width:Math.abs(start.x-e.clientX),height:Math.abs(start.y-e.clientY)};}
      function toast(message){
        const el=document.createElement("div");el.textContent=message;
        Object.assign(el.style,{position:"fixed",top:"12px",left:"50%",transform:"translateX(-50%)",zIndex:"2147483647",background:"#18181b",color:"#fff",padding:"12px",border:"1px solid #a855f7",borderRadius:"8px",font:"14px system-ui",maxWidth:"90vw"});
        document.documentElement.append(el);setTimeout(()=>el.remove(),4500);
      }
      host.addEventListener("pointerdown",e=>{if(e.button!==0)return;e.preventDefault();e.stopPropagation();start={x:e.clientX,y:e.clientY};host.setPointerCapture(e.pointerId);});
      host.addEventListener("pointermove",e=>{if(!start)return;const r=bounds(e);Object.assign(box.style,{display:"block",left:r.x+"px",top:r.y+"px",width:r.width+"px",height:r.height+"px"});});
      host.addEventListener("pointercancel",clean);
      host.addEventListener("pointerup",async e=>{
        if(!start)return;e.preventDefault();e.stopPropagation();
        const rect=bounds(e),viewport={width:innerWidth,height:innerHeight};
        clean();if(rect.width<32||rect.height<32){toast("Select a larger diagram area.");return;}
        diagramBusyLocal=true;
        if(diagramUI)diagramUI.host.style.display="none";
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        if(document.hidden||!state.sessionActive||!state.settings.captureEnabled||(selectors.getConversationId()||"")!==conv){diagramBusyLocal=false;if(diagramUI)diagramUI.host.style.display="";toast("Capture cancelled: page changed.");return;}
        try{
          const result=await chrome.runtime.sendMessage({type:"TF_CROP_DIAGRAM_REGION",token,rect,viewport,turn:{
            source:selectors.platform,conversationId:conv,question:pair.question,answer:pair.answer,
            messageIds:[pair.qid,pair.aid].filter(Boolean),fingerprint:fp
          }});
          toast(result?.ok?(result.duplicate?"Diagram already attached.":"Original diagram attached to Photos."):"Could not attach: "+(result?.reason||"no response"));
        }catch{toast("Diagram capture failed. Reload the extension.");}
        finally{diagramBusyLocal=false;if(diagramUI)diagramUI.host.style.display="";}
      });
      window.addEventListener("keydown",key,true);window.addEventListener("resize",clean);document.addEventListener("visibilitychange",visibility);
      cancelDiagramPicker=clean;timer=setTimeout(clean,55000);
      return {ok:true};
    }


    // Detection is read-only. Screenshots happen ONLY after a trusted click.
    // Closed shadow root isolates our UI from provider styling and scan mutations.
    let diagramUI=null, diagramItems=[], hoveredDiagram=null, diagramBusyLocal=false, captureNotice="", noticeTimer=null;
    const capturedVisuals=new WeakMap();
    const supportsDiagramControls=()=>["chatgpt","gemini"].includes(selectors.platform);
    function hideDiagramControls(){
      diagramItems=[];hoveredDiagram=null;
      if(diagramUI){diagramUI.host.remove();diagramUI=null;}
    }
    function setDiagramNotice(message){
      captureNotice=message;
      if(diagramUI){diagramUI.status.textContent=message;diagramUI.status.style.padding=message?"8px":"0";}
      clearTimeout(noticeTimer);
      if(message)noticeTimer=setTimeout(()=>{captureNotice="";if(diagramUI){diagramUI.status.textContent="";diagramUI.status.style.padding="0";}},5000);
    }
    function ensureDiagramControls(){
      if(diagramUI)return diagramUI;
      const host=document.createElement("div");
      Object.assign(host.style,{position:"fixed",inset:"0",zIndex:"2147483646",pointerEvents:"none"});
      const shadow=host.attachShadow({mode:"closed"});
      const style=document.createElement("style");
      style.textContent="button{font:600 12px system-ui;border:1px solid #8056b7;border-radius:9px;background:#21162d;color:#efe4ff;padding:8px 12px;cursor:pointer;pointer-events:auto;box-shadow:0 2px 12px #0005} button:focus-visible{outline:2px solid white} button:disabled{cursor:wait;opacity:.6}.glow{background:#731ccc;animation:tfPulse 1.8s ease-in-out infinite}@keyframes tfPulse{50%{box-shadow:0 0 15px #b16aff}}@media(prefers-reduced-motion:reduce){.glow{animation:none;box-shadow:0 0 12px #b16aff}}";
      const floating=document.createElement("button");floating.type="button";
      floating.setAttribute("aria-label","Manual screenshot capture");
      floating.title="Manual capture: drag to select any visible area";
      const scanIcon=document.createElementNS("http://www.w3.org/2000/svg","svg");
      scanIcon.setAttribute("viewBox","0 0 24 24");scanIcon.setAttribute("width","15");scanIcon.setAttribute("height","15");
      scanIcon.setAttribute("fill","none");scanIcon.setAttribute("stroke","currentColor");scanIcon.setAttribute("stroke-width","1.8");scanIcon.setAttribute("stroke-linecap","round");scanIcon.setAttribute("stroke-linejoin","round");scanIcon.setAttribute("aria-hidden","true");
      const corners=document.createElementNS("http://www.w3.org/2000/svg","path");corners.setAttribute("d","M4 8V5a1 1 0 0 1 1-1h3 M16 4h3a1 1 0 0 1 1 1v3 M20 16v3a1 1 0 0 1-1 1h-3 M8 20H5a1 1 0 0 1-1-1v-3 M8 12h8");
      scanIcon.append(corners);floating.append(scanIcon,document.createTextNode("Capture"));
      Object.assign(floating.style,{position:"absolute",right:"18px",bottom:"140px",display:"inline-flex",alignItems:"center",gap:"6px"});
      const outline=document.createElement("div");
      Object.assign(outline.style,{position:"absolute",border:"2px solid #a855f7",borderRadius:"7px",boxSizing:"border-box",display:"none",pointerEvents:"none"});
      const button=document.createElement("button");button.type="button";button.textContent="Capture diagram";
      Object.assign(button.style,{position:"absolute",display:"none"});
      const status=document.createElement("div");
      Object.assign(status.style,{position:"absolute",right:"18px",bottom:"183px",maxWidth:"270px",background:"#21162d",color:"#f3e8ff",font:"12px system-ui",borderRadius:"6px",padding:"0",pointerEvents:"none"});
      status.setAttribute("role","status");status.textContent=captureNotice;
      shadow.append(style,outline,button,floating,status);
      document.documentElement.append(host);
      diagramUI={host,floating,outline,button,status};
      button.addEventListener("click",e=>{if(e.isTrusted&&hoveredDiagram)captureDiagramElement(hoveredDiagram);});
      floating.addEventListener("click",async e=>{
        if(!e.isTrusted||diagramBusyLocal||cancelDiagramPicker)return;
        if(!state.sessionActive||!state.settings.captureEnabled||selectors.isStreaming()){
          setDiagramNotice("Turn capture ON and wait for the answer.");return;
        }
        diagramBusyLocal=true;
        floating.disabled=true;
        let result;
        try{
          result=await chrome.runtime.sendMessage({type:"TF_BEGIN_DIAGRAM_CROP"});
        }catch{setDiagramNotice("Reload the extension and try again.");}
        finally{diagramBusyLocal=false;floating.disabled=false;}
        if(result?.ok && result.token && diagramUI?.floating===floating){
          const picker=pickDiagramRegion(result.token);
          if(!picker.ok)setDiagramNotice(picker.reason);
        }else if(result)setDiagramNotice(result.reason||"Manual capture unavailable.");
      });
      return diagramUI;
    }
    function diagramRect(item){
      const ui=diagramUI,old=ui?.host.style.display;
      if(ui)ui.host.style.display="none";
      try{return visibleDiagramRect(item.el);}finally{if(ui)ui.host.style.display=old;}
    }
    function isDiagramReady(item){
      return item.conv===state.convId&&state.sentAnswers.has(item.fp)&&!state.inflight.has(item.fp);
    }
    function visualIdentity(item){
      const el=item.el;
      return item.fp+"|"+(el.localName==="img"?el.currentSrc||el.src:el.localName==="svg"?el.outerHTML:el.localName);
    }
    function wasDiagramCaptured(item){return capturedVisuals.get(item.el)===visualIdentity(item);}
    function updateDiagramControls(pairs,conv){
      if(!supportsDiagramControls()||!document.createElement||!document.documentElement?.append)return;
      if(!state.sessionActive||!state.settings.captureEnabled||document.hidden){hideDiagramControls();return;}
      const ui=ensureDiagramControls(),items=[],seen=new Set();
      // Limit geometry scanning to the latest few answers and those actually
      // delivered in the current live session. No image bytes are read.
      for(const p of pairs.slice(-12)){
        const fp=pairFingerprint(selectors.platform,conv,p);
        if(!state.sentAnswers.has(fp)&&p!==pairs[pairs.length-1])continue;
        for(const el of diagramCandidates(p.visualRoots)){
          if(seen.has(el))continue;seen.add(el);
          items.push({el,fp,conv,pair:p});
        }
      }
      diagramItems=items;
      if(hoveredDiagram){
        hoveredDiagram=items.find(i=>i.el===hoveredDiagram.el&&i.fp===hoveredDiagram.fp)||null;
        paintDiagramHover();
      }
      // When a badge is displayed over a diagram, do not let it interfere
      // with glow/unique-target hit testing.
      ui.floating.classList.toggle("glow",!diagramBusyLocal&&items.some(i=>!wasDiagramCaptured(i)&&diagramRect(i)));
    }
    function paintDiagramHover(){
      if(!diagramUI)return;
      const {outline,button}=diagramUI;
      const item=hoveredDiagram;
      // Hide our capture control during hit-testing so it cannot obscure the target.
      button.style.display="none";
      const r=item&&!diagramBusyLocal&&!cancelDiagramPicker&&diagramRect(item);
      if(!r){outline.style.display="none";return;}
      Object.assign(outline.style,{display:"block",left:r.x+"px",top:r.y+"px",width:r.width+"px",height:r.height+"px"});
      Object.assign(button.style,{display:"block",left:Math.max(4,r.x+r.width-138)+"px",top:r.y+4+"px"});
      button.disabled=!isDiagramReady(item);
      button.textContent=isDiagramReady(item)?"Capture diagram":"Waiting for note";
    }
    async function captureDiagramElement(item){
      if(diagramBusyLocal||cancelDiagramPicker||!state.sessionActive||!state.settings.captureEnabled||!isDiagramReady(item))return;
      if(selectors.isStreaming()){setDiagramNotice("Wait for the answer to finish.");return;}
      if((selectors.getConversationId()||"")!==item.conv)return;
      const ui=diagramUI;
      if(!ui)return;
      diagramBusyLocal=true;
      ui.host.style.display="none";
      try{
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const rect=visibleDiagramRect(item.el);
        if(!rect||document.hidden||!state.sessionActive||!state.settings.captureEnabled||(selectors.getConversationId()||"")!==item.conv){
          setDiagramNotice("Show the entire unobstructed diagram first, or use drag capture.");return;
        }
        const p=item.pair;
        const result=await chrome.runtime.sendMessage({type:"TF_CAPTURE_DIAGRAM_ELEMENT",rect,viewport:{width:innerWidth,height:innerHeight},turn:{
          source:selectors.platform,conversationId:item.conv,question:p.question,answer:p.answer,messageIds:[p.qid,p.aid].filter(Boolean),fingerprint:item.fp
        }});
        if(result?.ok){
          capturedVisuals.set(item.el,visualIdentity(item));
          setDiagramNotice(result.duplicate?"Already attached.":"Diagram saved to Photos.");
        }else setDiagramNotice(result?.reason||"Capture failed. Open the extension icon once to grant tab access, then try again.");
      }catch{setDiagramNotice("Capture failed. Open the extension icon on this tab, then retry.");}
      finally{
        diagramBusyLocal=false;
        if(diagramUI===ui){
          ui.host.style.display="";
          hoveredDiagram=null;
          paintDiagramHover();
          ui.floating.classList.toggle("glow",diagramItems.some(i=>!wasDiagramCaptured(i)&&diagramRect(i)));
        }
      }
    }
    if(supportsDiagramControls()&&document.addEventListener){
      document.addEventListener("pointermove",e=>{
        if(!diagramUI||diagramBusyLocal||cancelDiagramPicker||!e.isTrusted)return;
        if(e.target===diagramUI.host)return; // moving onto the capture badge
        const next=diagramItems.find(item=>item.el===e.target||item.el.contains(e.target))||null;
        if(next===hoveredDiagram)return;
        hoveredDiagram=next;paintDiagramHover();
      },true);
      const clearHover=()=>{hoveredDiagram=null;paintDiagramHover();};
      window.addEventListener("scroll",clearHover,true);
      window.addEventListener("resize",clearHover);
      document.addEventListener("visibilitychange",()=>{if(document.hidden)hideDiagramControls();});
    }

    function reportReady() {
      return {
        ready: true,
        platform: selectors.platform,
        active: state.sessionActive,
        streaming: (() => { try { return !!selectors.isStreaming(); } catch { return false; } })(),
      };
    }

    try {
      globalThis.TFCapture.applySession = applySession;
      globalThis.TFCapture.reportReady = reportReady;
    } catch {
      /* harness without TFCapture */
    }

    if (typeof chrome !== "undefined" && chrome?.runtime?.onMessage?.addListener &&
        !globalThis.__tfCaptureSessionListener) {
      globalThis.__tfCaptureSessionListener = true;
      chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (!message || typeof message.type !== "string") return false;
        if(message.type==="TF_PICK_DIAGRAM_REGION"){
          respond?.(pickDiagramRegion(message.token));return false;
        }
        if (message.type === "TF_CAPTURE_SESSION") {
          respond?.(applySession(message.active));
          return false;
        }
        if (message.type === "TF_AI_CAPTURE_READY") {
          respond?.(reportReady());
          return false;
        }
        return false;
      });
    }

    // Explicit chat-page submissions are tracked as live intent; a normal
    // reload must never import entire existing conversations.
    globalThis.TFCapture.markSubmittedQuestion = markSubmittedQuestion;

    // Restore before the very first scan, so an already-complete first
    // exchange on the new ChatGPT document is not treated as history.
    restoreSubmittedQuestion();

    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // Background tabs throttle timers; visibility changes are not throttled,
    // so scan immediately when the chat is shown again.
    if (document.addEventListener) {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) tick();
      });
    }

    // Periodic safety scan (catches streamed text updates outside mutations).
    setInterval(tick, 3000);

    tick(); // initial baseline
  }

  globalThis.TFCapture = { start, richAnswer, fullDiagramRect, diagramCandidates };
})();
