#!/usr/bin/env node
// Downloads & caches the lightweight demo packages baked into `moon-node.erofs`:
//   - hono@5.0.2 (168 KiB tgz, pure JS, zero dependencies)
//   - @oxlint/linux-arm64-musl@1.43.0 (4.77 MiB tgz, real Rust N-API addon)
//   - @oxfmt/linux-arm64-musl@0.28.0 (2.52 MiB tgz, real Rust N-API addon)
import { execFileSync } from "node:child_process";
import { access, copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const DEMO_PACKAGES = [
  {
    id: "hono",
    version: "5.0.2",
    url: "https://registry.npmjs.org/hono/-/hono-5.0.2.tgz",
  },
  {
    id: "oxlint",
    version: "1.43.0",
    url: "https://registry.npmjs.org/@oxlint/linux-arm64-musl/-/linux-arm64-musl-1.43.0.tgz",
  },
  {
    id: "oxfmt",
    version: "0.28.0",
    url: "https://registry.npmjs.org/@oxfmt/linux-arm64-musl/-/linux-arm64-musl-0.28.0.tgz",
  },
];

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function downloadFile(url, dest) {
  const resp = await fetch(url, {
    headers: { "User-Agent": "moon-node-demo-pkgs/0.1" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed (${url}): HTTP ${resp.status}`);
  }
  await pipeline(Readable.fromWeb(resp.body), createWriteStream(dest));
}

export async function prepareDemoPackages({
  cacheDir = fileURLToPath(new URL("../.cache/demo-pkgs/", import.meta.url)),
} = {}) {
  const tgzDir = join(cacheDir, "tgz");
  const outDir = join(cacheDir, "opt-moon-node");
  const marker = join(outDir, ".demo-pkgs-ready");
  const expectedStamp = DEMO_PACKAGES.map((p) => `${p.id}@${p.version}`).join(",");

  await mkdir(tgzDir, { recursive: true });
  if (!(await fileExists(marker))) {
    await rm(outDir, { recursive: true, force: true });
    await mkdir(join(outDir, "node_modules", "hono"), { recursive: true });

    for (const pkg of DEMO_PACKAGES) {
      const tgzPath = join(tgzDir, `${pkg.id}-${pkg.version}.tgz`);
      if (!(await fileExists(tgzPath))) {
        await downloadFile(pkg.url, tgzPath);
      }
      if (pkg.id === "hono") {
        execFileSync("tar", ["-xzmf", tgzPath, "--strip-components=1", "-C", join(outDir, "node_modules", "hono")]);
      } else {
        const tmpDir = join(cacheDir, `.extract-${pkg.id}`);
        await rm(tmpDir, { recursive: true, force: true });
        await mkdir(tmpDir, { recursive: true });
        execFileSync("tar", ["-xzmf", tgzPath, "--strip-components=1", "-C", tmpDir]);
        const nodeFile = `${pkg.id}.linux-arm64-musl.node`;
        await copyFile(join(tmpDir, nodeFile), join(outDir, nodeFile));
        await rm(tmpDir, { recursive: true, force: true });
      }
    }
    await writeFile(marker, `${expectedStamp}\n`);
  }

  let totalTgzBytes = 0;
  for (const pkg of DEMO_PACKAGES) {
    const tgzPath = join(tgzDir, `${pkg.id}-${pkg.version}.tgz`);
    if (await fileExists(tgzPath)) {
      totalTgzBytes += (await stat(tgzPath)).size;
    }
  }

  return {
    outDir,
    packages: DEMO_PACKAGES,
    totalTgzBytes,
  };
}
