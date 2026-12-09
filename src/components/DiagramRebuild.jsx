import React, { useEffect, useRef, useState } from 'react';
import { diagramPresets, parseDiagram, renderDiagram } from '../utils/diagramRebuild';

export default function DiagramRebuild({ photo, onCancel, onSave }) {
  const presets=diagramPresets();
  const [kind,setKind]=useState("flow");
  const [nodes,setNodes]=useState(presets.flow.nodes);
  const [edges,setEdges]=useState(presets.flow.edges);
  const [error,setError]=useState("");
  const [ocrText,setOcrText]=useState("");
  const [ocrStatus,setOcrStatus]=useState("");
  const [saving,setSaving]=useState(false);
  const canvasRef=useRef(null), live=useRef(true);
  useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
  useEffect(()=>{
    try{renderDiagram(canvasRef.current,parseDiagram(nodes,edges));setError("");}
    catch(err){setError(err.message);}
  },[nodes,edges]);
  const choose=value=>{setKind(value);setNodes(presets[value].nodes);setEdges(presets[value].edges);};
  const readText=async()=>{
    if(typeof globalThis.TextDetector!=="function"){setOcrStatus("Local OCR is not supported in this browser. Copy the readable labels from the original into the editor.");return;}
    setOcrStatus("Reading image text…");
    try{
      const image=new Image();image.src=photo.enhancedUrl||photo.url;await image.decode();
      const result=await new globalThis.TextDetector().detect(image);
      if(!live.current)return;
      const recognized = result.map(item=>item.rawValue).filter(Boolean).join("\n");
      setOcrText(recognized);
      const text = recognized.toLowerCase();
      const match = [["firewall",["firewall","internet","network"]],["cia",["confidentiality","integrity","availability"]],["nist",["nist","cloud","elasticity"]],["serviceModels",["iaas","paas","saas"]]].find(([,terms])=>terms.every(term=>text.includes(term)));
      if(match)choose(match[0]);
      setOcrStatus(result.length?"Check the detected text against the original before rebuilding.":"No readable text detected. Enter labels manually.");
    }catch{if(live.current)setOcrStatus("OCR could not read this image. Enter labels manually.");}
  };
  const save=()=>{
    if(error||saving)return;
    setSaving(true);
    try{
      renderDiagram(canvasRef.current,parseDiagram(nodes,edges));
      canvasRef.current.toBlob(async blob=>{
        if(!live.current)return;
        if(!blob){setError("PNG export failed.");setSaving(false);return;}
        try{await onSave([new File([blob],"Rebuilt diagram.png",{type:"image/png"})]);if(live.current)onCancel();}
        catch(err){if(live.current){setError(err.message||"Unable to attach image.");setSaving(false);}}
      },"image/png");
    }catch(err){setError(err.message);setSaving(false);}
  };
  const field="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 text-xs text-zinc-100";
  const button="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs text-zinc-100 hover:border-purple-500 disabled:opacity-50";
  return <section className="absolute inset-0 z-40 flex flex-col overflow-auto bg-zinc-950 p-4 text-zinc-100" aria-label="Rebuild diagram">
    <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-semibold">Rebuild diagram</h3><button type="button" className={button} onClick={onCancel}>Cancel</button></div>
    <p className="my-2 text-xs text-zinc-400">Draw a new sharp diagram, not an upscale. Templates are editable examples, not recognized copies. Verify all labels and connections. The original photo stays attached.</p>
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <div className="min-w-0"><p className="mb-1 text-xs text-zinc-400">Original reference</p><img src={photo.url} alt="Original diagram" className="max-h-64 w-full object-contain rounded-lg border border-zinc-800"/>
      <button type="button" className={button+" mt-2"} onClick={readText}>Read text (if supported)</button>
      {ocrStatus&&<p role="status" className="my-1 text-xs text-zinc-400">{ocrStatus}</p>}
      {ocrText&&<textarea aria-label="Detected text" readOnly value={ocrText} rows={4} className={field}/>}</div>
      <div className="min-w-0"><p className="mb-1 text-xs text-zinc-400">Clear preview · 1800 px wide</p><canvas ref={canvasRef} className="w-full rounded-lg bg-white"/></div>
    </div>
    <label className="mt-3 text-xs">Diagram type<select value={kind} onChange={e=>choose(e.target.value)} className={field}>{Object.entries(presets).map(([id,item])=><option key={id} value={id}>{item.name}</option>)}</select></label>
    <label className="mt-3 text-xs">Boxes <span className="text-zinc-500">id | row | text | color (use \\n for new line)</span><textarea value={nodes} onChange={e=>setNodes(e.target.value)} rows={7} className={field+" font-mono"}/></label>
    <label className="mt-3 text-xs">Connections <span className="text-zinc-500">from &gt; to | label | color | blocked (optional)</span><textarea value={edges} onChange={e=>setEdges(e.target.value)} rows={4} className={field+" font-mono"}/></label>
    {error&&<p role="alert" className="my-2 text-xs text-red-400">{error}</p>}
    <button type="button" disabled={!!error||saving} onClick={save} className="mt-3 rounded-lg bg-purple-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{saving?"Saving…":"Save clean diagram"}</button>
  </section>;
}
