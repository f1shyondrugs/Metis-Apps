const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {forwardSecondInstance,claimDesktopInstance,createWindowActivationArbiter}=require('../src/main/reopen.cjs');
test('native reopening suppresses overlapping legacy wakeups but keeps a later standalone wakeup',async()=>{
 const activation=createWindowActivationArbiter(), calls=[];
 let finish;
 const handoff=new Promise(resolve=>{finish=resolve;});
 const early=activation.showLegacy(()=>assert.fail('old window revealed by queued marker'));
 const opening=activation.openNative(async()=>{calls.push('new-window');await handoff;});
 assert.equal(await early,false);
 assert.equal(await activation.showLegacy(()=>assert.fail('old window revealed during handoff')),false);
 finish();await opening;
 assert.equal(await activation.showLegacy(()=>calls.push('standalone-show')),true);
 assert.deepEqual(calls,['new-window','standalone-show']);
});
test('a failed native reopen does not permanently suppress an independent show request',async()=>{
 const activation=createWindowActivationArbiter();
 await assert.rejects(activation.openNative(async()=>{throw Error('native failure');}),/native failure/);
 assert.equal(await activation.showLegacy(()=>{}),true);
});
test('a primary claims its lock synchronously without a token probe or readiness',()=>{
 const calls=[];assert.equal(claimDesktopInstance({app:{requestSingleInstanceLock:()=>{calls.push('lock');return true;},whenReady:()=>assert.fail(),exit:()=>assert.fail()},platform:'win32',readElevation:()=>assert.fail(),requestActivation:()=>assert.fail()}),true);assert.deepEqual(calls,['lock']);
});
test('a normal second launcher signals and exits before readiness or GPU startup',()=>{
 const calls=[];assert.equal(claimDesktopInstance({app:{requestSingleInstanceLock:()=>false,whenReady:()=>assert.fail(),exit:code=>calls.push('exit:'+code)},platform:'win32',readElevation:()=>{calls.push('query');return 'user';},requestActivation:()=>calls.push('signal')}),false);assert.deepEqual(calls,['query','signal','exit:0']);
});
test('a High or unverified second launcher never writes a Medium activation marker',()=>{
 for(const mode of ['administrator','unknown']){const calls=[];claimDesktopInstance({app:{requestSingleInstanceLock:()=>false,exit:code=>calls.push(code)},platform:'win32',readElevation:()=>mode,requestActivation:()=>assert.fail()});assert.deepEqual(calls,[0]);}
});
test('a failed short token query cannot stall reopening or stop the primary',()=>{
 const calls=[];claimDesktopInstance({app:{requestSingleInstanceLock:()=>false,exit:code=>calls.push('exit:'+code)},platform:'win32',readElevation:()=>{throw Error('query timed out');},requestActivation:()=>assert.fail(),onError:error=>calls.push(error.message)});assert.deepEqual(calls,['query timed out','exit:0']);
});
test('non-Windows secondary launchers exit without OS permission discovery',()=>{
 const calls=[];claimDesktopInstance({app:{requestSingleInstanceLock:()=>false,exit:code=>calls.push(code)},platform:'linux',readElevation:()=>assert.fail(),requestActivation:()=>assert.fail()});assert.deepEqual(calls,[0]);
});
const {REQUEST_FILE,requestWindowActivation,listenForWindowActivation}=require('../src/main/window-activation.cjs');
function scenario(values={}){
 const calls=[];
 const options={platform:'win32',ready:async()=>calls.push('ready'),isElevated:async()=>false,
  requestActivation:async()=>calls.push('show-request'),reportError:error=>calls.push('error:'+error.message),quit:()=>calls.push('quit'),...values};
 return {calls,options};
}
test('normal Windows reopening signals the existing instance without configuration or elevation',async()=>{
 const {calls,options}=scenario({permissionMode:()=>{throw Error('must not read credentials');},elevate:()=>{throw Error('must not request UAC');}});
 await forwardSecondInstance(options);assert.deepEqual(calls,['ready','show-request','quit']);
});
test('same-integrity elevated retries use native activation, without writing a high-integrity marker',async()=>{
 const {calls,options}=scenario({isElevated:async()=>true});await forwardSecondInstance(options);assert.deepEqual(calls,['ready','quit']);
});
test('other platforms keep native second-instance behavior',async()=>{
 for(const platform of ['linux','darwin']){const {calls,options}=scenario({platform});await forwardSecondInstance(options);assert.deepEqual(calls,['quit']);}
});
test('a failed activation reports the problem without elevating or stopping the primary',async()=>{
 const {calls,options}=scenario({requestActivation:async()=>{throw Error('read-only profile');}});
 await forwardSecondInstance(options);assert.deepEqual(calls,['ready','error:read-only profile','quit']);
});
test('readiness and token failures always exit the short-lived launcher',async()=>{
 const {calls,options}=scenario({isElevated:async()=>{throw Error('token error');}});
 await forwardSecondInstance(options);assert.deepEqual(calls,['ready','error:token error','quit']);
});
// fs.watch can start late (FSEvents on macOS), so repeat the idempotent signal until it is seen.
async function until(signal,seen){
 const deadline=Date.now()+5000;
 while(!seen()&&Date.now()<deadline){signal();await new Promise(r=>setTimeout(r,50));}
}
test('profile-scoped signal accepts only its fixed filename and never interprets contents',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'metis-activation-')),other=fs.mkdtempSync(path.join(os.tmpdir(),'metis-activation-other-'));
 t.after(()=>{fs.rmSync(dir,{recursive:true,force:true});fs.rmSync(other,{recursive:true,force:true});});
 const calls=[],errors=[];
 const listener=listenForWindowActivation({directory:dir,activate:()=>calls.push('show'),onError:error=>errors.push(error)});
 t.after(()=>listener.close());
 fs.writeFileSync(path.join(dir,'preferences.json'),'{}');requestWindowActivation(other);
 await new Promise(r=>setTimeout(r,60));assert.equal(calls.length,0);
 await until(()=>fs.writeFileSync(path.join(dir,REQUEST_FILE),'{"command":"never execute","url":"https://foreign.invalid"}'),()=>calls.length);
 assert.ok(calls.length>0);assert.deepEqual(errors,[]);
 listener.close();const before=calls.length;requestWindowActivation(dir);await new Promise(r=>setTimeout(r,60));assert.equal(calls.length,before);
});
test('an unavailable watcher cannot terminate the primary app',()=>{
 const errors=[];const listener=listenForWindowActivation({directory:path.join(os.tmpdir(),'metis-missing-'+process.pid+'-'+Date.now()),activate:()=>assert.fail(),onError:error=>errors.push(error)});
 assert.equal(listener.available,false);assert.equal(errors.length,1);listener.close();
});
test('activation handler rejection stays contained',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'metis-activation-failure-'));const errors=[];
 const listener=listenForWindowActivation({directory:dir,activate:async()=>{throw Error('window gone');},onError:error=>errors.push(error.message)});
 t.after(()=>{listener.close();fs.rmSync(dir,{recursive:true,force:true});});
 await until(()=>requestWindowActivation(dir),()=>errors.length);
 assert.ok(errors.includes('window gone'));
});
