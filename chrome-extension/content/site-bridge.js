/**
 * One trusted Auto Start click authorizes one run id. The run id covers every
 * submit and status call until the user starts a new run. The approval has no
 * time limit: reconcile can take a long time after a reload, and a slow check
 * must not turn the same approved run into a second approval request.
 */
function createAutoGrant() {
  let approved = false
  let runId = null
  return {
    click() { approved = true; runId = null },
    allow(id) {
      if (runId && runId === id) return true
      if (!approved) return false
      approved = false
      runId = id
      return true
    },
    get run() { return runId },
  }
}

/**
 * Site bridge — runs on the QuestionFlow website only.
 *
 * Content scripts live in an isolated world, so the page and the extension talk
 * over `window.postMessage`. The bridge relays RPC requests to the background
 * worker and forwards queue state / popup commands in the other direction.
 * No question text is stored here beyond the single in-flight message.
 */
(function () {
  const api = globalThis.browser ?? globalThis.chrome
  // StudyFlow runs on both websites. This bridge only belongs to QuestionFlow.
  // QuestionFlow is served under /QuestionFlow/ on localhost and GitHub Pages.
  const path = String((globalThis.location && globalThis.location.pathname) || "")
  if (path && !/^\/QuestionFlow(?:\/|$)/.test(path)) return
  // A repeated injection must use the already initialized bridge.
  try {
    if (globalThis.__qfSiteBridge?.protocol === 2 && globalThis.__qfSiteBridge.announce?.()) return
  } catch {
    // An old isolated-world bridge cannot be reused after extension reload.
  }

  const REQUEST = "questionflow:v2:request"
  const RESPONSE = "questionflow:v2:response"
  const READY = "questionflow:ready"
  const STATE = "questionflow:v2:state"
  const COMMAND = "questionflow:command"

  function post(message) {
    try {
      window.postMessage({ ...message, bridgeId, protocol: 2 }, window.location.origin)
    } catch {
      /* page is navigating away */
    }
  }

  function version() {
    try {
      return api.runtime.getManifest().version
    } catch {
      return ""
    }
  }

  const bridgeId = crypto.randomUUID()
  let disconnected = false
  const bridge = { announce, protocol: 2 }
  globalThis.__qfSiteBridge = bridge

  function runtimeAlive() {
    try { return Boolean(api?.runtime?.id) } catch { return false }
  }

  function clearReady() {
    const root = document.documentElement
    if (root.getAttribute("data-questionflow-bridge-id") !== bridgeId) return
    root.removeAttribute("data-questionflow-extension")
    root.removeAttribute("data-questionflow-bridge-id")
    root.removeAttribute("data-questionflow-protocol")
    root.removeAttribute("data-companion-extension")
    root.removeAttribute("data-companion-protocol")
    root.removeAttribute("data-companion-version")
  }

  function disconnect() {
    if (disconnected) return
    disconnected = true
    // Tell the page immediately, so a running queue stops with a clear reason
    // instead of waiting for a timeout and blaming the question.
    post({ source: "questionflow:extension-lost", reason: "extension-reloaded" })
    try { window.removeEventListener("message", onPageMessage) } catch {}
    try { window.removeEventListener("pageshow", onPageShow) } catch {}
    try { window.removeEventListener("pagehide", clearReady) } catch {}
    try { document.removeEventListener("click", onClick, true) } catch {}
    try { api.runtime.onMessage.removeListener(onRuntimeMessage) } catch {}
    try { clearReady() } catch {}
    try { if (globalThis.__qfSiteBridge === bridge) delete globalThis.__qfSiteBridge } catch {}
  }

  function invalidated(error) {
    return !runtimeAlive() || /extension context invalidated/i.test(String(error?.message || error || ""))
  }

  function announce() {
    if (disconnected || !runtimeAlive()) { disconnect(); return false }
    const root = document.documentElement
    root.setAttribute("data-questionflow-bridge-id", bridgeId)
    root.setAttribute("data-questionflow-extension", "ready")
    root.setAttribute("data-questionflow-protocol", "2")
    root.setAttribute("data-companion-extension", "ready")
    root.setAttribute("data-companion-protocol", "1")
    root.setAttribute("data-companion-version", version())
    post({ source: READY, version: version() })
    return true
  }

  function companionStatus(nonce) {
    return {
      source: "companion-status",
      nonce,
      protocol: 1,
      version: version(),
      site: "questionflow",
      active: !disconnected && runtimeAlive(),
      capabilities: { capture: false, automation: true, notes: true }
    }
  }

  function onPageShow(event) {
    if (event?.persisted) announce()
  }

  // A new automatic run is authorized only by a real click on the Auto Start control.
  const grant = createAutoGrant()
  function onClick(event) {
    if (event.isTrusted && event.target?.closest?.("[data-qf-auto-start]")) grant.click()
  }

  async function handleRequest(data) {
    try {
      if (data.action === "status") {
        return await api.runtime.sendMessage({ type: "QF_STATUS" })
      }
      if (data.action === "fill") {
        return await api.runtime.sendMessage({ type: "QF_FILL", payload: data.payload })
      }
      if (data.action === "auto-submit" || data.action === "auto-status") {
        const runId = data.payload?.runId
        if (typeof runId !== "string" || !runId) return {ok:false,error:"invalid-run"}
        // A status call right after a reload reconciles a submitted question,
        // so either automatic action may claim the single click grant.
        if (!grant.allow(runId)) return {ok:false,error:"auto-start-requires-user-click"}
        return await api.runtime.sendMessage({type:data.action === "auto-submit" ? "QF_AUTO_SUBMIT" : "QF_AUTO_STATUS",payload:data.payload})
      }
      if (data.action === "auto-new-chat") {
        const runId = data.payload?.runId
        if (typeof runId !== "string" || !runId) return {ok:false,error:"invalid-run"}
        // Opening a new chat belongs to the same approved run, so the single
        // Auto Start click covers it.
        if (!grant.allow(runId)) return {ok:false,error:"auto-start-requires-user-click"}
        return await api.runtime.sendMessage({ type: "QF_NEW_CHAT", payload: data.payload })
      }
      if (data.action === "auto-release") {
        return await api.runtime.sendMessage({ type: "QF_AUTO_RELEASE", payload: data.payload })
      }
      if (data.action === "focus") {
        return await api.runtime.sendMessage({ type: "QF_FOCUS" })
      }
      if (data.action === "auto-answer") {
        return await api.runtime.sendMessage({ type: "QF_READ_ANSWER", payload: data.payload })
      }
      if (data.action === "notes-status") {
        return await api.runtime.sendMessage({ type: "QF_NOTES_STATUS" })
      }
      if (data.action === "notes-ensure-chapter") {
        return await api.runtime.sendMessage({ type: "QF_NOTES_ENSURE_CHAPTER", payload: data.payload })
      }
      if (data.action === "notes-deliver") {
        return await api.runtime.sendMessage({ type: "QF_NOTES_DELIVER", payload: data.payload })
      }
      if (data.action === "notes-list-chapters") {
        return await api.runtime.sendMessage({ type: "QF_NOTES_LIST" })
      }
      return { ok: false, error: "unknown-action:" + String(data.action).slice(0, 80), version: version() }
    } catch (error) {
      const result = { ok: false, error: (error && error.message) || "extension-unavailable", version: version() }
      if (invalidated(error)) {
        // Answer the pending request before the bridge disconnects, then tell
        // the page that this bridge is gone. A silent timeout would look like a
        // failed question instead of a disconnected extension.
        post({ source: RESPONSE, id: data.id, data: result })
        disconnect()
        return null
      }
      return result
    }
  }

  async function publishState(state) {
    // Chrome may throw synchronously before returning a Promise.
    try {
      await api.runtime.sendMessage({ type: "QF_SITE_STATE", state })
    } catch (error) {
      if (invalidated(error)) disconnect()
    }
  }

  function onPageMessage(event) {
    if (disconnected || !runtimeAlive()) { disconnect(); return }
    if (event.source !== window || event.origin !== window.location.origin) return
    const data = event.data
    if (!data || typeof data.source !== "string") return
    if (data.source === "companion-probe") {
      if (typeof data.nonce === "string") {
        try { window.postMessage(companionStatus(data.nonce), window.location.origin) } catch {}
      }
      return
    }
    if (data.protocol !== 2) return
    if (document.documentElement.getAttribute("data-questionflow-bridge-id") !== bridgeId) return
    // New pages tag every message with the bridge they can see. Ignore a message
    // addressed to a different (stale) bridge instance.
    if (typeof data.bridgeId === "string" && data.bridgeId && data.bridgeId !== bridgeId) return

    if (data.source === REQUEST && typeof data.id === "string") {
      handleRequest(data).then((result) => {
        if (result === null) return
        if (!disconnected && document.documentElement.getAttribute("data-questionflow-bridge-id") === bridgeId) post({ source: RESPONSE, id: data.id, data: result })
      })
      return
    }

    if (data.source === STATE) {
      void publishState(data.state)
    }
  }

  function onRuntimeMessage(message, sender, sendResponse) {
    if (!message || disconnected || !runtimeAlive()) return
    if (message.type === "QF_SITE_PING_V2") {
      const ready = announce()
      sendResponse({ ok: ready, bridgeId, protocol: 2 })
      return
    }
    if (message.type === "QF_COMMAND" && typeof message.command === "string") {
      post({ source: COMMAND, command: message.command })
    }
  }

  window.addEventListener("message", onPageMessage)
  window.addEventListener("pageshow", onPageShow)
  window.addEventListener("pagehide", clearReady)
  document.addEventListener("click", onClick, true)
  try {
    api.runtime.onMessage.addListener(onRuntimeMessage)
    announce()
  } catch (error) {
    disconnect()
  }
})()
