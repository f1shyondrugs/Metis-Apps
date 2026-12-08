import test from "node:test";
import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {startDeviceHost} from "../desktop/src/device/runtime.cjs";
import {createMacSession} from "../desktop/src/main/mac-computer-session.cjs";

function setup(ttl){
  const marker={flag:false,read(){return this.flag},write(v){this.flag=v}};
  const calls=[];
  const opts={marker,ttl,loadController:async()=>({chooseLocally:async()=>({grantId:"local-secret"}),revoke(){},
    async run(q){calls.push(q);return q.operation==="observe"?{grantId:q.grantId,observationId:"obs",width:9,height:8,png:"png",elements:[{elementId:"field",actions:["set_value"]}]}:{ok:true}}}),
    runDesktop:async p=>{calls.push("legacy");return {available:true,observationId:"old"}}};
  return {broker:createMacSession(opts),opts,calls};
}
test("real utility host and device request/reply route exercise main controller", {timeout:8000},async t=>{
  const {broker,calls}=setup();const scope={status:{}};
  let child, online;
  const ready=new Promise(r=>online=r);
  const responses=new Map();
  const host=startDeviceHost({config:{server:"http://localhost",clientId:"test",credential:"fixture",permissionMode:"user"},
    configPath:"/nonexistent/metis-test/config",capabilities:{desktopAvailable:true},
    utilityProcess:{fork(){
      child=fork(fileURLToPath(new URL("./fixtures/mac-utility.cjs",import.meta.url)),[],{stdio:["ignore","ignore","inherit","ipc"]});
      child.postMessage=m=>child.send(m);
      child.on("message",m=>{if(m.type==="test-response")responses.get(m.value.requestId)(m.value)});
      return child;
    }},onEvent(e){
      if(e.type==="connection"){broker.event(scope,e);scope.status.connection=e.status;if(e.status==="online")online()}
      if(e.type==="mac_computer_use" || e.type==="mac_computer_cancel")return broker.event(scope,e,()=>{});
    }});
  t.after(()=>{host.stop();broker.invalidate()});
  await ready;
  let seq=0;
  const send=params=>new Promise(resolve=>{const requestId=String(++seq);responses.set(requestId,resolve);child.send({testWire:{type:"request",action:"computer_use",requestId,params}})});
  assert.equal((await send({operation:"status"})).result.available,true);
  await broker.choose(scope);
  const list=(await send({operation:"list_windows"})).result.windows;
  const windowId=list[0].id;
  const obs=(await send({operation:"observe",windowId})).result;
  assert.equal(obs.png,"png");assert.ok(!JSON.stringify(obs).includes("local-secret"));
  const value=await send({operation:"set_value",windowId,observationId:obs.observationId,elementId:"field",text:"hello"});
  assert.equal(value.ok,true);assert.equal(calls.at(-1).operation,"set_value");
  for(const payload of [{operation:"select"},{operation:"observe",mode:"desktop"},{operation:"click"},{operation:"observe",grantId:"local-secret"}])
    assert.equal((await send({...payload,windowId})).ok,false);
  const reconnected=new Promise(r=>online=r); child.send({testDisconnect:true}); await reconnected;
  assert.deepEqual((await send({operation:"list_windows"})).result.windows,[]);
  assert.equal((await send({operation:"observe",windowId})).ok,false);
  await broker.choose(scope);const listed=(await send({operation:"list_windows"})).result.windows;
  assert.notEqual(listed[0].id,windowId);
  host.cancelComputerUse();
  assert.deepEqual((await send({operation:"list_windows"})).result.windows,[]);
  assert.equal(calls.filter(v=>v==="legacy").length,1);
});
test("a native window-state failure ends sharing rather than routing input to the desktop",async()=>{
 const {opts,calls}=setup();
 opts.loadController=async()=>({chooseLocally:async()=>({grantId:"local"}),revoke(){},
  async run(){throw Error("Shared window is minimized or its state cannot be verified");}});
 const broker=createMacSession(opts),scope={};await broker.choose(scope);
 const result=await broker.route(scope,{operation:"status"});
 assert.equal(result.available,false);assert.equal(result.mode,"window");
 assert.equal(broker.state(scope),"stopped");
 assert.deepEqual((await broker.route(scope,{operation:"list_windows"})).windows,[]);
 assert.deepEqual(calls,[]);
});
test("renderer-loss revocation suppresses in-flight results and queued input",async()=>{
  const {opts}=setup(); let entered, finish;
  const started=new Promise(resolve=>entered=resolve);
  opts.loadController=async()=>({chooseLocally:async()=>({grantId:"local"}),revoke(){},
    async run(q){if(q.operation==="probe")return {ok:true};entered();return await new Promise(resolve=>finish=resolve)}});
  const broker=createMacSession(opts),scope={status:{connection:"online"}};
  broker.event(scope,{type:"connection",status:"online",transportId:"socket-a"});
  await broker.choose(scope);
  const windowId=(await broker.route(scope,{operation:"list_windows"})).windows[0].id;
  const event=params=>broker.event(scope,{type:"mac_computer_use",transportId:"socket-a",params});
  const ongoing=event({operation:"observe",windowId});
  await started;
  const queued=event({operation:"press_element",windowId,observationId:"old",elementId:"old"});
  broker.invalidate();finish({png:"must not escape"});
  await assert.rejects(ongoing,/changed/);await assert.rejects(queued,/expired/);
  assert.equal(broker.state(scope),"stopped");
  broker.event(scope,{type:"connection",status:"online",transportId:"socket-b"});
  assert.throws(()=>event({operation:"status"}),/connection changed/);
});
test("expiry, restart, pairing changes and explicit reset invalidate old authorization",async()=>{
  const {broker,opts}=setup(25), a={},b={}, phase=()=>{};
  await broker.route(a,{operation:"observe",windowId:"1"},phase);
  await broker.choose(a);
  const id=(await broker.route(a,{operation:"list_windows"})).windows[0].id;
  assert.deepEqual((await broker.route(b,{operation:"list_windows"})).windows,[]);
  await broker.choose(b);
  await assert.rejects(broker.route(b,{operation:"observe",windowId:id}));
  await delay(50);assert.equal(broker.state(b),"stopped");
  const afterRestart=createMacSession(opts);assert.equal(afterRestart.state(a),"stopped");
  broker.reset();assert.equal(broker.state(a),"desktop");
  await assert.rejects(broker.route(a,{operation:"click",observationId:"old"},phase),/Observe again/);
});
