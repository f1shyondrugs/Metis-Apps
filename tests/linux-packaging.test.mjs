import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { default: afterPack } = await import(new URL("../desktop/build/linux-after-pack.cjs", import.meta.url));

test("desktop syntax check covers packaging hooks but skips generated output", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-packaging-check-"));
  try {
    for (const name of ["build", "dist"]) await mkdir(path.join(directory, name));
    const source = path.join(directory, "build", "linux-after-pack.cjs");
    await writeFile(source, "module.exports = () => {};");
    await writeFile(path.join(directory, "dist", "generated.cjs"), "const = invalid;");
    const check = fileURLToPath(new URL("../desktop/scripts/check.cjs", import.meta.url));
    const runCheck = () => spawnSync(process.execPath, [check], {
      cwd: directory, encoding: "utf8", timeout: 10_000,
    });
    const valid = runCheck();
    assert.ifError(valid.error);
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /CHECK_OK/);

    await writeFile(source, "const = invalid;");
    const invalid = runCheck();
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 1, "a malformed tracked packaging hook must fail the syntax check");
    assert.match(invalid.stderr, /linux-after-pack\.cjs/);
    assert.match(invalid.stderr, /SyntaxError/);
    assert.doesNotMatch(invalid.stdout, /CHECK_OK/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function run(file, env) {
  return new Promise((resolve) => {
    const child = spawn(file, [], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("afterPack puts the preflight in front of the packaged Electron executable", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-appimage-hook-"));
  try {
    const executable = path.join(directory, "metis-ai-remote-client");
    await writeFile(executable, "#!/bin/sh\nexit 99\n");
    await chmod(executable, 0o755);
    await afterPack({ electronPlatformName: "linux", appOutDir: directory, packager: { executableName: "metis-ai-remote-client" } });
    assert.equal((await readFile(`${executable}.real`, "utf8")).includes("exit 99"), true);
    const result = await run(executable, { DISPLAY: "", WAYLAND_DISPLAY: "" });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /headless Linux host/);
    assert.match(result.stderr, /install\/remote-client\.sh/);
    assert.match(result.stderr, /--enrollment-token/);
    assert.match(result.stderr, /Electron ELF was not started/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the linux hook is not applied to non-Linux packages", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-appimage-hook-skip-"));
  try {
    const executable = path.join(directory, "metis-ai-remote-client");
    await (await import("node:fs/promises")).writeFile(executable, "binary");
    await afterPack({ electronPlatformName: "darwin", appOutDir: directory, packager: { executableName: "metis-ai-remote-client" } });
    assert.equal((await readFile(executable, "utf8")), "binary");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the linux hook leaves the Electron ELF in place for a Flatpak", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-flatpak-hook-"));
  try {
    const executable = path.join(directory, "metis-ai-remote-client");
    await writeFile(executable, "binary");
    const context = { electronPlatformName: "linux", appOutDir: directory, packager: { executableName: "metis-ai-remote-client" } };
    await afterPack({ ...context, targets: [{ name: "flatpak" }] });
    assert.equal(await readFile(executable, "utf8"), "binary");
    await assert.rejects(afterPack({ ...context, targets: [{ name: "AppImage" }, { name: "flatpak" }] }), /build:flatpak/);
    assert.equal(await readFile(executable, "utf8"), "binary");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("AppImage dependency diagnostics select available t64 packages and print real newlines", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-appimage-libraries-"));
  try {
    const executable = path.join(directory, "metis-ai-remote-client");
    await writeFile(executable, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const bin = path.join(directory, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "id"), "#!/bin/sh\necho 1000\n", { mode: 0o755 });
    await writeFile(path.join(bin, "ldd"), "#!/bin/sh\necho 'libasound.so.2 => not found'\necho 'libunknown.so.1 => not found'\n", { mode: 0o755 });
    await writeFile(path.join(bin, "apt-cache"), '#!/bin/sh\nif [ "$2" = libasound2t64 ]; then echo "Candidate: 1.2.11"; else echo "Candidate: (none)"; fi\n', { mode: 0o755 });
    await afterPack({ electronPlatformName: "linux", appOutDir: directory, packager: { executableName: "metis-ai-remote-client" } });
    const result = await run(executable, { DISPLAY: ":99", PATH: bin + ":" + process.env.PATH });
    assert.equal(result.code, 3);
    assert.match(result.stderr, /install -y libasound2t64/);
    assert.match(result.stderr, /No available package mapping for: libunknown\.so\.1/);
    assert.doesNotMatch(result.stderr, /\\n/);
    assert.match(result.stderr, /Electron ELF was not started/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the wrapper resolves its directory through a symlink", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-wrapper-symlink-"));
  try {
    const executable = path.join(directory, "metis-ai-remote-client");
    const bin = path.join(directory, "bin");
    await mkdir(bin);
    await writeFile(executable, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    await writeFile(path.join(bin, "id"), "#!/bin/sh\necho 1000\n", { mode: 0o755 });
    await writeFile(path.join(bin, "ldd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await afterPack({ electronPlatformName: "linux", appOutDir: directory, packager: { executableName: "metis-ai-remote-client" } });
    const link = path.join(bin, "metis-ai-remote-client");
    await symlink(executable, link);
    const result = await run(link, { DISPLAY: ":99", APPDIR: "", PATH: bin + ":" + process.env.PATH });
    assert.equal(result.code, 42, result.stderr);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing libraries on Arch print a pacman command", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "metis-wrapper-arch-"));
  try {
    const executable = path.join(directory, "metis-ai-remote-client");
    const bin = path.join(directory, "bin");
    await mkdir(bin);
    await writeFile(executable, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    await writeFile(path.join(bin, "id"), "#!/bin/sh\necho 1000\n", { mode: 0o755 });
    await writeFile(path.join(bin, "ldd"), "#!/bin/sh\necho 'libnss3.so => not found'\n", { mode: 0o755 });
    await writeFile(path.join(bin, "pacman"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    for (const tool of ["env", "bash", "dirname", "readlink", "awk"]) {
      const { stdout } = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
      await symlink(stdout.trim(), path.join(bin, tool));
    }
    await afterPack({ electronPlatformName: "linux", appOutDir: directory, packager: { executableName: "metis-ai-remote-client" } });
    // No apt-cache on PATH, as on Arch.
    const result = await run(executable, { DISPLAY: ":99", APPDIR: "", PATH: bin });
    assert.equal(result.code, 3, result.stderr);
    assert.match(result.stderr, /libnss3\.so/);
    assert.match(result.stderr, /pacman -S --needed .*nss/);
    assert.doesNotMatch(result.stderr, /apt-get/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
