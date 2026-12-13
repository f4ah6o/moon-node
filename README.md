# moon-node

**Real Alpine Linux aarch64 Node.js v24 running in the browser — with both native WebAssembly JSPI (`unkernel.wasm`) and 100% Wasm-less Pure JS Linux 7.x (`f4ah6o/wasm2moon` Async Split-ESM, 0 Wasm / No JSPI).**

Rather than reimplementing Node.js APIs in JavaScript, `moon-node` boots the official Alpine ARM64 `node` binary inside a Linux 7.x guest (`unkernel` / `f4ah6o/moon-linux`), accelerates startup with **EROFS-baked Zygote VM snapshots**, and offloads hot workloads over **`AF_VSOCK`** (including **`f4ah6o/wasm2moon` Pure MoonBit SQLite with 0 Wasm / 0 C FFI**).

## Execution Modes (JSPI Wasm & Wasm-less Pure JS)

`selectKernelEngine()` in `src/runtime.mjs` automatically chooses the best engine for the current browser, and the Browser Playground lets you switch engines manually via the **Kernel** selector:

| Mode | Kernel / Runtime | Wasm / JSPI | Snapshot Restore | Characteristics |
| --- | --- | --- | --- | --- |
| **Pure JS Linux (`wasm2moon-split-esm`)** | `unkernel.wasm` transpiled via `f4ah6o/wasm2moon` to Pure MoonBit → 64 Async Split-ESM JS chunks (`src/wasm2moon-kernel-host.mjs`) | **0 Wasm / No JSPI** | **~1.0 s** (`1,000.9 ms`) | Runs real Alpine Node.js v24 without WebAssembly or JSPI. Automatic fallback on non-JSPI browsers; `JIT off` makes Zygote snapshot restore essential to skip V8 cold startup. |
| **Native Wasm (`unkernel-wasm-jspi`)** | Native `unkernel.wasm` (Linux 7.3.8+ aarch64) | WebAssembly + JSPI | **138.0 ms** | Default when JSPI is available; AArch64→Wasm JIT enabled for peak guest Node.js / Rust N-API throughput. |
| **Instant Host Mode (0 Wasm)** | Browser Host JS + Hono + `wasm2moon` Pure MoonBit SQLite (`src/node-sqlite-adapter.mjs`) | **0 Wasm / No JSPI** | **0.0 ms** | Runs Hono + `node:sqlite`-compatible `DatabaseSync` directly in host JS with zero VM boot. |

## Architecture

### Wasm-less Full Stack (`wasm2moon-split-esm`, 0 Wasm / No JSPI)

```text
Browser JavaScript Engine
  └── MoonBit-derived Pure JS Linux 7.x (wasm2moon Async Split-ESM, 0 Wasm / No JSPI)
        └── Alpine Linux 3.24 (read-only moon-node.erofs + Zygote VM Snapshot)
              └── Real Alpine aarch64 Node.js v24.24.0 / V8 (Zygote daemon on 127.0.0.1:18080)
                    ├── Real Node.js apps (Hono 5, node:sqlite, Rust N-API oxfmt/oxlint, node --test)
                    └── Tier 1 AF_VSOCK Host Offload:
                          ├── moon-node-eval / moon-node-crypto / moon-node-zlib (Host JS / Web Crypto / CompressionStream)
                          └── moon-node-sqlite (wasm2moon Pure MoonBit SQLite 3.55.0 JS, 0 Wasm / 0 C FFI)
```

When running on `unkernel-wasm-jspi`, the same Alpine guest, EROFS disk, Zygote snapshot, and `AF_VSOCK` offload commands run over native `unkernel.wasm` with AArch64→Wasm JIT enabled (plus Tier 2 `moon-node-wasm` host Wasm cache).

## Browser Playground Demos (GitHub Pages)

The [`Deploy moon-node Browser Demo to GitHub Pages`](.github/workflows/pages.yml) workflow builds and stages:
- `vendor/wasm2moon-kernel/` — Async Split-ESM Pure JS Linux 7.x kernel (0 Wasm / No JSPI)
- `vendor/unkernel/` — native `unkernel.wasm` (JSPI)
- `assets/moonbit-sqlite.mjs` — `wasm2moon` Pure MoonBit SQLite 3.55.0 JS bundle (0 Wasm)
- `assets/moon-node.erofs` & `assets/node-zygote.snap.gz` — slim Alpine Node.js v24 + Hono + Rust `oxfmt`/`oxlint`

Interactive tabs in `web/index.html` / `web/app.mjs`:
1. **Hono + `node:sqlite` Live App** — live interactive Todo app with switchable **Alpine C `node:sqlite`** vs **`wasm2moon` Pure MoonBit JS SQLite (0 Wasm)**, plus 0-ms **Instant Host Mode**.
2. **`vp` Toolchain** — runs native `linux-arm64-musl` Rust N-API `oxfmt` / `oxlint` addons and `node --test` inside Alpine Node.js.
3. **Node.js & Hybrid Offload REPL** — interactive guest Zygote REPL and Tier 1/2 `AF_VSOCK` offload benchmarks.

## Quick Start

```sh
npm install
npm test

# Build 0-Wasm Pure JS Linux 7.x kernel (requires MoonBit CLI + python3):
npm run build:wasm2moon-kernel

# Build 0-Wasm Pure MoonBit SQLite JS bundle (requires MoonBit CLI):
npm run build:moonbit-sqlite

# Build slim Alpine EROFS image & Zygote VM snapshot (Linux with erofs-utils):
npm run build:erofs
node scripts/node-probe.mjs --erofs dist/moon-node.erofs --snapshot dist/node-zygote.snap --json dist/report.json

# Stage the static Browser Playground bundle into dist/site/:
gzip -k -6 dist/node-zygote.snap
npm run stage:pages
```

## Size Reduction & Measured Baselines

See [`docs/benchmarks/baseline.md`](docs/benchmarks/baseline.md) for full measurements (both JSPI Wasm and Wasm-less Pure JS Linux):

| Stage / Mode | Runtime / Storage | Zygote Snapshot (raw / gzip -6) | Restore |
|---|---|---:|---:|
| 1. `unofficial-builds` unstripped | tmpfs (44.43 MiB gz download) | 218.45 / 55.56 MiB | 407.8 ms |
| 2. `strip-elf.mjs` applied | tmpfs (36.72 MiB gz) | 176.14 / 46.95 MiB | 273.4 ms |
| 3. Alpine official APK | tmpfs (25.74 MiB APK) | 134.76 / 34.46 MiB | 288.1 ms |
| **4. Alpine APK + `moon-node.erofs` (JSPI Wasm)** | **Read-only EROFS (`-zlz4hc,9 -L kwroot`)** | **86.01 / 20.60 MiB (-63%)** | **138.0 ms (2.96x)** |
| **5. Pure JS Linux (`wasm2moon-split-esm`, 0 Wasm / No JSPI)** | **64 Async Split-ESM JS chunks + Zygote Snapshot** | **135.38 MiB raw (local probe)** | **1,000.9 ms** |
