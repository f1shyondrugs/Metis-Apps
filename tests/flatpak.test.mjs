import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { unixComputerUse } from "../desktop/src/native/computer-use-unix.mjs";

const require = createRequire(import.meta.url);
const { setDesktopAutostart } = require("../desktop/platform.cjs");
const { createFlatpakHook } = require("../desktop/src/main/flatpak-hook.cjs");

test("Flatpak desktop control runs X11 tools on the host", async () => {
  const calls = [];
  const env = { DISPLAY: ":0", XDG_SESSION_TYPE: "x11", FLATPAK_ID: "ai.metis.remoteclient" };
  await unixComputerUse({ operation: "status" }, { platform: "linux", env, run: async (file, args) => {
    calls.push([file, ...args]);
    return { stdout: "" };
  } });
  assert.deepEqual(calls[0], ["flatpak-spawn", "--host", "--watch-bus", "xdotool", "getdisplaygeometry"]);
  assert.ok(calls.every(call => call[0] === "flatpak-spawn"));
});

test("Flatpak start at login writes a host autostart entry", { skip: process.platform !== "linux" }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "metis-flatpak-home-"));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FLATPAK_ID: process.env.FLATPAK_ID };
  try {
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, "sandbox"), FLATPAK_ID: "ai.metis.remoteclient" });
    assert.equal(setDesktopAutostart({ isPackaged: true }, true), true);
    const entry = await readFile(path.join(home, ".config", "autostart", "metis-ai-remote-client.desktop"), "utf8");
    assert.match(entry, /^Exec=flatpak run ai\.metis\.remoteclient$/m);
    assert.equal(setDesktopAutostart({ isPackaged: true }, false), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await rm(home, { recursive: true, force: true });
  }
});

test("Flatpak keyboard hook runs in a child without zypak's preload", () => {
  const started = [];
  const start = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), { killed: false, kill() { this.killed = true; } });
    started.push({ file, options, child });
    return child;
  };
  const { uIOhook, UiohookKey } = createFlatpakHook({ start, env: { LD_PRELOAD: "libzypak.so", DISPLAY: ":0" } });
  const seen = [];
  uIOhook.on("keydown", event => seen.push(event.keycode));
  uIOhook.on("failed", cause => seen.push(cause.message));
  uIOhook.start();
  uIOhook.start();
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].options.env, { DISPLAY: ":0", ELECTRON_RUN_AS_NODE: "1" });
  started[0].child.emit("message", { keys: { M: 50 } });
  started[0].child.emit("message", { name: "keydown", event: { keycode: 50 } });
  started[0].child.emit("message", { name: "failed", event: {} });
  assert.equal(UiohookKey.M, 50);
  uIOhook.stop();
  assert.equal(started[0].child.killed, true);
  started[0].child.emit("exit", null);
  assert.deepEqual(seen, [50], "an intentional stop is not reported as a failure");
  uIOhook.start();
  started[1].child.emit("exit", 1);
  assert.deepEqual(seen, [50, "Keyboard hook process ended with code 1."]);
});
