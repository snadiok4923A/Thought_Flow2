/**
 * Conservative completion gate. It uses visible controls only: the Stop control,
 * our own user turn, the reply that follows it and the response action buttons.
 * The conditions must hold for a short settle window. A turn that finished before
 * the first poll is accepted after a longer settle, so a fast answer is not
 * reported as "generation start not confirmed".
 *
 * When the page looks finished (no Stop control) but one condition never becomes
 * true, the gate fails with a stall error that names the missing condition. That
 * replaces an endless Processing state. A stall never trips while Stop is visible,
 * because long answers are legitimate.
 */
function createCompletionGate(startAt, settleMs = 1800, startTimeoutMs = 45000, totalTimeoutMs = 600000, lateSettleMs = 5000, stallMs = 120000) {
  let sawBusy = false, idleSince = null, terminal = null, stallSince = null, stallKey = "";
  const missingOf = (s) => [
    s.busy ? "generating" : "",
    !s.userAdded ? "own-question-turn" : "",
    !s.assistantAdded ? "assistant-reply" : "",
    !s.finishedControl ? "response-action-buttons" : ""
  ].filter(Boolean).join(",") || "settle-window";
  return function observe(s) {
    if (terminal) return terminal;
    const fail = (error) => terminal = {state:"failed",error, missing:missingOf(s)};
    if (s.error) return fail(s.error);
    const missing = missingOf(s);
    if (s.now - startAt >= totalTimeoutMs) return fail("completion-timeout: still missing " + missing);
    const settled = !s.busy && s.userAdded && s.assistantAdded && s.finishedControl;
    if (s.busy) { sawBusy = true; idleSince = null; }
    if (settled) {
      if (idleSince === null) idleSince = s.now;
      const window = sawBusy ? settleMs : lateSettleMs;
      if (s.now - idleSince >= window) return terminal = {state:"completed"};
    } else {
      idleSince = null;
    }
    // The page is idle but a completion condition is still false: report which
    // one, instead of showing Processing until the long total timeout.
    if (!s.busy && !settled) {
      if (stallKey !== missing) { stallKey = missing; stallSince = s.now; }
      if (stallSince !== null && s.now - stallSince >= stallMs) {
        return fail("completion-stalled: no change for " + Math.round(stallMs / 1000) + "s, still missing " + missing);
      }
    } else {
      stallSince = null; stallKey = "";
    }
    if (!sawBusy) {
      if (s.now - startAt >= startTimeoutMs) return fail("generation-start-not-confirmed: still missing " + missing);
      return {state:"waiting", missing};
    }
    return {state:"generating", missing};
  };
}
;
/** Returns a stable path for the current page. Query strings and hashes are ignored. */
function normalizeRoute(pathname) {
  const path = String(pathname || "/").replace(/\/+$/, "")
  return path || "/"
}

/**
 * The durable address of a conversation, or "" on a new-chat screen.
 * A project URL (/g/<project>/c/<id>) names the same conversation as /c/<id>,
 * so both shapes compare equal.
 */
function conversationRoute(pathname) {
  const path = normalizeRoute(pathname)
  if (/^\/g\/[^/]+\/c\/[^/]+$/.test(path)) return "/c/" + path.split("/").pop()
  if (/^\/c\/[^/]+$/.test(path)) return path
  return ""
}

