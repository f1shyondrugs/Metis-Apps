import test from "node:test";
import assert from "node:assert/strict";
import { outputs, localWindow, hyprlandUse } from "../desktop/src/native/hyprland-session.mjs";
import { unixComputerUse } from "../desktop/src/native/computer-use-unix.mjs";
const monitor={id:2,name:"DP-1",x:-1600,y:-60,width:2000,height:1000,scale:1.25,transform:0,dpmsStatus:true,activeWorkspace:{id:5}};
const client={xwayland:false,address:"0x101",pid:42,monitor:2,workspace:{id:5},mapped:true,hidden:false,at:[-1500,20],size:[400,240],title:"Fixture"};
test("fractional scale and negative global origin remain distinct",()=>{
 const m=outputs([monitor]);assert.equal(m[0].width,1600);assert.equal(m[0].height,800);
 const w=localWindow(client,m);assert.equal(w.id,"257");assert.equal(w.x,-1500);assert.equal(w.output,"DP-1");
 for(const changes of [{at:[-20,20]},{hidden:true},{xwayland:true},{workspace:{id:6}},{pid:0}])assert.equal(localWindow({...client,...changes},m),null);
});
test("reject uncertain transforms, overlaps, rounding, mirror and sleeping outputs",()=>{
 for(const patch of [{transform:1},{mirrorOf:"DP-2"},{dpmsStatus:false},{width:2001},{scale:0}])assert.throws(()=>outputs([{...monitor,...patch}]));
 assert.throws(()=>outputs([monitor,{...monitor,id:3,name:"DP-2"}]));
});
function fixture(){
 const env={XDG_SESSION_TYPE:"wayland",XDG_SESSION_ID:"5",XDG_SEAT:"seat0",XDG_RUNTIME_DIR:"/run/user/1000",WAYLAND_DISPLAY:"wayland-1",HYPRLAND_INSTANCE_SIGNATURE:"fixture"};
 const f={env,epoch:"v1",locked:false,actions:[],queries:[],monitor:{...monitor},focus:client};
 const run=async(cmd,args)=>{
   let stdout;
   f.queries.push([cmd,...args]);
   if(cmd==="loginctl" && args[0]==="show-user")stdout="5";
   else if(cmd==="loginctl" && args[0]==="show-seat")stdout=f.activeSeat??"5";
   else if(cmd==="loginctl"){
     assert.equal(args[1],"5","ask logind about only the witnessed session, not self/auto");
     stdout=Object.entries({Id:"5",User:"1000",Seat:"seat0",Active:"yes",State:"active",Type:"wayland",Remote:"no",LockedHint:f.locked?"yes":"no",...f.session}).map(([k,v])=>k+"="+v).join("\n");
   }
   else if(cmd==="busctl")stdout='o "/org/freedesktop/login1/session/_35"';
   else if(cmd==="grim"){stdout=Buffer.alloc(32);Buffer.from("89504e470d0a1a0a","hex").copy(stdout);stdout.writeUInt32BE(400,16);stdout.writeUInt32BE(240,20);f.onCapture?.();}
   else if(cmd==="wlrctl" && args[0]==="-v")stdout="wlrctl 0.2.2";
   else if(cmd==="wayland-info")stdout="interface: 'zwlr_virtual_pointer_manager_v1', version: 2";
   else if(cmd==="wlrctl"){f.actions.push(args);stdout="";}
   else if(args.at(-1)==="layers")stdout=JSON.stringify({"DP-1":{levels:{"2":f.top||[],"3":[]}}});
   else if(args.at(-1)==="devices")stdout=JSON.stringify({keyboards:[{main:true,active_keymap:f.layout||"English (US)"}]});
   else if(args.at(-1)==="cursorpos")stdout=JSON.stringify(f.pos);
   else if(args.includes("dispatch")){f.actions.push(args);if(args.at(-2)==="movecursor"){const [x,y]=args.at(-1).split(" ").map(Number);f.pos={x,y};f.afterMove?.();}stdout="ok";}
   else stdout=JSON.stringify(({locked:f.compositorLock??{locked:false},instances:[{instance:"fixture",wl_socket:"wayland-1",pid:123}],clients:[client],monitors:[f.monitor],activewindow:f.focus})[args.at(-1)]);
   return {stdout};
 };
 f.use=p=>hyprlandUse(p,{env,run,getPeerFacts:f.peerFacts,verifyController:f.controller,signal:new AbortController().signal,authority:async()=>{f.grantCalls=(f.grantCalls||0)+1;return {allowed:!f.denied,epoch:f.epoch}},system:{uid:1000,euid:1000,lstat:async()=>({isSocket:()=>true,uid:1000,ino:10,dev:1})}});
 return f;
}
const desktopFacts = overrides => ({clientSession:null,compositorSession:"5",userManager:true,clientOnDisplay:true,generation:"123:1024",...overrides});
test("app started by the user manager resolves its own connected Hyprland display without session hints or self",async()=>{
 const f=fixture();delete f.env.XDG_SESSION_ID;delete f.env.XDG_SEAT;delete f.env.XDG_SESSION_TYPE;
 f.peerFacts=async options=>{assert.deepEqual(options,{uid:1000,sig:"fixture",display:"wayland-1",pid:123});return desktopFacts();};
 f.controller=()=>assert.fail("direct compositor session needs no secondary lookup");
 const state=await f.use({operation:"inspect"});
 assert.equal(state.identity.session,"5");assert.equal(state.identity.seat,"seat0");assert.equal(state.identity.generation,"123:1024");
 assert.ok(!f.queries.some(q=>q.includes("self") || q.includes("auto") || q.includes("show-user")));
 assert.equal(f.grantCalls,undefined);
 const capture=await f.use({operation:"observe",windowId:"257"});
 f.peerFacts=async()=>desktopFacts({generation:"123:2048"});
 await assert.rejects(f.use({operation:"key",windowId:"257",key:"Tab",expectedGeometry:{hyprlandStamp:capture.hyprlandStamp}}),/stale/);
 assert.equal(f.actions.length,0);
});
test("both outside login scopes need the exact compositor's verified logind controller",async()=>{
 for(const provided of [true,false]){
   const f=fixture();if(!provided)delete f.env.XDG_SESSION_ID;
   f.peerFacts=async()=>desktopFacts({compositorSession:null});
   let verified=0;f.controller=async ({id,uid,pid})=>{assert.deepEqual([id,uid,pid],["5",1000,123]);verified++;return true;};
   assert.equal((await f.use({operation:"status"})).available,true);assert.equal(verified,1);
   assert.equal(f.queries.some(q=>q.includes("show-user")),!provided);
   f.controller=async()=>false;assert.equal((await f.use({operation:"status"})).available,false);
   f.controller=undefined;assert.equal((await f.use({operation:"status"})).available,false);
   assert.equal(f.grantCalls,undefined);
 }
});
test("unassigned is not the same as conflicting, locked, remote, or unverified",async()=>{
 for(const [facts,patch] of [
   [{userManager:false},{}],[{clientOnDisplay:false},{}],[{clientSession:"7"},{}],[{compositorSession:"auto"},{}],
   [{},{Remote:"yes"}],[{},{Type:"x11"}],[{},{User:"1001"}],[{},{Seat:"seat1"}],[{},{LockedHint:"yes"}],[{},{Active:"no"}],
 ]){
   const f=fixture();f.peerFacts=async()=>desktopFacts(facts);f.session=patch;f.controller=()=>assert.fail("no guessing another session");
   assert.equal((await f.use({operation:"status"})).available,false);
   await assert.rejects(f.use({operation:"list_windows"}));assert.equal(f.grantCalls,undefined);
 }
 const f=fixture();f.peerFacts=()=>{throw Error("Session lookup failed");};
 assert.equal((await f.use({operation:"status"})).available,false);assert.ok(!f.queries.some(q=>q.includes("show-user")));
});
test("status and request_permissions discover readiness without touching consent",async()=>{
 const f=fixture();f.denied=true;
 for(const operation of ["status","request_permissions"]){const s=await f.use({operation});assert.equal(s.available,true);assert.equal(s.consentRequired,true);}
 assert.equal(f.grantCalls,undefined);
 f.compositorLock={locked:"false"};assert.equal((await f.use({operation:"status"})).available,false);
});
test("capture and target-address dispatch require same grant and snapshot",async()=>{
 const f=fixture();assert.equal((await f.use({operation:"list_windows"})).windows[0].id,"257");
 const capture=await f.use({operation:"observe",windowId:"257"});
 const action={operation:"key",windowId:"257",key:"Tab",expectedGeometry:{hyprlandStamp:capture.hyprlandStamp}};
 await f.use(action);assert.deepEqual(f.actions[0].slice(-2),["sendshortcut",",Tab,address:0x101"]);
 for(const change of [g=>g.activeSeat="9",g=>g.compositorLock={locked:true},g=>g.compositorLock={locked:0},g=>g.compositorLock={locked:false,other:1},g=>g.denied=true,g=>g.locked=true,g=>g.epoch="v2",g=>g.monitor.scale=1,g=>g.focus={...client,pid:999}]){
   const g=fixture();change(g);await assert.rejects(g.use(action));assert.equal(g.actions.length,0);
 }
 f.onCapture=()=>{f.locked=true;};await assert.rejects(f.use({operation:"observe",windowId:"257"}));
});
test("real backend dispatcher maps negative coordinates and dispatches native pointer and verified keys",async()=>{
 const f=fixture(),{hyprlandStamp}=await f.use({operation:"observe",windowId:"257"});
 const run=patch=>f.use({windowId:"257",expectedGeometry:{hyprlandStamp},x:16,y:20,...patch});
 await run({operation:"click",button:"left",count:1});
 assert.deepEqual(f.actions.map(a=>a.slice(-2)),[["movecursor","-1484 40"],["click","left"]]);
 await run({operation:"scroll",deltaY:-120});assert.deepEqual(f.actions.at(-1),["pointer","scroll","120","0"]);
 await run({operation:"type",text:"a1"});assert.deepEqual(f.actions.at(-1).slice(-2),["sendshortcut",",1,address:0x101"]);
 f.layout="German";await assert.rejects(run({operation:"type",text:"a"}),/keyboard layout/);
 f.top=[{namespace:"panel",x:-1500,y:20,w:400,h:40}];await assert.rejects(run({operation:"click",count:1,button:"left"}),/covers/);
 f.top=[];f.afterMove=()=>{f.pos.x++;};const n=f.actions.length;
 await assert.rejects(run({operation:"click",count:1,button:"left"}),/Cursor moved/);
 assert.equal(f.actions.length,n+1);
});
test("Hyprland hint cannot fall back to X11 or authorize actions",async()=>{
 const options={platform:"linux",env:{HYPRLAND_INSTANCE_SIGNATURE:"fixture",DISPLAY:":99"},run:()=>assert.fail("Unexpected subprocess")};
 assert.equal((await unixComputerUse({operation:"status"},options)).available,false);
 await assert.rejects(unixComputerUse({operation:"key",allowed:true},options));
});