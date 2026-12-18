import { useEffect, useRef, useState } from "react";
import { Download, Puzzle, X, Copy } from "lucide-react";
import { probeCaptureBridge, extensionDownloadUrl } from "../utils/extensionSetup";
import extensionManifest from "../../chrome-extension/manifest.json";

const getBrowser = () => {
  const ua = navigator.userAgent;
  if (/Android|Mobile|iPhone|iPad/.test(ua)) return { url: "chrome://extensions", supported: false };
  if (/Edg\//.test(ua)) return { url: "edge://extensions", supported: true };
  if (/OPR\//.test(ua)) return { url: "opera://extensions", supported: true };
  if (/Chrome\//.test(ua) && !/Android|Mobile/.test(ua)) return { url: "chrome://extensions", supported: true };
  return { url: "chrome://extensions", supported: false };
};

export default function ExtensionSetupDialog({ onCancel, onConnected }) {
  const dialogRef = useRef(null);
  const [copied, setCopied] = useState(false);
  const browser = getBrowser();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let checking = false;
    let completed = false;
    const check = async () => {
      if (disposed || checking || completed) return;
      checking = true;
      try {
        if (await probeCaptureBridge() && !disposed) {
          completed = true;
          onConnected();
        }
      } finally {
        checking = false;
      }
    };
    const observer = new MutationObserver(() => { void check(); });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-thoughtflow-bridge", "data-thoughtflow-bridge-probe"],
    });
    const onMessage = (event) => {
      if (event.source === window && event.data?.source === "thoughtflow-bridge-ready") void check();
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("focus", check);
    const interval = setInterval(check, 1000);
    void check();
    return () => {
      disposed = true;
      observer.disconnect();
      clearInterval(interval);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", check);
    };
  }, [onConnected]);

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(browser.url);
      setCopied(true);
    } catch {
      setCopied(false); // The URL remains selectable for manual copying.
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="extension-setup-title"
      aria-describedby="extension-setup-description"
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      onKeyDown={(event) => event.stopPropagation()}
      className="fixed inset-0 m-auto w-[420px] max-w-[calc(100vw-32px)] max-h-[calc(100dvh-32px)] overflow-y-auto rounded-2xl border border-purple-500/25 bg-zinc-900 p-0 text-zinc-100 shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm"
    >
      <div className="space-y-4 p-5">
        <div className="flex items-start gap-3">
          <div className="rounded-xl border border-purple-500/30 bg-purple-500/10 p-2.5 text-purple-300"><Puzzle size={22} /></div>
          <div className="min-w-0 flex-1">
            <h2 id="extension-setup-title" className="flex items-center gap-2 text-base font-semibold"><img src={import.meta.env.BASE_URL + "studyflow-logo.svg"} alt="" className="h-5 w-5 rounded" />Install StudyFlow</h2>
            <p id="extension-setup-description" className="mt-1 text-xs leading-relaxed text-zinc-400">Install the StudyFlow extension once. It works on both ThoughtFlow and QuestionFlow.</p>
          </div>
          <button type="button" aria-label="Close setup" onClick={onCancel} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"><X size={18} /></button>
        </div>
        {!browser.supported && <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-300">Use a desktop Chromium browser such as Chrome or Edge for unpacked installation.</p>}
        <a href={extensionDownloadUrl(import.meta.env.BASE_URL, extensionManifest.version)} download="StudyFlow.zip" className="flex items-center justify-center gap-2 rounded-lg bg-purple-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-purple-500">
          <Download size={16} /> Download StudyFlow
        </a>
        <div className="space-y-2 border-t border-white/10 pt-3 text-xs leading-relaxed text-zinc-300">
          <h3 className="font-semibold text-zinc-100">Installation steps</h3>
          <ol className="list-decimal space-y-2 pl-5">
            <li>Extract the downloaded StudyFlow.zip (Extract All).</li>
            <li>Copy and open this address in a new browser tab:
              <div className="mt-1 flex items-center gap-1.5">
                <code className="min-w-0 flex-1 select-all break-all rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-purple-200">{browser.url}</code>
                <button type="button" onClick={copyUrl} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-700 px-2 py-1.5 text-zinc-300 hover:bg-zinc-800" aria-label="Copy extensions page address"><Copy size={13} />{copied ? "Copied" : "Copy"}</button>
              </div>
            </li>
            <li>Enable <strong>Developer mode</strong>.</li>
            <li>Click <strong>Load unpacked</strong> and select the extracted <strong>StudyFlow</strong> folder containing manifest.json. Do not select the ZIP.</li>
          </ol>
        </div>
        <div className="space-y-2 border-t border-white/10 pt-3">
          <div role="status" className="flex items-center gap-2 text-xs text-zinc-300"><span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border border-purple-300 border-t-transparent" /> Waiting for extension connection…</div>
          <p className="text-[11px] leading-relaxed text-zinc-500">Keep this tab open. Capture stays OFF until connected. If needed, save your mind map before refreshing, then turn capture ON again.</p>
          <button type="button" onClick={onCancel} className="w-full rounded-lg py-2 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-white">Maybe later</button>
        </div>
      </div>
    </dialog>
  );
}
