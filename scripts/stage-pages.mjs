#!/usr/bin/env node
// Stages the static GitHub Pages bundle into `dist/site/`:
//   dist/site/index.html, app.mjs, coi-serviceworker.js
//   dist/site/src/{runtime.mjs,node-sqlite-adapter.mjs,unwasm-kernel-host.mjs}
//   dist/site/vendor/unkernel/{dist,LICENSE,LICENSE-MIT,THIRD-PARTY.md}
//   dist/site/vendor/unwasm-kernel/{index.mjs,chunk_*.mjs,data.bin,custom/,manifest.json}
//   dist/site/assets/{moon-node.erofs,node-zygote.snap.gz,report.json,moonbit-sqlite.mjs,hono/}
import { access, cp, mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { prepareDemoPackages } from "./fetch-demo-packages.mjs";

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

const siteDir = resolve("dist/site");
const unkernelDir = resolve("node_modules/unkernel");

await rm(siteDir, { recursive: true, force: true });
await mkdir(join(siteDir, "src"), { recursive: true });
await mkdir(join(siteDir, "assets"), { recursive: true });
await mkdir(join(siteDir, "vendor/unkernel"), { recursive: true });

await cp(resolve("web"), siteDir, { recursive: true });
await cp(resolve("src/runtime.mjs"), join(siteDir, "src/runtime.mjs"));
await cp(resolve("src/node-sqlite-adapter.mjs"), join(siteDir, "src/node-sqlite-adapter.mjs"));
await cp(resolve("src/unwasm-kernel-host.mjs"), join(siteDir, "src/unwasm-kernel-host.mjs"));

for (const entry of ["dist", "LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) {
  await cp(join(unkernelDir, entry), join(siteDir, "vendor/unkernel", entry), { recursive: true });
}

// Stage optional unwasm Async Split-ESM Pure JS Linux 7.x kernel (0 Wasm, no JSPI required)
const unwasmKernelDir = resolve("dist/unwasm-kernel");
if (await fileExists(join(unwasmKernelDir, "index.mjs"))) {
  await cp(unwasmKernelDir, join(siteDir, "vendor/unwasm-kernel"), { recursive: true });
  console.log("Staged vendor/unwasm-kernel/ (Async Split-ESM Pure JS Linux 7.x kernel, 0 Wasm / No JSPI)");
} else {
  console.warn("dist/unwasm-kernel/ not found; skipping Pure JS Linux kernel asset");
}

for (const asset of ["moon-node.erofs", "node-zygote.snap.gz", "report.json"]) {
  const src = resolve("dist", asset);
  const st = await stat(src);
  await cp(src, join(siteDir, "assets", asset));
  console.log(`Staged assets/${asset} (${(st.size / 1048576).toFixed(2)} MiB)`);
}

// Stage optional unwasm Pure MoonBit SQLite JS bundle (0 Wasm)
const moonbitSqlite = resolve("dist/moonbit-sqlite.mjs");
if (await fileExists(moonbitSqlite)) {
  const st = await stat(moonbitSqlite);
  await cp(moonbitSqlite, join(siteDir, "assets/moonbit-sqlite.mjs"));
  console.log(`Staged assets/moonbit-sqlite.mjs (${(st.size / 1048576).toFixed(2)} MiB raw, 0 Wasm)`);
} else {
  console.warn("dist/moonbit-sqlite.mjs not found; skipping Pure MoonBit SQLite asset");
}

// Stage pure ESM Hono dist for instant Host-mode Hono + Pure MoonBit SQLite preview
const demoAssets = await prepareDemoPackages();
const honoDist = join(demoAssets.outDir, "node_modules/hono/dist");
if (await fileExists(join(honoDist, "index.js"))) {
  await cp(honoDist, join(siteDir, "assets/hono"), { recursive: true });
  console.log("Staged assets/hono/ (pure ESM for Host-mode Hono + MoonBit SQLite)");
}

console.log(`Staged GitHub Pages site -> ${siteDir}`);