function isOnScreen(el) {
  if (!el) return false
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

/**
 * Decides whether a URL change is the new chat receiving its address or a real
 * conversation switch. The address bar is only a hint: while our own submitted
 * turn is on screen, any address belongs to our conversation. ChatGPT can
 * rewrite a new chat from a provisional id to its final id more than once, and
 * that is never a switch. A switch removes our turn from the page instead.
 */
function createConversationTracker(pathname) {
  let currentPath = normalizeRoute(pathname)
  let conversation = conversationRoute(pathname)
  let adopted = false
  return {
    get path() { return currentPath },
    get conversation() { return conversation },
    observe(nextPathname, turnVisible) {
      const path = normalizeRoute(nextPathname)
      if (path === currentPath) return "same"
      currentPath = path
      const next = conversationRoute(path)
      if (turnVisible && next) {
        const kind = conversation && conversation !== next ? "rekeyed" : "initialized"
        conversation = next
        adopted = true
        return kind
      }
      if (!next) return conversation ? "left" : "same"
      if (conversation === next) return "same"
      if (!conversation) { adopted = true; conversation = next; return "initialized" }
      return "switched"
    },
    adopt(nextPathname) {
      const next = conversationRoute(nextPathname)
      if (next) { conversation = next; adopted = true }
    },
    get adopted() { return adopted }
  }
}

/** True when the previous question's conversation is still on screen. */
function sameConversation(anchor) {
  if (!anchor) return true
  const current = conversationRoute(location.pathname)
  const users = roleElements("user").filter(isOnScreen)
  const wanted = anchor.userId ? anchor.userId.replace(/"/g, '\\"') : ""
  const previousUser = wanted
    ? document.querySelector('[data-message-id="' + wanted + '"], [data-turn-id="' + wanted + '"]')
    : null
  if (previousUser) {
    if (current) anchor.conversation = current
    anchor.path = normalizeRoute(location.pathname)
    return true
  }
  const want = [anchor.signature, anchor.prompt].filter(Boolean)
  if (want.length && users.some(el => want.some(text => plainText(el).includes(text)))) {
    if (current) anchor.conversation = current
    return true
  }
  if (anchor.conversation && current) return anchor.conversation === current
  // The answer was given from a new-chat screen that received its address late.
  return !anchor.conversation
}

/** Last part of a turn's own text; used only to recognise our submitted question. */
function signatureOf(el) {
  return plainText(el).slice(-160)
}

/**
 * Elements that carry a message role. ChatGPT has used three layouts: message
 * nodes with data-message-author-role, turn sections with data-turn, and the
 * 2026-11 app shell where the role is the suffix of a content-search unit key.
 * The first layout that exists on this page wins.
 */
function roleElements(role) {
  const selectors = [
    '[data-message-author-role="' + role + '"]',
    '[data-testid^="conversation-turn-"][data-turn="' + role + '"]',
    '[data-content-search-unit-key$=":' + role + '"], [data-chatgpt-search-unit-key$=":' + role + '"]'
  ]
  for (const selector of selectors) {
    const found = Array.from(document.querySelectorAll(selector))
    if (found.length) return found
  }
  return []
}

/** The durable id of a message node, for every layout ChatGPT has used. */
function messageIdOf(el) {
  if (!el || !el.getAttribute) return ""
  return el.getAttribute("data-message-id") || el.getAttribute("data-turn-id") ||
    el.getAttribute("data-turn-key") || el.getAttribute("data-content-search-unit-key") ||
    el.getAttribute("data-chatgpt-search-unit-key") || ""
}

/** The turn wrapper that also holds the response action buttons. */
function turnContainerOf(el) {
  if (!el) return null
  return el.closest('article, [data-testid^="conversation-turn-"], [data-turn-key]') ||
    el.closest("[data-turn]") || el.parentElement || el
}

/** Plain visible text of a node, used only to recognise our own question. */
function plainText(el) {
  return String((el && (el.innerText || el.textContent)) || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * The assistant reply that follows our own user turn. Duplicate, hidden or
 * virtualised turn nodes are ignored instead of treated as an error.
 */
function assistantAfter(userEl, assistants, sawUserTurn = false) {
  if (!assistants || !assistants.length) return null
  if (userEl) {
    const after = assistants.find(el => (userEl.compareDocumentPosition(el) & 4) !== 0)
    if (after) return after
    // A virtualised list can place the reply node before the user node.
    if (sawUserTurn && assistants.length === 1) return assistants[0]
    return null
  }
  return sawUserTurn ? assistants[0] : null
}

/** A visible service restriction, so the queue stops instead of waiting. */
function serviceRestriction() {
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isOnScreen)
  for (const dialog of dialogs) {
    const text = String(dialog.innerText || dialog.textContent || "").replace(/\s+/g, " ")
    if (/(usage limit|message limit|limit reached|reached your|try again later|upgrade to|too many requests|temporarily unavailable)/i.test(text)) {
      return text.trim().slice(0, 90)
    }
  }
  return ""
}

/** QuestionFlow composer insertion and optional user-started sequential submission.
 * The automatic mode observes visible generation controls and turn identities only.
 * It never reads assistant text, uses private endpoints, or bypasses limits.
 */
(function () {
  const api = globalThis.browser ?? globalThis.chrome
  if (globalThis.__qfChatGpt) return
  globalThis.__qfChatGpt = true

  const COMPOSER_SELECTORS = [
    "#prompt-textarea",
    'div.ProseMirror[contenteditable="true"]',
    'form [contenteditable="true"]',
    'textarea#prompt-textarea',
    'textarea[data-id="root"]',
    "form textarea"
  ]

  const FILL_LOG = new Map()
  const FILL_TTL_MS = 10 * 60 * 1000
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  // Turn records outlive a content-script restart, so a queue that survives an
  // extension reload or re-injection can still verify its submitted question.
  // Only identifiers and the prompt already sent to ChatGPT are stored.
  const TURN_STORE_KEY = "qfAutoTurnsV1"
  const TURN_STORE_TTL_MS = 45 * 60 * 1000
  const TURN_STORE_LIMIT = 20

  function storageArea() {
    try { return (api && api.storage && api.storage.local) || null } catch { return null }
  }

  async function readTurnStore() {
    const area = storageArea()
    if (!area) return {}
    try {
      const stored = await area.get(TURN_STORE_KEY)
      const all = stored && stored[TURN_STORE_KEY]
      if (!all || typeof all !== "object") return {}
      const now = Date.now()
      const fresh = {}
      for (const [token, record] of Object.entries(all)) {
        if (record && typeof record.at === "number" && now - record.at < TURN_STORE_TTL_MS) fresh[token] = record
      }
      return fresh
    } catch {
      return {}
    }
  }

  async function writeTurnStore(next) {
    const area = storageArea()
    if (!area) return
    try {
      await area.set({ [TURN_STORE_KEY]: next })
    } catch {
      /* storage is optional; a live turn still works */
    }
  }

  async function rememberTurn(turn) {
    if (!turn || !turn.clicked) return
    const all = await readTurnStore()
    all[turn.token] = {
      token: turn.token, runId: turn.runId, sessionId: turn.sessionId, questionId: turn.questionId,
      prompt: turn.prompt, userId: turn.userId || "", clicked: true, clickedAt: turn.clickedAt || Date.now(),
      state: turn.state, at: Date.now(),
      // The address this prompt belongs to, so a later status check can tell a
      // new conversation from the one that holds the answer.
      conversation: (turn.tracker && turn.tracker.conversation) || conversationRoute(location.pathname)
    }
    const tokens = Object.keys(all).sort((a, b) => all[b].at - all[a].at).slice(0, TURN_STORE_LIMIT)
    const trimmed = {}
    for (const token of tokens) trimmed[token] = all[token]
    await writeTurnStore(trimmed)
  }

  async function forgetTurn(token) {
    const all = await readTurnStore()
    if (all[token]) { delete all[token]; await writeTurnStore(all) }
  }

  async function recallTurn(token, key) {
    const all = await readTurnStore()
    if (token && all[token]) return all[token]
    return Object.values(all).find(record => key && record.sessionId + ":" + record.questionId === key) || null
  }

  function visible(el) {
    if (!el || el.disabled) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  /**
   * A composer is usable only when it is on screen, attached to the document and
   * not disabled. A node that is being replaced during a page or chat transition
   * can be visible for a moment, so the caller also asks for a settle check.
   */
  function composerReady(el) {
    if (!el || !el.isConnected || !visible(el)) return false
    if (el.getAttribute("aria-disabled") === "true" || el.readOnly ||
        el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    const css = window.getComputedStyle(el)
    if (css.visibility === "hidden" || css.visibility === "collapse" || css.display === "none") return false
    return el.tagName === "TEXTAREA" || el.getAttribute("contenteditable") === "true" ||
      el.getAttribute("contenteditable") === "plaintext-only"
  }

  function findComposer() {
    for (const selector of COMPOSER_SELECTORS) {
      const usable = Array.from(document.querySelectorAll(selector)).filter(composerReady)
      if (usable.length === 1) return usable[0]
      // Never choose arbitrarily between two active editors.
      if (usable.length > 1) return null
    }
    return null
  }

  // Navigation may unmount the editor more than once. An absent or replaced
  // node restarts the stability window, not the whole automatic queue.
  async function waitForStableComposer(until) {
    let candidate = null
    let stableSince = 0
    while (Date.now() < until) {
      const found = findComposer()
      if (!found || found !== candidate) {
        candidate = found
        stableSince = Date.now()
      } else if (Date.now() - stableSince >= 360) {
        return candidate
      }
      await sleep(120)
    }
    return null
  }

  function normalize(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  }

  function readComposer(el) {
    return el instanceof HTMLTextAreaElement ? el.value : el.innerText || ""
  }

  function textLanded(el, text) {
    const current = normalize(readComposer(el))
    const expected = normalize(text)
    if (!current || !expected) return false
    return current.includes(expected.slice(-80))
  }

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, "value")
    if (setter && setter.set) setter.set.call(el, value)
    else el.value = value
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
  }

  function selectAllContents(el) {
    el.focus()
    const selection = window.getSelection()
    if (!selection) return
    const range = document.createRange()
    range.selectNodeContents(el)
    selection.removeAllRanges()
    selection.addRange(range)
  }

  function pastePlainText(el, text) {
    try {
      const data = new DataTransfer()
      data.setData("text/plain", text)
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true
        })
      )
      return true
    } catch {
      return false
    }
  }

  function highlight(el) {
    const previous = el.style.boxShadow
    el.style.boxShadow = "0 0 0 2px #DB2777"
    setTimeout(() => {
      el.style.boxShadow = previous
    }, 1500)
  }

  async function insertText(el, text) {
    if (el instanceof HTMLTextAreaElement) {
      setNativeValue(el, text)
      await sleep(40)
      return textLanded(el, text)
    }

    selectAllContents(el)
    pastePlainText(el, text)
    await sleep(80)

    if (!textLanded(el, text)) {
      selectAllContents(el)
      try {
        document.execCommand("insertText", false, text)
      } catch {
        /* fall through */
      }
      await sleep(80)
    }

    if (!textLanded(el, text)) {
      el.textContent = text
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: text })
      )
      await sleep(60)
    }

    return textLanded(el, text)
  }

  /** Re-enters the text through the editor command, which real editors observe. */
  function resyncComposer(el, text) {
    try {
      el.focus()
      selectAllContents(el)
      let done = false
      try { done = document.execCommand("insertText", false, text) } catch { done = false }
      if (!done && !textLanded(el, text)) el.textContent = text
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }))
    } catch {
      /* the caller checks the composer again */
    }
  }

  /** Sends the prompt from the editor itself, for layouts without a Send control. */
  function pressEnter(el) {
    for (const type of ["keydown", "keypress", "keyup"]) {
      try {
        el.dispatchEvent(new KeyboardEvent(type, {
          key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true
        }))
      } catch {
        /* keyboard events are best effort */
      }
    }
  }

  async function waitForNewUserTurn(turn, ms) {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (newTurns("user", turn.users).filter(onScreen).length > 0) return true
      await sleep(100)
    }
    return false
  }

  function fingerprint(payload) {
    return `${payload.questionId || ""}::${payload.prompt || payload.questionText || ""}`
  }

  // Prompts that QuestionFlow itself put in the composer. A leftover insertion
  // from an interrupted run may be replaced; any other text is the user's own
  // draft and is never overwritten.
  const ownPrompts = new Map()
  // A new ChatGPT chat can take several seconds to render its editor. The wait
  // is bounded, and nothing is typed until a stable composer is found.
  const COMPOSER_WAIT_MS = 6000

  function rememberOwnPrompt(text) {
    const value = normalize(text)
    if (!value) return
    ownPrompts.set(value, Date.now())
    for (const [entry, at] of ownPrompts) {
      if (Date.now() - at > TURN_STORE_TTL_MS) ownPrompts.delete(entry)
    }
  }

  async function isOwnPrompt(text) {
    const value = normalize(text)
    if (!value) return false
    if (ownPrompts.has(value)) return true
    for (const entry of ownPrompts.keys()) {
      if (value.endsWith(entry.slice(-160))) return true
    }
    // A stored turn survives an extension reload, so its prompt stays ours.
    const all = await readTurnStore()
    return Object.values(all).some(record => record.prompt && value.endsWith(record.prompt))
  }

  function clearComposer(el) {
    if (!el) return
    try {
      if (el instanceof HTMLTextAreaElement) setNativeValue(el, "")
      else {
        el.textContent = ""
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }))
      }
    } catch {
      /* composer may be read-only */
    }
  }

  /**
   * Classifies the composer without changing it:
   * empty / same / own (a leftover QuestionFlow insertion) / user-draft / unavailable.
   * A composer that is not rendered yet is waited for, so a slow page is not a
   * draft. The caller decides what to do with each state.
   */
  async function composerState(expected) {
    const until = Date.now() + COMPOSER_WAIT_MS
    const el = await waitForStableComposer(until)
    if (!el || !composerReady(el)) return { el: null, state: "unavailable", text: "" }
    const text = normalize(readComposer(el))
    if (!text) return { el, state: "empty", text }
    const wanted = normalize(expected)
    if (wanted && text === wanted) return { el, state: "same", text }
    if (await isOwnPrompt(text)) return { el, state: "own", text }
    return { el, state: "user-draft", text }
  }

  async function fillComposer(payload) {
    const key = fingerprint(payload)
    const last = FILL_LOG.get(key)
    if (!payload.force && last && Date.now() - last < FILL_TTL_MS) {
      return { ok: true, duplicate: true }
    }

    const text = payload.prompt || payload.questionText || ""
    if (!text.trim()) return { ok: false, error: "empty-prompt" }

    const place = await composerState(text)
    if (place.state === "unavailable") {
      return { ok: false, error: "composer-not-found" }
    }
    if (place.state === "user-draft") {
      // The user typed something. Leave it exactly as it is.
      return { ok: false, error: "composer-has-user-draft" }
    }
    if (place.state === "own") clearComposer(place.el)
    const composer = place.el

    const inserted = await insertText(composer, text)
    if (!inserted) return { ok: false, error: "insert-failed" }
    rememberOwnPrompt(text)

    FILL_LOG.set(key, Date.now())
    for (const [entry, at] of FILL_LOG) {
      if (Date.now() - at > FILL_TTL_MS) FILL_LOG.delete(entry)
    }

    highlight(composer)
    try {
      composer.scrollIntoView({ block: "center" })
      composer.focus()
    } catch {
      /* ignore */
    }

    return { ok: true, duplicate: false }
  }


  const STOP_SELECTOR = 'button[data-testid="stop-button"], button[data-testid="composer-stop-button"], button[aria-label="Stop generating"], button[aria-label="Stop streaming"], form button[aria-label="Stop answering"]'
  // Match only explicit Send controls, not a generic composer button (which can be voice/stop).
  const SEND_SELECTOR = 'button[data-testid="send-button"], button[data-testid="composer-send-button"], button[aria-label="Send prompt" i], button[aria-label="Send message" i], button[aria-label="Send" i], button[title="Send prompt" i], button[title="Send message" i], button[title="Send" i], button#composer-submit-button[type="submit"]'
  function isSendControl(button) {
    const label = [button.getAttribute("aria-label"), button.getAttribute("title"), button.getAttribute("data-testid")].filter(Boolean).join(" ")
    if (/stop|voice|microphone|dictat|record|cancel/i.test(label)) return false
    if (button.id === "composer-submit-button" && button.type === "submit") {
      // The shared composer id is not sufficient: require a Send identifier
      // or an unlabeled submit button explicitly associated with the composer.
      return /send/i.test(label) || !label.trim()
    }
    return true
  }

  function describeComposerControls(composer) {
    const form = composer.closest("form")
    const root = form || composer.closest('[data-testid="composer"]')
    if (!root) return "composer-container-not-found"
    return Array.from(root.querySelectorAll("button")).filter(onScreen).slice(-12).map(el =>
      ["id", "data-testid", "aria-label", "title", "type"].map(attr => {
        const value = el.getAttribute(attr)
        return value ? attr + "=" + value.slice(0, 70) : ""
      }).filter(Boolean).join(" ")
    ).filter(Boolean).join(" | ").slice(0, 650) || "no-visible-button-metadata"
  }
  // The response action bar renders only after a reply is finished. Current
  // ChatGPT builds use .turn-action-controls; older builds use these testids.
  const FINISHED_SELECTOR = 'button[data-testid="copy-turn-action-button"], button[data-testid="good-response-turn-action-button"], button[data-testid="bad-response-turn-action-button"], [data-testid="turn-action-controls"] button, .turn-action-controls button, button[data-testid*="turn-action"]'
  /**
   * A visible response action control that belongs to this reply. The action bar
   * can sit inside the turn wrapper, in a sibling footer or outside the wrapper
   * that holds the message node, so all three positions are checked.
   */
  function responseActionFor(assistant, scope) {
    if (!assistant) return null
    const belongs = el => onScreen(el) && !el.closest("pre, code") &&
      (assistant.compareDocumentPosition(el) & 4) !== 0
    const near = scope ? Array.from(scope.querySelectorAll(FINISHED_SELECTOR)).filter(belongs) : []
    if (near.length) return near[0]
    let node = assistant
    for (let depth = 0; depth < 2 && node; depth++) {
      const parent = node.parentElement
      if (!parent) break
      const found = Array.from(parent.querySelectorAll(FINISHED_SELECTOR)).filter(belongs)
      if (found.length) return found[0]
      node = parent
    }
    // Last resort: any visible action button that follows this reply on the page.
    return shown(FINISHED_SELECTOR).find(el => belongs(el) &&
      el.getBoundingClientRect().top >= assistant.getBoundingClientRect().top) || null
  }
  /** Which message layout this page uses, for diagnostics. */
  function layoutName() {
    if (document.querySelector('[data-message-author-role]')) return "message-role"
    if (document.querySelector('[data-testid^="conversation-turn-"][data-turn]')) return "turn-section"
    if (document.querySelector('[data-content-search-unit-key], [data-chatgpt-search-unit-key]')) return "turn-unit-key"
    return "unknown"
  }
  const autoTurns = new Map()
  const turnIndex = new Map()
  const sentQuestions = new Set()
  const runRoutes = new Map()
  let activeAuto = null

  // StudyFlow ownership lock: while a QuestionFlow turn runs here, the
  // ThoughtFlow capture engine in the same tab must not capture the same Q+A
  // into a ThoughtFlow mind map as a second copy.
  function markQfTurnWindow(ms = 20 * 60 * 1000) {
    try { globalThis.__studyflowQfTurn = { until: Date.now() + ms } } catch { /* optional */ }
  }
  // A turn must stay gone for this long before a changed address counts as a switch.
  const VANISH_GRACE_MS = 4000

  // Diagnostics only: short, bounded and never read from the answer text.
  const LOG_LIMIT = 60
  const logRing = []
  function log(...args) {
    try {
      logRing.push(new Date().toISOString().slice(11, 23) + " " + args.join(" "))
      if (logRing.length > LOG_LIMIT) logRing.shift()
      console.debug("[QF]", ...args)
    } catch {
      /* diagnostics must never break automation */
    }
  }

  function onScreen(el) {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  const shown = (selector, root = document) => Array.from(root.querySelectorAll(selector)).filter(onScreen)

  // A conversation-length notice is not a usage limit: ChatGPT offers a new chat
  // and the queue may continue there. Usage, rate and service limits never match
  // this pattern; they stop the queue.
  const CONTEXT_LIMIT_TEXT = /(?:conversation|chat)\b[^.]{0,80}(?:too long|is full|maximum length|max length|length limit|token limit|context limit|reached (?:its |the )?(?:maximum|limit))|(?:maximum|maximum length|limit for|max length)[^.]{0,60}(?:conversation|chat)\b|(?:maximum|max) context (?:length|window)|context (?:length|window)[^.]{0,40}(?:full|exceeded|reached)|start a new (?:chat|conversation)\b[^.]{0,60}(?:continue|too long)/i
  const CONTEXT_BANNER_SELECTOR = '[role="dialog"], [role="alert"], [role="status"], [data-testid*="toast"], [data-testid*="banner"], [data-testid*="notice"]'
  function contextLimitNotice() {
    if (serviceRestriction()) return ""
    const nodes = Array.from(document.querySelectorAll(CONTEXT_BANNER_SELECTOR)).filter(onScreen)
    for (const node of nodes) {
      const text = plainText(node)
      if (!text || text.length > 700) continue
      // Usage, rate and service limits are never a conversation length limit.
      if (/(usage|message|rate|hourly|daily)[^.]{0,25}(limit|cap)|too many requests|upgrade to (?:plus|pro)|try again (?:at|later)/i.test(text)) continue
      if (CONTEXT_LIMIT_TEXT.test(text)) return text.slice(0, 140)
    }
    return ""
  }

  /**
   * A platform-level response preference prompt. It is not an answer state and
   * must not be confused with ordinary generation. QuestionFlow never chooses a
   * reply or rates one; it uses a normal Skip, Dismiss or Continue control, and
   * otherwise stops so the user can decide.
   */
  const PREFERENCE_TEXT = /(which (?:response|answer) do you prefer|which (?:of (?:these|the two) )?(?:responses|answers) do you (?:prefer|like)|prefer (?:this|that|the (?:first|second)) (?:response|answer)|choose (?:the )?(?:better|preferred) (?:response|answer)|tell us which response)/i
  function preferenceScreen() {
    const nodes = Array.from(document.querySelectorAll('[role="dialog"], [data-testid*="preference"], [data-testid*="response-compare"], [data-testid*="response-comparison"]')).filter(onScreen)
    for (const node of nodes) {
      const text = plainText(node)
      if (text && text.length <= 700 && PREFERENCE_TEXT.test(text)) return { node, text }
    }
    return null
  }
  const PREFERENCE_DISMISS = /^(?:skip|dismiss|not now|no thanks|choose later|later|continue|keep (?:the )?(?:current|this) (?:response|answer))$/i
  /** Clicks only a neutral exit control, never a rating, thumb or a response card. */
  function dismissPreference(screen) {
    if (!screen) return ""
    const controls = Array.from(screen.node.querySelectorAll('button, [role="button"]')).filter(visible)
    for (const control of controls) {
      const label = normalize([control.getAttribute("aria-label"), plainText(control)].filter(Boolean).join(" "))
      if (!label) continue
      if (/thumb|like|dislike|rate|rating|good|bad|first response|second response/i.test(label)) continue
      if (!PREFERENCE_DISMISS.test(label)) continue
      try {
        control.click()
        log("dismissed a response preference screen with", label)
        return label
      } catch {
        return ""
      }
    }
    return ""
  }

  const NEW_CHAT_SELECTOR = 'a[data-testid="create-new-chat-button"], button[data-testid="create-new-chat-button"], a[data-testid="new-chat-button"], button[data-testid="new-chat-button"], a[aria-label="New chat" i], button[aria-label="New chat" i], a[title="New chat" i], button[title="New chat" i]'
  const SIDEBAR_SELECTOR = 'nav, aside, [data-testid*="sidebar"], [id*="sidebar"], [class*="sidebar" i]'
  const BANNER_NODE_SELECTOR = '[role="dialog"], [role="alert"], [data-testid*="banner"], [data-testid*="notice"], [class*="banner" i]'
  /**
   * The New chat button offered inside the conversation-full banner carries a
   * summary of the old conversation. QuestionFlow never clicks it, because the
   * next answer must come from a clean conversation.
   */
  function insideConversationBanner(el) {
    let node = el.parentElement
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      if (node === document.body || node === document.documentElement) return false
      if (node.matches && node.matches(BANNER_NODE_SELECTOR)) return true
      if (depth <= 3) {
        const text = plainText(node)
        if (text && text.length <= 700 && CONTEXT_LIMIT_TEXT.test(text)) return true
      }
    }
    return false
  }
  /**
   * The normal New Chat control in the top-left sidebar. A control inside the
   * conversation-full banner is rejected, so the fresh chat starts empty.
   */
  function newChatControl() {
    const candidates = []
    for (const el of shown(NEW_CHAT_SELECTOR)) {
      const label = [el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("data-testid"), plainText(el)].filter(Boolean).join(" ")
      if (!/new chat|new conversation|new-chat/i.test(label)) continue
      if (insideConversationBanner(el)) continue
      candidates.push(el)
    }
    let best = null
    let bestScore = -1
    for (const el of candidates) {
      const rect = el.getBoundingClientRect()
      let score = 0
      try { if (el.closest(SIDEBAR_SELECTOR)) score += 3 } catch { /* layout only */ }
      if (rect.left < (window.innerWidth || 0) / 2) score += 1
      if (rect.top < 220) score += 1
      if (score > bestScore) { best = el; bestScore = score }
    }
    return best
  }
  /** A short diagnostic name for the control that was found. */
  function newChatSource(el) {
    try {
      if (el.closest(SIDEBAR_SELECTOR)) return "sidebar"
      if (el.closest('[data-testid*="top"]')) return "top toolbar"
    } catch { /* diagnostics only */ }
    return "page"
  }

  /**
   * Drops tracking that names the previous conversation. The question list,
   * answers and queue progress live in the website, so they are not touched.
   */
  function resetTracking() {
    activeAuto = null
    runRoutes.clear()
    // The route anchor belongs to the conversation; submission history belongs
    // to the session. Keep completed and uncertain turns for duplicate protection.
  }

  /**
   * Clicks New Chat, then waits for a fully started empty conversation: the page
   * has finished loading, the chat shell is back, and one composer node has stayed
   * usable for a short settle window. Only then is the old tracking cleared.
   */
  async function openNewChat() {
    const control = newChatControl()
    if (!control) {
      log("no usable sidebar New chat control", contextLimitNotice() ? "(limit banner control rejected)" : "")
      return {ok:false, error:"new-chat-control-not-found"}
    }
    const previous = normalizeRoute(location.pathname)
    log("opening a new chat from the", newChatSource(control), "| previous:", previous)
    try { control.click() } catch { return {ok:false, error:"new-chat-click-failed"} }
    const until = Date.now() + 20000
    let candidate = null
    let stableSince = 0
    while (Date.now() < until) {
      const composer = findComposer()
      const shell = document.readyState !== "loading" && Boolean(newChatControl())
      const empty = roleElements("user").filter(onScreen).length === 0
      const conversation = conversationRoute(location.pathname)
      // A new chat must no longer show the old conversation address.
      const switched = !previous || previous === "/" || conversation !== previous
      if (composer && !normalize(readComposer(composer)) && shell && empty && switched &&
          !busy() && !contextLimitNotice() && !serviceRestriction()) {
        if (candidate !== composer) { candidate = composer; stableSince = 0 }
        if (!stableSince) stableSince = Date.now()
        if (Date.now() - stableSince >= 500) {
          resetTracking()
          log("new chat ready", conversation || "(new-chat screen)", "| layout:", layoutName())
          return {ok:true, ready:true, conversation}
        }
      } else {
        candidate = null
        stableSince = 0
      }
      await sleep(150)
    }
    log("new chat was not ready in time", normalizeRoute(location.pathname),
      contextLimitNotice() ? "(limit banner still shown)" : "")
    return {ok:false, error:"new-chat-not-ready"}
  }
  const busy = () => shown(STOP_SELECTOR).length > 0
  const roleTurns = (role) => {
    const entries = roleElements(role)
    return new Map(entries.map(el => [messageIdOf(el) || el, el]))
  }
  const newTurns = (role, baseline) => Array.from(roleTurns(role)).filter(([id]) => !baseline.has(id)).map(([, el]) => el)
  function snapshotAuto(turn) {
    return {ok: true, state: turn.state, error: turn.error, token: turn.token, submitted: Boolean(turn.clicked), detail: turn.detail || ""}
  }

  function finishAuto(turn, status) {
    const previous = turn.state
    turn.state = status.state
    turn.error = status.error
    if (status.state === "completed" || status.state === "failed") markQfTurnWindow()
    if (status.missing) turn.detail = status.missing
    if (previous !== turn.state || (status.state === "failed" && previous !== "failed")) {
      log("turn", String(turn.token).slice(0, 8), previous, "->", turn.state, turn.error || "")
    }
    if (status.state === "completed") turn.detail = ""
    if (status.state === "completed" || status.state === "failed") {
      clearInterval(turn.timer)
      turn.observer?.disconnect()
      if (turn.onClick) document.removeEventListener("click", turn.onClick, true)
      if (status.state === "completed") {
        runRoutes.set(turn.runId, {
          path: normalizeRoute(location.pathname),
          conversation: turn.tracker.conversation || conversationRoute(location.pathname),
          userId: turn.userId || "",
          signature: turn.signature || "",
          prompt: turn.prompt || ""
        })
      }
      void rememberTurn(turn)
      // Nothing left this page, so this question was never sent and may be retried.
      if (status.state === "failed" && !turn.clicked) {
        void forgetTurn(turn.token)
        const key = turn.sessionId + ":" + turn.questionId
        sentQuestions.delete(key)
        if (turnIndex.get(key) === turn) turnIndex.delete(key)
        autoTurns.delete(turn.token)
        // Take back our own insertion so a retry starts from an empty composer.
        const composer = findComposer()
        if (composer && turn.promptText && normalize(readComposer(composer)) === normalize(turn.promptText)) {
          clearComposer(composer)
        }
      }
      if (activeAuto === turn) activeAuto = null
    }
  }

  /** Our own user turn: by id, then by text, then as the only fresh turn. */
  function findOurUserTurn(turn, users) {
    let user = null
    if (turn.userId) user = users.find(el => messageIdOf(el) === turn.userId) || null
    if (!user && turn.signature) {
      user = users.find(el => plainText(el).includes(turn.signature) || signatureOf(el) === turn.signature) || null
    }
    // New layouts wrap the message with labels and buttons, so the prompt is
    // matched as contained text instead of an exact node signature.
    if (!user && turn.prompt) user = users.find(el => plainText(el).includes(turn.prompt)) || null
    // Before our own turn is seen, the only fresh turn is the prompt we just
    // sent, even when a stale address still names the previous conversation.
    // After that, an unknown single turn belongs to someone else.
    if (!user && users.length === 1 && !turn.userSeen) user = users[0]
    // A virtualised list can unmount and remount the turn with a new node.
    if (!user && turn.userSeen && turn.prompt) {
      user = roleElements("user").filter(onScreen).find(el => plainText(el).includes(turn.prompt)) || null
    }
    return user
  }

  function observeAuto(turn) {
    if (turn.state === "completed" || turn.state === "failed") return
    try {
      const now = Date.now()
      const users = newTurns("user", turn.users).filter(onScreen)
      const assistants = newTurns("assistant", turn.assistants).filter(onScreen)
      const currentRoute = conversationRoute(location.pathname)
      const awayNow = Boolean(turn.tracker.conversation) && currentRoute !== turn.tracker.conversation
      const user = findOurUserTurn(turn, users)
      // The page, not the address bar, decides identity: a visible own turn is
      // proof that the address belongs to this conversation.
      turn.tracker.observe(location.pathname, Boolean(user))
      if (user) turn.tracker.adopt(location.pathname)
      const away = Boolean(turn.tracker.conversation) &&
        conversationRoute(location.pathname) !== turn.tracker.conversation
      const streaming = busy()
      if (user) {
        if (!turn.userId) turn.userId = messageIdOf(user)
        if (!turn.signature) turn.signature = signatureOf(user)
        if (!turn.userSeen) log("submission acknowledged in the page", String(turn.token).slice(0, 8), "layout:", layoutName())
        turn.userSeen = true
        turn.lostSince = null
      } else if (turn.userSeen && turn.lostSince === null) {
        turn.lostSince = now
      }
      if (away) {
        // Only a missing own turn plus another address counts as a switch, and
        // only after a grace window so an address rewrite is not a switch.
        if (turn.lostSince !== null && now - turn.lostSince >= VANISH_GRACE_MS) {
          log("conversation switch", turn.tracker.conversation, "->", normalizeRoute(location.pathname))
          finishAuto(turn, {state:"failed",error:"conversation-changed"})
        }
        return
      }
      const assistant = assistantAfter(user, assistants, turn.userSeen)
      // Remember the reply once our own turn has been identified. A reply that
      // arrives before that is not proof of our own answer.
      if ((user || turn.userSeen) && assistant) turn.assistantSeen = true
      const scope = turnContainerOf(assistant)
      const composer = findComposer()
      const restricted = serviceRestriction()
      const error = restricted ? "service-restriction: " + restricted : undefined
      // A response preference screen interrupts the turn. Only a neutral exit is
      // clicked; a choice or a rating is left to the user.
      const preference = preferenceScreen()
      if (preference) {
        if (!turn.preferenceSeenAt) turn.preferenceSeenAt = now
        if (!turn.preferenceDismissedAt || now - turn.preferenceDismissedAt >= 3000) {
          const dismissed = dismissPreference(preference)
          if (dismissed) {
            turn.preferenceDismissedAt = now
            turn.preferenceSeenAt = null
          } else if (!turn.preferenceDismissedAt && now - turn.preferenceSeenAt >= 4000) {
            log("response preference screen needs the user", String(turn.token).slice(0, 8))
            finishAuto(turn, {state:"failed", error:"preference-choice-required"})
            return
          }
        }
        // Never report completion while the preference prompt still blocks it.
        if (preferenceScreen()) return
      }
      const before = turn.state
      const status = turn.observe({
        now, busy: streaming,
        // A pair of turns is one unit: a virtualised user turn that scrolled out
        // of the DOM must not block a reply that is visibly finished.
        userAdded: Boolean(user) || (turn.userSeen && Boolean(turn.assistantSeen)),
        assistantAdded: Boolean(turn.assistantSeen),
        finishedControl: Boolean(responseActionFor(assistant, scope)),
        // The composer is reported for diagnostics only. A placeholder or a
        // draft must never stop a finished answer from completing.
        ready: Boolean(composer), error
      })
      finishAuto(turn, status)
      if (turn.state !== "completed" && turn.state !== "failed" &&
          turn.waitingOn !== (status.missing || "")) {
        turn.waitingOn = status.missing || ""
        log("completion waiting on", turn.waitingOn || "settle-window", "| layout:", layoutName(),
          "| own-turn:", Boolean(user) || turn.userSeen, "| reply:", Boolean(assistant),
          "| actions:", Boolean(responseActionFor(assistant, scope)), "| stop:", streaming)
      }
      if (turn.state !== before) {
        log("generation status", turn.state, turn.error || "", turn.detail || "")
        if (turn.state === "completed" || turn.state === "failed") void rememberTurn(turn)
      }
    } catch {
      finishAuto(turn, {state:"failed",error:"completion-signal-unavailable"})
    }
  }

  /** Rebuilds the status of a turn that this script instance no longer holds. */
  async function recoverStatus(stored) {
    if (!stored.clicked) {
      return {ok:false, state:"failed", error:"turn-not-submitted-check-chat", token: stored.token, submitted:false}
    }
    const currentRoute = conversationRoute(location.pathname)
    if (stored.conversation && currentRoute && stored.conversation !== currentRoute) {
      // The recorded prompt belongs to another conversation. Its outcome cannot
      // be checked here, so the website asks the user instead of resending it.
      log("recorded turn is in another conversation", String(stored.token).slice(0, 8), stored.conversation, "->", currentRoute)
      return {ok:true, state:"failed", error:"turn-elsewhere", token: stored.token, submitted:true, recovered:true, detail:"submitted in another conversation"}
    }
    const user = roleElements("user").filter(onScreen).find(el => plainText(el).includes(stored.prompt))
    if (!user) {
      return {ok:true, state:"failed", error:"turn-not-found-check-chat", token: stored.token, submitted:true, detail:"own-question-turn"}
    }
    const preference = preferenceScreen()
    if (preference) {
      const dismissed = dismissPreference(preference)
      log("recovered turn found a response preference screen", String(stored.token).slice(0, 8), dismissed || "no neutral exit")
      return {ok:true, state:"failed", error:"preference-choice-required", token: stored.token, submitted:true, recovered:true, detail:"response-preference-screen"}
    }
    const assistants = roleElements("assistant").filter(onScreen)
    const assistant = assistantAfter(user, assistants, true)
    const scope = turnContainerOf(assistant)
    const finished = Boolean(responseActionFor(assistant, scope))
    const restricted = serviceRestriction()
    let state = "generating"
    let error, detail = finished ? "" : "response-action-buttons"
    if (restricted) { state = "failed"; error = "service-restriction: " + restricted }
    else if (assistant && finished && !busy()) state = "completed"
    else if (assistant && !busy() && !finished && Date.now() - (stored.clickedAt || 0) > 120000) {
      state = "failed"; error = "completion-stalled: still missing response-action-buttons"
    }
    log("recovered turn", String(stored.token).slice(0, 8), state, error || "", "| layout:", layoutName(), "| detail:", detail)
    if (state === "completed") markQfTurnWindow()
    if (state === "failed") void forgetTurn(stored.token)
    return {ok:true, state, error, token: stored.token, submitted:true, recovered:true, detail}
  }

  async function autoSubmit(payload) {
    const token = payload.token
    const key = payload.sessionId + ":" + payload.questionId
    if (typeof token !== "string" || !token || !payload.runId || !payload.sessionId || !payload.questionId) {
      return {ok:false,error:"invalid-auto-request"}
    }
    markQfTurnWindow()
    if (autoTurns.has(token)) return snapshotAuto(autoTurns.get(token))
    // An earlier attempt for the same question is still running: re-attach to it
    // instead of failing, so a lost token never causes a second submission.
    const live = turnIndex.get(key)
    if (live && (live.state === "waiting" || live.state === "generating")) {
      log("re-attached to the live turn", key, live.state)
      return {...snapshotAuto(live), reattached: true}
    }
    if (activeAuto || busy()) return {ok:false,error:"another-answer-is-in-progress"}
    // The previous answer's turn proves that this is still the same conversation,
    // even when ChatGPT gave the new chat its address after that answer settled.
    const anchor = runRoutes.get(payload.runId)
    if (!sameConversation(anchor)) {
      // A fresh chat has no turns: the user may have opened one after the last
      // conversation reached its limit. Adopt it and drop the stale tracking.
      if (!busy() && roleElements("user").filter(onScreen).length === 0) {
        log("adopted the new chat opened by the user", key)
        resetTracking()
      } else {
        log("run rejected: conversation changed", key)
        return {ok:false,error:"conversation-changed"}
      }
    }
    if (sentQuestions.has(key)) {
      log("duplicate submission blocked", key)
      return {ok:false,error:"question-already-submitted-check-chat"}
    }
    if (sentQuestions.size >= 2000) return {ok:false,error:"session-safety-limit-check-chat"}
    const text = payload.prompt
    if (typeof text !== "string" || !text.trim()) return {ok:false,error:"empty-prompt"}
    // An explicit conversation-length notice means this prompt cannot be sent in
    // this chat. Nothing was inserted, so the website may continue in a new chat.
    const contextLimit = contextLimitNotice()
    if (contextLimit) {
      log("conversation context limit", key, contextLimit)
      return {ok:false,error:"conversation-context-limit",detail:contextLimit,newChat:Boolean(newChatControl())}
    }
    // Distinguish a slow page from a draft that belongs to the user. Our own
    // leftover prompt may be replaced; anything else stops the queue untouched.
    const initialPath = normalizeRoute(location.pathname)
    const place = await composerState(text)
    // A restriction or full-conversation notice may mount while the editor loads.
    const restrictedNow = serviceRestriction()
    if (restrictedNow) return {ok:false,error:"service-restriction: " + restrictedNow}
    const limitNow = contextLimitNotice()
    if (limitNow) return {ok:false,error:"conversation-context-limit",detail:limitNow,newChat:Boolean(newChatControl())}
    if (normalizeRoute(location.pathname) !== initialPath || activeAuto || busy()) {
      return {ok:false,error:"conversation-changed-check-chat"}
    }
    if (place.state === "unavailable") {
      log("composer unavailable", key)
      return {ok:false,error:"composer-not-found",detail:"composer not rendered"}
    }
    if (place.state === "user-draft") {
      log("composer holds the user's own draft", key)
      return {ok:false,error:"composer-has-user-draft"}
    }
    if (place.state === "own") {
      log("replacing a leftover QuestionFlow insertion", key)
      clearComposer(place.el)
    }
    const composer = place.el
    const turn = {token,runId:payload.runId,sessionId:payload.sessionId,questionId:payload.questionId,
      state:"waiting",clicked:false,prompt:normalize(text).slice(-160),promptText:text,signature:"",lostSince:null,
      routePath:normalizeRoute(location.pathname),tracker:createConversationTracker(location.pathname),
      userId:"",userSeen:false,assistantSeen:false,users:roleTurns("user"),
      assistants:roleTurns("assistant"),alerts:new Set(shown('[role="alert"]'))}
    activeAuto = turn
    autoTurns.set(token, turn)
    turnIndex.set(key, turn)
    log("submitted", key, normalizeRoute(location.pathname), "| layout:", layoutName())
    try {
      if (!await insertText(composer, text) || normalize(readComposer(composer)) !== normalize(text)) {
        finishAuto(turn,{state:"failed",error:"prompt-insertion-not-confirmed"})
        return snapshotAuto(turn)
      }
      rememberOwnPrompt(text)
      // A composer update may land before React enables the Send control.
      // Wait for readiness, never click a disabled or ambiguous control.
      const findSend = () => {
        const controls = shown(SEND_SELECTOR).filter(isSendControl)
        const enabled = controls.filter(el => !el.disabled && el.getAttribute("aria-disabled") !== "true")
        if (enabled.length === 1) return { button: enabled[0], reason: "" }
        return { button: null, reason: enabled.length > 1 ? "ambiguous-send-control" :
          controls.length ? "send-control-disabled" : "send-control-not-found" }
      }
      const waitForSend = async (deadline) => {
        let outcome = { button: null, reason: "send-control-not-found" }
        while (Date.now() < deadline) {
          if (busy()) return { button: null, reason: "another-answer-is-in-progress" }
          const contextLimit = contextLimitNotice()
          if (contextLimit) return { button: null, reason: "conversation-context-limit", detail: contextLimit }
          if (newTurns("user",turn.users).length || newTurns("assistant",turn.assistants).length) {
            return { button: null, reason: "conversation-turn-changed" }
          }
          const restricted = serviceRestriction()
          if (restricted) return { button: null, reason: "service-restriction: " + restricted }
          const liveComposer = findComposer()
          if (!liveComposer || normalize(readComposer(liveComposer)) !== normalize(text)) {
            return { button: null, reason: "composer-changed-check-chat" }
          }
          outcome = findSend()
          if (outcome.button) return outcome
          await sleep(100)
        }
        return outcome
      }
      let outcome = await waitForSend(Date.now() + 2500)
      if (!outcome.button && /^send-control-(?:not-found|disabled)$/.test(outcome.reason)) {
        // A synthetic paste can land in the DOM without reaching the editor state
        // that enables Send. Re-enter the text through the editor command.
        log("re-syncing composer before send", key, outcome.reason)
        resyncComposer(composer, text)
        outcome = await waitForSend(Date.now() + 2500)
      }
      // Do not synthesize Enter after a failed or ambiguous Send check.
      // It may submit without a reliable acknowledgement.
      if (!outcome.button) {
        if (outcome.reason === "conversation-context-limit") {
          // Nothing was sent. Take back our insertion and let the website decide
          // whether to open a new chat, so a fresh conversation starts clean.
          if (normalize(readComposer(composer)) === normalize(text)) clearComposer(composer)
          finishAuto(turn,{state:"failed",error:"conversation-context-limit"})
          return {ok:false,error:"conversation-context-limit",detail:String(outcome.detail || ""),newChat:Boolean(newChatControl())}
        }
        const detail = outcome.reason === "send-control-not-found" ? outcome.reason + " [" + describeComposerControls(composer) + "]" : outcome.reason
        finishAuto(turn,{state:"failed",error:detail})
        return snapshotAuto(turn)
      }
      // At most one send attempt for this question in this tab, even if delivery is uncertain.
      sentQuestions.add(key)
      turn.clicked = true
      turn.clickedAt = Date.now()
      log("send control clicked", key)
      void rememberTurn(turn)
      turn.observe = createCompletionGate(Date.now())
      turn.onClick = event => {
        if (event.isTrusted && event.target?.closest?.(STOP_SELECTOR)) {
          finishAuto(turn,{state:"failed",error:"generation-stopped-by-user"})
        }
      }
      document.addEventListener("click",turn.onClick,true)
      turn.observer = new MutationObserver(() => observeAuto(turn))
      turn.observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["data-testid","aria-label","aria-disabled","disabled","data-message-id","data-message-author-role"]})
      turn.timer = setInterval(() => observeAuto(turn),250)
      if (outcome.button) outcome.button.click()
      observeAuto(turn)
      return snapshotAuto(turn)
    } catch {
      finishAuto(turn,{state:"failed",error:"submission-uncertain-check-chat"})
      return snapshotAuto(turn)
    }
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string") return

    if (message.type === "QF_PING") {
      sendResponse({
        ok: true,
        composer: Boolean(findComposer()),
        title: document.title,
        url: location.href,
        turns: Array.from(autoTurns.values())
          .slice(-5)
          .map(t => String(t.token).slice(0, 8) + ":" + t.state + (t.error ? "(" + t.error + ")" : "") +
            (t.detail ? "[" + t.detail + "]" : "")),
        layout: layoutName(),
        stopControl: busy(),
        diagnostics: logRing.slice(-20)
      })
      return
    }

    if (message.type === "QF_AUTO_SUBMIT") {
      autoSubmit(message.payload || {}).then(sendResponse).catch(() => sendResponse({ok:false,error:"submission-uncertain-check-chat"}))
      return true
    }
    if (message.type === "QF_AUTO_STATUS") {
      const payload = message.payload || {}
      const key = String(payload.sessionId || "") + ":" + String(payload.questionId || "")
      const found = autoTurns.get(payload.token) || turnIndex.get(key)
      if (found) {
        sendResponse(snapshotAuto(found))
        return
      }
      // After an extension reload this script has no live turn. The stored record
      // plus the visible page is enough to verify the submitted question.
      recallTurn(payload.token, key)
        .then((stored) => stored ? recoverStatus(stored) : {ok:false,error:"turn-not-found-check-chat"})
        .then(sendResponse)
        .catch(() => sendResponse({ok:false,error:"status-unavailable-check-chat"}))
      return true
    }
    if (message.type === "QF_NEW_CHAT") {
      // Only used after an explicit conversation-length notice. A live answer is
      // never abandoned.
      if (activeAuto || busy()) { sendResponse({ok:false,error:"another-answer-is-in-progress"}); return }
      openNewChat().then(sendResponse).catch(() => sendResponse({ok:false,error:"new-chat-not-ready"}))
      return true
    }
    if (message.type === "QF_AUTO_RELEASE") {
      // Used only after an explicit user reset. A live turn is never released.
      const p = message.payload || {}
      try { if (globalThis.__studyflowQfTurn) globalThis.__studyflowQfTurn = { until: 0 } } catch { /* optional */ }
      const key = String(p.sessionId || "") + ":" + String(p.questionId || "")
      const turn = turnIndex.get(key)
      if (turn && (turn.state === "waiting" || turn.state === "generating")) {
        sendResponse({ok:false,error:"turn-still-active-check-chat"})
        return
      }
      if (turn) {
        clearInterval(turn.timer)
        turn.observer?.disconnect()
        if (turn.onClick) document.removeEventListener("click", turn.onClick, true)
        if (autoTurns.get(turn.token) === turn) autoTurns.delete(turn.token)
        if (activeAuto === turn) activeAuto = null
      }
      turnIndex.delete(key)
      sentQuestions.delete(key)
      void forgetTurn(p.token || (turn && turn.token) || "")
      log("released question lock", key)
      sendResponse({ok:true})
      return
    }
    if (message.type === "QF_READ_ANSWER") {
      // Reads the finished assistant reply only when the notes workflow asks for
      // it. The website calls this after a completed turn and only while the
      // user enabled StudyFlow notes.
      const p = message.payload || {}
      const key = String(p.sessionId || "") + ":" + String(p.questionId || "")
      const readFrom = (turn) => {
        if (!turn || turn.state !== "completed") return {ok:false,error:"answer-not-ready"}
        const users = roleElements("user").filter(onScreen)
        const assistants = roleElements("assistant").filter(onScreen)
        const user = findOurUserTurn(turn, users)
        const assistant = assistantAfter(user, assistants, Boolean(turn.userSeen || user))
        if (!assistant) return {ok:false,error:"answer-not-found"}
        return {ok:true, text: plainText(assistant), html: String(assistant.innerHTML || "")}
      }
      const live = autoTurns.get(p.token) || turnIndex.get(key)
      if (live) { sendResponse(readFrom(live)); return }
      recallTurn(p.token, key).then((stored) => {
        if (!stored) { sendResponse({ok:false,error:"turn-not-found-check-chat"}); return }
        const found = autoTurns.get(stored.token) || turnIndex.get(stored.sessionId + ":" + stored.questionId)
        sendResponse(readFrom(found || stored))
      }).catch(() => sendResponse({ok:false,error:"answer-unavailable"}))
      return true
    }
    if (message.type === "QF_FILL") {
      if (activeAuto) { sendResponse({ok:false,error:"automatic-turn-in-progress"}); return }
      fillComposer(message.payload || {})
        .then(sendResponse)
        .catch((error) =>
          sendResponse({ ok: false, error: (error && error.message) || "insert-failed" })
        )
      return true
    }
  })
})()
