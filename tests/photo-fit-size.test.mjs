import test from "node:test";
import assert from "node:assert/strict";
import { photoFitSize } from "../src/utils/photoFitSize.js";
test("fit enlarges small images and preserves aspect ratio",()=>{assert.deepEqual(photoFitSize(170,140,780,740),{width:780,height:642});assert.deepEqual(photoFitSize(1600,900,780,740,2),{width:1560,height:878});assert.deepEqual(photoFitSize(100,200,780,740),{width:370,height:740});assert.equal(photoFitSize(100,0,780,740),null);});
