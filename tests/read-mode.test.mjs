import assert from 'node:assert/strict';
import test from 'node:test';
import { readSiblingNavigation, readNavigationDirection, noteZoomDirection, stepNoteZoom } from '../src/utils/readMode.js';
test('navigate siblings only in stored order',()=>{
 const a={id:'a'},b={id:'b'},c={id:'c'},d={id:'d'},p={rightChildren:[a,b,c],children:[d]};
 assert.deepEqual(readSiblingNavigation(p,'b'),{index:1,total:4,previous:a,next:c});
 assert.equal(readSiblingNavigation(p,'a').previous,null);
 assert.equal(readSiblingNavigation(p,'d').next,null);
 assert.equal(readSiblingNavigation(p,'c').next,d);
 assert.equal(readSiblingNavigation(null,'root').next,null);
 assert.equal(readSiblingNavigation({children:[a]},'a').previous,null);
 assert.equal(readSiblingNavigation({rightChildren:[b,a],children:[a,c]},'a').total,3);
});
test('reading arrow shortcuts ignore modified keys',()=>{
 assert.equal(readNavigationDirection({key:'ArrowLeft'}),'previous');
 assert.equal(readNavigationDirection({key:'ArrowRight'}),'next');
 assert.equal(readNavigationDirection({key:'ArrowLeft',shiftKey:true}),null);
 assert.equal(readNavigationDirection({key:'ArrowRight',ctrlKey:true}),null);
 assert.equal(readNavigationDirection({key:'ArrowRight',isComposing:true}),null);
});
test('notes zoom key handling and bounds',()=>{
 assert.equal(noteZoomDirection({key:'+',ctrlKey:true,shiftKey:true}),1);
 assert.equal(noteZoomDirection({key:'=',ctrlKey:true}),1);
 assert.equal(noteZoomDirection({code:'NumpadSubtract',ctrlKey:true}),-1);
 assert.equal(noteZoomDirection({key:'-',ctrlKey:true}),-1);
 assert.equal(noteZoomDirection({key:'+'}),null);
 assert.equal(noteZoomDirection({key:'+',ctrlKey:true,altKey:true}),null);
 assert.equal(stepNoteZoom(1,1),1.15);
 assert.equal(stepNoteZoom(2.45,1),2.5);
 assert.equal(stepNoteZoom(.65,-1),.6);
 assert.equal(stepNoteZoom(2,0),1);
});
