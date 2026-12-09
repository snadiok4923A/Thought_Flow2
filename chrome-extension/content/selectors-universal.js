// One message-detection interface for every supported/opted-in AI chat.
// Site-specific selectors are optional *hints*, not separate capture engines.
// The shared capture-core.js still owns pairing, streaming, baselining,
// retries, deduplication and delivery to the ThoughtFlow website.
(function () {
  const primary = globalThis.TF_SELECTORS || null;
  const fallback = globalThis.TF_GENERIC_SELECTORS || null;
  if (!primary && !fallback) return;

  const host = String(location.hostname || "").toLowerCase();
  const KNOWN_HOSTS = [
    /(^|\.)chatgpt\.com$/, /^chat\.openai\.com$/,
    /^gemini\.google\.com$/,
    /(^|\.)arena\.ai$/, /(^|\.)lmarena\.ai$/, /^chat\.lmsys\.org$/,
    /(^|\.)grok\.com$/, /(^|\.)x\.ai$/, /^claude\.ai$/,
    /(^|\.)deepseek\.com$/, /(^|\.)perplexity\.ai$/,
    /(^|\.)poe\.com$/, /(^|\.)you\.com$/,
    /^duck\.ai$/, /(^|\.)meta\.ai$/, /^chat\.mistral\.ai$/,
    /^chat\.qwen\.ai$/, /(^|\.)kimi\.com$/, /(^|\.)felo\.ai$/,
    /^chat\.z\.ai$/, /^chat\.minimax\.io$/,
    /^copilot\.microsoft\.com$/,
  ];
  const isKnownHost = KNOWN_HOSTS.some((re) => re.test(host));
  const platform = primary && primary.platform && primary.platform !== "generic"
    ? primary.platform : (fallback && fallback.platform) || "generic";

  function safeRead(adapter) {
    if (!adapter || typeof adapter.collectMessages !== "function") return [];
    try {
      const rows = adapter.collectMessages();
      if (!Array.isArray(rows)) return [];
      return rows.filter((r) =>
        r && (r.role === "user" || r.role === "assistant") &&
        typeof r.text === "string" && r.text.trim().length > 0
      ).map((r) => ({
        role: r.role,
        text: r.text.trim().slice(0, 120000),
        id: typeof r.id === "string" ? r.id : "",
        ...(Array.isArray(r.richRoots) && r.richRoots.length ? { richRoots: r.richRoots } : {}),
        ...(Array.isArray(r.mediaRoots) && r.mediaRoots.length ? { mediaRoots: r.mediaRoots } : {}),
      }));
    } catch (error) {
      try {
        globalThis.TFDebug?.log?.("selector-error", error?.message || "read failed");
      } catch { /* diagnostics optional */ }
      return [];
    }
  }

  // Compare the final aligned user→assistant exchange from two extractors.
  // A ChatGPT native selector can report a "complete" pair even when its
  // assistant body is just the first word of a multi-block response.
  function latestPair(rows) {
    let question = "";
    let answer = "";
    for (const row of rows) {
      if (row.role === "user") {
        question = row.text;
        answer = "";
      } else if (question && row.role === "assistant") {
        answer = row.text;
      }
    }
    return question && answer ? { question, answer } : null;
  }

  function questionKey(text) {
    return String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  }

  function pairCount(rows) {
    let count = 0;
    let question = false;
    for (const m of rows) {
      if (m.role === "user") question = true;
      else if (question && m.role === "assistant") {
        count += 1;
        question = false;
      }
    }
    return count;
  }

  // Choose the highest-confidence usable view of the transcript, rather than
  // accepting the first nonempty selector strategy (which could return only
  // a user message). Preserve Gemini/ChatGPT's precise native text when valid.
  function select() {
    const nativeRows = primary === fallback ? [] : safeRead(primary);
    const genericRows = safeRead(fallback);
    const nativePairs = pairCount(nativeRows);
    const genericPairs = pairCount(genericRows);

    // On an opt-in unknown website, only accept explicit role markers.
    // Blindly assuming arbitrary content blocks alternate user/assistant is
    // unsafe: it can collect unrelated private page text.
    let fallbackMode = "none";
    try { fallbackMode = fallback?.probeStrategy?.() || "none"; } catch { /* optional */ }
    let genericValid = genericPairs > 0;
    if (!isKnownHost && genericValid) genericValid = fallbackMode === "roles";
    // Arbitrary markdown fragments are NOT reliable ChatGPT Q+A turns.
    // They can outnumber real messages and make the wrong extractor win.
    if (platform === "chatgpt" && genericValid) {
      genericValid = fallbackMode === "roles" || fallbackMode === "turns";
    }
    // ChatGPT's visible answer may span several rich-text/code containers.
    // If both extraction paths agree on the latest user question, prefer a
    // much fuller explicit-role/turn answer over a truncated native snippet.
    // Never use this override for Gemini, whose native selector is reliable.
    if (platform === "chatgpt" && nativePairs > 0 && genericValid) {
      const nativeLast = latestPair(nativeRows);
      const genericLast = latestPair(genericRows);
      if (nativeLast && genericLast &&
          questionKey(nativeLast.question) === questionKey(genericLast.question) &&
          (fallbackMode === "roles" || fallbackMode === "turns") &&
          genericLast.answer.length >= Math.max(100, nativeLast.answer.length * 2)) {
        return { rows: genericRows, mode: "universal-fuller-answer", pairs: genericPairs };
      }
    }

    // A verified ChatGPT native pair beats higher counts from generic DOM.
    // Only the matching-question fuller-answer exception above can replace it.
    if (nativePairs > 0 && (platform === "chatgpt" ||
        !genericValid || genericPairs <= nativePairs)) {
      return { rows: nativeRows, mode: "native", pairs: nativePairs };
    }
    if (genericValid) {
      return { rows: genericRows, mode: "universal-" + fallbackMode, pairs: genericPairs };
    }
    // Preserve an incomplete transcript: the shared engine's MutationObserver
    // will detect the assistant when it appears.
    if (nativeRows.length > 0) return { rows: nativeRows, mode: "native-partial", pairs: 0 };
    return { rows: [], mode: "no-complete-pair", pairs: 0 };
  }

  let last = null;
  function current() {
    // Cached only within the synchronous caller; normal mutation scans
    // rerun selector extraction so streamed answers are never stale.
    last = select();
    return last;
  }

  globalThis.TF_SELECTORS = {
    platform,
    label: primary?.label || fallback?.label || "AI Chat",
    isSupportedPage() {
      const canRead = primary?.isSupportedPage?.() ?? fallback?.isSupportedPage?.();
      return !!canRead;
    },
    getConversationId() {
      const first = primary?.getConversationId?.() || "";
      return first || fallback?.getConversationId?.() || "";
    },
    collectMessages() { return current().rows; },
    probeStrategy() { return last?.mode || current().mode; },
    isStreaming() {
      // Do not let generic loading indicators hold up an otherwise valid
      // Gemini/ChatGPT native capture. Use only the indicator belonging to
      // whichever extractor supplied the current transcript.
      try {
        if (last?.mode === "native" || last?.mode === "native-partial") {
          return !!primary?.isStreaming?.();
        }
        return !!fallback?.isStreaming?.();
      } catch { return false; }
    },
  };
})();
