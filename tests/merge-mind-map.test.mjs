import { mergeMindMap, readSavedMindMap, listMergeSources } from "../src/utils/mergeMindMap.js";
import assertNode from "node:assert/strict";
import test from "node:test";

// Local traversal matches the tree's two child collections.
function childrenOf(node) {
  return [...(node.rightChildren || []), ...(node.children || [])];
}
function collectNodes(root) {
  const result = [];
  const stack = root ? [root] : [];
  while (stack.length) {
    const node = stack.pop();
    result.push(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return result;
}
function assert(condition, message) { assertNode.ok(condition, message); }
function testCases() {
  const n = (id,x,y,children=[],rightChildren=[]) => ({id,text:id,x,y,children,rightChildren,notes:"<b>notes "+id+"</b>",images:[{id:"image",url:"data:image/png;base64,abc"}],drawing:{points:[1,2]}});
  const a=n("A",500,400,[n("i",500,500)],[n("y",700,410)]);
  const v=n("V",200,100,[],[n("P",450,100)]);
  const root=n("root",0,0,[],[v,n("X",200,400,[],[a])]);
  const before=JSON.stringify(root);
  const flat=(t)=>Object.fromEntries(collectNodes(t).map(node=>[node.id,node]));
  const old=flat(root);
  for(const direction of ["right","down"]){
    const result=mergeMindMap(root,{destinationId:"V",sourceId:"A",direction});
    const current=flat(result.tree);
    assert(JSON.stringify(root)===before,"input immutable");
    assert(Object.keys(current).length===Object.keys(old).length,"no duplication");
    assert(!childrenOf(current.X).some(node=>node.id==="A"),"old parent detached");
    assert((direction==="right"?current.V.rightChildren:current.V.children).some(node=>node.id==="A"),"correct attachment");
    assert(current.A.side===direction,"direction");
    for(const id of ["root","V","P","X"])assert(current[id].x===old[id].x && current[id].y===old[id].y,"unmoved "+id);
    for(const id of ["i","y"])assert(current[id].x-current.A.x===old[id].x-old.A.x && current[id].y-current.A.y===old[id].y-old.A.y,"relative layout "+id);
    assert(JSON.stringify(current.A.images)===JSON.stringify(old.A.images) && current.A.notes===old.A.notes && JSON.stringify(current.A.drawing)===JSON.stringify(old.A.drawing),"content");
    if(direction==="right")assert(current.A.x>=current.V.x+200,"right placement");
    else assert(current.A.y>=current.V.y+72,"bottom placement");
  }
  for(const [destinationId,sourceId] of [["i","A"],["A","A"],["V","root"],["missing","A"]]){
    let rejected=false;try{mergeMindMap(root,{destinationId,sourceId,direction:"right"});}catch{rejected=true;}
    assert(rejected,"invalid "+sourceId+" -> "+destinationId);
  }
  const options=listMergeSources(root,"i");
  assert(!options.some(x=>["root","X","A","i"].includes(x.id)) && options.some(x=>x.id==="V"),"valid sources only");
  const saved=readSavedMindMap(JSON.stringify({format:"thoughtflow",version:1,type:"mindmap",tree:root}));
  const result=mergeMindMap(root,{destinationId:"V",importedTree:saved,direction:"down"});
  const current=flat(result.tree);
  assert(Object.keys(current).length===Object.keys(old).length*2,"import unique IDs");
  assert(collectNodes(result.tree).length===Object.keys(current).length,"no colliding IDs");
  for(const id of Object.keys(old))assert(current[id].x===old[id].x && current[id].y===old[id].y,"import keeps coords");
  assert(current[result.mergedRootId].notes===root.notes,"import preserves notes");
  const imported=collectNodes(current[result.mergedRootId]);
  assert(imported[1].x-imported[0].x===v.x-root.x && imported[1].y-imported[0].y===v.y-root.y,"import relative positions");
  const second=mergeMindMap(result.tree,{destinationId:"V",importedTree:saved,direction:"right"});
  assert(new Set(collectNodes(second.tree).map(node=>node.id)).size===Object.keys(old).length*3,"repeated import unique IDs");
  for(const invalid of ["{}", '{"id":"bad","children":{}}', '{"id":"bad","notes":7}']){let rejected=false;try{readSavedMindMap(invalid);}catch{rejected=true;}assert(rejected,"malformed rejected");}
  return 6;
}

test("branch move, direction, content, cycles, and repeated import", () => { testCases(); });
