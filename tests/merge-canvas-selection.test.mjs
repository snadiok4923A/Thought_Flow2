import test from "node:test";
import assertNode from "node:assert/strict";
import { canvasNodeId, chooseCanvasSource, topPanelPosition } from "../src/utils/mergeCanvasSelection.js";
const assert = (cond, msg) => assertNode.ok(cond, msg);
function runChecks(){
  const makeTarget=(id,control=false)=>({closest(selector){if(selector.startsWith("button"))return control?{}:null;return id===null?null:{getAttribute(){return id;}}}});
  assert(canvasNodeId(makeTarget("A"))==="A","canvas card accepted");
  assert(canvasNodeId(makeTarget("A",true))===null,"plus or collapse control ignored");
  assert(canvasNodeId(makeTarget(null))===null,"background ignored");
  const choices=[{id:"A",label:"Untitled"},{id:"B",label:"Untitled"},{id:12,label:"numeric"}];
  assert(chooseCanvasSource("B",choices).selected.id==="B","same name selects correct ID");
  assert(chooseCanvasSource("12",choices).selected.id===12,"numeric ID retained");
  assert(!chooseCanvasSource("V",choices).selected && !!chooseCanvasSource("V",choices).error,"ineligible source rejected");
  assert(chooseCanvasSource(null,choices).error==="","outside click ignored");
  assert(!chooseCanvasSource("12",[...choices,{id:"12"}]).selected,"ambiguous IDs rejected");
  const p=topPanelPosition({left:510,bottom:50},1000);assert(p.top===60 && p.left===510 && p.width===340,"anchor below toolbar");
  const q=topPanelPosition({left:900,bottom:50},1000);assert(q.left+q.width===988,"right edge clamped");
  const z=topPanelPosition({left:100,bottom:40},300);assert(z.width===276 && z.left===12,"small viewport clamped");
}
test("canvas selection uses node IDs, excludes controls, validates source and anchors panel", runChecks);
