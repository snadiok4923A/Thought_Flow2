import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GitMerge, ArrowRight, ArrowDown, GitBranch, FolderOpen, X, MousePointer } from "lucide-react";
import { listMergeSources, readSavedMindMap } from "../utils/mergeMindMap";
import { canvasNodeId, chooseCanvasSource, topPanelPosition } from "../utils/mergeCanvasSelection";

function MergePanel({ tree, destinationId, isDarkMode, anchorRef, onCancel, onMerge }) {
  const panelRef = useRef(null);
  const [step, setStep] = useState("confirm");
  const [sourceType, setSourceType] = useState(null);
  const [sourceId, setSourceId] = useState(null);
  const [importedTree, setImportedTree] = useState(null);
  const [fileName, setFileName] = useState("");
  const [direction, setDirection] = useState(null);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const readingRef = useRef(0);
  const committedRef = useRef(false);
  const destination = useMemo(() => {
    const stack = tree ? [tree] : [];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === destinationId) return node;
      stack.push(...(node.children || []), ...(node.rightChildren || []));
    }
    return null;
  }, [tree, destinationId]);
  const picking = step === "source" && sourceType === "existing";
  const choices = useMemo(() => picking ? listMergeSources(tree, destinationId) : [], [tree, destinationId, picking]);
  const selected = choices.find((item) => item.id === sourceId);

  // Portal avoids the header's backdrop-filter stacking context and light-theme
  // button overrides. The panel stays anchored under the top Merge button.
  useLayoutEffect(() => {
    const reposition = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const rect = anchor.getBoundingClientRect();
      const headerBottom = anchor.closest("header")?.getBoundingClientRect().bottom ?? rect.bottom;
      const pos = topPanelPosition({ left: rect.left, bottom: Math.max(rect.bottom, headerBottom) }, window.innerWidth);
      Object.assign(panel.style, {
        left: pos.left + "px", top: pos.top + "px", width: pos.width + "px",
        maxHeight: Math.max(100, window.innerHeight - pos.top - 12) + "px",
      });
    };
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(reposition) : null;
    const header = anchorRef.current?.closest("header");
    if (header) observer?.observe(header);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      observer?.disconnect();
    };
  }, [anchorRef]);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  useEffect(() => () => { readingRef.current++; }, []);

  // Leave other toolbar actions available, but cancel a pending merge before
  // they change the board (import, clear, undo, read mode, etc.).
  useEffect(() => {
    const onToolbarClick = (event) => {
      const button = event.target?.closest?.("header button");
      if (button && button !== anchorRef.current) onCancel();
    };
    const onDrop = (event) => {
      if (event.dataTransfer?.types?.includes("Files") &&
          !panelRef.current?.contains(event.target)) onCancel();
    };
    window.addEventListener("click", onToolbarClick, true);
    window.addEventListener("drop", onDrop, true);
    return () => {
      window.removeEventListener("click", onToolbarClick, true);
      window.removeEventListener("drop", onDrop, true);
    };
  }, [anchorRef, onCancel]);

  // Only during existing-branch selection, consume plain canvas card clicks
  // before React's normal drag/select handlers. This keeps the destination and
  // AI Capture parent intact; panning, zoom and node collapse remain available.
  useEffect(() => {
    if (!picking) return;
    const stopDrag = (event) => {
      if (event.button !== 0 || canvasNodeId(event.target) === null) return;
      event.stopPropagation();
    };
    const select = (event) => {
      if (event.button !== 0) return;
      const id = canvasNodeId(event.target);
      if (id === null) return;
      event.preventDefault();
      event.stopPropagation();
      const result = chooseCanvasSource(id, choices);
      setError(result.error);
      setSourceId(result.selected?.id ?? null);
      setDirection(null);
    };
    window.addEventListener("mousedown", stopDrag, true);
    window.addEventListener("click", select, true);
    return () => {
      window.removeEventListener("mousedown", stopDrag, true);
      window.removeEventListener("click", select, true);
    };
  }, [picking, choices]);

  const surface = isDarkMode ? "border-zinc-700 bg-zinc-900 text-zinc-100" : "border-zinc-200 bg-white text-zinc-900";
  const muted = isDarkMode ? "text-zinc-400" : "text-zinc-600";
  const option = isDarkMode ? "border-zinc-700 bg-zinc-950/50 hover:border-purple-500" : "border-zinc-200 bg-zinc-50 hover:border-purple-500";
  const secondary = "rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors " + option;
  const primary = "rounded-lg bg-purple-600 px-3 py-2 text-xs font-semibold text-white hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-50";

  const choose = (type) => {
    readingRef.current++;
    setReading(false);
    setSourceType(type);
    setSourceId(null);
    setImportedTree(null);
    setFileName("");
    setDirection(null);
    setError("");
    setStep("source");
  };
  const readFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const token = ++readingRef.current;
    setReading(true);
    setError("");
    setImportedTree(null);
    setFileName(file.name);
    try {
      const parsed = readSavedMindMap(await file.text());
      if (token === readingRef.current) setImportedTree(parsed);
    } catch (err) {
      if (token === readingRef.current) setError(err instanceof SyntaxError ? "This is not a valid ThoughtFlow JSON file." : err.message);
    } finally {
      if (token === readingRef.current) setReading(false);
    }
  };
  const back = () => {
    setError("");
    if (step === "source") {
      readingRef.current++;
      setReading(false);
      setStep("type");
    } else if (step === "type") setStep("confirm");
  };
  const ready = !!destination && !!direction && (sourceType === "existing" ? !!selected : !!importedTree && !reading);
  const submit = () => {
    if (!ready || committedRef.current) return;
    committedRef.current = true;
    try {
      onMerge({
        destinationId,
        direction,
        ...(sourceType === "existing" ? { sourceId } : { importedTree }),
      });
      onCancel();
    } catch (err) {
      committedRef.current = false;
      setError(err.message || "The merge could not be completed.");
    }
  };

  // Scoped, temporary outlines on the actual canvas cards. CSS.escape prevents
  // imported/custom node IDs from breaking the selector. No tree state changes.
  const nodeSelector = (id) => '.mind-map-node[data-node-id="' + CSS.escape(String(id)) + '"] > div:first-child';
  const outline = destination ? nodeSelector(destinationId) + "{outline:2px solid #a855f7;outline-offset:4px}" : "";
  const sourceOutline = selected ? nodeSelector(selected.id) + "{outline:2px solid #22c55e;outline-offset:4px}" : "";
  const pickCursor = picking ? ".mind-map-node[data-node-id] > div:first-child{cursor:crosshair}" : "";

  return createPortal(
    <>
      <style>{outline + sourceOutline + pickCursor}</style>
      <section ref={panelRef} id="tf-merge-panel" role="dialog" aria-modal="false" aria-labelledby="tf-merge-title"
        onKeyDown={(event) => event.stopPropagation()}
        className={"fixed z-[10000] overflow-y-auto rounded-xl border p-3.5 shadow-2xl " + surface}>
        <div className="mb-3 flex items-center gap-2">
          <GitMerge size={17} className="shrink-0 text-purple-500" />
          <h2 id="tf-merge-title" className="flex-1 text-sm font-semibold">Merge Notes</h2>
          <button type="button" aria-label="Cancel merge" onClick={onCancel} className={"rounded-md p-1 " + muted}><X size={16} /></button>
        </div>
        <div className={"mb-3 flex items-center justify-between gap-2 rounded-lg border p-2.5 " + option}>
          <span className={"shrink-0 text-[10px] uppercase tracking-wider " + muted}>Merge into</span>
          <strong className="min-w-0 break-words text-right text-xs">{destination ? destination.text || "Untitled" : "Node no longer exists"}</strong>
        </div>
        {!destination ? <p role="alert" className="text-xs text-red-500">Choose an existing destination and try again.</p> : (
          <div className="space-y-2.5">
            {step === "confirm" && <>
              <p className="text-xs">Merge another note into this selected node?</p>
              <button type="button" className={"w-full " + primary} onClick={() => setStep("type")}>Confirm</button>
            </>}
            {step === "type" && <>
              <p className={"text-xs " + muted}>Choose what to merge.</p>
              <button type="button" onClick={() => choose("existing")} className={"flex w-full items-center gap-2 rounded-lg border p-2.5 text-left " + option}>
                <GitBranch size={16} className="shrink-0 text-purple-500" /><span className="text-xs font-semibold">Existing Note</span>
              </button>
              <button type="button" onClick={() => choose("file")} className={"flex w-full items-center gap-2 rounded-lg border p-2.5 text-left " + option}>
                <FolderOpen size={16} className="shrink-0 text-purple-500" /><span className="text-xs font-semibold">Saved Mind Map</span>
              </button>
            </>}
            {step === "source" && <>
              {sourceType === "existing" ? <>
                <div className={"flex items-start gap-2 text-xs " + muted}>
                  <MousePointer size={15} className="mt-0.5 shrink-0 text-purple-500" />
                  <span>{selected ? "Click another canvas node to change your selection." : "Click the node you want to move directly on the canvas."}</span>
                </div>
                {!choices.length && <p className="text-xs text-amber-500">No eligible branches. Go back to choose a saved mind map.</p>}
                {selected && <div className={"rounded-lg border p-2.5 " + option} aria-live="polite">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-500">Selected source</div>
                  <div className="mt-1 break-words text-xs font-semibold">{selected.label}</div>
                  <div className={"mt-0.5 break-words text-[11px] " + muted}>{selected.path} · {selected.count} {selected.count === 1 ? "node" : "nodes"}</div>
                </div>}
              </> : <>
                <label htmlFor="tf-merge-file" className="block text-xs font-medium">Choose an exported mind map</label>
                <input id="tf-merge-file" type="file" accept=".json,application/json" onChange={readFile} className={"w-full rounded-lg border p-1.5 text-xs file:mr-2 file:rounded-md file:border-0 file:bg-purple-600 file:px-2 file:py-1.5 file:text-white " + option} />
                {fileName && <div className={"break-words text-[11px] " + muted}>{reading ? "Reading " : "Selected: "}{fileName}</div>}
                {importedTree && <p className="break-words text-xs">Root: <strong>{importedTree.text || "Untitled"}</strong></p>}
              </>}
              {(sourceType === "existing" ? selected : importedTree) && <>
                <p className={"text-xs " + muted}>Merge direction</p>
                <div className="grid grid-cols-2 gap-2">
                  {[["right", ArrowRight, "Right"], ["down", ArrowDown, "Below"]].map(([value, Icon, label]) => (
                    <button type="button" key={value} aria-pressed={direction === value} onClick={() => setDirection(value)}
                      className={"flex items-center justify-center gap-2 rounded-lg border py-2 text-xs font-semibold " + (direction === value ? "border-purple-500 bg-purple-500/10" : option)}>
                      <Icon size={16} className="text-purple-500" />{label}
                    </button>
                  ))}
                </div>
                <button type="button" disabled={!ready} className={"flex w-full items-center justify-center gap-2 " + primary} onClick={submit}><GitMerge size={15} />Merge Now</button>
              </>}
            </>}
          </div>
        )}
        {error && <p role="alert" className="mt-2 rounded-md bg-red-500/10 p-2 text-xs text-red-500">{error}</p>}
        <div className="mt-3 flex justify-between gap-2 border-t border-zinc-500/20 pt-2">
          {step !== "confirm" ? <button type="button" className={secondary} onClick={back}>Back</button> : <span />}
          <button type="button" className={secondary} onClick={onCancel}>Cancel</button>
        </div>
      </section>
    </>, document.body
  );
}

