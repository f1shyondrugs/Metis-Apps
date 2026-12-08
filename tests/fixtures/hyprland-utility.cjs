// Only Electron's utility-process transport is adapted. Networking uses the installed ws implementation.
const {EventEmitter}=require("node:events");
const {registerHooks}=require("node:module");
const {pathToFileURL}=require("node:url");
registerHooks({resolve(s,ctx,next){if(s==="ws")return {shortCircuit:true,url:pathToFileURL(process.argv[2]).href};return next(s,ctx)}});
const port=new EventEmitter();
port.postMessage=m=>process.send(m);
process.parentPort=port;
process.on("message",m=>port.emit("message",{data:m}));
require("../../desktop/src/device/runtime-host.cjs");
