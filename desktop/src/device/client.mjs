#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import WebSocket from "ws";
import { createNotificationReceiver } from "./notification-client.mjs";

const execFileAsync = promisify(execFile);
const shell = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : (process.env.SHELL || "/bin/sh");

// Inside the Flatpak, device commands belong to the paired computer rather than
// the sandbox. The host resolves its own SHELL; the sandbox reports a different one.
function hostShell(args, cwd, env = []) {
  return ["flatpak-spawn", ["--host", "--watch-bus", `--directory=${cwd}`, ...env,
    "sh", "-c", 'exec "${SHELL:-/bin/bash}" "$@"', "sh", ...args]];
}
const inFlatpak = process.platform === "linux" && Boolean(process.env.FLATPAK_ID);

function terminalShell() {
  // Linux GUI launches do not always provide SHELL. On Debian/Ubuntu, /bin/sh
  // is usually dash, which consumes arrow escape sequences as literal input.
  if (process.platform === "linux" && !process.env.SHELL) {
    for (const candidate of ["/bin/bash", "/usr/bin/bash"]) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return shell;
}

export function startRemoteClient({ config: suppliedConfig, configPath, onEvent = () => {}, desktopGuiAvailable = () => false, nativeNotificationsAvailable = () => false, overlayAnnotationsAvailable = () => false, hyprlandHost = () => false, hyprlandCapabilities = () => undefined, showNotification, logEvent, receiveNotification: suppliedNotificationReceiver } = {}) {
  const resolvedPath = configPath || process.env.METIS_REMOTE_CLIENT_CONFIG ||
    path.join(os.homedir(), ".metis-ai", "remote-client.json");
  const config = suppliedConfig || JSON.parse(fs.readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, ""));
  const logFile = path.join(path.dirname(resolvedPath), "client.log");
  const log = (...items) => {
    if (logEvent) { logEvent(items); return; }
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${items.join(" ")}\n`); } catch {}
  };
  const emit = (event) => {
    try { return onEvent(event); } catch (error) {
      log("event callback", error?.message || error);
      if (event.type === "mac_computer_use" || event.type === "computer_use" || event.type === "desktop_overlay") throw error;
    }
  };
  const server = String(config.server || "").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(server) || !config.clientId || !config.credential) {
    throw new Error("Remote client configuration is incomplete");
  }
  const wsUrl = server.replace(/^http:/, "ws:").replace(/^https:/, "wss:") + "/ws/remote-client";
  const receiveNotification = suppliedNotificationReceiver || createNotificationReceiver({ config, configPath: resolvedPath, available: nativeNotificationsAvailable, show: showNotification });
  const running = new Map();
  const computerUseControllers = new Set();
  const computerUsePending = new Map();
  let computerUseWorker;
  let computerUseQueue = Promise.resolve();
  let socket;
  let reconnectTimer;
  let heartbeatTimer;
  let heartbeatTimeout;
  let retryMs = 1_000;
  let stopped = false;

  const send = (message) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  function failComputerUsePending(error) {
    for (const { reject, cleanup } of computerUsePending.values()) {
      cleanup();
      reject(error);
    }
    computerUsePending.clear();
  }

  function ensureComputerUseWorker() {
    if (computerUseWorker) return computerUseWorker;
    const workerUrl = new URL("./computer-use-worker.mjs", import.meta.url);
    workerUrl.pathname = workerUrl.pathname.replace("/app.asar/", "/app.asar.unpacked/");
    const worker = new Worker(workerUrl);
    computerUseWorker = worker;
    worker.unref();
    worker.on("message", (message) => {
      const pending = computerUsePending.get(message?.id);
      if (!pending) return;
      computerUsePending.delete(message.id);
      pending.cleanup();
      if (message.type === "result") pending.resolve(message.result);
      else {
        const error = new Error(message?.error?.message || "Computer Use failed");
        if (message?.error?.stack) error.stack = message.error.stack;
        pending.reject(error);
      }
    });
    worker.on("error", (error) => {
      if (computerUseWorker === worker) computerUseWorker = undefined;
      failComputerUsePending(error);
    });
    worker.on("exit", (code) => {
      if (computerUseWorker !== worker) return;
      computerUseWorker = undefined;
      failComputerUsePending(new Error(`Computer Use worker stopped with code ${code}`));
    });
    return worker;
  }

  function unpackedHref(relative) {
    const url = new URL(relative, import.meta.url);
    url.pathname = url.pathname.replace("/app.asar/", "/app.asar.unpacked/");
    return url.href;
  }

  function runComputerUse(params, signal) {
    if (signal.aborted) return Promise.reject(new Error("Computer Use was cancelled"));
    if (process.platform === "darwin") throw Error("macOS Computer Use requires the Desktop main process");
    const worker = ensureComputerUseWorker();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => worker.postMessage({ type: "cancel", id });
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      computerUsePending.set(id, { resolve, reject, cleanup });
      worker.postMessage({ type: "run", id, params });
    });
  }

  function terminateComputerUseWorker() {
    const worker = computerUseWorker;
    computerUseWorker = undefined;
    failComputerUsePending(new Error("Computer Use was stopped"));
    if (worker) void worker.terminate();
  }

  async function execute(action, params = {}, transportId) {
    if (action === "get_info") {
      return {
        hostname: os.hostname(),
        os: `${process.platform} ${os.release()}`,
        architecture: process.arch,
        version: "1.1.0",
        cwd: process.cwd(),
        memory: { total: os.totalmem(), free: os.freemem() },
        uptime: os.uptime(),
      };
    }
    if (process.platform === "linux" && hyprlandHost() && ["computer_use","desktop_overlay"].includes(action)) {
      if (!desktopGuiAvailable() || (action==="desktop_overlay" && !overlayAnnotationsAvailable())) throw Error("Native Hyprland capability unavailable");
      return await onEvent({type:"hyprland_request",action,params,transportId});
    }
    if (action === "desktop_overlay") {
      if (!desktopGuiAvailable() || !overlayAnnotationsAvailable()) throw new Error("Desktop annotations require an updated desktop app and an interactive display");
      return await emit({ type: "desktop_overlay", params });
    }
    if (action === "computer_use") {
      if (!desktopGuiAvailable()) throw new Error("Computer Use requires an interactive desktop display");
      if (process.platform === "darwin") {
        const result = await emit({type:"mac_computer_use",params,transportId});
        if (!result) throw Error("macOS main-process Computer Use unavailable");
        return result;
      }
      const operation = String(params.operation || "");
      const controller = new AbortController();
      computerUseControllers.add(controller);
      const task = async () => {
        let captureSuspended = false;
        try {
          if (controller.signal.aborted) throw new Error("Computer Use was cancelled");
          if (operation !== "status") await emit({ type: "computer_use", phase: "start", operation, key: operation === "key" ? params.key : undefined });
          if (operation === "observe") {
            await emit({ type: "computer_use", phase: "capture-start", operation });
            captureSuspended = true;
          }
          return await runComputerUse(params, controller.signal);
        } finally {
          if (captureSuspended) await emit({ type: "computer_use", phase: "capture-end", operation });
          if (operation !== "status") await emit({ type: "computer_use", phase: "end", operation });
        }
      };
      const result = computerUseQueue.catch(() => {}).then(task);
      computerUseQueue = result;
      try {
        return await result;
      } finally {
        computerUseControllers.delete(controller);
      }
    }
    if (action === "execute_command") {
      const command = String(params.command || "");
      if (!command.trim()) throw new Error("Command is required");
      const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : os.homedir();
      const timeout = Math.max(1_000, Math.min(Number(params.timeout) || 60_000, 300_000));
      const [file, args] = inFlatpak ? hostShell(["-lc", command], cwd)
        : [shell, process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command]];
      const result = await execFileAsync(file, args, {
        cwd: inFlatpak ? undefined : cwd,
        timeout,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    }
    if (action === "list_directory") {
      const directory = String(params.path || os.homedir());
      return { path: directory, entries: fs.readdirSync(directory, { withFileTypes: true }).map((entry) => ({ name: entry.name, directory: entry.isDirectory() })) };
    }
    if (action === "read_file") {
      const file = String(params.path || "");
      if (!file) throw new Error("Path is required");
      const limit = Math.min(Number(params.limit) || 5_000_000, 10_000_000);
      return { path: file, content: fs.readFileSync(file, "utf8").slice(0, limit) };
    }
    if (action === "write_file") {
      const file = String(params.path || "");
      if (!file) throw new Error("Path is required");
      if (typeof params.content !== "string") throw new Error("Content is required");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, params.content, "utf8");
      return { path: file, bytes: Buffer.byteLength(params.content, "utf8") };
    }
    if (action === "edit_file") {
      const file = String(params.path || "");
      const oldText = String(params.oldText ?? "");
      const newText = String(params.newText ?? "");
      if (!file) throw new Error("Path is required");
      const content = fs.readFileSync(file, "utf8");
      const position = content.indexOf(oldText);
      if (position < 0) throw new Error("The requested oldText was not found in the file");
      const next = `${content.slice(0, position)}${newText}${content.slice(position + oldText.length)}`;
      fs.writeFileSync(file, next, "utf8");
      return { path: file, replacements: 1, bytes: Buffer.byteLength(next, "utf8") };
    }
    if (action === "delete_file") {
      const file = String(params.path || "");
      if (!file) throw new Error("Path is required");
      fs.rmSync(file, { force: false });
      return { path: file, deleted: true };
    }
    if (action === "pty_open") {
      const cwd = typeof params.cwd === "string" ? params.cwd : os.homedir();
      const sessionId = randomUUID();
      const complete = (code) => {
        running.delete(sessionId);
        send({ type: "event", sessionId, event: "exit", code });
      };
      if (process.platform === "win32" || process.platform === "darwin") {
        // Keep the configured shell and the existing pairing identity. Shells
        // such as zsh and cmd need a terminal to handle editing/history keys.
        const windows = process.platform === "win32";
        const entry = pathToFileURL(createRequire(import.meta.url).resolve("node-pty"));
        // Windows workers need a physical path. On macOS node-pty's Unix
        // loader redirects its spawn-helper itself, so keep the virtual ASAR
        // path here or it would append ".unpacked" a second time.
        const { default: pty } = await import(windows ? unpackedHref(entry) : entry.href);
        if (stopped) throw new Error("The device connection was closed.");
        const terminal = pty.spawn(terminalShell(), windows ? [] : ["-i"], {
          cwd, env: process.env, name: "xterm-256color", cols: 80, rows: 24,
          ...(windows ? { useConpty: true } : {}),
        });
        running.set(sessionId, { write: data => terminal.write(data), kill: () => terminal.kill() });
        terminal.onData(data => send({ type: "event", sessionId, event: "stdout", data }));
        terminal.onExit(({ exitCode }) => complete(exitCode));
      } else {
        const [file, args] = inFlatpak ? hostShell(["-i"], cwd, ["--env=TERM=xterm-256color"]) : [terminalShell(), ["-i"]];
        const child = spawn(file, args, {
          cwd: inFlatpak ? undefined : cwd,
          env: process.platform === "linux" && !process.env.TERM ? { ...process.env, TERM: "xterm-256color" } : process.env,
          stdio: "pipe",
          windowsHide: true,
        });
        running.set(sessionId, {
          write: data => {
            if (!child.stdin.writable) throw new Error("PTY session not found");
            child.stdin.write(data);
          },
          kill: () => child.kill(),
        });
        child.stdout.on("data", data => send({ type: "event", sessionId, event: "stdout", data: data.toString() }));
        child.stderr.on("data", data => send({ type: "event", sessionId, event: "stderr", data: data.toString() }));
        child.on("exit", complete);
      }
      return { sessionId };
    }
    if (action === "pty_input") {
      const terminal = running.get(String(params.sessionId));
      if (!terminal) throw new Error("PTY session not found");
      terminal.write(String(params.data || ""));
      return { ok: true };
    }
    if (action === "pty_close") {
      running.get(String(params.sessionId))?.kill();
      return { ok: true };
    }
    throw new Error(`Unsupported remote action: ${action}`);
  }

  function connect() {
    if (stopped) return;
    emit({ type: "connection", status: "connecting" });
    const current = new WebSocket(wsUrl);
    socket = current;
    const transportId=randomUUID();
    let authenticated = false;
    let opened = false;
    let socketError = "";
    current.on("open", () => {
      opened = true;
      log("connected", wsUrl);
      send({ type: "auth", clientId: config.clientId, credential: config.credential });
    });
    current.on("message", async (raw) => {
      if (socket !== current) return;
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.type === "authenticated") {
        authenticated = true;
        retryMs = 1_000;
        log("authenticated", message.clientId || "");
        emit({ type: "connection", status: "online", transportId, at: new Date().toISOString() });
        send({ type: "heartbeat", appearance: true, ...(hyprlandHost()?{hyprlandCapabilities:hyprlandCapabilities()}:{}), desktopGui: Boolean(desktopGuiAvailable()), overlayAnnotations: Boolean(overlayAnnotationsAvailable()), nativeNotifications: typeof showNotification === "function" && nativeNotificationsAvailable() === true });
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => send({ type: "heartbeat", appearance: true, ...(hyprlandHost()?{hyprlandCapabilities:hyprlandCapabilities()}:{}), desktopGui: Boolean(desktopGuiAvailable()), overlayAnnotations: Boolean(overlayAnnotationsAvailable()), nativeNotifications: typeof showNotification === "function" && nativeNotificationsAvailable() === true }), 20_000);
        clearTimeout(heartbeatTimeout);
        heartbeatTimeout = setTimeout(() => current.terminate(), 75_000);
        return;
      }
      if (message.type === "heartbeat_ack" && authenticated) {
        if (message.appearance) emit({ type: "appearance", appearance: message.appearance });
        clearTimeout(heartbeatTimeout);
        heartbeatTimeout = setTimeout(() => current.terminate(), 75_000);
        return;
      }
      if (message.type === "notification" && authenticated) {
        const ack = await receiveNotification(message);
        if (ack && socket === current) send(ack);
        return;
      }
      if (message.type !== "request" || typeof message.requestId !== "string" || !authenticated) return;
      emit({ type: "command", status: "running", action: message.action, at: new Date().toISOString() });
      try {
        const result = await execute(message.action, message.params, transportId);
        if (socket === current) send({ type: "response", requestId: message.requestId, ok: true, result });
        emit({ type: "command", status: "completed", action: message.action, at: new Date().toISOString() });
      } catch (error) {
        const result = error && typeof error === "object" && ("stdout" in error || "stderr" in error)
          ? { stdout: String(error.stdout || ""), stderr: String(error.stderr || ""), exitCode: typeof error.code === "number" ? error.code : null }
          : undefined;
        if (socket === current) send({ type: "response", requestId: message.requestId, ok: false, error: error instanceof Error ? error.message : "Action failed", result });
        emit({ type: "command", status: "error", action: message.action, at: new Date().toISOString() });
      }
    });
    current.on("close", (code, reason) => {
      log("closed", code, reason?.toString?.() || "");
      if (socket !== current) return;
      clearInterval(heartbeatTimer);
      clearTimeout(heartbeatTimeout);
      if (socket === current) socket = undefined;
      emit({ type: "connection", status: socketError || (opened && !authenticated) ? "error" : "offline", error: socketError || (opened && !authenticated ? "Authentication was not confirmed" : "") });
      if (!stopped) {
        reconnectTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(Math.round(retryMs * 1.7), 30_000);
      }
    });
    current.on("error", (error) => {
      if (socket !== current) return;
      socketError = error?.message || "Connection error";
      log("socket error", socketError);
      emit({ type: "connection", status: "error", error: socketError });
    });
  }

  connect();
  return {
    cancelComputerUse() {
      if(process.platform==="darwin")emit({type:"mac_computer_cancel"});
      for (const controller of computerUseControllers) controller.abort();
    },
    stop() {
      stopped = true;
      for (const controller of computerUseControllers) controller.abort();
      computerUseWorker?.postMessage({ type: "cancel-all" });
      terminateComputerUseWorker();
      clearTimeout(reconnectTimer);
      clearInterval(heartbeatTimer);
      clearTimeout(heartbeatTimeout);
      socket?.close();
      for (const child of running.values()) child.kill();
      running.clear();
    },
  };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--config");
  try {
    startRemoteClient({ configPath: index >= 0 ? args[index + 1] : undefined });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
