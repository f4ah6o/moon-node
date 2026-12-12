#!/usr/bin/env node
// Builds a read-only `moon-node.erofs` image (Alpine 3.24 + slim Alpine official nodejs +
// /opt/moon-node/{node,accel.cjs,zygote.cjs}) using `erofs-utils` (`fsck.erofs` +
// `mkfs.erofs -zlz4hc,9`) so `node` stays on the read-only block device instead of
// consuming guest tmpfs RAM inside VM snapshots.
import { execFileSync } from "node:child_process";
import { chmod, copyFile, cp, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PRELOAD_ACCEL_SOURCE, ZYGOTE_SERVER_SOURCE } from "../src/runtime.mjs";
import { prepareAlpineApkNode } from "./fetch-alpine-node.mjs";
import { prepareGuestNode, verifiedAlpineImage } from "./node-probe.mjs";

const args = process.argv.slice(2);
let source = "alpine-apk";
let outPath = resolve("dist/moon-node.erofs");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--source" && args[i + 1]) source = args[++i];
  else if (!args[i].startsWith("-")) outPath = resolve(args[i]);
}

const alpineErofs = await verifiedAlpineImage();
const work = await mkdtemp(join(tmpdir(), "moon-node-erofs-"));
const rootDir = join(work, "rootfs");
try {
  await mkdir(rootDir, { recursive: true });
  console.log(`Extracting base Alpine EROFS -> ${rootDir}`);
  execFileSync("fsck.erofs", [`--extract=${rootDir}`, alpineErofs], { stdio: "inherit" });

  const optDir = join(rootDir, "opt", "moon-node");
  await mkdir(optDir, { recursive: true });

  if (source === "alpine-apk") {
    const apkAssets = await prepareAlpineApkNode();
    console.log(
      `Injecting Alpine official ${apkAssets.nodeVersion} (${apkAssets.packages.length} pkgs, ` +
        `${(apkAssets.totalInstalledBytes / 1048576).toFixed(2)} MiB installed)`,
    );
    await cp(apkAssets.rootfsDir, rootDir, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: (src) => !src.endsWith(".moon-node-ready"),
    });
    // Symlink /opt/moon-node/node -> /usr/bin/node to avoid duplicating the 47 MiB binary
    await rm(join(optDir, "node"), { force: true });
    await symlink("/usr/bin/node", join(optDir, "node"));
  } else {
    const { nodePath, libgccPath } = await prepareGuestNode({ strip: true });
    await copyFile(nodePath, join(optDir, "node"));
    await chmod(join(optDir, "node"), 0o755);
    await copyFile(libgccPath, join(optDir, "libgcc_s.so.1"));
  }

  await writeFile(join(optDir, "accel.cjs"), PRELOAD_ACCEL_SOURCE);
  await writeFile(join(optDir, "zygote.cjs"), ZYGOTE_SERVER_SOURCE);

  await mkdir(dirname(outPath), { recursive: true });
  console.log(`Packing read-only moon-node.erofs (lz4hc,9, --all-root) -> ${outPath}`);
  execFileSync("mkfs.erofs", ["-zlz4hc,9", "--all-root", outPath, rootDir], { stdio: "inherit" });

  const st = await stat(outPath);
  console.log(`Built ${outPath} (${(st.size / 1048576).toFixed(2)} MiB)`);
} finally {
  await rm(work, { recursive: true, force: true });
}
