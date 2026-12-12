import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  PRELOAD_ACCEL_SOURCE,
  VP_CLI_SOURCE,
  ZYGOTE_SERVER_SOURCE,
  createMoonNodeCommands,
  evalHostJs,
  selectKernelEngine,
} from "../src/runtime.mjs";
import { parseApkIndex, resolveClosure } from "../scripts/fetch-alpine-node.mjs";
import { DEMO_PACKAGES } from "../scripts/fetch-demo-packages.mjs";
import { stripElf64Le } from "../scripts/strip-elf.mjs";

function streamOf(bytes) {
  const buf = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return new ReadableStream({
    start(controller) {
      if (buf.byteLength > 0) controller.enqueue(buf);
      controller.close();
    },
  });
}

const WASM_ADD_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

test("selectKernelEngine prefers native JSPI wasm when available and falls back to wasm2moon", () => {
  assert.equal(selectKernelEngine({ WebAssembly: { Suspending: function () {} } }).engine, "unkernel-wasm-jspi");
  assert.equal(selectKernelEngine({ WebAssembly: {} }).engine, "wasm2moon-split-esm");
});

test("evalHostJs executes expressions, captures console.log, and exposes stdin/argv", async () => {
  const r1 = await evalHostJs("console.log('hi', argv[0], stdin.trim())", {
    stdinText: "world\n",
    args: ["moon"],
  });
  assert.equal(r1.stdout, "hi moon world");
  assert.equal((await evalHostJs("return 21 * 2;")).stdout, "42");
});

test("createMoonNodeCommands wires eval, crypto, zlib, and cached wasm commands", async () => {
  const traces = [];
  const cmds = createMoonNodeCommands({ onTrace: (e) => traces.push(e) });

  assert.equal(
    await cmds["moon-node-eval"]({
      pid: 10,
      args: ["-e", "console.log(stdin.toUpperCase())"],
      stdin: streamOf("hello"),
      isTTY: { stdin: false },
    }),
    "HELLO\n",
  );

  const payload = "moon-node hybrid offload";
  assert.equal(
    await cmds["moon-node-crypto"]({ pid: 11, args: ["sha256"], stdin: streamOf(payload) }),
    createHash("sha256").update(payload).digest("hex") + "\n",
  );

  const gz = await cmds["moon-node-zlib"]({ pid: 12, args: ["gzip"], stdin: streamOf(payload.repeat(10)) });
  const ungz = await cmds["moon-node-zlib"]({ pid: 13, args: ["gunzip"], stdin: streamOf(gz) });
  assert.equal(new TextDecoder().decode(ungz), payload.repeat(10));

  const w1 = JSON.parse(await cmds["moon-node-wasm"]({ pid: 14, args: ["add", "19", "23"], stdin: streamOf(WASM_ADD_BYTES) }));
  const w2 = JSON.parse(await cmds["moon-node-wasm"]({ pid: 15, args: ["add", "1", "2"], stdin: streamOf(WASM_ADD_BYTES) }));
  assert.equal(w1.result, 42);
  assert.equal(w1.cached, false);
  assert.equal(w2.result, 3);
  assert.equal(w2.cached, true);
  assert.equal(traces.length, 6);
});

test("stripElf64Le truncates trailing debug/symbol sections beyond PT_LOAD", () => {
  const buf = new Uint8Array(384);
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(32, 64n, true);
  dv.setBigUint64(40, 256n, true);
  dv.setUint16(54, 56, true);
  dv.setUint16(56, 1, true);
  dv.setUint16(58, 64, true);
  dv.setUint16(60, 2, true);
  dv.setUint32(64, 1, true);
  dv.setBigUint64(72, 0n, true);
  dv.setBigUint64(96, 256n, true);

  const res = stripElf64Le(buf);
  assert.equal(res.originalSize, 384);
  assert.equal(res.strippedSize, 256);
  assert.equal(res.savedBytes, 128);
  const outDv = new DataView(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength);
  assert.equal(outDv.getBigUint64(40, true), 0n);
  assert.equal(outDv.getUint16(60, true), 0);
});

test("parseApkIndex & resolveClosure resolve minimal transitive deps and skip base packages", () => {
  const sample = [
    "P:nodejs",
    "V:24.24.0-r0",
    "S:18000000",
    "I:49000000",
    "D:so:libc.musl-aarch64.so.1 so:libstdc++.so.6 !conflict-pkg",
    "",
    "P:musl",
    "V:1.2.5-r0",
    "S:400000",
    "I:600000",
    "p:so:libc.musl-aarch64.so.1=1",
    "",
    "P:libstdc++",
    "V:15.2.0-r5",
    "S:900000",
    "I:2800000",
    "p:so:libstdc++.so.6=6.0.34",
    "D:so:libgcc_s.so.1",
    "",
    "P:libgcc",
    "V:15.2.0-r5",
    "S:60000",
    "I:130000",
    "p:so:libgcc_s.so.1=1",
    "",
  ].join("\n");

  const idx = parseApkIndex(sample);
  const closure = resolveClosure(idx, "nodejs");
  assert.deepEqual(
    closure.map((p) => p.name),
    ["nodejs", "libstdc++", "libgcc"],
  );
});

test("guest Zygote, preload, and vp CLI scripts are valid CommonJS syntax", () => {
  assert.doesNotThrow(() => new Function("require", "process", "globalThis", ZYGOTE_SERVER_SOURCE));
  assert.doesNotThrow(() => new Function("require", "process", "globalThis", PRELOAD_ACCEL_SOURCE));
  assert.doesNotThrow(() => new Function("require", "process", "globalThis", VP_CLI_SOURCE));
  assert.match(ZYGOTE_SERVER_SOURCE, /allowHalfOpen:\s*true/);
});

test("DEMO_PACKAGES lists Hono and Rust N-API oxlint/oxfmt packages", () => {
  assert.deepEqual(
    DEMO_PACKAGES.map((p) => p.id),
    ["hono", "oxlint", "oxfmt"],
  );
});

test("browser playground assets wire Hono+SQLite preview, vp toolchain, and COI service worker", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../web/app.mjs", import.meta.url), "utf8");
  const sw = await readFile(new URL("../web/coi-serviceworker.js", import.meta.url), "utf8");
  assert.match(html, /src="\.\/app\.mjs"/);
  assert.match(html, /id="hono-preview"/);
  assert.match(html, /data-vp="fmt"/);
  assert.match(app, /openDistroDisk\("\.\/assets\/moon-node\.erofs"/);
  assert.match(app, /coi-serviceworker\.js/);
  assert.match(app, /op:\s*"hono"/);
  assert.match(app, /op:\s*"vp"/);
  assert.match(sw, /Cross-Origin-Embedder-Policy/);
});
