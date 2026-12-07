const fs = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const root = path.join(__dirname, "..");
const { version } = require("../package.json");
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Invalid desktop release version");
const expectedWs = require("../package-lock.json").packages["node_modules/ws"].version;
const wsRoot = path.dirname(require.resolve("ws/package.json"));
if (require(path.join(wsRoot, "package.json")).version !== expectedWs) throw Error("Install the locked desktop dependencies with npm ci.");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "metis-remote-cli-"));
try {
  const stage = path.join(temp, "metis-remote-cli");
  for (const file of [
    "cli/metis-remote.mjs", "cli/README.md", "LICENSE", "policy.cjs",
    "src/main/device-pairing.cjs", "src/device/client.mjs", "src/device/notification-client.mjs",
  ]) {
    const dest = path.join(stage, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, file), dest);
  }
  fs.mkdirSync(path.join(stage, "node_modules"));
  fs.cpSync(wsRoot, path.join(stage, "node_modules/ws"), { recursive: true });
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ version, private: true }) + "\n");
  fs.symlinkSync("cli/metis-remote.mjs", path.join(stage, "metis-remote"));
  fs.chmodSync(path.join(stage, "cli/metis-remote.mjs"), 0o755);
  const nodeVersion = execFileSync(process.execPath, [path.join(stage, "metis-remote"), "--version"], { encoding: "utf8" }).trim();
  if (nodeVersion !== version) throw Error("CLI archive smoke test failed");
  const dest = path.resolve(process.argv[2] || path.join(root, "dist"));
  fs.mkdirSync(dest, { recursive: true });
  const archive = path.join(dest, "Metis-Remote-Client-CLI-linux.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", temp, "metis-remote-cli"]);
  const hash = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(`${archive}.sha256`, `${hash}  ${path.basename(archive)}\n`);
  console.log(archive);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
