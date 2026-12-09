export function readSiblingNavigation(parent,activeId){
  // Layout formatting preserves each child array's order. Do not traverse
  // descendants or reorder siblings by their temporary canvas coordinates.
  const siblings=[],seen=new Set();
  for(const node of [...(parent?.rightChildren||[]),...(parent?.children||[])]){
    if(node?.id==null||seen.has(node.id))continue;
    seen.add(node.id);siblings.push(node);
  }
  const index=siblings.findIndex(node=>node.id===activeId);
  if(index<0)return {index:0,total:1,previous:null,next:null};
  return {index,total:siblings.length,previous:siblings[index-1]||null,next:siblings[index+1]||null};
}

export function readNavigationDirection(event){
  if(event.defaultPrevented||event.isComposing||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return null;
  return event.key==="ArrowLeft"?"previous":event.key==="ArrowRight"?"next":null;
}

export function noteZoomDirection(event){
  if(event.defaultPrevented||event.isComposing||!event.ctrlKey||event.altKey||event.metaKey)return null;
  if(event.key==="+"||event.key==="="||event.code==="Equal"||event.code==="NumpadAdd")return 1;
  if(event.key==="-"||event.key==="_"||event.code==="Minus"||event.code==="NumpadSubtract")return -1;
  return null;
}

export function stepNoteZoom(current,direction){
  if(direction===0)return 1;
  const zoom=Number.isFinite(current)?current:1;
  return Math.max(.6,Math.min(2.5,+(zoom+direction*.15).toFixed(2)));
}
