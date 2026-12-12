#!/usr/bin/env node
// Stages the static GitHub Pages bundle into `dist/site/`:
//   dist/site/index.html, app.mjs, coi-serviceworker.js
//   dist/site/src/runtime.mjs
//   dist/site/vendor/unkernel/{dist,LICENSE,LICENSE-MIT,THIRD-PARTY.md}
//   dist/site/assets/{moon-node.erofs,node-zygote.snap.gz,report.json}
import { cp, mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const siteDir = resolve("dist/site");
const unkernelDir = resolve("node_modules/unkernel");

await rm(siteDir, { recursive: true, force: true });
await mkdir(join(siteDir, "src"), { recursive: true });
await mkdir(join(siteDir, "assets"), { recursive: true });
await mkdir(join(siteDir, "vendor/unkernel"), { recursive: true });

await cp(resolve("web"), siteDir, { recursive: true });
await cp(resolve("src/runtime.mjs"), join(siteDir, "src/runtime.mjs"));

for (const entry of ["dist", "LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) {
  await cp(join(unkernelDir, entry), join(siteDir, "vendor/unkernel", entry), { recursive: true });
}

for (const asset of ["moon-node.erofs", "node-zygote.snap.gz", "report.json"]) {
  const src = resolve("dist", asset);
  const st = await stat(src);
  await cp(src, join(siteDir, "assets", asset));
  console.log(`Staged assets/${asset} (${(st.size / 1048576).toFixed(2)} MiB)`);
}

console.log(`Staged GitHub Pages site -> ${siteDir}`);
