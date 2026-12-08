/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

fs.mkdirSync(path.join(__dirname, "assets"), { recursive: true });
for (const file of ["notification-client.mjs", "client.mjs", "computer-use.mjs", "computer-use-worker.mjs", "computer-use-unix.mjs", "hyprland-session.mjs", "hyprland-input.mjs", "metis-desktop-helper.swift"]) {
  const kind = ["client.mjs", "notification-client.mjs"].includes(file) ? "device" : "native";
  fs.copyFileSync(path.join(__dirname, "src", kind, file), path.join(__dirname, file));
}
if (process.platform === "linux" && (process.env.HYPRLAND_INSTANCE_SIGNATURE || process.env.XDG_CURRENT_DESKTOP?.toLowerCase().split(":").includes("hyprland"))) {
  const built = spawnSync("sh",[path.join(__dirname,"build/build-hypr-lock.sh"),path.join(__dirname,"metis-hypr-lock")],{encoding:"utf8"});
  if (built.status !== 0) console.warn("Native Hyprland lock notifier unavailable:", built.stderr || built.error?.message);
}
if (process.platform === "darwin") {
  const windowHelper = spawnSync("xcrun", ["swiftc", "-O", "-parse-as-library",
    path.join(__dirname, "src/native/metis-window.swift"), "-o", path.join(__dirname, "metis-window")], { encoding: "utf8" });
  if (windowHelper.status !== 0) throw new Error(windowHelper.stderr || "macOS window helper failed to compile");
  const compiled = spawnSync("xcrun", ["swiftc", "-O", "-emit-library", "-module-name", "MetisDesktop",
    path.join(__dirname, "metis-desktop-helper.swift"), "-o", path.join(__dirname, "libmetisdesktop.dylib")], { encoding: "utf8" });
  if (compiled.status !== 0) {
    throw new Error(compiled.stderr || compiled.stdout || "macOS desktop library failed to compile");
  }
}
