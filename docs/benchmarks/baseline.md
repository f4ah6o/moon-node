# `moon-node` 実測ベースライン & サイズ削減ログ

計測環境: Linux x86_64 (2 vCPU, 7.8 GiB RAM)、ホスト Node.js `v24.24.0` (JSPI 有効)、`unkernel@0.3.0-261208-e33fa0c` (Linux `7.3.8+ aarch64` / Alpine `3.24.4` EROFS / 1024 MiB RAM)。

## 1. 段階的サイズ削減 & 起動高速化の実測比較

| 世代 | ダウンロードサイズ (圧縮) | 展開サイズ | コールド `console.log('ok')` | Zygote スナップショット (raw) | Zygote スナップショット (gzip) | 復元時間 |
|---|---:|---:|---:|---:|---:|---:|
| ① `unofficial-builds` 未 strip | 44.43 MiB | 123.22 MiB | 3,254.1 ms | 218.45 MiB | 55.56 MiB | 407.8 ms |
| ② `strip-elf.mjs` 適用 | 36.72 MiB (-17%) | 95.05 MiB (-23%) | ~2,157 ms | 176.14 MiB (-19%) | 46.95 MiB (-15%) | **273.4 ms** |
| **③ Alpine 公式 `nodejs-24.24.0-r0.apk` + 最小依存** | **25.74 MiB (-42%)** | **67.94 MiB (-45%)** | **1,333.9 ms (2.44x)** | **134.76 MiB (-38%)** | **34.46 MiB (-38%)** | **288.1 ms** |

- Alpine 公式版では `node` 本体バイナリが **46.89 MiB**（圧縮 `17.17 MiB`）、ICU も `icu-data-en`（`2.88 MiB`）に抑えられているため、ダウンロード・展開サイズ・コールド起動・スナップショットのすべてで大幅削減を達成。
- さらに `scripts/build-erofs-image.mjs`（`.github/workflows/build-snapshot.yml`）で読み取り専用 `moon-node.erofs` に焼き込むことで、68 MiB の展開領域をゲスト tmpfs (RAM) から完全に追い出し、スナップショットを V8 ヒープ差分のみへ削減できる。

## 2. ワークロード別実測（実 Node.js vs ホストオフロード）

| ワークロード | ゲスト `node` (JIT) | Zygote 復元後 | ホスト `AF_VSOCK` (Tier 1/2) |
|---|---:|---:|---:|
| `console.log('ok')` (wall) | 1,333.9 ms (Alpine) / 3,254.1 ms (unofficial) | **59.1 ms** | **9.6 ms** |
| 素数篩 50 万件 (inner) | 554.3 ms | **373.8 ms** | **6.04 ms** (62–92x) |
| JSON parse+stringify ×400 (inner) | 1,004.8 ms | — | **29.52 ms** (34x) |
| Crypto SHA-256 16 MiB (inner) | 132.5 ms | — | **12.25 ms** (11x) |
| Zlib `gzipSync` 4 MiB (inner) | 175.6 ms | — | **20.39 ms** (8.6x) |
| Wasm `sum(50M)` (inner) | 578.6 ms | — | **46.10 ms** (キャッシュ後 **16.93 ms**) |
