#!/usr/bin/env node
// Real Alpine aarch64 Node.js hybrid probe & Zygote VM snapshot builder.
//
// Usage:
//   node scripts/node-probe.mjs [--source alpine-apk|unofficial] [--no-strip] [--erofs PATH] [--memory-mib N] [--json FILE] [--snapshot FILE]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  createKernel,
  decodeSnapshot,
  encodeSnapshot,
  fetchDistro,
  nodeFs,
  openDistroDisk,
} from "unkernel/node";
import {
  PRELOAD_ACCEL_SOURCE,
  ZYGOTE_SERVER_SOURCE,
  createMoonNodeCommands,
} from "../src/runtime.mjs";
import { prepareAlpineApkNode } from "./fetch-alpine-node.mjs";
import { stripElf64Le } from "./strip-elf.mjs";

export const ALPINE_SHA256 = "dc82c43f120ba8e0ff9444dc80da489519c8e97fcd9c979b99630e12f297046a";
export const NODE_VERSION = "v24.24.0";
export const NODE_BIN_SHA256 = "ad21bf029247e0a6b1b277beb4ed5cfb31f8b5932765bca5a2c174aefe33eecf";
export const LIBGCC_APK = "libgcc-15.2.0-r5.apk";
export const LIBGCC_SHA256 = "b83bc14b3e1660d66b0387077aea7e104fce3ed93bb56d05e30e4e2cdb37b473";

