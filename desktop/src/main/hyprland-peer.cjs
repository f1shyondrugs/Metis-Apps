'use strict';
const fs = require('node:fs');
const os = require('node:os');
const {performance} = require('node:perf_hooks');

function need(ok, message) { if (!ok) throw Error(message); }
const safe = s => typeof s === 'string' && s.length > 0 && s.length <= 128 &&
  /^[A-Za-z0-9_]/.test(s) && !/[^A-Za-z0-9_.-]/.test(s);
let bindings;
function native() {
  if (bindings) return bindings;
  const k = require('koffi');
  const c = k.load('libc.so.6'), sd = k.load('libsystemd.so.0');
  return bindings = {
    session: sd.func('int sd_pid_get_session(int, _Out_ void **)'),
    owner: sd.func('int sd_pid_get_owner_uid(int, _Out_ uint32_t *)'),
    decode: p => k.decode(p, 'char', -1), free: c.func('void free(void *)'),
    socket: c.func('int socket(int, int, int)'), connect: c.func('int connect(int, void *, uint32_t)'),
    option: c.func('int getsockopt(int, int, int, void *, _Inout_ uint32_t *)'),
    peer: c.func('int getpeername(int, void *, _Inout_ uint32_t *)'),
    poll: c.func('int poll(void *, unsigned long, int)'),
    duplicate: c.func('int fcntl(int, int, ...)'), close: c.func('int close(int)')
  };
}
function session(n, pid) {
  const out = [null], rc = n.session(pid, out);
  if (rc === -os.constants.errno.ENODATA) return null;
  need(rc >= 0 && out[0], 'Session lookup failed: ' + rc);
  try {
    const id = n.decode(out[0]);
    need(safe(id), 'Invalid session ID');
    return id;
  } finally { n.free(out[0]); }
}
function manager(n, uid) {
  const out = [0], rc = n.owner(process.pid, out);
  if (rc === -os.constants.errno.ENODATA) return false;
  need(rc >= 0 && out[0] === uid, 'User manager ownership not confirmed: ' + rc);
  return true;
}
const le = os.endianness() === 'LE';
const read32 = (b, i) => le ? b.readUInt32LE(i) : b.readUInt32BE(i);
function address(path) {
  const name = Buffer.from(path);
  need(name.length < 108, 'Unix endpoint name too long');
  const b = Buffer.alloc(2 + name.length + 1);
  if (le) b.writeUInt16LE(1); else b.writeUInt16BE(1); // AF_UNIX
  name.copy(b, 2);
  return b;
}
function matches(n, fd, addr, uid, pid) {
  const peer = Buffer.alloc(110), len = [peer.length];
  if (n.peer(fd, peer, len) || len[0] !== addr.length || !peer.subarray(0,len[0]).equals(addr)) return false;
  const option = (key, size) => {
    const b = Buffer.alloc(size), l = [size];
    need(n.option(fd, 1, key, b, l) === 0 && l[0] === size, 'Socket metadata unavailable');
    return b;
  };
  if (read32(option(3, 4), 0) !== 1) return false; // SO_TYPE / SOCK_STREAM
  const cred = option(17, 12); // SO_PEERCRED: pid, uid, gid
  if (read32(cred, 0) !== pid || read32(cred, 4) !== uid) return false;
  // A disconnected stream can retain its peer metadata. Check hangup without recv.
  const pollfd = Buffer.alloc(8);
  pollfd[le ? 'writeInt32LE' : 'writeInt32BE'](fd, 0);
  pollfd[le ? 'writeInt16LE' : 'writeInt16BE'](0x2000, 4); // POLLRDHUP
  return n.poll(pollfd, 1, 0) === 0;
}
function probe(n, addr, uid, pid) {
  // AF_UNIX connects immediately or fails closed (including a full listen queue).
  const fd = n.socket(1, 1 | 0x800 | 0x80000, 0); // STREAM | NONBLOCK | CLOEXEC
  need(fd >= 0, 'Cannot open local socket');
  try {
    need(n.connect(fd, addr, addr.length) === 0 && matches(n, fd, addr, uid, pid), 'Endpoint peer not confirmed');
  } finally { n.close(fd); }
}
function alreadyConnected(n, addr, uid, pid, checkTime) {
  const dir = fs.opendirSync('/proc/self/fd');
  try {
    for (let count = 0, ent; (ent = dir.readSync()); ) {
      checkTime();
      need(++count <= 4096, 'Too many open descriptors');
      if (!/^\d+$/.test(ent.name)) continue;
      // Pin the open file description while checking all three kernel facts.
      const fd = n.duplicate(Number(ent.name), 1030, 'int', 0); // F_DUPFD_CLOEXEC
      if (fd < 0) continue;
      try { if (matches(n, fd, addr, uid, pid)) return true; }
      finally { n.close(fd); }
    }
    return false;
  } finally { dir.closeSync(); }
}
function generation(pid) {
  const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
  const end = stat.lastIndexOf(') ');
  const fields = stat.slice(end + 2).split(' ');
  need(stat.startsWith(pid + ' (') && end > 0 && !['Z','X','x'].includes(fields[0]) &&
    /^[0-9]+$/.test(fields[19]), 'Invalid compositor lifetime');
  return pid + ':' + fields[19];
}
function paths(uid, sig, display) {
  const root = '/run/user/' + uid, hypr = root + '/hypr', instance = hypr + '/' + sig;
  const wayland = root + '/' + display, ipc = instance + '/.socket.sock';
  const snapshot = () => [root, hypr, instance, wayland, ipc].map((path,i) => {
    const s = fs.lstatSync(path,{bigint:true});
    need(s.uid === BigInt(uid) && (i < 3 ? s.isDirectory() && !(s.mode & (i === 0 ? 0o077n : 0o022n)) : s.isSocket()),
      'Invalid runtime directory or socket');
    return s.dev + ':' + s.ino;
  }).join('/');
  return {wayland:address(wayland), ipc:address(ipc), snapshot};
}
async function getHyprlandPeerFacts({uid,sig,display,pid}) {
  need(process.platform === 'linux' && ['x64','arm64'].includes(process.arch) &&
    Number.isInteger(uid) && uid > 0 && uid === process.getuid() && uid === process.geteuid() &&
    Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff && safe(sig) && safe(display), 'Invalid Linux peer identity');
  const deadline = performance.now() + 750;
  const checkTime = () => need(performance.now() < deadline, 'Peer inspection timed out');
  const start = generation(pid), p = paths(uid,sig,display), sockets = p.snapshot(), n = native();
  const clientSession = session(n,process.pid), compositorSession = session(n,pid);
  const userManager = clientSession === null && manager(n,uid);
  // Synchronous, without yielding: no overlapping call can count our probe fds.
  const clientOnDisplay = userManager && alreadyConnected(n,p.wayland,uid,pid,checkTime);
  if (clientSession === null) {
    need(userManager, 'Metis is not in this user manager or a local desktop login');
    need(clientOnDisplay, 'No native Hyprland display connection in Metis. Start the AppImage with --ozone-platform=wayland.');
  }
  checkTime();
  probe(n,p.wayland,uid,pid);
  probe(n,p.ipc,uid,pid);
  need(sockets === p.snapshot() && start === generation(pid), 'Compositor changed during inspection');
  checkTime();
  return {clientSession, compositorSession, userManager, clientOnDisplay, generation:start};
}
module.exports = {getHyprlandPeerFacts};
