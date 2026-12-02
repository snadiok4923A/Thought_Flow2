import { useEffect, useMemo, useRef, useState } from "react";
import { GitMerge, ArrowRight, ArrowDown, GitBranch, FolderOpen, X } from "lucide-react";
import { listMergeSources, readSavedMindMap } from "../utils/mergeMindMap";

function MergeDialog({ tree, destinationId, isDarkMode, onCancel, onMerge }) {
  const dialogRef = useRef(null);
  const [step, setStep] = useState("confirm");
  const [sourceType, setSourceType] = useState(null);
  const [sourceId, setSourceId] = useState(null);
  const [importedTree, setImportedTree] = useState(null);
  const [fileName, setFileName] = useState("");
  const [query, setQuery] = useState("");
  const [direction, setDirection] = useState("right");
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
  const choices = useMemo(() => listMergeSources(tree, destinationId), [tree, destinationId]);
  const selected = choices.find((item) => item.id === sourceId);
  const filtered = choices.filter((item) => item.path.toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => {
    const element = dialogRef.current;
    if (element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
      readingRef.current++;
    };
  }, []);

  const surface = isDarkMode ? "border-zinc-700 bg-zinc-900 text-zinc-100" : "border-zinc-200 bg-white text-zinc-900";
  const muted = isDarkMode ? "text-zinc-400" : "text-zinc-600";
  const option = isDarkMode ? "border-zinc-700 bg-zinc-950/50 hover:border-purple-500" : "border-zinc-200 bg-zinc-50 hover:border-purple-500";
  const secondary = "rounded-lg border px-3 py-2 text-xs font-medium transition-colors " + option;
  const primary = "rounded-lg bg-purple-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-50";

  const choose = (type) => {
    setSourceType(type);
    setSourceId(null);
    setImportedTree(null);
    setFileName("");
    setQuery("");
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
    if (step === "direction") setStep("source");
    else if (step === "source") {
      readingRef.current++;
      setReading(false);
      setStep("type");
    } else if (step === "type") setStep("confirm");
  };
  const submit = () => {
    if (committedRef.current || !destination || (sourceType === "existing" ? !selected : !importedTree)) return;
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

  return (
    <dialog ref={dialogRef} aria-labelledby="tf-merge-title"
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      onKeyDown={(event) => event.stopPropagation()}
      className={"fixed inset-0 m-auto w-[430px] max-w-[calc(100vw-32px)] max-h-[calc(100dvh-32px)] overflow-y-auto rounded-2xl border p-0 shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm " + surface}>
      <div className="space-y-4 p-5">
        <div className="flex items-center gap-3">
          <div className="rounded-xl border border-purple-500/30 bg-purple-500/10 p-2.5 text-purple-500"><GitMerge size={20} /></div>
          <div className="min-w-0 flex-1">
            <h2 id="tf-merge-title" className="text-base font-semibold">Merge Notes</h2>
            <p className={"text-xs " + muted}>Connect an entire branch or saved mind map.</p>
          </div>
          <button type="button" aria-label="Cancel merge" onClick={onCancel} className={"rounded-lg p-1.5 " + muted}><X size={19} /></button>
        </div>
        <div className={"rounded-lg border p-3 " + option}>
          <div className={"text-[10px] uppercase tracking-wider " + muted}>Merge into</div>
          <div className="mt-1 break-words text-sm font-semibold">{destination ? destination.text || "Untitled" : "Node no longer exists"}</div>
        </div>
        {!destination ? <p role="alert" className="text-sm text-red-500">Choose an existing destination and try again.</p> : (
          <>
            {step === "confirm" && <>
              <p className="text-sm">Do you want to merge another note into this selected node?</p>
              <button type="button" className={"w-full " + primary} onClick={() => setStep("type")}>Confirm</button>
            </>}
            {step === "type" && <>
              <p className="text-sm font-medium">What would you like to merge?</p>
              <button type="button" onClick={() => choose("existing")} className={"flex w-full items-center gap-3 rounded-xl border p-3 text-left " + option}>
                <GitBranch size={20} className="shrink-0 text-purple-500" />
                <span><span className="block text-sm font-semibold">Existing Note</span><span className={"block text-xs " + muted}>Move a node and all of its child nodes.</span></span>
              </button>
              <button type="button" onClick={() => choose("file")} className={"flex w-full items-center gap-3 rounded-xl border p-3 text-left " + option}>
                <FolderOpen size={20} className="shrink-0 text-purple-500" />
                <span><span className="block text-sm font-semibold">Saved Mind Map</span><span className={"block text-xs " + muted}>Attach a previously exported ThoughtFlow JSON file.</span></span>
              </button>
            </>}
            {step === "source" && (sourceType === "existing" ? <>
              <label className="block text-sm font-medium" htmlFor="tf-merge-search">Select the note to move</label>
              <input id="tf-merge-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search notes..." className={"w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-purple-500 " + option} />
              <div role="group" aria-label="Available branches" className="max-h-[240px] space-y-1.5 overflow-y-auto">
                {filtered.map((item) => (
                  <button type="button" key={item.id} aria-pressed={item.id === sourceId} onClick={() => setSourceId(item.id)}
                    className={"w-full rounded-lg border p-2.5 text-left " + (item.id === sourceId ? "border-purple-500 bg-purple-500/10" : option)}>
                    <div className="break-words text-sm font-medium">{item.label}</div>
                    <div className={"break-words text-[11px] " + muted}>{item.path} · {item.count} {item.count === 1 ? "node" : "nodes"}</div>
                  </button>
                ))}
                {!filtered.length && <p className={"py-3 text-center text-xs " + muted}>No eligible notes found. The root, destination and its ancestors cannot be moved into this node.</p>}
              </div>
              <button type="button" disabled={!selected} className={"w-full " + primary} onClick={() => setStep("direction")}>Continue</button>
            </> : <>
              <label htmlFor="tf-merge-file" className="block text-sm font-medium">Choose an exported mind map</label>
              <input id="tf-merge-file" type="file" accept=".json,application/json" onChange={readFile} className={"w-full rounded-lg border p-2 text-xs file:mr-3 file:rounded-md file:border-0 file:bg-purple-600 file:px-3 file:py-2 file:text-white " + option} />
              {fileName && <div className={"break-words text-xs " + muted}>{reading ? "Reading " : "Selected: "}{fileName}</div>}
              {importedTree && <p className="break-words text-sm">Root: <strong>{importedTree.text || "Untitled"}</strong></p>}
              <button type="button" disabled={reading || !importedTree} className={"w-full " + primary} onClick={() => setStep("direction")}>Continue</button>
            </>)}
            {step === "direction" && <>
              <p className="text-sm font-medium">Choose the merge direction</p>
              <p className={"text-xs " + muted}>{sourceType === "existing" ? selected?.label || "Selected note" : importedTree?.text || fileName} → {destination.text || "Untitled"}</p>
              <div className="grid grid-cols-2 gap-2">
                {[["right", ArrowRight, "Right"], ["down", ArrowDown, "Below"]].map(([value, Icon, label]) => (
                  <button type="button" key={value} aria-pressed={direction === value} onClick={() => setDirection(value)}
                    className={"flex flex-col items-center gap-2 rounded-xl border p-4 text-sm font-semibold " + (direction === value ? "border-purple-500 bg-purple-500/10" : option)}>
                    <Icon size={22} className="text-purple-500" />{label}
                  </button>
                ))}
              </div>
              <p className={"text-xs " + muted}>All child nodes and notes will stay together. Other nodes will not move.</p>
              <button type="button" className={"w-full " + primary} onClick={submit}>Merge Now</button>
            </>}
          </>
        )}
        {error && <p role="alert" className="rounded-lg bg-red-500/10 p-2 text-xs text-red-500">{error}</p>}
        <div className="flex justify-between gap-2 border-t border-zinc-500/20 pt-3">
          {step !== "confirm" ? <button type="button" className={secondary} onClick={back}>Back</button> : <span />}
          <button type="button" className={secondary} onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </dialog>
  );
}

export default function MergeControl({ tree, activeNode, isDarkMode, disabled, onMerge }) {
  const [destination, setDestination] = useState(null);
  return (
    <>
      <button type="button" disabled={disabled || !activeNode || !tree}
        title="Merge another note or saved mind map into the selected node"
        onClick={() => setDestination({ id: activeNode.id })}
        className="flex items-center gap-1.5 rounded-xl border border-zinc-700/80 bg-zinc-900/90 px-2.5 py-1.5 text-xs font-semibold text-zinc-300 shadow-lg transition-colors hover:border-purple-500 hover:bg-zinc-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40">
        <GitMerge className="h-4 w-4 text-purple-400" /><span>Merge</span>
      </button>
      {destination && tree && !disabled && (
        <MergeDialog tree={tree} destinationId={destination.id} isDarkMode={isDarkMode} onMerge={onMerge} onCancel={() => setDestination(null)} />
      )}
    </>
  );
}
