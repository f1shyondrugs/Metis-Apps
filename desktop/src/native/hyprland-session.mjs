import * as input from "./hyprland-input.mjs";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";

function need(ok, message) { if (!ok) throw Error(message); }
const safe = s => typeof s === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(s);
const int = Number.isSafeInteger;
export function outputs(rows) {
  need(Array.isArray(rows) && rows.length, "No active outputs");
  const result = rows.map(m => {
    const {id,name,x,y,width,height,scale,transform} = m;
    need(int(id) && safe(name) && [x,y,width,height].every(int) && width>0 && height>0 &&
      Number.isFinite(scale) && scale>0 && transform===0 && m.dpmsStatus===true &&
      !m.disabled && (!m.mirrorOf || m.mirrorOf==="none") && !m.specialWorkspace?.id &&
      int(m.activeWorkspace?.id) && int(width/scale) && int(height/scale), "Unsupported output mapping");
    return {id,name,x,y,width:width/scale,height:height/scale,scale,transform,workspace:m.activeWorkspace.id};
  }).sort((a,b)=>a.id-b.id);
  for (const [i,a] of result.entries()) for (const b of result.slice(i+1))
    need(a.id!==b.id && a.name!==b.name && (a.x+a.width<=b.x || b.x+b.width<=a.x ||
      a.y+a.height<=b.y || b.y+b.height<=a.y), "Ambiguous outputs");
  return result;
}
export function localWindow(c, monitors) {
  const m=monitors.find(m=>m.id===c.monitor);
  if (!m || c.xwayland!==false || c.pid===process.pid || c.mapped!==true || c.hidden!==false || c.workspace?.id!==m.workspace ||
    !/^0x[0-9a-f]{1,16}$/i.test(c.address) || !int(c.pid) || c.pid<=0) return null;
  const [x,y]=c.at||[], [width,height]=c.size||[];
  if (![x,y,width,height].every(int) || width<1 || height<1 || width>8000 || height>8000 ||
    x<m.x || y<m.y || x+width>m.x+m.width || y+height>m.y+m.height) return null;
  return {id:BigInt(c.address).toString(),title:c.title,x,y,width,height,pid:c.pid,output:m.name};
}
export function hyprlandEnv(env=process.env) {
  return {...Object.fromEntries(["XDG_RUNTIME_DIR","WAYLAND_DISPLAY","XDG_SESSION_TYPE","XDG_SESSION_ID","XDG_SEAT","HYPRLAND_INSTANCE_SIGNATURE"].filter(k=>env[k]).map(k=>[k,env[k]])),
    PATH:"/usr/bin:/bin",LC_ALL:"C",DBUS_SYSTEM_BUS_ADDRESS:"unix:path=/run/dbus/system_bus_socket"};
}
// An explicit, verified session ID is required; never resolve loginctl's special aliases.
const sessionId = value => safe(value) && value !== "self" && value !== "auto";

async function verifiedLogin(call, peer, env, uid, pid, verifyController) {
  need(peer && (peer.clientSession === null || sessionId(peer.clientSession)) &&
    (peer.compositorSession === null || sessionId(peer.compositorSession)), "Invalid logind session identity");
  if (peer.clientSession === null) {
    need(peer.userManager === true, "Metis is not running in a local login or its user manager");
    need(peer.clientOnDisplay === true, "Metis is not connected to this Hyprland display. Start the AppImage with --ozone-platform=wayland.");
  }
  if (peer.clientSession && peer.compositorSession)
    need(peer.clientSession === peer.compositorSession, "Metis and Hyprland belong to different logins");
  let id = peer.compositorSession || peer.clientSession;
  if (!peer.compositorSession) {
    // A user-managed compositor may not be a member of a login scope either.
    // The hint only locates a candidate, never authorizes selecting it.
    id ||= env.XDG_SESSION_ID || (await call("loginctl",["show-user",String(uid),"-p","Display","--value"])).trim();
    need(sessionId(id) && typeof verifyController === "function" &&
      await verifyController({id,uid,pid,call}) === true, "Hyprland could not be tied to the active local login's device controller");
  }
  need(sessionId(id) && (!env.XDG_SESSION_ID || env.XDG_SESSION_ID === id), "Desktop login ID changed");
  const props = ["Id","User","Seat","Active","State","Type","Remote","LockedHint"];
  const output = await call("loginctl",["show-session",id,...props.flatMap(k=>["-p",k])]);
  const rows = output.trim().split("\n").map(line=>line.split("="));
  need(rows.length===props.length && rows.every(([k,v,...extra])=>props.includes(k) && v && !extra.length) &&
    new Set(rows.map(([k])=>k)).size===props.length, "Incomplete logind desktop state");
  const s = Object.fromEntries(rows);
  need(s.Id===id && s.User===String(uid) && safe(s.Seat) && (!env.XDG_SEAT || env.XDG_SEAT===s.Seat) &&
    s.Active==="yes" && s.State==="active" && s.Type==="wayland" && s.Remote==="no" && s.LockedHint==="no",
    "Session inactive, changed, or locked");
  need((await call("loginctl",["show-seat",s.Seat,"-p","ActiveSession","--value"])).trim()===id,
    "Seat active session changed");
  return s;
}

