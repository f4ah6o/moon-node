#!/usr/bin/env node
// Builds a read-only `moon-node.erofs` image (Alpine 3.24 + slim Alpine official nodejs +
// Hono + Rust N-API oxlint/oxfmt + /opt/moon-node/{node,accel.cjs,zygote.cjs,vp.cjs})
// using `mkfs.erofs -zlz4hc,9 -L kwroot` so binaries stay on the read-only block device
// instead of consuming guest tmpfs RAM inside VM snapshots.
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PRELOAD_ACCEL_SOURCE, VP_CLI_SOURCE, ZYGOTE_SERVER_SOURCE } from "../src/runtime.mjs";
import { prepareAlpineApkNode } from "./fetch-alpine-node.mjs";
import { prepareDemoPackages } from "./fetch-demo-packages.mjs";
import { prepareGuestNode, verifiedAlpineImage } from "./node-probe.mjs";

const args = process.argv.slice(2);
let source = "alpine-apk";
let outPath = resolve("dist/moon-node.erofs");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--source" && args[i + 1]) source = args[++i];
  else if (!args[i].startsWith("-")) outPath = resolve(args[i]);
}

async function extractBaseErofs(alpineErofs, rootDir, workDir) {
  // Prefer kernel loopback EROFS mount when available: erofs-utils 1.7.1 `fsck.erofs --extract`
  // fails on packed-inode images (`failed to verify packed file`).
  const mntDir = join(workDir, "mnt");
  await mkdir(mntDir, { recursive: true });
  await mkdir(rootDir, { recursive: true });
  let mounted = false;
  try {
    execFileSync("sudo", ["mount", "-t", "erofs", "-o", "loop,ro", alpineErofs, mntDir], {
      stdio: "inherit",
    });
    mounted = true;
    execFileSync("sudo", ["cp", "-a", `${mntDir}/.`, rootDir], { stdio: "inherit" });
    const uid = process.getuid();
    const gid = process.getgid();
    execFileSync("sudo", ["chown", "-R", `${uid}:${gid}`, rootDir], { stdio: "inherit" });
    execFileSync("chmod", ["-R", "u+w", rootDir], { stdio: "inherit" });
  } catch (err) {
    if (mounted) throw err;
    console.warn("Loopback EROFS mount unavailable; falling back to fsck.erofs --extract");
    execFileSync("fsck.erofs", [`--extract=${rootDir}`, "--overwrite", "--no-preserve", alpineErofs], {
      stdio: "inherit",
    });
  } finally {
    if (mounted) {
      execFileSync("sudo", ["umount", mntDir], { stdio: "inherit" });
    }
  }
}

const alpineErofs = await verifiedAlpineImage();
const work = await mkdtemp(join(tmpdir(), "moon-node-erofs-"));
const rootDir = join(work, "rootfs");
try {
  console.log(`Extracting base Alpine EROFS -> ${rootDir}`);
  await extractBaseErofs(alpineErofs, rootDir, work);

  const optDir = join(rootDir, "opt", "moon-node");
  await mkdir(optDir, { recursive: true });

  if (source === "alpine-apk") {
    const apkAssets = await prepareAlpineApkNode();
    console.log(
      `Injecting Alpine official ${apkAssets.nodeVersion} (${apkAssets.packages.length} pkgs, ` +
        `${(apkAssets.totalInstalledBytes / 1048576).toFixed(2)} MiB installed)`,
    );
    execFileSync("cp", ["-a", "--remove-destination", `${apkAssets.rootfsDir}/.`, rootDir], {
      stdio: "inherit",
    });
    await rm(join(rootDir, ".moon-node-ready"), { force: true });
    // Symlink /opt/moon-node/node -> /usr/bin/node to avoid duplicating the 47 MiB binary
    await rm(join(optDir, "node"), { force: true });
    await symlink("/usr/bin/node", join(optDir, "node"));
  } else {
    const { nodePath, libgccPath } = await prepareGuestNode({ strip: true });
    await copyFile(nodePath, join(optDir, "node"));
    await chmod(join(optDir, "node"), 0o755);
    await copyFile(libgccPath, join(optDir, "libgcc_s.so.1"));
  }

  // Bake lightweight demo packages (Hono + Rust N-API oxlint/oxfmt) into read-only EROFS
  const demoAssets = await prepareDemoPackages();
  console.log(
    `Injecting demo packages (${demoAssets.packages.map((p) => `${p.id}@${p.version}`).join(", ")}, ` +
      `${(demoAssets.totalTgzBytes / 1048576).toFixed(2)} MiB tgz)`,
  );
  execFileSync("cp", ["-a", "--remove-destination", `${demoAssets.outDir}/.`, optDir], {
    stdio: "inherit",
  });
  await rm(join(optDir, ".demo-pkgs-ready"), { force: true });

  await writeFile(join(optDir, "accel.cjs"), PRELOAD_ACCEL_SOURCE);
  await writeFile(join(optDir, "zygote.cjs"), ZYGOTE_SERVER_SOURCE);
  await writeFile(join(optDir, "vp.cjs"), VP_CLI_SOURCE);
  await chmod(join(optDir, "vp.cjs"), 0o755);

  const localBin = join(rootDir, "usr", "local", "bin");
  await mkdir(localBin, { recursive: true });
  await writeFile(
    join(localBin, "vp"),
    "#!/bin/sh\nexec /opt/moon-node/node /opt/moon-node/vp.cjs \"$@\"\n",
  );
  await chmod(join(localBin, "vp"), 0o755);

  await mkdir(dirname(outPath), { recursive: true });
  console.log(`Packing read-only moon-node.erofs (lz4hc,9, --all-root, -L kwroot) -> ${outPath}`);
  execFileSync("mkfs.erofs", ["-zlz4hc,9", "--all-root", "-L", "kwroot", outPath, rootDir], {
    stdio: "inherit",
  });

  const st = await stat(outPath);
  console.log(`Built ${outPath} (${(st.size / 1048576).toFixed(2)} MiB)`);
} finally {
  await rm(work, { recursive: true, force: true });
}
