import assert from 'node:assert/strict';
import test from 'node:test';
import { readSiblingNavigation, readNavigationDirection, noteWheelZoomDirection, clampNotesPanelWidth, stepNoteZoom } from '../src/utils/readMode.js';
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
test('Ctrl + wheel changes notes zoom, unmodified scroll is untouched',()=>{
 assert.equal(noteWheelZoomDirection({ctrlKey:true,deltaY:-100}),1);
 assert.equal(noteWheelZoomDirection({ctrlKey:true,deltaY:100}),-1);
 assert.equal(noteWheelZoomDirection({deltaY:-100}),null);
 assert.equal(noteWheelZoomDirection({ctrlKey:true,deltaY:0}),null);
 assert.equal(noteWheelZoomDirection({ctrlKey:true,deltaY:NaN}),null);
 assert.equal(noteWheelZoomDirection({ctrlKey:true,altKey:true,deltaY:100}),null);
 assert.equal(noteWheelZoomDirection({ctrlKey:true,defaultPrevented:true,deltaY:100}),null);
 assert.equal(stepNoteZoom(1,1),1.15);
 assert.equal(stepNoteZoom(2.45,1),2.5);
 assert.equal(stepNoteZoom(.65,-1),.6);
 assert.equal(stepNoteZoom(2,0),1);
});
test('panel expands to 60% but respects preview and small windows',()=>{
 assert.equal(clampNotesPanelWidth(1200,1600),960);
 assert.equal(clampNotesPanelWidth(850,1600),850);
 assert.equal(clampNotesPanelWidth(100,1600),280);
 assert.equal(clampNotesPanelWidth(950,1600,850),750);
 assert.equal(clampNotesPanelWidth(400,400),240);
});
