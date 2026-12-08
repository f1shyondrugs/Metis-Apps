import {execFile} from "node:child_process";
import {promisify} from "node:util";
import path from "node:path";
import {showHyprlandOverlay} from "./hyprland-point.mjs";
import authorityLib from "./hyprland-authority.cjs";
import peerLib from "./hyprland-peer.cjs";
import controllerLib from "./hyprland-controller.cjs";
import {pathToFileURL} from "node:url";
const run=promisify(execFile);

export async function createHyprlandHost({root,binary,dialog,globalShortcut,getKey,changed,onCancel}) {
  const {hyprlandUse,hyprlandEnv}=await import(pathToFileURL(path.join(root,"hyprland-session.mjs")).href);
  const {computerUse}=await import(pathToFileURL(path.join(root,"computer-use.mjs")).href);
  const options={env:process.env,run,getPeerFacts:peerLib.getHyprlandPeerFacts,verifyController:controllerLib.verifySessionController};
  const nativeEnv=hyprlandEnv(process.env);
  const inspect=signal=>hyprlandUse({operation:"inspect"},{...options,signal});
  let accelerator;
  const disarm=()=>{if(accelerator)globalShortcut.unregister(accelerator);accelerator=null;};
  const broker=authorityLib.createAuthority({inspect,changed:()=>{if(!broker.owner())void overlay.clearAll();changed();},disarm,
    watch:(id,signal,lost)=>authorityLib.subscribe(binary,id,signal,lost,nativeEnv),
    arm:revoke=>{
      const key=getKey();
      if(!globalShortcut.register(key,()=>{revoke();onCancel();}))throw Error("Cancellation shortcut unavailable; desktop access denied");
      accelerator=key;
      if(!globalShortcut.isRegistered(key))throw Error("Cancellation shortcut not registered");
    },
    confirm:async(owner,right,signal)=>{
      const labels={capture:"list windows and capture visible screen content",input:"move your real desktop pointer and send input at the observed window",overlay:"draw passive desktop annotations"};
      const {response}=await dialog.showMessageBox({type:"question",title:"Metis desktop permission",
        message:"Allow "+owner.origin+" to "+labels[right]+"?",detail:"Device: "+owner.config.clientId+
        "\nThis connection only, for up to 10 minutes. Revoke in the Metis tray or press "+getKey()+".",buttons:["Deny","Allow for this connection"],
        cancelId:0,defaultId:0,noLink:true,signal});
      return !signal.aborted && response===1;
    }});
  const {createHostOverlay}=await import("./hyprland-host-overlay.mjs");
  const overlay=createHostOverlay();
  async function probe(){
    const status=await hyprlandUse({operation:"status"},options);
    if(!status.available)return status;
    const ctl=new AbortController();
    try {
      const state=await inspect(ctl.signal);
      let lost=false;
      await authorityLib.subscribe(binary,state.identity,ctl.signal,()=>{lost=true;},nativeEnv);
      status.capabilities.overlay=false;
      if(overlay){
        try {
          await run("/usr/bin/python3",["-I","-c","import gi,cairo;gi.require_foreign('cairo');gi.require_version('Gtk','3.0');gi.require_version('GtkLayerShell','0.1');from gi.repository import Gtk,GtkLayerShell as L;assert Gtk.init_check()[0] and L.is_supported()"],{env:{...nativeEnv,GDK_BACKEND:"wayland"},timeout:2500});
          status.capabilities.overlay=true;
        }catch{}
      }
      if(JSON.stringify(state)!==JSON.stringify(await inspect(ctl.signal)) || lost)throw Error("Session changed during readiness check");
      if(!status.capabilities.overlay){status.capabilities.input=false;status.inputOperations=[];}
      return status;
    } catch(error){return {available:false,reason:error.message};}
    finally{ctl.abort();}
  }
  async function execute(owner,live,action,params) {
    if(!live())throw Error("Pairing disconnected");
    if(action==="computer_use" && ["status","request_permissions"].includes(params.operation))return probe();
    if(action==="computer_use" && !["list_windows","observe","key"].includes(params.operation)){
      const readiness=await hyprlandUse({operation:"status"},options);
      if(!readiness.inputOperations?.includes(params.operation))throw Error("Unsupported Hyprland input operation");
    }
    if(action==="desktop_overlay" && params.operation==="status"){
      if(broker.owner() && broker.owner()!==owner)throw Error("Another pairing owns the native scene");
      const readiness=await probe();
      if(!live() || !readiness.capabilities?.overlay)throw Error("Native overlay unavailable");
      const scene=overlay.status(readiness.monitors);
      if(broker.owner()!==owner)for(const d of scene.displays)d.items=[];
      return scene;
    }
    const right=action==="desktop_overlay"?"overlay":["list_windows","observe"].includes(params.operation)?"capture":"input";
    return broker.use(owner,live,right,async({signal,authority})=>{
      const indicatorLife=new AbortController();
      const operationSignal=AbortSignal.any([signal,indicatorLife.signal]);
      const dispatch=p=>hyprlandUse(p,{...options,signal:operationSignal,authority,onInput:async target=>{
        const snapshot=async()=>{const s=await inspect(operationSignal);await authority("input",s.identity);return s;};
        const mark=await showHyprlandOverlay({kind:"activity",ttlMs:30000,displayId:target.output},{snapshot,signal:operationSignal,env:nativeEnv});
        mark.closed.then(()=>indicatorLife.abort());
        return mark;
      }});
      if(action==="desktop_overlay"){
        if(!overlay)throw Error("Native overlay unavailable");
        return overlay.execute(params,{snapshot:()=>dispatch({operation:"outputs"}),signal,env:nativeEnv});
      }
      if(params.operation==="observe")await overlay?.suspendCapture();
      try{return await computerUse(params,{signal,runUnix:dispatch});}
      finally{if(params.operation==="observe")await overlay?.resumeCapture();}
    });
  }
  return {overlay,probe,execute,owner:broker.owner,revoke:owner=>broker.revoke(owner)};
}
