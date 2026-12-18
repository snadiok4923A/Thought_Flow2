import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw, ArrowRight } from "lucide-react";
import { extensionDownloadUrl, getCaptureBridgeInfo, needsExtensionUpdate } from "../utils/extensionSetup";

export default function ExtensionUpdateDialog({ installedVersion, latestVersion, onContinue }) {
  const dialogRef = useRef(null);
  const [downloaded, setDownloaded] = useState(false);
  const [continuing, setContinuing] = useState(false);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  useEffect(() => {
    if (!downloaded || continuing) return;
    let disposed = false, busy = false, completed = false;
    const check = async () => {
      if (disposed || busy || completed) return;
      busy = true;
      try {
        const info = await getCaptureBridgeInfo();
        if (!disposed && info.connected && info.version && !needsExtensionUpdate(info.version, latestVersion)) {
          completed = true;
          onContinue();
        }
      } finally { busy = false; }
    };
    const interval = setInterval(check, 1000);
    window.addEventListener("focus", check);
    void check();
    return () => {
      disposed = true;
      clearInterval(interval);
      window.removeEventListener("focus", check);
    };
  }, [downloaded, continuing, latestVersion, onContinue]);
  const later = () => {
    if (continuing) return;
    setContinuing(true);
    onContinue();
  };
  const browserUrl = /Edg\//.test(navigator.userAgent) ? "edge://extensions" : /OPR\//.test(navigator.userAgent) ? "opera://extensions" : "chrome://extensions";
  return (
    <dialog ref={dialogRef} aria-labelledby="extension-update-title" aria-describedby="extension-update-description"
      onCancel={(event) => { event.preventDefault(); later(); }}
      onKeyDown={(event) => event.stopPropagation()}
      className="fixed inset-0 m-auto w-[370px] max-w-[calc(100vw-32px)] max-h-[calc(100dvh-32px)] overflow-y-auto rounded-2xl border border-purple-500/25 bg-zinc-900 p-0 text-zinc-100 shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm">
      <div className="space-y-4 p-5">
        <div className="flex items-start gap-3">
          <div className="rounded-xl border border-purple-500/30 bg-purple-500/10 p-2.5 text-purple-300"><RefreshCw size={22} /></div>
          <div className="min-w-0 flex-1">
            <h2 id="extension-update-title" className="flex items-center gap-2 text-base font-semibold"><img src={import.meta.env.BASE_URL + "studyflow-logo.svg"} alt="" className="h-5 w-5 rounded" />StudyFlow update available</h2>
            <p id="extension-update-description" className="mt-1 text-xs leading-relaxed text-zinc-400">
              {installedVersion ? "A newer version of StudyFlow is available." : "Your installed StudyFlow extension does not report its version. Update for best compatibility."}
            </p>
          </div>
        </div>
        <div className="flex items-center justify-center gap-4 rounded-lg border border-white/10 bg-zinc-950/60 p-3 text-center">
          <div><div className="text-[10px] text-zinc-500">Current version</div><div className="mt-1 font-mono text-sm text-zinc-300">{installedVersion || "Unknown"}</div></div>
          <ArrowRight size={15} className="text-zinc-500" />
          <div><div className="text-[10px] text-zinc-500">New version</div><div className="mt-1 font-mono text-sm font-semibold text-purple-200">{latestVersion}</div></div>
        </div>
        <a href={extensionDownloadUrl(import.meta.env.BASE_URL, latestVersion)} download="StudyFlow.zip"
          onClick={() => setDownloaded(true)} className="flex items-center justify-center gap-2 rounded-lg bg-purple-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-purple-500">
          <Download size={16} />{downloaded ? "Download again" : "Update Now"}
        </a>
        {downloaded && <div className="space-y-2 border-t border-white/10 pt-3 text-xs leading-relaxed text-zinc-300">
          <p>Extract the ZIP, replace the files inside your existing extension folder, then open <code className="select-all text-purple-200">{browserUrl}</code> and click Reload.</p>
          <p role="status" className="text-purple-200">Waiting for the new version…</p>
          <p className="text-[11px] text-zinc-500">Keep this board open. If a refresh is needed, save your mind map first.</p>
        </div>}
        <button type="button" disabled={continuing} onClick={later} className="w-full rounded-lg py-2 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-50">{continuing ? "Connecting…" : "Maybe Later"}</button>
      </div>
    </dialog>
  );
}
