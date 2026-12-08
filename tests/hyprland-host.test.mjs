import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fork} from "node:child_process";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import authorityLib from "../desktop/src/main/hyprland-authority.cjs";
import {createHostOverlay} from "../desktop/src/main/hyprland-host-overlay.mjs";
import runtime from "../desktop/src/device/runtime.cjs";

function fixture(){
 const f={identity:{seat:"seat0"},prompts:[],online:true,arms:0};
 f.broker=authorityLib.createAuthority({inspect:async()=>({identity:f.identity}),
   watch:async(_,signal,lost)=>{f.lock=lost;f.signal=signal;},arm:cb=>{f.arms++;f.cancel=cb;},
   disarm:()=>{},confirm:async(_,right)=>{f.prompts.push(right);return f.answer?f.answer():true;}});
 f.owner={};f.use=(right,fn,owner=f.owner)=>f.broker.use(owner,()=>f.online,right,fn??(async ({authority})=>authority(right,f.identity)));
 return f;
}
test("grants are separated by right, cannot cross pairings, and are lost on cancellation or lock",async()=>{
 const f=fixture();try{
   const first=await f.use("capture");await f.use("capture");
   await assert.rejects(f.use("capture",undefined,{}));
   const second=await f.use("input");assert.equal(first.epoch,second.epoch);
   assert.deepEqual(f.prompts,["capture","input"]);assert.equal(f.arms,1);
   f.lock();assert.equal(f.signal.aborted,true);assert.equal(f.broker.owner(),undefined);
   const other=await f.use("overlay");assert.notEqual(first.epoch,other.epoch);
   f.cancel();assert.equal(f.signal.aborted,true);
 }finally{f.broker.revoke();}
});
test("disconnect or lock while trusted native dialog is open cannot grant later",async()=>{
 for(const why of ["offline","lock","changed"]){
   const f=fixture();f.answer=async()=>{if(why==="offline")f.online=false;else if(why==="lock")f.lock();else f.identity={seat:"seat1"};return true;};
   let ran=false;await assert.rejects(f.use("input",async()=>{ran=true}));assert.equal(ran,false);assert.equal(f.broker.owner(),undefined);
 }
});
test("native adapter only acknowledges finite passive marks, closes before capture",async()=>{
 const marks=[];const a=createHostOverlay(async(p)=>{let finish;const closed=new Promise(r=>finish=r);marks.push(p);return {closed,stop:finish};});
 const ctx={snapshot:async()=>({monitors:[{name:"DP-1",width:800,height:600}]}),signal:new AbortController().signal};
 const base={operation:"add",display_id:"DP-1",items:[{id:"b",type:"rect",x:2,y:4,width:30,height:40,ttlMs:3000}]};
 await a.execute(base,ctx);assert.equal(marks[0].kind,"rect");await a.suspendCapture();assert.equal(a.status().displays.length,0);
 await assert.rejects(a.execute(base,ctx));a.resumeCapture();await assert.rejects(a.execute({...base,operation:"interact"},ctx));
});
test("authenticated socket → utility host → pairing-bound request and reply; reconnect rotates binding",{skip:process.platform!=="linux",timeout:10000},async t=>{
 const req=createRequire(import.meta.url), wsFile=req.resolve("ws",{paths:[fileURLToPath(new URL("../desktop/",import.meta.url)),...(process.env.METIS_TEST_WS_ROOT?[process.env.METIS_TEST_WS_ROOT]:[])]});
 const {WebSocketServer}=req(wsFile), server=new WebSocketServer({host:"127.0.0.1",port:0});await once(server,"listening");
 const ids=[],calls=[],scope={status:{}};
 const hostAdapter={execute(owner,live){assert.equal(owner,scope);assert.equal(live(),true);return {bound:true};}};let child;
 const ready=once(server,"connection");
 const host=runtime.startDeviceHost({config:{server:"http://127.0.0.1:"+server.address().port,clientId:"fixture",credential:"fixture",permissionMode:"user"},
   configPath:"/nonexistent/metis-test/config",capabilities:{hyprlandHost:true,desktopAvailable:true,overlayAnnotations:true,hyprlandCapabilities:{input:true,capture:true,overlay:true}},
   utilityProcess:{fork(){
     child=fork(fileURLToPath(new URL("./fixtures/hyprland-utility.cjs",import.meta.url)),[wsFile],{stdio:["ignore","ignore","inherit","ipc"]});
     child.postMessage=m=>child.send(m);return child;
   }},onEvent(e){if(e.type==="connection"){scope.status.connection=e.status;scope.hyprTransport=e.transportId;if(e.status==="online")ids.push(e.transportId);}
     if(e.type==="hyprland_request"){calls.push(e);return authorityLib.routeRequest(hostAdapter,scope,()=>true,e);}}});
 t.after(()=>{host.stop();for(const sock of server.clients)sock.terminate();server.close();});
 async function authenticate(conn){
   const [s]=await conn;assert.equal(JSON.parse((await once(s,"message"))[0]).type,"auth");
   s.send(JSON.stringify({type:"authenticated",clientId:"fixture"}));
   const h=JSON.parse((await once(s,"message"))[0]);assert.equal(h.hyprlandCapabilities.capture,true);return s;
 }
 const s=await authenticate(ready);
 for(const action of ["computer_use","desktop_overlay"]){
   s.send(JSON.stringify({type:"request",action,requestId:"q",params:{operation:"status",transportId:"forged"}}));
   const result=JSON.parse((await once(s,"message"))[0]);assert.deepEqual(result.result,{bound:true});
   assert.notEqual(calls.at(-1).transportId,"forged");
 }
 const next=once(server,"connection");s.close();await authenticate(next);assert.equal(ids.length,2);assert.notEqual(ids[0],ids[1]);
 assert.throws(()=>authorityLib.routeRequest(hostAdapter,scope,()=>true,calls[0]),/pairing unavailable/);
});
