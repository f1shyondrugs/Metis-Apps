'use strict';
const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;

const dirs = ['/','/run','/run/systemd','/run/systemd/sessions'];
const limit = 64 * 1024;
function requireFact(ok, reason) { if (!ok) throw Error(reason); }
const trusted = s => s.uid === 0n && (s.mode & 0o022n) === 0n;
const stamp = s => [s.dev,s.ino,s.uid,s.gid,s.mode,s.size,s.ctimeNs,s.mtimeNs].join(':');

async function snapshot(id, uid) {
  // Check top-down: an unprivileged user cannot replace the next component
  // inside an already verified parent. lstat rejects directory symlinks.
  for (const dir of dirs) {
    const s = await fs.lstat(dir,{bigint:true});
    requireFact(s.isDirectory() && trusted(s),'Untrusted session directory');
  }
  const file = await fs.open(dirs.at(-1)+'/'+id,O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const s = await file.stat({bigint:true});
    requireFact(s.isFile() && trusted(s) && s.nlink === 1n && s.size > 0n && s.size <= BigInt(limit),'Untrusted session record');
    const buf = Buffer.alloc(Number(s.size));
    for (let n=0; n<buf.length;) {
      const {bytesRead} = await file.read(buf,n,buf.length-n,n);
      requireFact(bytesRead > 0,'Session record changed');
      n += bytesRead;
    }
    requireFact(stamp(s) === stamp(await file.stat({bigint:true})),'Session record changed');
    // Deliberately narrow private record dialect. Never evaluate/unescape
    // values. Reject unexpected syntax instead of interpreting a partial line.
    const lines = buf.toString('latin1').split('\n');
    requireFact(lines.pop() === '' && lines.shift() === '# This is private data. Do not parse.','Unsupported session record');
    const fields = new Map();
    for (const line of lines) {
      const m = /^([A-Z][A-Z0-9_]*)=([^\x00-\x1f\x7f]*)$/.exec(line);
      requireFact(m && !fields.has(m[1]),'Ambiguous session record');
      fields.set(m[1],m[2]);
    }
    const name = fields.get('CONTROLLER');
    requireFact(fields.get('UID') === String(uid),'Session UID mismatch');
    // Numeric unique names produced by the Linux system bus. Other valid
    // D-Bus dialects are intentionally unsupported, never treated as aliases.
    requireFact(typeof name === 'string' && name.length <= 255 && /^:[0-9]+\.[0-9]+$/.test(name),'Session controller unavailable');
    return {name,stamp:stamp(s),buf};
  } finally { await file.close(); }
}

// Trusted host callback, not renderer input: executes the fixed binary without
// a shell, with the canonical system bus address and sanitized env (hyprlandEnv),
// returns stdout as a string, and rejects on timeout/nonzero exit.
async function verifySessionController({id,uid,pid,call}) {
  requireFact(typeof id === 'string' && id.length <= 20 && /^(?:c)?[1-9][0-9]*$/.test(id) &&
    Number.isInteger(uid) && uid > 0 && uid < 0xffffffff &&
    Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff && typeof call === 'function','Invalid session controller request');
  try {
    const a = await snapshot(id,uid);
    for (const [method,value] of [['GetConnectionUnixProcessID',pid],['GetConnectionUnixUser',uid]]) {
      const reply = await call('/usr/bin/busctl',['--system','call','org.freedesktop.DBus','/org/freedesktop/DBus','org.freedesktop.DBus',method,'s',a.name]);
      requireFact(reply === 'u '+value || reply === 'u '+value+'\n','Controller credential mismatch');
    }
    const b = await snapshot(id,uid);
    requireFact(a.stamp === b.stamp && a.buf.equals(b.buf),'Session record changed');
    return true;
  } catch {
    // Filesystem/bus errors and private record contents must not escape.
    throw Error('Session controller could not be verified');
  }
}
module.exports = {verifySessionController};
