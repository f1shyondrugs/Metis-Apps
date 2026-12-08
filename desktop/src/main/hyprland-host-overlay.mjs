import {showHyprlandOverlay} from "./hyprland-point.mjs";
import scene from "./overlay-scene.cjs";

// Translate the desktop_overlay protocol to the finite native surfaces we actually support.
export function createHostOverlay(render=showHyprlandOverlay) {
  const handles=new Map();let suspended=0, generation=0;
  const close=async(entries)=>{for(const [,r] of entries)r.surface.stop();await Promise.all(entries.map(([,r])=>r.surface.closed));};
  const clearAll=()=>{generation++;return close([...handles]);};
  const status=(monitors=[])=>({available:true,version:1,hideFromCapture:false,interactive:false,
    displays:(monitors.length?monitors:[...new Map([...handles.values()].map(r=>[r.output,r.monitor])).values()])
      .map(m=>({id:m.name,name:m.name,x:m.x,y:m.y,width:m.width,height:m.height,scaleFactor:m.scale,interactiveId:null,
        items:[...handles.values()].filter(r=>r.output===m.name).map(r=>r.item)}))});
  async function execute(p,context){
    const state=await context.snapshot();context.signal.throwIfAborted();
    if(p.operation==="clear" && p.all===true){await clearAll();return status(state.monitors);}
    const m=state.monitors.find(m=>m.name===p.display_id);
    if(!m)throw Error("Select an output from native status");
    const entries=[...handles].filter(([,r])=>r.output===m.name);
    if(p.operation==="clear" || p.operation==="remove"){
      if(p.operation==="remove" && !Array.isArray(p.ids) && !p.group)throw Error("Specify IDs or group");
      await close(entries.filter(([,r])=>p.operation==="clear" || p.ids?.includes(r.item.id) || (p.group && p.group===r.item.group)));
      return status(state.monitors);
    }
    if(suspended || !["add","replace","update"].includes(p.operation) || !Array.isArray(p.items) || p.items.length!==1)
      throw Error("Native overlay accepts one finite rect or 20×20 point ring per request");
    const item=scene.validateItem(p.items[0],m);
    if(Object.keys(item).some(k=>!["type","id","group","x","y","width","height","ttlMs"].includes(k)) ||
      !(item.type==="rect" || (item.type==="ellipse" && item.width===20 && item.height===20)) ||
      !Number.isInteger(item.ttlMs) || item.ttlMs<200 || item.ttlMs>30000)throw Error("Unsupported native mark, style or lifetime");
    const key=JSON.stringify([m.name,item.id]),old=handles.get(key);
    if((p.operation==="add" && old) || (p.operation==="update" && !old) || handles.size>=12)throw Error("Invalid native overlay update or limit");
    if(p.operation==="replace")await close(entries);else if(old)await close([[key,old]]);
    const seq=generation;
    const surface=await render({kind:item.type==="rect"?"rect":"point",displayId:m.name,ttlMs:item.ttlMs,
      x:item.x+(item.type==="ellipse"?10:0),y:item.y+(item.type==="ellipse"?10:0),width:item.width,height:item.height},context);
    if(seq!==generation || suspended || context.signal.aborted){surface.stop();await surface.closed;throw Error("Overlay was cancelled");}
    const record={surface,item,output:m.name,monitor:m};handles.set(key,record);
    surface.closed.then(()=>{if(handles.get(key)===record)handles.delete(key);});
    return status(state.monitors);
  }
  return {execute,status,clearAll,destroy:clearAll,suspendCapture:()=>{suspended++;return clearAll();},
    resumeCapture:()=>{suspended=Math.max(0,suspended-1);},setAppearance:()=>{},setHideFromCapture:value=>{if(value)throw Error("Capture exclusion unsupported");}};
}
