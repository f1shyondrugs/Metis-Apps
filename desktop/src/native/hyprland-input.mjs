// Scope and session objects are local capabilities, never request fields.
// Native portal D-Bus proxy calls must use the SAME connection that owns the session.
const need=(ok,msg)=>{if(!ok)throw Error(msg)};
// Hyprland's targeted sendshortcut sends key events, not pasted text.
// Only use on a verified layout and compositor whose dispatcher excludes locked input.
export async function typeHyprlandKeys(p,{target,stamp,verify,signal,dispatchKey}){
  need(signal instanceof AbortSignal && typeof verify==="function" && typeof dispatchKey==="function","Missing local input authority");
  need(p.operation==="type" && /^[1-9][0-9]{0,19}$/.test(target?.id) && p.windowId===target.id &&
    typeof stamp==="string" && /^[a-f0-9]{64}$/.test(stamp) && p.expectedGeometry?.hyprlandStamp===stamp,"Observation mismatch");
  need(typeof p.text==="string" && p.text.length>0 && p.text.length<=128 && !/[^a-z0-9 ]/.test(p.text),"Only lowercase ASCII, digits and spaces supported");
  const check=async()=>{signal.throwIfAborted();need(await verify()!==false,"Target verification failed");signal.throwIfAborted();};
  const address="address:0x"+BigInt(target.id).toString(16);
  for(const c of p.text){await check();const reply=await dispatchKey("sendshortcut",","+(c===" "?"space":c)+","+address,signal);
    need(typeof reply==="string" && reply.trim()==="ok","Compositor rejected targeted keysym");}
  await check();
  return {ok:true,windowId:target.id};
}
// Normal desktop mode, not macOS's background-window mode. Scripts receive only
// validated numeric coordinates and fixed operations. No clipboard or /dev/uinput.
export const inputOperations=Object.freeze(["move","click","scroll","type"]);
export async function desktopPointerAvailable(call){
 try{
   await call("wlrctl",["-v"]);
   return /interface:\s*'zwlr_virtual_pointer_manager_v1'/.test(await call("wayland-info",["-i","zwlr_virtual_pointer_manager_v1"]));
 }catch{return false;}
}
export async function performHyprlandInput(p,{target,state,verify,call,signal,stamp,namespace}){
 const sig=state.identity.sig;
 const query=async name=>JSON.parse(await call("hyprctl",["-i",sig,"-j",name]));
 const dispatch=(name,arg)=>call("hyprctl",["-i",sig,"dispatch",name,arg]);
 const check=async()=>{signal.throwIfAborted();await verify();signal.throwIfAborted();};
 if(p.operation==="type"){
   const checkLayout=async()=>{
    await check();const main=(await query("devices")).keyboards?.filter(k=>k.main===true);
    need(main?.length===1 && main[0].active_keymap==="English (US)","Use targeted key operations on this keyboard layout");
   };
   return typeHyprlandKeys(p,{target,stamp,verify:checkLayout,signal,dispatchKey:dispatch});
 }
 need(["move","click","scroll"].includes(p.operation),"Unsupported pointer action");
 need([p.x,p.y].every(Number.isSafeInteger) && p.x>=0 && p.y>=0 && p.x<target.width && p.y<target.height,"Outside observed window");
 const x=target.x+p.x,y=target.y+p.y;
 if(p.operation==="click")need(["left","right","middle"].includes(p.button) && [1,2].includes(p.count),"Invalid button or click count");
 if(p.operation==="scroll")need(Number.isSafeInteger(p.deltaY) && p.deltaY!==0 && Math.abs(p.deltaY)<=1200,"Unsupported scroll amount");
 if(p.operation!=="move")need(await desktopPointerAvailable(call),"Wayland virtual pointer unavailable");
 const hit=(a,b,w,h)=>[a,b,w,h].every(Number.isFinite) && x>=a && y>=b && x<a+w && y<b+h;
 const clear=async()=>{
   const mon=state.monitors.find(m=>m.name===target.output);
   const clients=await query("clients"), layers=(await query("layers"))[target.output]?.levels;
   need(mon && Array.isArray(clients) && layers && typeof layers==="object","Cannot verify pointer target");
   for(const c of clients){
     if(c.address==="0x"+BigInt(target.id).toString(16) || c.hidden===true || c.mapped===false || c.monitor!==mon.id ||
        (c.workspace?.id!==mon.workspace && c.pinned===false))continue;
     need(Array.isArray(c.at)&&Array.isArray(c.size)&&!hit(...c.at,...c.size),"Another window covers the pointer target");
   }
   for(const level of ["2","3"])for(const l of (layers[level]||[])){
     if((namespace && l.namespace===namespace) || l.hidden===true || l.mapped===false)continue;
     need([l.x,l.y,l.w,l.h].every(Number.isFinite) && !hit(l.x,l.y,l.w,l.h),"A desktop layer covers the pointer target");
   }
   await check();
 };
 await clear();need((await dispatch("movecursor",x+" "+y)).trim()==="ok","Compositor rejected pointer move");
 const positioned=async()=>{await clear();const c=await query("cursorpos");need(c.x===x && c.y===y,"Cursor moved or compositor mapping changed");signal.throwIfAborted();};
 await positioned();
 if(p.operation==="click")for(let i=0;i<p.count;i++){
   if(i)await positioned();await call("wlrctl",["pointer","click",p.button]);
 }
 if(p.operation==="scroll")await call("wlrctl",["pointer","scroll",String(-p.deltaY),"0"]);
 return {ok:true,windowId:target.id};
}
const pointer=["move","click","scroll","drag"];
const methods={move:["NotifyPointerMotionAbsolute"],click:["NotifyPointerMotionAbsolute","NotifyPointerButton"],
  scroll:["NotifyPointerMotionAbsolute","NotifyPointerAxisDiscrete"],drag:["NotifyPointerMotionAbsolute","NotifyPointerButton"],
  type:["NotifyKeyboardKeysym"]};
