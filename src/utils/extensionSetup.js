function versionParts(value) {
  if (typeof value !== "string" || !/^\d{1,5}(\.\d{1,5}){0,3}$/.test(value)) return null;
  const parts = value.split(".").map(Number);
  return parts.some((n) => n > 65535) ? null : [...parts, 0, 0, 0, 0].slice(0, 4);
}

// Unknown versions belong to legacy extensions without version reporting.
export function needsExtensionUpdate(installed, latest) {
  const a = versionParts(installed), b = versionParts(latest);
  if (!b) return false;
  if (!a) return true;
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

export const STUDYFLOW_ZIP = "StudyFlow.zip";

export function extensionDownloadUrl(base, version) {
  return base + STUDYFLOW_ZIP +
    (versionParts(version) ? "?v=" + encodeURIComponent(version) : "");
}

// New extensions answer a per-request liveness probe. Older installed builds
// retain their existing DOM-ready marker for backwards compatibility.
export async function getCaptureBridgeInfo(timeoutMs = 600) {
  const missing = { connected: false, version: null };
  if (typeof window === "undefined" || typeof document === "undefined") return missing;
  const root = document.documentElement;
  if (!root) return missing;
  const companionReady = root.getAttribute("data-companion-extension") === "ready" &&
    root.getAttribute("data-companion-protocol") === "1";
  if (root.getAttribute("data-thoughtflow-bridge-probe") !== "1" && !companionReady) {
    return { connected: root.getAttribute("data-thoughtflow-bridge") === "ready", version: null };
  }
  const nonce = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve) => {
    const finish = (ready, version = null) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      if (ready && root.getAttribute("data-thoughtflow-bridge") !== "ready") root.setAttribute("data-thoughtflow-bridge", "ready");
      else if (!ready && root.getAttribute("data-thoughtflow-bridge") === "ready") root.removeAttribute("data-thoughtflow-bridge");
      resolve({ connected: ready, version: ready && versionParts(version) ? version : null });
    };
    const receive = (event) => {
      if (!event || event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || data.nonce !== nonce) return;
      if (data.source === "thoughtflow-setup-pong") finish(true, data.version);
      else if (data.source === "companion-status" && data.site === "thoughtflow") finish(true, data.version);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    window.addEventListener("message", receive);
    try {
      // Unified StudyFlow probe first, legacy ThoughtFlow probe for older installs.
      window.postMessage({ source: "companion-probe", protocol: 1, site: "thoughtflow", nonce }, window.location.origin);
      window.postMessage({ source: "thoughtflow-setup-ping", nonce }, window.location.origin);
    } catch {
      finish(false);
    }
  });
}

// Keep the existing first-time setup dialog's boolean API unchanged.
export async function probeCaptureBridge(timeoutMs = 500) {
  return (await getCaptureBridgeInfo(timeoutMs)).connected;
}
