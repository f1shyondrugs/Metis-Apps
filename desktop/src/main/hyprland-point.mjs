import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
const exec=promisify(execFile);

// This primitive accepts output-local logical points only. It never warps the pointer.
export function showHyprlandPoint(p,ctx){return showHyprlandOverlay({...p,kind:"point"},ctx);}
export const hyprlandOverlayKinds=Object.freeze(["point","activity","rect"]);
export function validateHyprlandMark({kind,x,y,width,height},output){
  if(!hyprlandOverlayKinds.includes(kind))throw Error("Unsupported layer mark");
  if(kind==="activity")return {kind};
  if(![x,y].every(Number.isSafeInteger)||x<0||y<0||x>=output.width||y>=output.height)throw Error("Invalid mark position");
  if(kind==="point")return {kind,x,y};
  if(![width,height].every(Number.isSafeInteger)||width<4||height<4||width>output.width-x||height>output.height-y)throw Error("Invalid mark bounds");
  return {kind,x,y,width,height};
}
export async function showHyprlandOverlay(p, {snapshot,signal,env=process.env}) {
  const {displayId,ttlMs}=p;
  const state=await snapshot(), output=state.monitors.find(m=>m.name===displayId);
  if (!output || !Number.isSafeInteger(ttlMs) || ttlMs<200 || ttlMs>30000 || !signal) throw Error("Invalid point or missing revocation signal");
  signal.throwIfAborted();
  const mark=validateHyprlandMark(p,output);
  const namespace="metis-point-"+randomUUID();
  const script=fileURLToPath(new URL("./hyprland-point.py",import.meta.url)).replace("/app.asar/","/app.asar.unpacked/");
  const child=spawn("/usr/bin/python3",["-I",script,JSON.stringify({output,...mark,ttlMs,namespace})],
    {env:{...env,GDK_BACKEND:"wayland"},stdio:["pipe","pipe","ignore"],signal});
  child.on("error",()=>{}); child.stdin.on("error",()=>{});
  const closedPromise=new Promise(resolve=>child.once("close",resolve));
  const stop=()=>child.kill();
  const timer=setTimeout(stop,ttlMs);
  child.once("close",()=>clearTimeout(timer));
  try {
    await Promise.race([once(child.stdout,"data").then(([b])=>{if(b.toString().trim()!=="mapped")throw Error("Layer not mapped")}),
      once(child,"close").then(()=>{throw Error("Layer helper unavailable")})]);
    const verifyPlacement=async()=>{
    const layers=JSON.parse((await exec("hyprctl",["-i",state.identity.sig,"-j","layers"],{env,signal,timeout:1500})).stdout);
    const matches=layers[displayId]?.levels?.["3"]?.filter(l=>l.namespace===namespace);
    if(matches?.length!==1 || matches[0].mapped===false || matches[0].hidden===true || ["x","y","width","height"].some((k,i)=>matches[0][["x","y","w","h"][i]]!==output[k]) ||
      JSON.stringify(await snapshot())!==JSON.stringify(state) || child.exitCode!==null || child.signalCode)
      throw Error("Layer placement or session changed");
    };
    await verifyPlacement();
    signal.throwIfAborted();
    const drawn=Promise.race([once(child.stdout,"data").then(([b])=>{if(b.toString().trim()!=="drawn")throw Error("Layer draw failed")}),
      once(child,"close").then(()=>{throw Error("Layer closed before draw")})]);
    child.stdin.write("1");
    await drawn;
    await verifyPlacement();
    signal.throwIfAborted();
    let closed=false;
    child.once("close",()=>{closed=true;});
    const check=async()=>{
      if(closed)return;
      try {
        signal.throwIfAborted();
        await verifyPlacement();
      } catch {stop();return;}
      if(!closed)setTimeout(check,200).unref();
    };
    void check();
    return {stop,namespace,closed:closedPromise};
  } catch(error) {stop();throw error;}
}