export function portalInputOperations(lease) {
  if(!lease || lease.lockExcluded!==true || lease.targetConfined!==true || typeof lease.close!=="function" ||
     !/^\/org\/freedesktop\/portal\/desktop\/session\/[A-Za-z0-9_]+\/[A-Za-z0-9_]+$/.test(lease.handle))return [];
  return [...pointer,"type"].filter(op=>methods[op].every(m=>typeof lease.remote?.[m]==="function") &&
    (op==="type"? (lease.devices&1)!==0 : (lease.devices&2)!==0 && Number.isInteger(lease.stream) && lease.stream>0 && lease.stream<=0xffffffff));
}
export async function runHyprlandInput(p,{target,stamp,verify,signal,lease}) {
  // A fresh lease is exclusively owned by this invocation, even on validation failure.
  let closing;
  const close=()=>closing??=Promise.resolve().then(()=>lease?.close?.());
  const abort=()=>{void close().catch(()=>{});};
  try {
    need(signal instanceof AbortSignal && typeof verify==="function","Missing revocation channel");
    signal.addEventListener("abort",abort,{once:true}); signal.throwIfAborted();
    const op=p.operation;
    need(portalInputOperations(lease).includes(op),"Target-confined portal operation unavailable");
    need(typeof stamp==="string" && /^[a-f0-9]{64}$/.test(stamp) && stamp===lease.stamp && stamp===p.expectedGeometry?.hyprlandStamp &&
      typeof target?.id==="string" && target.id===lease.windowId && target.id===p.windowId,"Observation or lease mismatch");
    const {width,height}=target;
    need([width,height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8000) &&
      lease.width===width && lease.height===height,"Stream mapping mismatch");
    const check=async()=>{signal.throwIfAborted(); need(await verify()!==false,"Target verification failed"); signal.throwIfAborted();};
    const emit=async(m,...args)=>{await check(); await lease.remote[m](lease.handle,{},...args);};
    const pos=(x,y)=>need(Number.isSafeInteger(x)&&Number.isSafeInteger(y)&&x>=0&&y>=0&&x<width&&y<height,"Outside observed window");
    const motion=(x,y)=>emit("NotifyPointerMotionAbsolute",lease.stream,x,y);
    const button=(code,down)=>emit("NotifyPointerButton",code,down);
    if(op==="type"){
      need(typeof p.text==="string" && p.text.length>0 && p.text.length<=256 && /^[\x20-\x7e]+$/.test(p.text) && !/[\r\n]/.test(p.text),"Only printable ASCII keysyms supported");
      for(const ch of p.text){const k=ch.charCodeAt(0); await emit("NotifyKeyboardKeysym",k,1); await emit("NotifyKeyboardKeysym",k,0);}
    } else {
      pos(p.x,p.y);
      if(op==="drag")pos(p.toX,p.toY);
      const codes=new Map([["left",272],["right",273],["middle",274]]);
      if(op==="click")need(codes.has(p.button)&&[1,2].includes(p.count),"Invalid button/count");
      if(op==="scroll")need(Number.isSafeInteger(p.deltaY)&&p.deltaY!==0&&Math.abs(p.deltaY)<=1200&&!(p.deltaX??0),"Only bounded vertical scroll supported");
      await motion(p.x,p.y);
      if(op==="click")for(let i=0;i<p.count;i++){await button(codes.get(p.button),1);await button(codes.get(p.button),0);}
      if(op==="scroll")await emit("NotifyPointerAxisDiscrete",0,-Math.sign(p.deltaY)*Math.ceil(Math.abs(p.deltaY)/120));
      if(op==="drag"){await button(272,1); for(let i=1;i<=8;i++)await motion(p.x+(p.toX-p.x)*i/8,p.y+(p.toY-p.y)*i/8); await button(272,0);}
    }
    await check();
    return {ok:true,windowId:target.id};
  } finally {signal?.removeEventListener?.("abort",abort); await close();}
}
