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
import { createNodeSqliteAdapter, dispatchMoonBitSqliteRpc } from "../src/node-sqlite-adapter.mjs";
import { createWasm2MoonModule, installWasm2MoonRuntime } from "../src/wasm2moon-kernel-host.mjs";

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

test("selectKernelEngine defaults to 0-Wasm wasm2moon and allows opting into native JSPI wasm", () => {
  const withJspi = { WebAssembly: { Suspending: function () {} } };
  assert.equal(selectKernelEngine(withJspi).engine, "wasm2moon-split-esm");
  assert.equal(selectKernelEngine({ WebAssembly: {} }).engine, "wasm2moon-split-esm");
  assert.equal(selectKernelEngine(withJspi, { preferNativeWasm: true }).engine, "unkernel-wasm-jspi");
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

function createMockMoonBitBridge() {
  const dbs = new Map();
  let nextId = 0;
  return {
    sqlite_version: () => "3.55.0-mock",
    db_open: () => {
      const id = nextId++;
      dbs.set(id, { rows: [], snaps: [] });
      return id;
    },
    db_open_b64: (b64) => {
      const id = nextId++;
      const decoded = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
      dbs.set(id, { rows: decoded, snaps: [] });
      return id;
    },
    db_close: (id) => { dbs.delete(id); },
    db_exec: (id, sql) => (dbs.has(id) && sql ? "" : "invalid db"),
    db_run_json: (id, _sql, paramsJson) => {
      const d = dbs.get(id);
      if (!d) return JSON.stringify({ ok: false, error: "closed" });
      const p = JSON.parse(paramsJson);
      const val = Array.isArray(p) ? p[0] : p.title ?? Object.values(p)[0];
      d.rows.push([d.rows.length + 1, val]);
      return JSON.stringify({ ok: true, changes: 1, lastInsertRowid: d.rows.length });
    },
    db_query_json: (id) => {
      const d = dbs.get(id);
      if (!d) return JSON.stringify({ ok: false, error: "closed" });
      return JSON.stringify({ ok: true, columns: ["id", "title"], rows: d.rows });
    },
    db_serialize_b64: (id) => {
      const d = dbs.get(id);
      const b64 = Buffer.from(JSON.stringify(d.rows)).toString("base64");
      return JSON.stringify({ ok: true, base64: b64, byteLength: b64.length });
    },
    db_snapshot: (id) => {
      const d = dbs.get(id);
      d.snaps.push(structuredClone(d.rows));
      return d.snaps.length - 1;
    },
    db_restore: (id, sid) => {
      const d = dbs.get(id);
      if (!d || !d.snaps[sid]) return false;
      d.rows = structuredClone(d.snaps[sid]);
      return true;
    },
  };
}

test("createNodeSqliteAdapter exposes node:sqlite DatabaseSync/StatementSync + snapshot/serialize", () => {
  const bridge = createMockMoonBitBridge();
  const { DatabaseSync, engine, sqliteVersion } = createNodeSqliteAdapter(bridge);
  assert.equal(engine, "wasm2moon-pure-moonbit-js");
  assert.equal(sqliteVersion, "3.55.0-mock");

  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (id INTEGER, title TEXT)");
  const r1 = db.prepare("INSERT INTO t (title) VALUES (?)").run("alpha");
  assert.deepEqual(r1, { changes: 1, lastInsertRowid: 1 });
  const snap = db.snapshot();
  db.prepare("INSERT INTO t (title) VALUES (:title)").run({ title: "beta" });
  assert.equal(db.prepare("SELECT * FROM t").all().length, 2);

  db.restore(snap);
  assert.equal(db.prepare("SELECT * FROM t").all().length, 1);
  assert.equal(db.prepare("SELECT * FROM t").get().title, "alpha");
  assert.equal(Array.from(db.prepare("SELECT * FROM t").iterate()).length, 1);

  const raw = db.serialize();
  const db2 = new DatabaseSync(raw);
  assert.equal(db2.prepare("SELECT * FROM t").get().title, "alpha");
  db2.close();
  db.close();
});

test("createMoonNodeCommands wires moon-node-sqlite AF_VSOCK RPC to MoonBit SQLite bridge", async () => {
  const bridge = createMockMoonBitBridge();
  const traces = [];
  const cmds = createMoonNodeCommands({ onTrace: (e) => traces.push(e), sqliteBridge: () => bridge });

  const ver = JSON.parse(await cmds["moon-node-sqlite"]({ pid: 42, stdin: streamOf(JSON.stringify({ op: "version" })) }));
  assert.equal(ver.ok, true);
  assert.equal(ver.version, "3.55.0-mock");

  const opened = JSON.parse(await cmds["moon-node-sqlite"]({ pid: 42, stdin: streamOf(JSON.stringify({ op: "open" })) }));
  assert.equal(opened.ok, true);
  const run = JSON.parse(
    await cmds["moon-node-sqlite"]({
      pid: 42,
      stdin: streamOf(JSON.stringify({ op: "run", dbId: opened.dbId, sql: "INSERT", paramsJson: JSON.stringify(["ok"]) })),
    }),
  );
  assert.equal(run.lastInsertRowid, 1);
  assert.equal(dispatchMoonBitSqliteRpc(bridge, { op: "close", dbId: opened.dbId }).ok, true);
  assert.equal(traces.length, 3);
});

test("selectKernelEngine honors explicit preferredEngine overrides", () => {
  const withJspi = { WebAssembly: { Suspending: function Suspending() {} } };
  const noJspi = { WebAssembly: {} };

  assert.equal(
    selectKernelEngine(withJspi, { preferredEngine: "wasm2moon-split-esm" }).engine,
    "wasm2moon-split-esm",
  );
  assert.equal(
    selectKernelEngine(withJspi, { preferredEngine: "unkernel-wasm-jspi" }).engine,
    "unkernel-wasm-jspi",
  );
  assert.equal(
    selectKernelEngine(noJspi, { preferredEngine: "unkernel-wasm-jspi" }).engine,
    "wasm2moon-split-esm",
  );
});

test("wasm2moon-kernel-host wraps Split-ESM module and instantiates without executing Wasm", async () => {
  installWasm2MoonRuntime();
  const splitIndex = {
    ASYNC_MODE: true,
    IMPORTS: [["env", "add_one", "env_add_one"]],
    EXPORTS: { run: ["fn_sig_0", 0] },
    GLOBAL_EXPORTS: { magic: "g_0" },
    createRuntime({ host }) {
      const rt = {
        mem: { data: new Uint8Array(65536) },
        g_0: 7,
        fn_sig_0: [async (_rt, x) => (await host.env_add_one(_rt, x)) * 2],
      };
      return rt;
    },
  };
  const custom = new TextEncoder().encode("console=ttyS0");
  const mod = createWasm2MoonModule({
    splitIndex,
    customSections: { "unkernel.cmdline": custom },
  });

  const secs = WebAssembly.Module.customSections(mod, "unkernel.cmdline");
  assert.equal(secs.length, 1);
  assert.equal(new TextDecoder().decode(new Uint8Array(secs[0])), "console=ttyS0");
  assert.ok(WebAssembly.Module.imports(mod).some((i) => i.module === "env" && i.name === "add_one"));
  assert.ok(WebAssembly.Module.exports(mod).some((e) => e.name === "run" && e.kind === "function"));

  const suspendingAdd = new WebAssembly.Suspending(async (x) => x + 1);
  const inst = await WebAssembly.instantiate(mod, { env: { add_one: suspendingAdd } });
  const run = WebAssembly.promising(inst.exports.run);
  assert.equal(await run(20), 42);
  assert.equal(inst.exports.magic.value, 7);
});

test("createNodeSqliteAdapter prepares once and reuses stmt_run_json/stmt_query_json across 100 calls", () => {
  let prepareCalls = 0;
  let stmtRunCalls = 0;
  let stmtQueryCalls = 0;
  let finalizeCalls = 0;
  const mockBridge = {
    sqlite_version: () => "3.55.0",
    db_open: () => 0,
    db_open_b64: () => 0,
    db_close: () => {},
    db_exec: () => "",
    db_run_json: () => { throw new Error("should not call db_run_json when prepared"); },
    db_query_json: () => { throw new Error("should not call db_query_json when prepared"); },
    db_prepare_json: (_dbId, sql) => {
      prepareCalls++;
      return JSON.stringify({ ok: true, stmtId: prepareCalls - 1, sql });
    },
    stmt_run_json: () => {
      stmtRunCalls++;
      return JSON.stringify({ ok: true, changes: 1, lastInsertRowid: stmtRunCalls });
    },
    stmt_query_json: (_stmtId, paramsJson) => {
      stmtQueryCalls++;
      const [id] = JSON.parse(paramsJson);
      return JSON.stringify({ ok: true, columns: ["id"], rows: [[id]] });
    },
    stmt_finalize: () => {
      finalizeCalls++;
    },
    db_serialize_b64: () => JSON.stringify({ ok: true, base64: "" }),
    db_snapshot: () => 0,
    db_restore: () => true,
  };
  const { DatabaseSync } = createNodeSqliteAdapter(mockBridge);
  const db = new DatabaseSync(":memory:");
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  const sel = db.prepare("SELECT id FROM t WHERE id = ?");
  assert.equal(prepareCalls, 2);
  for (let i = 0; i < 100; i++) {
    ins.run(i);
    assert.equal(sel.get(i).id, i);
  }
  assert.equal(prepareCalls, 2);
  assert.equal(stmtRunCalls, 100);
  assert.equal(stmtQueryCalls, 100);
  ins.finalize();
  sel.finalize();
  assert.equal(finalizeCalls, 2);
  db.close();
});

test("wasm2moon-kernel-host ASYNC_EXPORTS keeps sync exports synchronous and promising-compatible", async () => {
  installWasm2MoonRuntime();
  const mod = createWasm2MoonModule({
    splitIndex: {
      ASYNC_MODE: true,
      ASYNC_EXPORTS: ["async_entry"],
      IMPORTS: [],
      EXPORTS: {
        abi_version: ["fn_sig_0", 0],
        async_entry: ["fn_sig_0", 1],
      },
      GLOBAL_EXPORTS: {},
      createRuntime({ host }) {
        return {
          mem: { data: new Uint8Array(65536) },
          host,
          fn_sig_0: [
            (_rt) => 7,
            async (_rt) => 42,
          ],
        };
      },
    },
  });
  const inst = await WebAssembly.instantiate(mod, {});
  const ver = inst.exports.abi_version();
  assert.equal(ver instanceof Promise, false);
  assert.equal(ver, 7);
  const promisedVer = WebAssembly.promising(inst.exports.abi_version);
  assert.equal(await promisedVer(), 7);
  assert.equal(await inst.exports.async_entry(), 42);
});

test("build_split_js.py clears stale cross-chunk call aliases when _func is redefined", async () => {
  const pySrc = await readFile(new URL("../scripts/build_split_js.py", import.meta.url), "utf8");
  const popMatches = pySrc.match(/func_direct_alias\.pop\(fvar,\s*None\)/g) || [];
  assert.ok(popMatches.length >= 2, "expected func_direct_alias.pop(fvar, None) for non-elided slot and indirect calls");
});
