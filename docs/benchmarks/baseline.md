# `moon-node` 実測ベースライン & サイズ削減ログ

計測環境: Linux x86_64 (2 vCPU, 7.8 GiB RAM)、ホスト Node.js `v24.24.0` (JSPI 有効)、`unkernel@0.3.0-261208-e33fa0c` (Linux `7.3.8+ aarch64` / Alpine `3.24.4` EROFS / 1024 MiB RAM)。

## 1. サイズ削減効果（ELF64 PT_LOAD Strip）

| 項目 | 未 strip（tmpfs 配置） | `strip-elf.mjs` 適用後 | 削減効果 |
|---|---:|---:|---:|
| ゲスト `node` バイナリ (raw) | 123.22 MiB | **95.05 MiB** | **-22.9%** (-28.2 MiB) |
| ゲスト `node` バイナリ (gzip -6) | 44.43 MiB | **36.72 MiB** | **-17.3%** (-7.7 MiB) |
| Zygote VM スナップショット (raw) | 218.45 MiB | **176.14 MiB** | **-19.4%** (-42.3 MiB) |
| Zygote VM スナップショット (gzip -6) | 55.56 MiB | **46.95 MiB** | **-15.5%** (-8.6 MiB) |
| スナップショット復元時間 | 407.8 ms | **273.4 ms** | **1.49x 高速化** |

※ 次の段階として `scripts/build-erofs-image.mjs`（`.github/workflows/build-snapshot.yml`）で strip 済み `node` を読み取り専用 `moon-node.erofs` に焼き込むことで、スナップショットからバイナリ本体を完全に追い出し、V8 ヒープ差分のみに圧縮できます。

## 2. 起動・ワークロード実測

| ワークロード | ゲスト `node` (JIT) | Zygote 復元後 | ホスト `AF_VSOCK` (Tier 1/2) |
|---|---:|---:|---:|
| `console.log('ok')` (wall) | 3,254.1 ms (warm 2,157.1 ms) | **59.1 ms** | **9.6 ms** |
| 素数篩 50 万件 (inner) | 554.3 ms | **373.8 ms** | **6.04 ms** (62–92x) |
| JSON parse+stringify ×400 (inner) | 1,004.8 ms | — | **29.52 ms** (34x) |
| Crypto SHA-256 16 MiB (inner) | 132.5 ms | — | **12.25 ms** (11x) |
| Zlib `gzipSync` 4 MiB (inner) | 175.6 ms | — | **20.39 ms** (8.6x) |
| Wasm `sum(50M)` (inner) | 578.6 ms | — | **46.10 ms** (キャッシュ後 **16.93 ms**) |
