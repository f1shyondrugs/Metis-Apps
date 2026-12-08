import test from "node:test";
import assert from "node:assert/strict";
import {runHyprlandInput,portalInputOperations,typeHyprlandKeys} from "../desktop/src/native/hyprland-input.mjs";
import {validateHyprlandMark} from "../desktop/src/main/hyprland-point.mjs";
function fixture(op,params={}) {
  const calls=[], ac=new AbortController(), stamp="a".repeat(64), target={id:"42",width:100,height:75};
  const remote={};
  for(const name of ["NotifyPointerMotionAbsolute","NotifyPointerButton","NotifyPointerAxisDiscrete","NotifyKeyboardKeysym"])
    remote[name]=async(_h,_o,...args)=>calls.push([name,...args]);
  const lease={handle:"/org/freedesktop/portal/desktop/session/a/b",devices:3,stream:19,targetConfined:true,lockExcluded:true,
    width:100,height:75,windowId:"42",stamp,remote,close:async()=>calls.push(["close"])};
  return {calls,ac,p:{operation:op,windowId:"42",expectedGeometry:{hyprlandStamp:stamp},x:9,y:11,...params},
    options:{target,stamp,signal:ac.signal,verify:async()=>{},lease}};
}
for(const [op,params,count] of [["move",{},1],["click",{button:"right",count:2},5],
 ["scroll",{deltaY:240},2],["drag",{toX:99,toY:74},11],["type",{text:"Az!"},6]])test("portal "+op,async()=>{
  const {p,options,calls}=fixture(op,params);
  await runHyprlandInput(p,options);
  assert.equal(calls.length,count+1);assert.deepEqual(calls.at(-1),["close"]);
  if(op==="scroll")assert.deepEqual(calls.at(-2),["NotifyPointerAxisDiscrete",0,-2]);
  if(op==="drag")assert.deepEqual(calls.slice(-3,-1),[["NotifyPointerMotionAbsolute",19,99,74],["NotifyPointerButton",272,0]]);
  if(op==="type")assert.deepEqual(calls.slice(0,2),[["NotifyKeyboardKeysym",65,1],["NotifyKeyboardKeysym",65,0]]);
});
test("reject invalid drag endpoint before movement",async()=>{
 const {p,options,calls}=fixture("drag",{toX:100,toY:0});
 await assert.rejects(runHyprlandInput(p,options),/Outside/);assert.deepEqual(calls,[["close"]]);
});
test("request cannot supply lease, and unverifiable confinement cannot advertise input",async()=>{
 const {p,options}=fixture("move");p.lease=options.lease;
 assert.deepEqual(portalInputOperations({...p.lease,lockExcluded:false}),[]);
 assert.deepEqual(portalInputOperations({...p.lease,targetConfined:false}),[]);
 await assert.rejects(runHyprlandInput(p,{...options,lease:null}),/unavailable/);
});
test("stale observation denied",async()=>{
 const {p,options,calls}=fixture("move");p.expectedGeometry.hyprlandStamp="stale";
 await assert.rejects(runHyprlandInput(p,options),/mismatch/);assert.deepEqual(calls,[["close"]]);
});
test("abort during drag press closes virtual device without a later motion",async()=>{
 const {p,options,calls,ac}=fixture("drag",{toX:50,toY:60});
 options.lease.remote.NotifyPointerButton=async()=>{calls.push(["press"]);ac.abort();};
 await assert.rejects(runHyprlandInput(p,options));assert.deepEqual(calls,[["NotifyPointerMotionAbsolute",19,9,11],["press"],["close"]]);
});
test("failed per-event check stops typing without replay",async()=>{
 const {p,options,calls}=fixture("type",{text:"xy"});let n=0; options.verify=async()=>++n<3;
 await assert.rejects(runHyprlandInput(p,options),/verification/);assert.equal(calls.length,3);
});
test("addressed typing uses fixed target and validates complete string first",async()=>{
 const {p,options,calls}=fixture("type",{text:"a 1"});
 options.dispatchKey=async(d,arg)=>{calls.push([d,arg]);return "ok";};
 await typeHyprlandKeys(p,options);
 assert.deepEqual(calls.map(x=>x[1]),[",a,address:0x2a",",space,address:0x2a",",1,address:0x2a"]);
 await assert.rejects(typeHyprlandKeys({...p,text:"a\n"},options),/ASCII/);assert.equal(calls.length,3);
});
test("activity text is fixed; rect must fit; arbitrary scene unsupported",()=>{
 const out={width:100,height:75};
 assert.deepEqual(validateHyprlandMark({kind:"activity",text:"fake"},out),{kind:"activity"});
 assert.throws(()=>validateHyprlandMark({kind:"rect",x:2,y:3,width:99,height:5},out));
 assert.throws(()=>validateHyprlandMark({kind:"card"},out));
});