const cacheRoot = fileURLToPath(new URL("../.cache/", import.meta.url));
const nodeCacheDir = join(cacheRoot, "node", NODE_VERSION);
const nodeBinPath = join(nodeCacheDir, "bin", "node");
const nodeStrippedPath = join(nodeCacheDir, "bin", "node-stripped");
const libgccPath = join(nodeCacheDir, "usr", "lib", "libgcc_s.so.1");

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function downloadToFile(url, dest) {
  const resp = await fetch(url, {
    headers: { "User-Agent": "moon-node-probe/0.1" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed (${url}): HTTP ${resp.status}`);
  }
  await pipeline(Readable.fromWeb(resp.body), createWriteStream(dest, { flags: "wx" }));
}

export async function verifiedAlpineImage() {
  process.env.UNKERNEL_CACHE_DIR ??= cacheRoot;
  delete process.env.UNKERNEL_RELEASE_URL;
  const distro = await fetchDistro("alpine");
  const actual = await sha256File(distro);
  assert.equal(actual, ALPINE_SHA256, "Unexpected Alpine image SHA-256");
  return distro;
}

export async function prepareGuestNode({ strip = true } = {}) {
  await mkdir(nodeCacheDir, { recursive: true });

  let haveNode = false;
  try {
    assert.equal(await sha256File(nodeBinPath), NODE_BIN_SHA256, "Cached node SHA-256 mismatch");
    haveNode = true;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (!haveNode) {
    const scratch = await mkdtemp(join(nodeCacheDir, ".dl-node-"));
    try {
      const tarball = join(scratch, "node.tar.xz");
      const url = `https://unofficial-builds.nodejs.org/download/release/${NODE_VERSION}/node-${NODE_VERSION}-linux-arm64-musl.tar.xz`;
      console.log(`Downloading ${url} ...`);
      await downloadToFile(url, tarball);
      execFileSync("tar", ["-xJf", tarball, "--strip-components=1", "-C", nodeCacheDir], { stdio: "inherit" });
      assert.equal(await sha256File(nodeBinPath), NODE_BIN_SHA256, "Downloaded node SHA-256 mismatch");
      await chmod(nodeBinPath, 0o755);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  let haveLibgcc = false;
  try {
    assert.equal(await sha256File(libgccPath), LIBGCC_SHA256, "Cached libgcc_s.so.1 SHA-256 mismatch");
    haveLibgcc = true;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (!haveLibgcc) {
    const scratch = await mkdtemp(join(nodeCacheDir, ".dl-libgcc-"));
    try {
      const apkPath = join(scratch, LIBGCC_APK);
      const url = `https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/${LIBGCC_APK}`;
      console.log(`Downloading ${url} ...`);
      await downloadToFile(url, apkPath);
      execFileSync("tar", ["-xzf", apkPath, "-C", nodeCacheDir, "usr/lib/libgcc_s.so.1"], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      assert.equal(await sha256File(libgccPath), LIBGCC_SHA256, "Downloaded libgcc_s.so.1 SHA-256 mismatch");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  if (strip) {
    const raw = await readFile(nodeBinPath);
    const res = stripElf64Le(raw);
    await writeFile(nodeStrippedPath, res.bytes);
    await chmod(nodeStrippedPath, 0o755);
  }

  return {
    cacheDir: nodeCacheDir,
    nodePath: strip ? nodeStrippedPath : nodeBinPath,
    nodeRelPath: strip ? "bin/node-stripped" : "bin/node",
    libgccPath,
  };
}

const WASM_SUM_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x73, 0x75, 0x6d, 0x00, 0x00,
  0x0a, 0x23, 0x01, 0x21, 0x01, 0x02, 0x7f,
  0x03, 0x40,
  0x20, 0x02, 0x20, 0x00, 0x4c,
  0x04, 0x40,
  0x20, 0x01, 0x20, 0x02, 0x6a, 0x21, 0x01,
  0x20, 0x02, 0x41, 0x01, 0x6a, 0x21, 0x02,
  0x0c, 0x01,
  0x0b,
  0x0b,
  0x20, 0x01,
  0x0b,
]);

async function main() {
  const args = process.argv.slice(2);
  let source = "alpine-apk";
  let strip = true;
  let customErofs = null;
  let memoryMiB = 256;
  let snapshotOut = null;
  let jsonOut = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--source" && args[i + 1]) source = args[++i];
    else if (args[i] === "--no-strip") strip = false;
    else if (args[i] === "--erofs" && args[i + 1]) customErofs = resolve(args[++i]);
    else if (args[i] === "--memory-mib" && args[i + 1]) memoryMiB = Number(args[++i]);
    else if (args[i] === "--snapshot" && args[i + 1]) snapshotOut = resolve(args[++i]);
    else if (args[i] === "--json" && args[i + 1]) jsonOut = resolve(args[++i]);
    else throw new Error("Usage: node scripts/node-probe.mjs [--source alpine-apk|unofficial] [--no-strip] [--erofs PATH] [--memory-mib N] [--json FILE] [--snapshot FILE]");
  }
  if (!Number.isFinite(memoryMiB) || memoryMiB < 128) {
    throw new Error(`Invalid --memory-mib '${memoryMiB}'. Expected a number >= 128.`);
  }
  if (!["alpine-apk", "unofficial"].includes(source)) {
    throw new Error(`Unknown --source '${source}'. Expected alpine-apk or unofficial.`);
  }

  const deadline = setTimeout(() => {
    console.error("node-probe exceeded 240s deadline.");
    process.exit(124);
  }, 240_000);

  let vm;
  try {
    let erofsSha256 = null;
    let erofsMiB = null;
    const openDistro = async () => {
      if (customErofs) {
        erofsSha256 ??= await sha256File(customErofs);
        erofsMiB ??= Number(((await stat(customErofs)).size / 1048576).toFixed(2));
        return openDistroDisk(customErofs, { sha256: erofsSha256 });
      }
      return verifiedAlpineImage();
    };
    const commands = createMoonNodeCommands();
    let expectedVersion = NODE_VERSION;

    const tBoot0 = performance.now();
    vm = await createKernel({ distro: await openDistro(), memoryMiB, commands });
    const vmBootMs = Number((performance.now() - tBoot0).toFixed(1));

    const exec = (cmd, argv = []) => vm.exec(cmd, argv, { user: "root" });
    const ok = (res) => {
      assert.equal(res.exitCode, 0, res.stderr || res.stdout);
      return res.stdout.trim();
    };

    if (!customErofs) {
      if (source === "alpine-apk") {
        const apkAssets = await prepareAlpineApkNode();
        expectedVersion = apkAssets.nodeVersion;
        const mnt = await vm.mount("/mnt/apk", nodeFs(apkAssets.rootfsDir), { readOnly: true });
        ok(
          await exec("/bin/sh", [
            "-c",
            "mkdir -p /opt/moon-node /usr/share && cp -a /mnt/apk/usr/bin/node /opt/moon-node/node && cp -a /mnt/apk/usr/lib/* /opt/moon-node/ && [ -d /mnt/apk/usr/share/icu ] && cp -a /mnt/apk/usr/share/icu /usr/share/icu || true",
          ]),
        );
        await mnt.unmount();
      } else {
        const guestAssets = await prepareGuestNode({ strip });
        const mnt = await vm.mount("/mnt/node", nodeFs(guestAssets.cacheDir), { readOnly: true });
        ok(
          await exec("/bin/sh", [
            "-c",
            `mkdir -p /opt/moon-node && cp /mnt/node/${guestAssets.nodeRelPath} /opt/moon-node/node && cp /mnt/node/usr/lib/libgcc_s.so.1 /opt/moon-node/libgcc_s.so.1 && chmod +x /opt/moon-node/node`,
          ]),
        );
        await mnt.unmount();
      }

      ok(
        await exec("/bin/sh", [
          "-c",
          `cat << 'EOF' > /opt/moon-node/accel.cjs
${PRELOAD_ACCEL_SOURCE}
EOF
cat << 'EOF' > /opt/moon-node/zygote.cjs
${ZYGOTE_SERVER_SOURCE}
EOF`,
        ]),
      );
    }

    const runRealNode = async (code, { preload = false } = {}) => {
      const t0 = performance.now();
      const envPrefix = preload
        ? "LD_LIBRARY_PATH=/opt/moon-node NODE_OPTIONS='--require /opt/moon-node/accel.cjs'"
        : "LD_LIBRARY_PATH=/opt/moon-node";
      const res = await exec("/bin/sh", ["-c", `${envPrefix} /opt/moon-node/node -e "$1"`, "sh", code]);
      return {
        exitCode: res.exitCode,
        wallMs: Number((performance.now() - t0).toFixed(1)),
        stdout: res.stdout.trim(),
        stderr: res.stderr.trim(),
      };
    };

    const verCheck = await runRealNode("console.log(process.version)");
    assert.equal(verCheck.exitCode, 0, verCheck.stderr);
    assert.equal(verCheck.stdout, expectedVersion);

    const hybridCode = `
const wasm = new Uint8Array(${JSON.stringify(Array.from(WASM_SUM_BYTES))});
const evalRes = __moonNode.evalHost("return 21 * 2;");
const shaRes = __moonNode.sha256Host(Buffer.from("moon-node"));
const gz = __moonNode.gzipHost(Buffer.from("hello ".repeat(50)));
const ungz = __moonNode.gunzipHost(gz).toString("utf8");
const w1 = __moonNode.wasmCall(wasm, "sum", [50000000]);
const w2 = __moonNode.wasmCall(wasm, "sum", [50000000]);
console.log(JSON.stringify({ evalRes, shaRes, ungzOk: ungz === "hello ".repeat(50), w1, w2 }));
`.trim();
    const hybrid = await runRealNode(hybridCode, { preload: true });
    assert.equal(hybrid.exitCode, 0, hybrid.stderr);
    const hybridParsed = JSON.parse(hybrid.stdout);
    assert.equal(hybridParsed.evalRes, "42");
    assert.equal(hybridParsed.shaRes, createHash("sha256").update("moon-node").digest("hex"));
    assert.equal(hybridParsed.ungzOk, true);
    assert.equal(hybridParsed.w1.result, 1333106752);
    assert.equal(hybridParsed.w2.cached, true);

    const tZyg0 = performance.now();
    ok(
      await exec("/bin/sh", [
        "-c",
        `LD_LIBRARY_PATH=/opt/moon-node NODE_OPTIONS='--require /opt/moon-node/accel.cjs' nohup /opt/moon-node/node /opt/moon-node/zygote.cjs </dev/null >/tmp/zygote.log 2>&1 &
for i in $(seq 1 120); do [ -f /tmp/moon-node-zygote.ready ] && echo READY && exit 0; sleep 0.1; done
cat /tmp/zygote.log >&2; exit 1`,
      ]),
    );
    const zygoteBootMs = Number((performance.now() - tZyg0).toFixed(1));

    const queryZygote = async (targetVm, payload) => {
      const t0 = performance.now();
      const res = await targetVm.exec("/bin/sh", [
        "-c",
        `printf '%s\\n' "$1" | nc 127.0.0.1 18080`,
        "sh",
        JSON.stringify(payload),
      ]);
      assert.equal(res.exitCode, 0, res.stderr);
      return {
        wallMs: Number((performance.now() - t0).toFixed(1)),
        response: JSON.parse(res.stdout.trim()),
      };
    };

    const zPing = await queryZygote(vm, { op: "ping" });
    assert.equal(zPing.response.node, expectedVersion);

    const tSnap0 = performance.now();
    const snapState = await vm.snapshot({ stop: true });
    await vm.exited;
    const snapBytes = encodeSnapshot(snapState);
    const snapCreateMs = Number((performance.now() - tSnap0).toFixed(1));
    const snapGzipMiB = Number((gzipSync(snapBytes, { level: 6 }).byteLength / 1048576).toFixed(2));

    const tRest0 = performance.now();
    vm = await createKernel({ distro: await openDistro(), restore: decodeSnapshot(snapBytes), commands });
    const snapRestoreMs = Number((performance.now() - tRest0).toFixed(1));

    const postEval = await queryZygote(vm, { op: "eval", code: "20 + 22" });
    assert.equal(postEval.response.value, 42);
    const postOffload = await queryZygote(vm, {
      op: "eval",
      code: "__moonNode.evalHost('return 6 * 7;')",
    });
    assert.equal(postOffload.response.value, "42");

    let demos = null;
    if (customErofs) {
      const honoProbe = await queryZygote(vm, {
        op: "hono",
        code: `
const app = new Hono();
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT)");
db.prepare("INSERT INTO items (title) VALUES (?)").run("Run Hono + SQLite in browser");
app.get("/api/items", (c) => c.json({ ok: true, node: process.version, items: db.prepare("SELECT * FROM items").all() }));
return app;
`.trim(),
        req: { method: "GET", path: "/api/items" },
      });
      assert.equal(honoProbe.response.ok, true, honoProbe.response.error);
      assert.equal(honoProbe.response.status, 200);
      const honoBody = JSON.parse(honoProbe.response.body);
      assert.equal(honoBody.ok, true);
      assert.equal(honoBody.items[0].title, "Run Hono + SQLite in browser");

      const vpFmt = await queryZygote(vm, {
        op: "vp",
        subcmd: "fmt",
        filename: "probe.js",
        code: "const   x=1+2",
      });
      assert.equal(vpFmt.response.ok, true, vpFmt.response.stderr);
      assert.equal(vpFmt.response.formatted.trim(), "const x = 1 + 2;");

      const vpLint = await queryZygote(vm, {
        op: "vp",
        subcmd: "lint",
        filename: "probe.js",
        code: "const unusedVar = 42;\nconsole.log(1);\n",
      });
      assert.equal(vpLint.response.ok, true, vpLint.response.stderr);
      assert.match(vpLint.response.stdout, /no-unused-vars/);

      demos = {
        honoSqliteMs: honoProbe.response.innerMs,
        vpFmtMs: vpFmt.response.innerMs,
        vpLintMs: vpLint.response.innerMs,
      };
    }

    if (snapshotOut) {
      await mkdir(dirname(snapshotOut), { recursive: true });
      const tmp = `${snapshotOut}.tmp-${process.pid}`;
      await writeFile(tmp, snapBytes);
      await rename(tmp, snapshotOut);
      console.log(`Saved verified Zygote snapshot: ${snapshotOut}`);
    }

    const report = {
      env: {
        hostNode: process.version,
        guestNode: `${expectedVersion} (source=${source}, stripped=${strip}, customErofs=${Boolean(customErofs)})`,
        memoryMiB,
        ...(erofsSha256 ? { erofsSha256, erofsMiB } : {}),
      },
      vmBootMs,
      coldEvalMs: verCheck.wallMs,
      hybridOffload: {
        wasmFirstExecMs: hybridParsed.w1.execMs,
        wasmCachedExecMs: hybridParsed.w2.execMs,
        wasmCacheHit: hybridParsed.w2.cached,
      },
      zygote: { bootMs: zygoteBootMs, pingMs: zPing.wallMs },
      snapshot: {
        createMs: snapCreateMs,
        rawMiB: Number((snapBytes.byteLength / 1048576).toFixed(2)),
        gzipMiB: snapGzipMiB,
        restoreMs: snapRestoreMs,
        postRestoreEvalMs: postEval.wallMs,
        postRestoreHostOffloadMs: postOffload.wallMs,
      },
      ...(demos ? { demos } : {}),
    };
    if (jsonOut) {
      await mkdir(dirname(jsonOut), { recursive: true });
      await writeFile(jsonOut, JSON.stringify(report, null, 2) + "\n");
    }
    console.log(JSON.stringify(report, null, 2));
    console.log("PASS: moon-node 3-tier hybrid + Zygote snapshot verified.");
  } finally {
    await vm?.stop();
    clearTimeout(deadline);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
