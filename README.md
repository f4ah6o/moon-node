# moon-node

Fast **3-tier hybrid Node.js runtime** built on Linux 7.x (`unkernel` / `f4ah6o/moon-linux`), combining **real Alpine aarch64 Node.js compatibility** with **EROFS-baked Zygote VM snapshots**, **Alpine APK size reduction**, and **host JS / WebAssembly `AF_VSOCK` offload**.

## Architecture

```text
[ Tier 3: Real Alpine 3.24 official aarch64 Node.js v24 (JIT enabled) ]
   ├── Full Node.js / POSIX / Linux 7.x semantics (fs, net, child_process, npm, V8 JIT)
   ├── Slim footprint: Alpine official nodejs + minimal 16 runtime deps baked into read-only moon-node.erofs
   ├── Instant startup: Zygote daemon (127.0.0.1:18080) + VM snapshot restore (20.60 MiB gz, 138 ms restore)
   ├── Tier 1 (AF_VSOCK Host Offload): moon-node-eval / moon-node-crypto / moon-node-zlib (~9–92x faster)
   └── Tier 2 (AF_VSOCK Host Wasm): moon-node-wasm with SHA-256 WebAssembly.Module cache (~12.5–37x faster)
```

## Quick Start

```sh
npm install
npm test
# Default: slim Alpine official nodejs-24.24.0-r0.apk + minimal deps
npm run probe
# On Linux with erofs-utils, bake into read-only moon-node.erofs & build Zygote snapshot:
npm run build:erofs
node scripts/node-probe.mjs --erofs dist/moon-node.erofs --snapshot dist/node-zygote.snap --json dist/report.json
# Stage the static Browser Playground bundle into dist/site/:
gzip -k -6 dist/node-zygote.snap
node scripts/stage-pages.mjs
```

## Browser Demo (GitHub Pages)

The [`Deploy moon-node Browser Demo to GitHub Pages`](.github/workflows/pages.yml) workflow builds `moon-node.erofs` + `node-zygote.snap.gz`, stages `web/` + `unkernel/web` + `coi-serviceworker.js`, and deploys the interactive playground (`web/index.html`, `web/app.mjs`) to GitHub Pages (`Settings -> Pages -> Source: GitHub Actions`).

## Size Reduction & Measured Baselines

See [`docs/benchmarks/baseline.md`](docs/benchmarks/baseline.md) for full details:

| Stage | Runtime / Storage | Zygote Snapshot (raw / gzip -6) | Restore |
|---|---|---:|---:|
| 1. `unofficial-builds` unstripped | tmpfs (44.43 MiB gz download) | 218.45 / 55.56 MiB | 407.8 ms |
| 2. `strip-elf.mjs` applied | tmpfs (36.72 MiB gz) | 176.14 / 46.95 MiB | 273.4 ms |
| 3. Alpine official APK | tmpfs (25.74 MiB APK) | 134.76 / 34.46 MiB | 288.1 ms |
| **4. Alpine APK + `moon-node.erofs`** | **Read-only EROFS (`-zlz4hc,9 -L kwroot`)** | **86.01 / 20.60 MiB (-63%)** | **138.0 ms (2.96x)** |
