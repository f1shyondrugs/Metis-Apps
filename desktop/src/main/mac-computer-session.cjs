// Main process only. The utility supplies operations, never the active mode or grant.
const {randomInt} = require("node:crypto");
const fs = require("node:fs");
function restrictionFile(file) {
  return {
    read() { try { fs.statSync(file); return true; } catch(e) { return e.code !== "ENOENT"; } },
    write(on) { if(on) fs.writeFileSync(file,"restricted\n",{mode:0o600,flush:true});
      else { try {fs.unlinkSync(file)} catch(e){if(e.code!=="ENOENT") throw e;} } }
  };
}
function createMacSession({marker, loadController, runDesktop, changed=()=>{}, ttl=300000}) {
  let restricted=marker.read(), owner, controller, grant, windowId, timer, epoch=0, busy;
  const tokens=new Map(), queues=new WeakMap();
  function invalidate(scope) {
    if(scope) {
      queues.delete(scope);tokens.delete(scope);
      if(owner!==scope && busy?.scope!==scope) return;
    }
    ++epoch; clearTimeout(timer); tokens.clear(); busy?.abort.abort();
    owner=grant=windowId=undefined; controller?.revoke(); controller=undefined;
  }
  function stop() { invalidate(); restricted=true; marker.write(true); changed(); }
  function reset() { invalidate(); marker.write(false); restricted=false; changed(); }
  async function choose(scope,menu,win) {
    stop(); owner=scope; const tag=epoch;
    try {
      const c=await loadController();
      if(tag!==epoch) throw Error("Selection expired");
      controller=c;
      const result=await c.chooseLocally(menu,win);
      if(tag!==epoch) throw Error("Selection expired");
      grant=result.grantId; windowId=String(randomInt(1,2**47));
      timer=setTimeout(()=>{invalidate();changed()},ttl); timer.unref?.(); changed();
    } catch(e) { if(tag===epoch){invalidate();changed()} throw e; }
  }
  function state(scope){ return !restricted?"desktop":grant && owner===scope?"sharing":"stopped"; }
  async function route(scope,p,phase) {
    if(!p || typeof p!=="object" || Object.hasOwn(p,"grantId") || p.mode!=null && p.mode!==(restricted?"window":"desktop"))
      throw Error("Local Computer Use mode cannot be overridden");
    const op=p.operation;
    if(restricted) {
      const active=state(scope)==="sharing";
      if(op==="status" || op==="list_windows"){
        if(active){
          if(busy)throw Error("Computer Use is busy");
          const tag=epoch, abort=new AbortController(); busy={scope,abort};
          try { await controller.run({mode:"window",grantId:grant,operation:"probe"}); }
          catch { if(tag===epoch){invalidate();changed()} }
          finally { if(busy?.abort===abort)busy=undefined; }
          if(tag!==epoch)return op==="status"?{available:false,mode:"window",reason:"Window grant expired"}:{windows:[]};
        }
        return op==="status"?{available:active,mode:"window",reason:active?"":"Local window sharing is stopped"}:
          {windows:active?[{id:windowId,title:"Shared window"}]:[]};
      }
      if(!active || p.windowId!==windowId) throw Error("Select the current locally shared window");
      if(!["observe","press_element","set_value"].includes(op))throw Error("Unsupported scoped action");
      if(Object.keys(p).some(k=>!["mode","operation","windowId",...(op==="observe"?[]:["elementId","observationId"]),...(op==="set_value"?["text"]:[])].includes(k)))
        throw Error("Unexpected scoped parameter");
    } else if(!["status","list_windows","request_permissions","observe","move","click","scroll","drag","type","key"].includes(op)) throw Error("Unsupported desktop action");
    if(busy)throw Error("Computer Use is busy");
    const tag=epoch, abort=new AbortController(); busy={scope,abort};
    try {
      if(restricted){
        const q={mode:"window",grantId:grant,operation:op==="press_element"?"press":op};
        if(op!=="observe")Object.assign(q,{elementId:p.elementId,observationId:p.observationId});
        if(op==="set_value")q.text=p.text;
        let r;
        try { r=await controller.run(q); } catch(error) {
          if(tag===epoch){invalidate();changed()} throw error;
        }
        if(tag!==epoch)throw Error("Window sharing changed");
        if(op!=="observe")return {ok:true,windowId};
        return {windowId,mode:"window",png:r.png,width:r.width,height:r.height,observationId:r.observationId,elements:r.elements,
          coordinates:{capture:"window",space:"screenshot-pixels",origin:"top-left",width:r.width,height:r.height,instructions:"Use only the advertised element actions; coordinate input is unavailable."}};
      }
      if(!["status","list_windows","request_permissions","observe"].includes(op) && (!p.observationId || tokens.get(scope)!==p.observationId))throw Error("Observe again before acting");
      if(op!=="status" && op!=="list_windows")tokens.delete(scope);
      let started=false,captured=false;
      try {
        if(op!=="status"){phase("start");started=true;}
        if(op==="observe"){phase("capture-start");captured=true;}
        const r=await runDesktop(p,abort.signal);
        if(tag!==epoch)throw Error("Desktop session changed");
        if(op==="observe")tokens.set(scope,r.observationId);
        return r;
      } finally { if(captured)phase("capture-end");if(started)phase("end"); }
    } finally {if(busy?.abort===abort)busy=undefined;}
  }
  function event(scope,e,phase) {
    if(e.type==="connection"){
      const next=e.status==="online"?e.transportId:null;
      if(!next || scope.macTransport!==next)invalidate(scope);
      scope.macTransport=next;return;
    }
    if(e.type==="mac_computer_cancel"){invalidate(scope);changed();return;}
    if(e.type!=="mac_computer_use" || !e.transportId || scope.macTransport!==e.transportId ||
       scope.status.connection!=="online" || scope.status.accessMismatch)throw Error("Device connection changed");
    // Preserve legacy per-pairing serialization. Never replay queued work into
    // another grant, socket or mode after a local transition.
    const tag=epoch, q=queues.get(scope) || {tail:Promise.resolve()};
    queues.set(scope,q);
    const task=q.tail.then(()=>{
      if(tag!==epoch || queues.get(scope)!==q || scope.macTransport!==e.transportId)throw Error("Queued Computer Use expired");
      return route(scope,e.params,phase);
    });
    q.tail=task.catch(()=>{});return task;
  }
  return {route,event,state,choose,reset,stop,invalidate,generation:()=>epoch};
}
module.exports={createMacSession,restrictionFile};
