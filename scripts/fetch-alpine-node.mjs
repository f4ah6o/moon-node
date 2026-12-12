#!/usr/bin/env node
// Resolves and extracts Alpine Linux 3.24 official `nodejs` + minimal runtime shared-lib
// closure (aarch64) from APKINDEX. Cuts download from 44.4 MiB -> 25.7 MiB (-42%) and
// unpacked footprint from 123.2 MiB -> 67.9 MiB (-45%) compared to unofficial-builds.
import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const ALPINE_REPO_BASE = "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64";

const BASE_INCLUDED_PKGS = new Set([
  "musl",
  "busybox",
  "busybox-binsh",
  "alpine-baselayout",
  "alpine-keys",
  "apk-tools",
  "ca-certificates-bundle",
  "scanelf",
  "ssl_client",
]);

export function parseApkIndex(text) {
  const pkgs = new Map();
  const provides = new Map();
  let cur = {};

  const commit = () => {
    if (!cur.P) return;
    const name = cur.P;
    pkgs.set(name, {
      name,
      version: cur.V || "",
      apkSize: Number(cur.S || 0),
      installedSize: Number(cur.I || 0),
      depends: (cur.D || "").split(/\s+/).filter(Boolean),
    });
    if (!provides.has(name)) provides.set(name, name);
    for (const p of (cur.p || "").split(/\s+/).filter(Boolean)) {
      const key = p.split("=")[0];
      if (!provides.has(key)) provides.set(key, name);
    }
    cur = {};
  };

  for (const line of text.split(/\r?\n/)) {
    if (!line) {
      commit();
    } else {
      const idx = line.indexOf(":");
      if (idx > 0) cur[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  commit();
  return { pkgs, provides };
}

export function resolveClosure(index, rootPkg = "nodejs", skipSet = BASE_INCLUDED_PKGS) {
  const { pkgs, provides } = index;
  const visited = new Set(skipSet);
  const queue = [rootPkg];
  const resolved = [];

  while (queue.length > 0) {
    const raw = queue.shift();
    if (!raw || raw.startsWith("!")) continue;
    const dep = raw.split(/[=<>~]/)[0];
    const pkgName = provides.get(dep);
    if (!pkgName || visited.has(pkgName)) continue;
    visited.add(pkgName);
    const meta = pkgs.get(pkgName);
    if (!meta) continue;
    resolved.push(meta);
    for (const nextDep of meta.depends) queue.push(nextDep);
  }
  return resolved;
}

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
    headers: { "User-Agent": "moon-node-apk/0.1" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed (${url}): HTTP ${resp.status}`);
  }
  await pipeline(Readable.fromWeb(resp.body), createWriteStream(dest));
}

export async function prepareAlpineApkNode({
  cacheDir = fileURLToPath(new URL("../.cache/alpine-node/", import.meta.url)),
  repoBase = ALPINE_REPO_BASE,
  rootPkg = "nodejs",
} = {}) {
  const apksDir = join(cacheDir, "apks");
  const rootfsDir = join(cacheDir, "rootfs");
  await mkdir(apksDir, { recursive: true });

  const indexTar = join(cacheDir, "APKINDEX.tar.gz");
  const indexTxt = join(cacheDir, "APKINDEX");
  if (!(await fileExists(indexTxt))) {
    await downloadFile(`${repoBase}/APKINDEX.tar.gz`, indexTar);
    execFileSync("tar", ["-xzf", indexTar, "-C", cacheDir, "APKINDEX"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
  }

  const index = parseApkIndex(await readFile(indexTxt, "utf8"));
  const packages = resolveClosure(index, rootPkg);
  const nodeMeta = packages.find((p) => p.name === rootPkg);
  if (!nodeMeta) throw new Error(`Package '${rootPkg}' not found in Alpine APKINDEX`);

  const marker = join(rootfsDir, ".moon-node-ready");
  if (!(await fileExists(marker))) {
    await rm(rootfsDir, { recursive: true, force: true });
    await mkdir(rootfsDir, { recursive: true });
    for (const pkg of packages) {
      const filename = `${pkg.name}-${pkg.version}.apk`;
      const dest = join(apksDir, filename);
      if (!(await fileExists(dest))) {
        await downloadFile(`${repoBase}/${filename}`, dest);
      }
      execFileSync(
        "tar",
        [
          "-xzf",
          dest,
          "-C",
          rootfsDir,
          "--exclude=.SIGN.*",
          "--exclude=.PKGINFO",
          "--exclude=.post-*",
          "--exclude=.pre-*",
          "--exclude=.trigger",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
    }
    const { writeFile } = await import("node:fs/promises");
    await writeFile(marker, `${nodeMeta.version}\n`);
  }

  return {
    rootfsDir,
    packages,
    nodeVersion: `v${nodeMeta.version.split("-")[0]}`,
    totalApkBytes: packages.reduce((s, p) => s + p.apkSize, 0),
    totalInstalledBytes: packages.reduce((s, p) => s + p.installedSize, 0),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const res = await prepareAlpineApkNode();
  console.log(
    `Prepared Alpine ${res.nodeVersion} (${res.packages.length} pkgs): ` +
      `apk=${(res.totalApkBytes / 1048576).toFixed(2)} MiB, ` +
      `installed=${(res.totalInstalledBytes / 1048576).toFixed(2)} MiB -> ${res.rootfsDir}`,
  );
}
