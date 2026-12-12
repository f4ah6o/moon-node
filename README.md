# moon-node

Fast **3-tier hybrid Node.js runtime** built on Linux 7.x (`unkernel` / `f4ah6o/moon-linux`), combining **real Alpine aarch64 Node.js compatibility** with **Zygote VM snapshots**, **Alpine APK / EROFS size reduction**, and **host JS / WebAssembly `AF_VSOCK` offload**.

## Architecture

```text
[ Tier 3: Real Alpine 3.24 official aarch64 Node.js v24 (JIT enabled) ]
   ├── Full Node.js / POSIX / Linux 7.x semantics (fs, net, child_process, npm, V8 JIT)
   ├── Slim footprint: Alpine official nodejs + minimal 16 runtime deps (25.74 MiB APK / 67.94 MiB installed)
   ├── Fast startup: Zygote daemon (127.0.0.1:18080) + VM snapshot restore (~288 ms restore, ~59 ms eval)
   ├── Tier 1 (AF_VSOCK Host Offload): moon-node-eval / moon-node-crypto / moon-node-zlib (~9–92x faster)
   └── Tier 2 (AF_VSOCK Host Wasm): moon-node-wasm with SHA-256 WebAssembly.Module cache (~12.5x faster)
```

## Quick Start

```sh
npm install
npm test
# Default: slim Alpine official nodejs-24.24.0-r0.apk + minimal deps
npm run probe
# Generate & restore-verify a Zygote VM snapshot:
npm run build:snapshot
# On Linux with erofs-utils (fsck.erofs / mkfs.erofs), bake into read-only moon-node.erofs:
npm run build:erofs
```

## Size Reduction & Measured Baselines

See [`docs/benchmarks/baseline.md`](docs/benchmarks/baseline.md) for full details:

| Stage | Download (compressed) | Unpacked | Cold `console.log('ok')` | Zygote Snapshot (raw / gzip) |
|---|---:|---:|---:|---:|
| 1. `unofficial-builds` unstripped | 44.43 MiB | 123.22 MiB | 3,254.1 ms | 218.45 / 55.56 MiB |
| 2. `strip-elf.mjs` applied | 36.72 MiB (-17%) | 95.05 MiB (-23%) | ~2,157 ms | 176.14 / 46.95 MiB |
| **3. Alpine official APK (default)** | **25.74 MiB (-42%)** | **67.94 MiB (-45%)** | **1,333.9 ms (2.44x)** | **134.76 / 34.46 MiB (-38%)** |
