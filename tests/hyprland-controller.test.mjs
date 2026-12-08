import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,constants} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../desktop/src/main/hyprland-controller.cjs',import.meta.url),'utf8');
const header='# This is private data. Do not parse.\nUID=1000\n';
const record=header+'CONTROLLER=:1.42\n';
const path='/run/systemd/sessions/c17';
function fixture(opts={}) {
  let opens=0, reads=0, closes=0;
  const calls=[], paths=[];
  const fs={
    async lstat(p){paths.push(p);return {isDirectory:()=>p!==opts.symlink,uid:0n,mode:p===opts.unsafeDir?0o777n:0o755n};},
    async open(p,flags){
      paths.push(p);assert.equal(p,path);
      assert.equal(flags,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      if(opts.unreadable)throw Error('private data');
      const second=opens++>0;
      const data=Buffer.from((second?opts.second:null)??opts.data??record);
      const stat={isFile:()=>true,dev:1n,ino:2n,uid:0n,gid:0n,nlink:1n,mode:0o644n,
        ctimeNs:7n,mtimeNs:7n,size:BigInt(data.length),...opts.stat,...(second?opts.after:{})};
      return {stat:async()=>stat,close:async()=>{closes++;},async read(buf,off,len,pos){
        reads++;return {bytesRead:data.copy(buf,off,pos,pos+Math.min(len,17))};
      }};
    }
  };
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,Buffer,require:k=>{
    if(k==='node:fs/promises')return fs;
    if(k==='node:fs')return {constants};
    throw Error('unexpected dependency');
  }});
  const run=(args={})=>mod.exports.verifySessionController({id:'c17',pid:321,uid:1000,call:async(cmd,argv)=>{
    calls.push([cmd,...argv]);
    if(opts.busError)throw Error('private data');
    return (opts.replies??['u 321\n','u 1000\n'])[calls.length-1];
  },...args});
  return {run,calls,paths,stats:()=>({opens,reads,closes})};
}
test('checks exactly one record twice and both exact bus credentials',async()=>{
  const f=fixture();assert.equal(await f.run(),true);
  assert.deepEqual(f.calls,['GetConnectionUnixProcessID','GetConnectionUnixUser'].map(m=>[
    '/usr/bin/busctl','--system','call','org.freedesktop.DBus','/org/freedesktop/DBus','org.freedesktop.DBus',m,'s',':1.42']));
  assert.deepEqual(f.paths,Array(2).fill(['/','/run','/run/systemd','/run/systemd/sessions',path]).flat());
  assert.equal(f.stats().closes,2);
});
test('invalid request never reads state or calls the bus',async()=>{
  for(const args of [...['self','auto','..','/1','2/1','c17\n','c01',''].map(id=>({id})),{uid:0},{pid:-1},{pid:'321'}]){
    const f=fixture();await assert.rejects(f.run(args));assert.deepEqual(f.paths,[]);assert.deepEqual(f.calls,[]);
  }
});
test('missing, duplicate, malformed and inaccessible records deny before bus',async()=>{
  for(const opts of [{unreadable:true},{symlink:'/run/systemd'},{unsafeDir:'/run/systemd/sessions'},
    ...[{uid:1n},{mode:0o664n},{mode:0o646n},{isFile:()=>false},{nlink:2n},{size:65537n}].map(stat=>({stat})),
    ...[header,record+'CONTROLLER=:1.42\n',record+'CONTROLLER=:2.1\n',record+' UID=1000\n',
      record.replace('1000','1001'),record.replace(':1.42','org.example.WM'),record.replace(':1.42',':1.42 '),
      record.replace(':1.42',':1.42\0'),record.trimEnd()].map(data=>({data}))]){
    const f=fixture(opts);await assert.rejects(f.run(),/^Error: Session controller could not be verified$/);
    assert.deepEqual(f.calls,[]);assert.equal(f.stats().opens,f.stats().closes);
    if(opts.stat)assert.equal(f.stats().reads,0);
  }
});
test('denies incorrect credentials, ambiguous output and bus errors',async()=>{
  for(const replies of [['u 322'],['u 321','u 1001'],['u 321\nu 321\n'],['u 0321'],['i 321'],['u 321','u 1000\n\n']]){
    await assert.rejects(fixture({replies}).run());
  }
  await assert.rejects(fixture({busError:true}).run(),/^Error: Session controller could not be verified$/);
});
test('replacement, metadata change, or content change invalidate the lookup',async()=>{
  for(const opts of [{after:{ino:3n}},{after:{uid:1000n}},{after:{mode:0o600n}},
    {second:header},{second:record.replace(':1.42',':1.43')},{second:record+'ACTIVE=1\n'}]){
    const f=fixture(opts);await assert.rejects(f.run());assert.equal(f.calls.length,2);assert.equal(f.stats().closes,2);
  }
});
