const {randomUUID}=require("node:crypto");
const {spawn}=require("node:child_process");
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function subscribe(binary,identity,signal,lost,env) {
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,[identity.display,String(identity.pid)],{signal,env,stdio:["ignore","pipe","ignore"]});
    const timer=setTimeout(()=>{child.kill();reject(Error("Session lock subscription timed out"));},2500);
    const failed=()=>{clearTimeout(timer);lost();reject(Error("Compositor lock subscription unavailable"));};
    child.once("error",failed); child.once("exit",failed);
    child.stdout.once("data",b=>{
      clearTimeout(timer);
      if(b.toString()!=="subscribed\n") {child.kill();return failed();}
      resolve();
    });
  });
}

// Only the authenticated transport's current pairing object may enter this broker.
function createAuthority({inspect,watch,confirm,arm,disarm,changed=()=>{}}) {
  let lease, busy=false;
  function revoke(owner) {
    if(!lease || (owner && owner!==lease.owner))return;
    const prev=lease;lease=null;
    clearTimeout(prev.timer);clearTimeout(prev.expiry);prev.controller.abort();disarm();changed();
  }
  async function check(l) {
    if(!l.live() || lease!==l || l.controller.signal.aborted)throw Error("Pairing or grant expired");
    const s=await inspect(l.controller.signal);
    if(!equal(l.identity,s.identity) || !l.live() || lease!==l)throw Error("Desktop session changed");
    return s;
  }
  async function tick(l) {
    try {await check(l);}catch{if(lease===l)revoke();return;}
    if(lease===l)l.timer=setTimeout(()=>tick(l),750); l.timer?.unref?.();
  }
  async function use(owner,live,right,work) {
    if(busy || (lease && lease.owner!==owner))throw Error("Another desktop request or pairing is active");
    if(!live() || !["capture","input","overlay"].includes(right))throw Error("No authorized live pairing");
    busy=true;
    let l=lease;
    const deadline=setTimeout(()=>{if(l && lease===l)revoke();},40000);
    try {
      if(!l){
        const controller=new AbortController();
        l=lease={owner,live,controller,rights:new Set(),epoch:randomUUID()};
        l.expiry=setTimeout(()=>{if(lease===l)revoke();},10*60*1000);l.expiry.unref?.();
        l.identity=(await inspect(controller.signal)).identity;
        await watch(l.identity,controller.signal,()=>{if(lease===l)revoke();});
        await check(l);
        arm(()=>{if(lease===l)revoke();});
        void tick(l);
      }
      if(!l.rights.has(right)) {
        await check(l);
        if(!await confirm(owner,right,l.controller.signal))throw Error("Local consent denied");
        await check(l);
        l.rights.add(right);changed();
      }
      const authorize=async(request,identity)=>{
        if(!l.live() || lease!==l || l.controller.signal.aborted || !equal(identity,l.identity) ||
          (request==="list"?"capture":request)!==right || !l.rights.has(right))throw Error("Desktop grant revoked");
        return {allowed:true,epoch:l.epoch};
      };
      const result=await work({authority:authorize,signal:l.controller.signal});
      if(!l.live() || lease!==l || l.controller.signal.aborted)throw Error("Desktop grant revoked");
      return result;
    } catch(error) {
      // Do not preserve an uncertain grant on a failed operation or cancelled dialog.
      if(lease===l)revoke();throw error;
    } finally {clearTimeout(deadline);busy=false;}
  }
  return {use,revoke,owner:()=>lease?.owner};
}
function routeRequest(host,session,live,event){
  const bound=()=>live() && session.status.connection==="online" && !session.status.accessMismatch &&
    typeof event.transportId==="string" && event.transportId.length>0 && session.hyprTransport===event.transportId;
  if(!host || !bound() || !["computer_use","desktop_overlay"].includes(event.action))throw Error("Hyprland pairing unavailable");
  return host.execute(session,bound,event.action,event.params||{});
}
module.exports={createAuthority,subscribe,routeRequest};
