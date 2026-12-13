# `moon-node` 実測ベースライン & サイズ削減ログ

計測環境:
- Stage 1〜3: Linux x86_64 (2 vCPU, 7.8 GiB RAM)、ホスト Node.js `v24.24.0` (JSPI 有効)、`unkernel@0.3.0-261208-e33fa0c` (Linux `7.3.8+ aarch64` / Alpine `3.24.4` EROFS / 1024 MiB RAM)
- Stage 4: GitHub Actions `ubuntu-latest`、ホスト Node.js `v24.22.3` (JSPI 有効)、読み取り専用 `moon-node.erofs` (`mkfs.erofs -zlz4hc,9 --all-root -L kwroot`)
- Stage 5 (Wasm-less Pure JS): Linux x86_64、ホスト Node.js `v24.24.0`、`wasm2moon` Async Split-ESM Pure JS Linux 7.3.8+ カーネル（0 Wasm / JSPI 不要）

## 1. 4段階のサイズ削減 & 起動高速化の実測比較（JSPI Wasm）

| 世代 | ランタイム構成 | 転送 / イメージサイズ | Zygote スナップショット (raw) | Zygote スナップショット (gzip -6) | 復元時間 |
|---|---|---:|---:|---:|---:|
| ① `unofficial-builds` 未 strip (tmpfs) | `node` バイナリ + `libgcc` | 44.43 MiB (gzip) | 218.45 MiB | 55.56 MiB | 407.8 ms |
| ② `strip-elf.mjs` 適用 (tmpfs) | ELF64 `PT_LOAD` 以降を切断 | 36.72 MiB (-17%) | 176.14 MiB (-19%) | 46.95 MiB (-15%) | 273.4 ms |
| ③ Alpine 3.24 公式 APK (tmpfs) | `nodejs-24.24.0-r0.apk` + 最小16依存 (`icu-data-en`) | 25.74 MiB (-42%) | 134.76 MiB (-38%) | 34.46 MiB (-38%) | 288.1 ms |
| **④ Alpine 公式 APK + `moon-node.erofs` 焼き込み** | **読み取り専用 EROFS (`-zlz4hc,9 -L kwroot`)** | **合計アーティファクト 50.13 MiB**（EROFS ~29.5 MiB + Snap 20.60 MiB） | **86.01 MiB (-61%)** | **20.60 MiB (-63%)** | **138.0 ms (2.96x)** |

- **Stage 4 の効果**: `67.94 MiB` の展開ファイル群（`node` 本体・共有ライブラリ・`icu-data-en`）をゲスト tmpfs (RAM) から読み取り専用 `moon-node.erofs` へ追い出したことで、Zygote スナップショットが **`86.01 MiB` raw / `20.60 MiB` gzip -6** まで縮小し、作成 `97.4 ms`・復元 **`138.0 ms`** を達成。
- ブラウザ側では `openDistroDisk("./assets/moon-node.erofs", { sha256 })` により `moon-node.erofs` を HTTP Range で遅延読み込みし、`node-zygote.snap.gz`（`20.60 MiB`）から即座に Zygote を復元できる。

## 2. ワークロード別実測（実 Node.js vs ホストオフロード / JSPI Wasm）

| ワークロード | ゲスト `node` (JIT) | Zygote 復元後 | ホスト `AF_VSOCK` (Tier 1/2) |
|---|---:|---:|---:|
| `console.log('ok')` (wall) | 1,333.9 ms (Alpine) / 3,254.1 ms (unofficial) | **59.1 ms** | **9.6 ms** |
| 素数篩 50 万件 (inner) | 554.3 ms | **373.8 ms** | **6.04 ms** (62–92x) |
| JSON parse+stringify ×400 (inner) | 1,004.8 ms | — | **29.52 ms** (34x) |
| Crypto SHA-256 16 MiB (inner) | 132.5 ms | — | **12.25 ms** (11x) |
| Zlib `gzipSync` 4 MiB (inner) | 175.6 ms | — | **20.39 ms** (8.6x) |
| Wasm `sum(50M)` (inner) | 578.6 ms | — | **46.10 ms**（キャッシュ後 **15.63–16.93 ms**） |

## 3. Wasm-less Pure JS Linux カーネル (`wasm2moon` Async Split-ESM, 0 Wasm / No JSPI) 実測

`unkernel.wasm` を `f4ah6o/wasm2moon` で Pure MoonBit 化し、`scripts/build_split_js.py --async` で Async Split-ESM JS カーネルへコンパイルした構成の実測値:

| 項目 | 実測値 |
|---|---|
| 入力 (`unkernel.wasm`) | `12.71 MiB` (`13,323,399 B`, `defined_funcs=15,845`, `data_segs=36`) |
| 出力 (`dist/wasm2moon-kernel/`) | **64 ESM chunks**（`12,046` async 関数、`index.mjs` `820.3 KiB`、非圧縮 `357 MiB`、ビルド時間 `66.6 s`） |
| Pure JS Linux 7.3.8+ コールドブート | カーネル読み込み `2,130.9 ms` / `createKernel` `111 ms` (`JIT off`) / `uname -a` `44.3 s` |
| Tier 1 `AF_VSOCK` (`moon-node-eval`) | `return 21 * 2;` → `42` (`3,297.6 ms`) |
| Tier 1 `AF_VSOCK` (`moon-node-sqlite`, 0 Wasm) | Pure MoonBit SQLite `open` → `{"ok":true,"dbId":0}` (`2,077.8 ms`) |
| **Zygote スナップショット復元（Pure JS / 0 Wasm）** | 復元 **`1,000.9 ms`**（`135.38 MiB` raw）→ Alpine Node.js `v24.24.0` (`arm64`) + `AF_VSOCK` offload `42` 実行成功（`exit=0`, `innerMs: 30,303.74 ms`） |

- **設計上のトレードオフ**: Pure JS カーネルには Wasm の `__indirect_function_table` が存在しないため、`unkernel` 側の AArch64→Wasm JIT が無効（`JIT off`）となり、ゲスト CPU は Pure JS インタプリタ実行になる。Node.js v24 をコールドブートすると `590 s` でタイムアウトするため、Pure JS モードでは **Zygote VM スナップショット復元（`1.0 s`）** で V8 の初期起動をスキップする経路が前提となる。
- **Pure MoonBit SQLite (`dist/moonbit-sqlite.mjs`, 0 Wasm / 0 C FFI)**: `f4ah6o/wasm2moon` により `@sqlite.org/sqlite-wasm` から生成した Pure JS SQLite 3.55.0 バンドル（`24 MiB` raw / `1.78 MiB` gzip）。Alpine ゲストからは `moon-node-sqlite` (`AF_VSOCK`)、ブラウザの **Instant Host Mode** からは `createNodeSqliteAdapter()` 経由で `node:sqlite` 互換 API として直接利用できる。
