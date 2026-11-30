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

export function extensionDownloadUrl(base, version) {
  return base + "thoughtflow-capture.zip" +
    (versionParts(version) ? "?v=" + encodeURIComponent(version) : "");
}

// New extensions answer a per-request liveness probe. Older installed builds
// retain their existing DOM-ready marker for backwards compatibility.
export async function getCaptureBridgeInfo(timeoutMs = 500) {
  const missing = { connected: false, version: null };
  if (typeof window === "undefined" || typeof document === "undefined") return missing;
  const root = document.documentElement;
  if (!root) return missing;
  if (root.getAttribute("data-thoughtflow-bridge-probe") !== "1") {
    return { connected: root.getAttribute("data-thoughtflow-bridge") === "ready", version: null };
  }
  const nonce = globalThis.crypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (ready, version = null) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      if (ready && root.getAttribute("data-thoughtflow-bridge") !== "ready") root.setAttribute("data-thoughtflow-bridge", "ready");
      else if (!ready && root.getAttribute("data-thoughtflow-bridge") === "ready") root.removeAttribute("data-thoughtflow-bridge");
      resolve({ connected: ready, version: ready && versionParts(version) ? version : null });
    };
    const receive = (event) => {
      if (event.source === window && event.origin === window.location.origin &&
          event.data?.source === "thoughtflow-setup-pong" && event.data.nonce === nonce) {
        finish(true, event.data.version);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    window.addEventListener("message", receive);
    try {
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
