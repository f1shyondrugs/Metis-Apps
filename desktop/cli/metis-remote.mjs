#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { startRemoteClient } from "../src/device/client.mjs";

const require = createRequire(import.meta.url);
const { enroll, fetchPairingSnapshot, validatePairing } = require("../src/main/device-pairing.cjs");
const { version } = require("../package.json");
const usage = `Metis Remote Client ${version} (Linux CLI)
  metis-remote pair https://your-metis-server [--stdin]
  metis-remote run
  metis-remote status
  metis-remote --version

Run as an unprivileged user. Pairing requires a User code from Remote Devices.
This mode does not provide desktop capture, overlays or desktop notifications.`;

function profile() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const dir = path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config"), "metis-remote");
  return { dir, file: path.join(dir, "pairing.json") };
}

function checkPrivate(info, label) {
  if (info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw Error(`${label} must be owned by this user and inaccessible to other users.`);
  }
}

function ensureProfile(dir, create = false) {
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) throw Error("No private Metis CLI profile found. Run metis-remote pair first.");
  checkPrivate(stat, "Profile directory");
}

function readPairing({ dir, file }) {
  ensureProfile(dir);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16_384) throw Error("Invalid pairing file.");
    checkPrivate(stat, "Pairing file");
    const config = validatePairing(JSON.parse(fs.readFileSync(fd, "utf8")));
    if (config.permissionMode !== "user") throw Error("The CLI supports User pairings only.");
    return config;
  } finally { fs.closeSync(fd); }
}

async function tokenFromStdin() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk.toString();
    if (input.length > 514) throw Error("Invalid pairing code.");
    const newline = input.indexOf("\n");
    if (newline >= 0) return input.slice(0, newline).trim();
  }
  return input.trim();
}

function tokenFromTerminal() {
  const tty = process.stdin;
  if (!tty.isTTY) throw Error("Use a terminal, or pass --stdin to read the code from a private input stream.");
  return new Promise((resolve, reject) => {
    let code = "";
    const wasRaw = tty.isRaw;
    const finish = (error) => {
      tty.off("data", receive);
      tty.off("end", cancelled);
      process.off("SIGTERM", cancelled);
      tty.setRawMode(Boolean(wasRaw));
      tty.pause();
      process.stderr.write("\n");
      if (error) reject(error); else resolve(code.trim());
    };
    const cancelled = () => finish(Error("Pairing cancelled."));
    const receive = (chunk) => {
      for (const char of chunk.toString()) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003" || char === "\u0004") return cancelled();
        if (char === "\u007f" || char === "\b") { code = code.slice(0, -1); continue; }
        if (code.length >= 512) return finish(Error("Invalid pairing code."));
        if (char >= " " && char <= "~") code += char;
      }
    };
    process.stderr.write("Metis User pairing code (hidden): ");
    tty.setRawMode(true);
    tty.on("data", receive);
    tty.once("end", cancelled);
    process.once("SIGTERM", cancelled);
    tty.resume();
  });
}

async function main(args) {
  if (args.length === 0 || args[0] === "--help") { console.log(usage); return; }
  if (args.length === 1 && args[0] === "--version") { console.log(version); return; }
  if (process.platform !== "linux") throw Error("This CLI package is for Linux.");
  if (process.getuid() === 0) throw Error("Run the remote client as a regular Linux user, not root.");
  const { dir, file } = profile();
  const [action, server, inputFlag] = args;
  if (action === "pair" && server && args.length <= 3 && (!inputFlag || inputFlag === "--stdin")) {
    ensureProfile(dir, true);
    // Pair exactly once; two invocations must not spend separate codes on the same profile.
    const lock = path.join(dir, ".pairing-lock");
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if (error.code === "EEXIST") throw Error("A pairing is in progress or was interrupted. Check the existing profile before retrying.");
      throw error;
    }
    const temporary = path.join(lock, randomUUID());
    try {
      if (fs.lstatSync(file, { throwIfNoEntry: false })) throw Error("This profile is already paired. It was not overwritten.");
      const token = await (inputFlag ? tokenFromStdin() : tokenFromTerminal());
      const hostname = os.hostname();
      const config = await enroll({ server, token }, {
        name: hostname + " (CLI)", hostname, architecture: process.arch, os: `${process.platform} ${os.release()}`,
        version, desktopAvailable: false,
      }, { authorize(mode) {
        if (mode !== "user") throw Error("Create a User pairing code for an unprivileged CLI client.");
      } });
      fs.writeFileSync(temporary, JSON.stringify(config) + "\n", { mode: 0o600, flag: "wx" });
      fs.linkSync(temporary, file);
      console.log("Paired with " + config.server + ". Run metis-remote run to connect.");
    } finally {
      if (fs.lstatSync(temporary, { throwIfNoEntry: false })) fs.unlinkSync(temporary);
      fs.rmdirSync(lock);
    }
    return;
  }
  if (args.length !== 1 || !["run", "status"].includes(action)) throw Error(usage);
  const config = readPairing({ dir, file });
  if (action === "status") {
    const { client } = await fetchPairingSnapshot(config);
    console.log(JSON.stringify({ server: config.server, id: client.id, status: client.status, permissionMode: config.permissionMode }));
    return;
  }
  let previousStatus;
  const running = startRemoteClient({
    config, configPath: file,
    logEvent: () => {}, // The CLI reports coarse connection status without remote strings or credentials.
    onEvent(event) {
      if (event.type !== "connection" || event.status === previousStatus) return;
      previousStatus = event.status;
      console.log("Metis Remote Client: " + event.status);
    },
  });
  const stop = () => running.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    // Network/parser errors may contain arbitrary text. Pairing helpers already use local error messages.
    console.error(error instanceof SyntaxError ? "Invalid local pairing data or server response." : error.message);
    process.exitCode = 1;
  });
}
