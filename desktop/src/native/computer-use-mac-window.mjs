import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Private request/response transport. Only the local chooser starts a process.
function openHelper() {
  if (process.platform !== "darwin") throw new Error("macOS window mode unavailable");
  const executable = process.resourcesPath && import.meta.url.includes("/app.asar/")
    ? path.join(process.resourcesPath, "metis-window")
    : fileURLToPath(new URL("../../metis-window", import.meta.url));
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"] });
  let pending, closed = false;
  function close() {
    closed = true;
    child.kill("SIGKILL");
    pending?.reject(new Error("Window session ended")); pending = null;
  }
  child.once("error", close); child.once("exit", close);
  child.stdin.on("error", close);
  createInterface({ input: child.stdout }).on("line", line => {
    if (!pending) return close();
    const p = pending; pending = null;
    try {
      const result = JSON.parse(line);
      if (result.error) throw new Error(result.error);
      p.resolve(result);
    } catch (error) { close(); p.reject(error); }
  });
  return { close, request(message) {
    if (closed || pending) return Promise.reject(new Error("Window session unavailable or busy"));
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(close, 15000);
      pending = { resolve: v => { clearTimeout(timeout); resolve(v); },
        reject: e => { clearTimeout(timeout); reject(e); } };
      child.stdin.write(JSON.stringify(message) + "\n");
    });
  } };
}

export function createMacWindowController(start = openHelper) {
  let session, grant;
  function revoke() { const old = session; session = grant = undefined; old?.close(); }
  // Trusted main-process hook only. Menu is Electron.Menu, owner the local
  // settings window. No selected window ID or application supplied by caller.
  async function chooseLocally(Menu, owner) {
    revoke();
    const s = session = start();
    try {
      const { choices } = await s.request({ op: "choices" });
      if (session !== s || owner.isDestroyed() || !choices.length) throw new Error("No eligible window");
      const choice = await new Promise(resolve => {
        let picked;
        const clean = s => String(s || "").replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0,160);
        const menu = Menu.buildFromTemplate(choices.map(c => ({
          label: clean(c.application) + " — " + (clean(c.title) || "(untitled)"),
          click: () => { picked = c.choice; resolve(picked); }
        })));
        menu.popup({ window: owner, callback: () => setImmediate(() => resolve(picked)) });
      });
      if (!choice || session !== s || owner.isDestroyed()) throw new Error("Window selection cancelled");
      const { grantId } = await s.request({ op: "select", choice });
      if (session !== s || !grantId) throw new Error("Window grant expired");
      grant = grantId;
      return { grantId };
    } catch (e) { if (session === s) revoke(); throw e; }
  }
  async function run(p) {
    if (!session || !grant || p?.mode !== "window" || p.grantId !== grant)
      throw new Error("Local window grant required");
    const keys = ["observe","probe"].includes(p.operation) ? [] : p.operation === "press" ? ["observationId", "elementId"] : p.operation === "set_value" ? ["observationId","elementId","text"] : null;
    if (!keys || keys.some(k => typeof p[k] !== "string" || (k === "text" ? p[k].length > 2000 : !p[k])) ||
        Object.keys(p).some(k => !["mode","operation","grantId",...keys].includes(k)))
      throw new Error("Unsupported window request");
    const s = session;
    const message = { op: p.operation, grantId: grant };
    for (const k of keys) message[k] = p[k];
    const result = await s.request(message);
    if (session !== s) throw new Error("Window grant expired");
    return result;
  }
  return { chooseLocally, revoke, run };
}
export const macWindow = createMacWindowController();