// A standalone probe outside Electron has no GUI peer witness. It retains
// direct PID-to-login binding and may never use the user-manager fallback.
async function directPeer(call, pid, hint) {
  need(sessionId(hint), "No directly bound Hyprland login; use the Metis desktop client");
  const manager = ["--system","call","org.freedesktop.login1","/org/freedesktop/login1","org.freedesktop.login1.Manager"];
  const byPid = p => call("busctl",[...manager,"GetSessionByPID","u",String(p)]);
  const [ours, theirs, named] = await Promise.all([byPid(process.pid),byPid(pid),call("busctl",[...manager,"GetSession","s",hint])]);
  need(/^o "\/org\/freedesktop\/login1\/session\/[A-Za-z0-9_]+"$/.test(ours.trim()) &&
    ours.trim()===theirs.trim() && ours.trim()===named.trim(), "Cannot establish direct membership in the Hyprland login");
  return {clientSession:hint,compositorSession:hint};
}

export async function hyprlandUse(p,{env,signal,run,authority,onInput,getPeerFacts,verifyController,system={uid:process.getuid?.(),euid:process.geteuid?.(),lstat}}) {
  const {operation:op}=p;
  // Do not let DBUS_SYSTEM_BUS_ADDRESS, LD_PRELOAD, PATH or an inherited Wayland fd
  // substitute a different authority. Only the identity hints survive; each is verified.
  const inheritedFd=env.WAYLAND_SOCKET;
  env=hyprlandEnv(env);
  try {
    const extra=typeof input.performHyprlandInput==="function" && Array.isArray(input.inputOperations)
      ? input.inputOperations.filter(x=>["move","click","scroll","drag","type"].includes(x)) : [];
    const right=extra.includes(op)?"input":({inspect:"inspect",status:"probe",request_permissions:"probe",list_windows:"list",observe:"capture",key:"input",outputs:"overlay"})[op];
    need(right,"Unsupported Hyprland operation");
    const uid=system.uid, sig=env.HYPRLAND_INSTANCE_SIGNATURE, display=env.WAYLAND_DISPLAY;
    need(!inheritedFd,"Inherited Wayland file descriptor is unsupported");
    need(uid>0 && system.euid===uid && (!env.XDG_SESSION_TYPE || env.XDG_SESSION_TYPE==="wayland") && safe(sig) && safe(display)
      && (!env.XDG_SESSION_ID || sessionId(env.XDG_SESSION_ID)) && (!env.XDG_SEAT || safe(env.XDG_SEAT)) && env.XDG_RUNTIME_DIR==="/run/user/"+uid,"Not a local Hyprland desktop session");
    const call=async(cmd,args,encoding="utf8")=>(await run(cmd,args,{encoding,env,signal,timeout:3500,maxBuffer:32*1024*1024})).stdout;
    const hypr=async(query)=>JSON.parse(await call("hyprctl",["-i",sig,"-j",query]));
    const snapshot=async()=>{
      signal?.throwIfAborted();
      const instances=JSON.parse(await call("hyprctl",["-j","instances"]));
      const matches=instances.filter(i=>i.instance===sig && i.wl_socket===display && int(i.pid) && i.pid>0);
      need(matches.length===1,"Compositor identity unavailable");
      const pid=matches[0].pid;
      const peer=getPeerFacts ? await getPeerFacts({uid,sig,display,pid}) : await directPeer(call,pid,env.XDG_SESSION_ID);
      const session=await verifiedLogin(call,peer,env,uid,pid,verifyController);
      const sockets=[];
      for(const file of [display,path.join("hypr",sig,".socket.sock")]){
        const s=await system.lstat(path.join(env.XDG_RUNTIME_DIR,file));
        need(s.isSocket() && s.uid===uid,"Unexpected desktop socket");
        sockets.push([s.dev,s.ino]);
      }
      const identity={uid,session:session.Id,seat:session.Seat,sig,display,pid,sockets,...(getPeerFacts && {generation:peer.generation})};
      const locked=await call("hyprctl",["-i",sig,"-j","locked"]);
      // Match the exact one-field JSON fact, including rejection of duplicate keys.
      need(/^[ \t\r\n]*\{[ \t\r\n]*"locked"[ \t\r\n]*:[ \t\r\n]*false[ \t\r\n]*\}[ \t\r\n]*$/.test(locked),"Compositor locked or lock state unavailable");
      const discovering=right==="probe" || right==="inspect";
      const grant=discovering ? {allowed:true,epoch:"readiness"} : await authority?.(right,identity);
      need(grant?.allowed===true && safe(grant.epoch),"Live local authorization unavailable");
      const monitors=outputs(await hypr("monitors"));
      return {identity,epoch:grant.epoch,monitors};
    };
    const state=await snapshot();
    if(right==="inspect") return state;
    if(right==="probe") {
      // Readiness, not consent. Probing never invokes the authorization callback.
      const capabilities={list:true,capture:true,input:true,overlay:false};
      try { await call("grim",["-h"]); } catch {capabilities.capture=false;capabilities.input=false;}
      return {available:capabilities.list,backend:"hyprland",consentRequired:true,capabilities,
        inputOperations:capabilities.input?["key",...extra.filter(op=>!["click","scroll"].includes(op)),...(await input.desktopPointerAvailable(call)?["click","scroll"]:[])]:[],monitors:state.monitors};
    }
    if(right==="overlay") return state;
    const windows=(await hypr("clients")).map(c=>localWindow(c,state.monitors)).filter(Boolean);
    if(right==="list") {need(JSON.stringify(await snapshot())===JSON.stringify(state),"Session changed");return {windows};}
    const target=windows.find(w=>w.id===p.windowId);
    need(target,"Window unavailable");
    const verify=async()=>{
      const active=localWindow(await hypr("activewindow"),state.monitors);
      need(JSON.stringify(target)===JSON.stringify(active) && JSON.stringify(state)===JSON.stringify(await snapshot()),"Focus, geometry, permission or session changed");
    };
    const stamp=createHash("sha256").update(JSON.stringify([state,target])).digest("hex");
    await verify();
    if(right==="capture"){
      const {x,y,width,height}=target;
      const png=await call("grim",["-s","1","-g",x+","+y+" "+width+"x"+height,"-"],"buffer");
      await verify();
      need(png.length>24 && png.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")) &&
        png.readUInt32BE(16)===width && png.readUInt32BE(20)===height,"Capture mapping mismatch");
      return {...target,windowId:target.id,hyprlandStamp:stamp,monitors:state.monitors,coordinateWidth:width,coordinateHeight:height,png:png.toString("base64")};
    }
    need(stamp===p.expectedGeometry?.hyprlandStamp,"Observation is stale");
    const indicator=onInput ? await onInput(target) : null;
    try {
    await verify();
    if(extra.includes(op))return await input.performHyprlandInput(p,{target,state,verify,call,signal,stamp,namespace:indicator?.namespace});
    const key=String(p.key);
    need(/^(Return|Tab|Escape|BackSpace|Left|Right|Up|Down|[a-z0-9])$/.test(key),"Unsupported targeted key");
    const reply=await call("hyprctl",["-i",sig,"dispatch","sendshortcut",","+key+",address:0x"+BigInt(target.id).toString(16)]);
    need(reply.trim()==="ok","Compositor rejected key");
    return {ok:true,windowId:target.id};
    }finally{if(indicator){indicator.stop();await indicator.closed;}}
  } catch(error) {
    if(op==="status" || op==="request_permissions") return {available:false,backend:"hyprland",reason:error.message};
    throw error;
  }
}
