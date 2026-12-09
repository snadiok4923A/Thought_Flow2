import test from "node:test";
import assert from "node:assert/strict";
import {diagramPresets,parseDiagram,renderDiagram} from "../src/utils/diagramRebuild.js";
test("valid presets and invalid graph rejection",()=>{for(const pre of Object.values(diagramPresets()))assert.ok(parseDiagram(pre.nodes,pre.edges).nodes.length);assert.throws(()=>parseDiagram("a | 1 | A","a > b"));assert.throws(()=>parseDiagram("a | 1 | A\na | 2 | B",""));assert.throws(()=>parseDiagram("a | 9 | A",""));});
test("rebuild renders a new 1800px diagram including labels and blocked edge",()=>{const calls=[];const ctx=new Proxy({measureText(s){return {width:s.length*17};}},{get(t,k){return k in t?t[k]:(...args)=>calls.push([k,...args]);}});const canvas={getContext:()=>ctx};const p=diagramPresets().firewall;assert.equal(renderDiagram(canvas,parseDiagram(p.nodes,p.edges)).width,1800);assert.ok(calls.some(x=>x[0]==="fillText"&&String(x[1]).trim()==="Firewall"));assert.ok(calls.some(x=>x[0]==="arc"));});
