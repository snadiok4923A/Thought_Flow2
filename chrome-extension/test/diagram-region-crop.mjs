import fs from "node:fs";
import assert from "node:assert/strict";
const source=fs.readFileSync(new URL("../background.js",import.meta.url),"utf8");
const fn=new Function(source.slice(source.indexOf("function diagramCropPixels("),source.indexOf("const diagramGrants="))+"\nreturn {diagramCropPixels,diagramHost}")();
assert.deepEqual(fn.diagramCropPixels({x:100,y:50,width:600,height:400},{width:1200,height:800},2400,1600),{x:200,y:100,width:1200,height:800});
assert.equal(fn.diagramCropPixels({x:-1,y:0,width:600,height:400},{width:1200,height:800},2400,1600),null);
assert.equal(fn.diagramCropPixels({x:0,y:0,width:600,height:400},{width:1200,height:800},2400,800),null);
assert.ok(fn.diagramHost("https://chatgpt.com/c/test"));assert.ok(!fn.diagramHost("https://chatgpt.com.evil.test"));
console.log("crop checks passed");
