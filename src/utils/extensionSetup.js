// New extensions answer a per-request liveness probe. Older installed builds
// retain their existing DOM-ready marker for backwards compatibility.
export async function probeCaptureBridge(timeoutMs = 500) {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const root = document.documentElement;
  if (root?.getAttribute("data-thoughtflow-bridge") !== "ready") return false;
  if (root.getAttribute("data-thoughtflow-bridge-probe") !== "1") return true;
  const nonce = globalThis.crypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (ready) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(ready);
    };
    const receive = (event) => {
      if (event.source === window && event.origin === window.location.origin &&
          event.data?.source === "thoughtflow-setup-pong" && event.data.nonce === nonce) {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    window.addEventListener("message", receive);
    window.postMessage({ source: "thoughtflow-setup-ping", nonce }, window.location.origin);
  });
}
