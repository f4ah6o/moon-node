# moon-node

Fast **3-tier hybrid Node.js runtime** built on Linux 7.x (`unkernel` / `f4ah6o/moon-linux`), combining **real Alpine aarch64 Node.js compatibility** with **Zygote VM snapshots**, **ELF/EROFS size reduction**, and **host JS / WebAssembly `AF_VSOCK` offload**.

## Architecture

```text
[ Tier 3: Real Alpine aarch64 Node.js v24 (JIT enabled) ]
   ├── Full Node.js / POSIX / Linux 7.x semantics (fs, net, child_process, npm, V8 JIT)
   ├── Fast startup: Zygote daemon (127.0.0.1:18080) + VM snapshot restore (~273 ms restore, ~59 ms eval)
   ├── Size reduction: zero-dep ELF64 PT_LOAD stripper (-22.9% binary) + read-only EROFS image builder
   ├── Tier 1 (AF_VSOCK Host Offload): moon-node-eval / moon-node-crypto / moon-node-zlib (~9–92x faster)
   └── Tier 2 (AF_VSOCK Host Wasm): moon-node-wasm with SHA-256 WebAssembly.Module cache (~12.5x faster)
```

## Quick Start

```sh
npm install
npm test
npm run probe
# Generate & restore-verify a stripped Zygote VM snapshot:
npm run build:snapshot
# On Linux with erofs-utils (fsck.erofs / mkfs.erofs), bake stripped node directly into moon-node.erofs:
npm run build:erofs
```

## Measured Baselines

See [`docs/benchmarks/baseline.md`](docs/benchmarks/baseline.md) for full measurements:

| Metric | Unstripped tmpfs | Stripped (`strip-elf.mjs`) | Host `AF_VSOCK` Offload |
|---|---:|---:|---:|
| Guest `node` ELF size | 123.22 MiB (gzip 44.43 MiB) | **95.05 MiB** (gzip **36.72 MiB**) | — |
| Zygote VM snapshot size | 218.45 MiB (gzip 55.56 MiB) | **176.14 MiB** (gzip **46.95 MiB**) | — |
| Snapshot restore time | 407.8 ms | **273.4 ms** | — |
| Cold `console.log('ok')` → Zygote eval | 3,254.1 ms → **59.1 ms** | ~59 ms | **9.6 ms** |
| Prime Sieve 500k (inner) | 554.3 ms (Zygote 373.8 ms) | — | **6.04 ms** (62–92x) |
| Wasm `sum(50M)` (inner) | 578.6 ms | — | **46.10 ms** (12.5x, cached **16.93 ms**) |

## Size Reduction Pipeline

1. **Zero-dependency ELF64 Stripper (`scripts/strip-elf.mjs`)**: Truncates non-loaded `.debug_*`, `.symtab`, and `.strtab` trailing sections beyond `PT_LOAD` and clears the section header table, cutting `node-v24.24.0-linux-arm64-musl` by **22.9%**.
2. **Read-Only EROFS Image (`scripts/build-erofs-image.mjs` + `.github/workflows/build-snapshot.yml`)**: Repacks Alpine 3.24 + stripped `node` + `libgcc_s.so.1` + `/opt/moon-node/{accel.cjs,zygote.cjs}` into a single `moon-node.erofs` (`mkfs.erofs -zlz4hc,9`) so `node` no longer occupies guest tmpfs RAM inside the VM snapshot.
