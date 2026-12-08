import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Module, {createRequire} from 'node:module';
import {once} from 'node:events';
const require = createRequire(new URL('../desktop/package.json',import.meta.url));
const file = require.resolve('./src/main/hyprland-peer.cjs');
const api = require(file);
// Exercise private native primitives without publishing a configurable identity provider.
const subject = new Module(file);
subject.filename = file;
subject.paths = Module._nodeModulePaths(path.dirname(file));
subject._compile(fs.readFileSync(file,'utf8') +
  '\nmodule.exports={native,session,manager,address,probe,alreadyConnected,generation};',file);
const {native,session,manager,address,probe,alreadyConnected,generation} = subject.exports;
test('public entry rejects invalid identity before loading FFI',async()=>{
  assert.equal(require.cache[require.resolve('koffi')],undefined);
  await assert.rejects(api.getHyprlandPeerFacts({uid:0,pid:0,sig:'a',display:'b'}));
  assert.equal(require.cache[require.resolve('koffi')],undefined);
});
test('sd-login treats only ENODATA as absence and frees successful session output',{skip:process.platform!=='linux'},()=>{
  const absent = -os.constants.errno.ENODATA;
  assert.equal(session({session:()=>absent},123),null);
  assert.equal(manager({owner:()=>absent},123),false);
  for(const rc of [-1,-13,-3]) {
    assert.throws(()=>session({session:()=>rc},123));
    assert.throws(()=>manager({owner:()=>rc},123));
  }
  assert.throws(()=>manager({owner:(_,out)=>{out[0]=42;return 0;}},123));
  let freed=0;
  const n={session:(_,out)=>{out[0]=1;return 0;},decode:()=>'c1',free:()=>freed++};
  assert.equal(session(n,123),'c1');
  n.decode=()=>'/';
  assert.throws(()=>session(n,123));
  assert.equal(freed,2);
  assert.equal(session({...n,session:(_,out)=>{out[0]=1;return 1;},decode:()=>'7'},123),'7');
  assert.equal(manager({owner:(_,out)=>{out[0]=42;return 1;}},42),true);
});
test('real local stream credentials, existing fd and endpoint probes', {skip:process.platform!=='linux'},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hypr-peer-'));
  const sock=path.join(dir,'display'), addr=address(sock), uid=process.getuid(), pid=process.pid;
  const server=net.createServer();
  let client;
  try {
    server.listen(sock); await once(server,'listening');
    const n=native(), existing=(u=uid,p=pid)=>alreadyConnected(n,addr,u,p,()=>{});
    assert.equal(existing(),false);
    probe(n,addr,uid,pid);
    assert.equal(existing(),false);
    assert.throws(()=>probe(n,addr,uid,pid+1));
    client=net.connect(sock); await once(client,'connect');
    assert.equal(existing(),true);
    assert.equal(existing(uid+1),false);
    assert.equal(existing(uid,pid+1),false);
    assert.equal(alreadyConnected(n,address(sock+'x'),uid,pid,()=>{}),false);
    assert.match(generation(pid),new RegExp('^'+pid+':[0-9]+$'));
  } finally {
    client?.destroy();
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
