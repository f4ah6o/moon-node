#!/usr/bin/env node
// Builds a read-only `moon-node.erofs` image (Alpine 3.24 + stripped aarch64 Node.js +
// libgcc_s.so.1 + /opt/moon-node/{accel.cjs,zygote.cjs}) using `erofs-utils`
// (`fsck.erofs` + `mkfs.erofs -zlz4hc,9`) so `node` stays on the read-only block
// device instead of consuming guest tmpfs RAM inside VM snapshots.
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PRELOAD_ACCEL_SOURCE, ZYGOTE_SERVER_SOURCE } from "../src/runtime.mjs";
import { prepareGuestNode, verifiedAlpineImage } from "./node-probe.mjs";

const outPath = resolve(process.argv[2] || "dist/moon-node.erofs");
const alpineErofs = await verifiedAlpineImage();
const { nodePath, libgccPath } = await prepareGuestNode({ strip: true });

const work = await mkdtemp(join(tmpdir(), "moon-node-erofs-"));
const rootDir = join(work, "rootfs");
try {
  await mkdir(rootDir, { recursive: true });
  console.log(`Extracting base Alpine EROFS -> ${rootDir}`);
  execFileSync("fsck.erofs", [`--extract=${rootDir}`, alpineErofs], { stdio: "inherit" });

  const optDir = join(rootDir, "opt", "moon-node");
  await mkdir(optDir, { recursive: true });
  await copyFile(nodePath, join(optDir, "node"));
  await chmod(join(optDir, "node"), 0o755);
  await copyFile(libgccPath, join(optDir, "libgcc_s.so.1"));
  await writeFile(join(optDir, "accel.cjs"), PRELOAD_ACCEL_SOURCE);
  await writeFile(join(optDir, "zygote.cjs"), ZYGOTE_SERVER_SOURCE);

  await mkdir(dirname(outPath), { recursive: true });
  console.log(`Packing read-only moon-node.erofs (lz4hc,9) -> ${outPath}`);
  execFileSync("mkfs.erofs", ["-zlz4hc,9", outPath, rootDir], { stdio: "inherit" });

  const st = await stat(outPath);
  console.log(`Built ${outPath} (${(st.size / 1048576).toFixed(2)} MiB)`);
} finally {
  await rm(work, { recursive: true, force: true });
}
