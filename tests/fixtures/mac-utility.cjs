// No Electron or network. Boot the real runtime-host and client; only replace
// Electron's transport and WebSocket endpoint in this isolated child process.
const {EventEmitter}=require("node:events");
const {registerHooks}=require("node:module");
Object.defineProperty(process,"platform",{value:"darwin"});
const port=new EventEmitter();
port.postMessage=value=>process.send(value);
process.parentPort=port;
class Socket extends EventEmitter {
  static OPEN=1;
  readyState=1;
  constructor(){super();global.socket=this;setImmediate(()=>{this.emit("open");this.emit("message",JSON.stringify({type:"authenticated"}))})}
  send(raw){const m=JSON.parse(raw);if(m.type==="response") process.send({type:"test-response",value:m})}
}
global.MockMacSocket=Socket;
registerHooks({resolve(s,ctx,next){if(s==="ws")return {shortCircuit:true,url:"data:text/javascript,export default globalThis.MockMacSocket"};return next(s,ctx)}});
process.on("message",m=>m.testDisconnect ? global.socket.emit("close",1000,"fixture") : m.testWire ? global.socket.emit("message",JSON.stringify(m.testWire)) : port.emit("message",{data:m}));
require("../../desktop/src/device/runtime-host.cjs");