export default function MergeControl({ tree, activeNode, isDarkMode, disabled, onMerge }) {
  const [destination, setDestination] = useState(null);
  const anchorRef = useRef(null);
  const open = !!destination && !!tree && !disabled;
  // Reset a pending merge when the editor leaves normal mode or is cleared.
  useEffect(() => {
    if (disabled || !tree) setDestination(null);
  }, [disabled, tree]);
  return (
    <>
      <button ref={anchorRef} type="button" disabled={disabled || !activeNode || !tree}
        aria-expanded={open} aria-controls={open ? "tf-merge-panel" : undefined}
        title="Merge another note or saved mind map into the selected node"
        onClick={() => setDestination(open ? null : { id: activeNode.id })}
        className="flex items-center gap-1.5 rounded-xl border border-zinc-700/80 bg-zinc-900/90 px-2.5 py-1.5 text-xs font-semibold text-zinc-300 shadow-lg transition-colors hover:border-purple-500 hover:bg-zinc-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40">
        <GitMerge className="h-4 w-4 text-purple-400" /><span>Merge</span>
      </button>
      {open && (
        <MergePanel tree={tree} destinationId={destination.id} isDarkMode={isDarkMode} anchorRef={anchorRef} onMerge={onMerge} onCancel={() => setDestination(null)} />
      )}
    </>
  );
}
