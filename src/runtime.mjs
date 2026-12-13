// Hybrid Node.js acceleration runtime for `moon-node`.
//
// Combines three execution tiers over `unkernel`'s Linux 7.x guest:
//   - Tier 3 (Real Node.js): Alpine aarch64 `node` (JIT enabled) + Zygote daemon + VM snapshot
//   - Tier 1 (Host JS / Crypto / Zlib): AF_VSOCK commands offloaded to the host JS engine
//   - Tier 2 (Host WebAssembly): AF_VSOCK direct host `WebAssembly.Module` cached execution
//
// Runs identically in modern browsers (Web Crypto + CompressionStream) and Node.js 24+.

import { dispatchMoonBitSqliteRpc } from "./node-sqlite-adapter.mjs";

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_WASM_CACHE_ENTRIES = 32;

const textDecoder = new TextDecoder();

/**
 * Selects the kernel execution engine for the current host environment.
 * Defaults to 0-Wasm `wasm2moon` Async Split-ESM Pure JS Linux 7.x (no Wasm, no JSPI);
 * native `unkernel.wasm` (JSPI) remains selectable via `preferNativeWasm: true`
 * or `preferredEngine: "unkernel-wasm-jspi"`.
 */
export function selectKernelEngine(
  env = globalThis,
  { preferNativeWasm = false, preferredEngine = "auto" } = {},
) {
  const hasWasm = typeof env?.WebAssembly !== "undefined";
  const hasJspi = hasWasm && typeof env.WebAssembly.Suspending === "function";
  if (preferredEngine === "wasm2moon-split-esm" || preferredEngine === "wasm2moon") {
    return {
      engine: "wasm2moon-split-esm",
      jspi: hasJspi,
      reason: "Explicitly selected wasm2moon Async Split-ESM Pure JS Linux kernel (0 Wasm, no JSPI)",
    };
  }
  if (preferredEngine === "unkernel-wasm-jspi" || preferredEngine === "jspi") {
    if (hasJspi) {
      return {
        engine: "unkernel-wasm-jspi",
        jspi: true,
        reason: "Explicitly selected native unkernel.wasm (WebAssembly JSPI)",
      };
    }
    return {
      engine: "wasm2moon-split-esm",
      jspi: false,
      reason: "WebAssembly JSPI unavailable; falling back to wasm2moon Async Split-ESM Pure JS Linux kernel",
    };
  }
  if (preferNativeWasm && hasJspi) {
    return {
      engine: "unkernel-wasm-jspi",
      jspi: true,
      reason: "WebAssembly JSPI available; using native unkernel.wasm for peak guest Node.js throughput",
    };
  }
  return {
    engine: "wasm2moon-split-esm",
    jspi: hasJspi,
    reason: hasJspi
      ? "Configured to prefer wasm2moon Async Split-ESM Pure JS Linux kernel (0 Wasm)"
      : "WebAssembly JSPI unavailable; falling back to wasm2moon Async Split-ESM Pure JS Linux kernel (0 Wasm)",
  };
}

async function readStreamBytes(readable, maxBytes = MAX_INPUT_BYTES) {
  if (!readable) return new Uint8Array(0);
  if (readable instanceof Uint8Array) return readable;
  const reader = readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`Input exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function digestBytes(algo, bytes) {
  const normalized = String(algo || "sha256").toLowerCase().replace(/[^a-z0-9]/g, "");
  const webMap = {
    sha256: "SHA-256",
    sha384: "SHA-384",
    sha512: "SHA-512",
  };
  const webAlgo = webMap[normalized];
  if (!webAlgo) {
    throw new Error(`Unsupported digest algorithm '${algo}'. Supported: sha256, sha384, sha512`);
  }
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest(webAlgo, bytes);
    return bytesToHex(new Uint8Array(digest));
  }
  const { createHash } = await import("node:crypto");
  return createHash(normalized).update(bytes).digest("hex");
}

async function gzipTransform(mode, bytes) {
  if (typeof CompressionStream === "function" && typeof DecompressionStream === "function") {
    const StreamCtor = mode === "gunzip" ? DecompressionStream : CompressionStream;
    const stream = new Blob([bytes]).stream().pipeThrough(new StreamCtor("gzip"));
    return readStreamBytes(stream, MAX_INPUT_BYTES * 2);
  }
  const zlib = await import("node:zlib");
  const out = mode === "gunzip" ? zlib.gunzipSync(bytes) : zlib.gzipSync(bytes, { level: 6 });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function evalHostJs(code, { stdinText = "", args = [] } = {}) {
  const lines = [];
  const errLines = [];
  const fmt = (...vals) =>
    vals.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ");
  const mockConsole = {
    log: (...v) => lines.push(fmt(...v)),
    info: (...v) => lines.push(fmt(...v)),
    warn: (...v) => errLines.push(fmt(...v)),
    error: (...v) => errLines.push(fmt(...v)),
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const t0 = performance.now();
  const fn = new AsyncFunction("console", "stdin", "argv", "performance", code);
  const ret = await fn(mockConsole, stdinText, args, performance);
  const ms = performance.now() - t0;
  if (lines.length === 0 && ret !== undefined) {
    lines.push(typeof ret === "string" ? ret : JSON.stringify(ret));
  }
  return {
    stdout: lines.join("\n"),
    stderr: errLines.join("\n"),
    ms,
  };
}

export function createMoonNodeCommands({ onTrace = () => {}, sqliteBridge = null } = {}) {
  let resolvedSqliteBridge = null;
  async function getSqliteBridge() {
    if (resolvedSqliteBridge) return resolvedSqliteBridge;
    if (!sqliteBridge) {
      throw new Error("moon-node-sqlite bridge is not configured on this host");
    }
    resolvedSqliteBridge = typeof sqliteBridge === "function" ? await sqliteBridge() : sqliteBridge;
    return resolvedSqliteBridge;
  }
  const wasmCache = new Map();

  function getCachedWasm(hash, bytes) {
    if (wasmCache.has(hash)) {
      const mod = wasmCache.get(hash);
      wasmCache.delete(hash);
      wasmCache.set(hash, mod);
      return { mod, cached: true };
    }
    const mod = new WebAssembly.Module(bytes);
    wasmCache.set(hash, mod);
    if (wasmCache.size > MAX_WASM_CACHE_ENTRIES) {
      const oldest = wasmCache.keys().next().value;
      wasmCache.delete(oldest);
    }
    return { mod, cached: false };
  }

  return {
    "moon-node-eval": async (ctx) => {
      const t0 = performance.now();
      const rawArgs = ctx.args || [];
      let code = "";
      let scriptArgs = [];
      if (rawArgs[0] === "-e" || rawArgs[0] === "--eval") {
        code = rawArgs[1] ?? "";
        scriptArgs = rawArgs.slice(2);
      } else if (rawArgs.length > 0 && !rawArgs[0].startsWith("-")) {
        code = rawArgs[0];
        scriptArgs = rawArgs.slice(1);
      }
      let stdinText = "";
      if (!ctx.isTTY?.stdin && ctx.stdin) {
        const bytes = await readStreamBytes(ctx.stdin);
        stdinText = textDecoder.decode(bytes);
        if (!code) {
          code = stdinText;
          stdinText = "";
        }
      }
      if (!code.trim()) {
        throw new Error("Usage: moon-node-eval -e '<code>' [args...]  (or pipe JS via stdin)");
      }
      const res = await evalHostJs(code, { stdinText, args: scriptArgs });
      const totalMs = performance.now() - t0;
      onTrace({
        layer: "moonbit",
        title: `Linux PID ${ctx.pid ?? "?"} → moon-node-eval (Host JS JIT Offload)`,
        detail: `host JS ${res.ms.toFixed(2)} ms | total ${totalMs.toFixed(2)} ms`,
      });
      return res.stdout ? res.stdout + "\n" : "";
    },

    "moon-node-crypto": async (ctx) => {
      const t0 = performance.now();
      const algo = ctx.args?.[0] || "sha256";
      const input = await readStreamBytes(ctx.stdin);
      const th = performance.now();
      const hex = await digestBytes(algo, input);
      const hashMs = performance.now() - th;
      const totalMs = performance.now() - t0;
      onTrace({
        layer: "moonbit",
        title: `Linux PID ${ctx.pid ?? "?"} → moon-node-crypto (${algo})`,
        detail: `${input.byteLength} B | host ${hashMs.toFixed(2)} ms | total ${totalMs.toFixed(2)} ms`,
      });
      return hex + "\n";
    },

    "moon-node-zlib": async (ctx) => {
      const t0 = performance.now();
      const args = ctx.args || [];
      const mode = args[0] === "gunzip" ? "gunzip" : "gzip";
      const asBase64 = args.includes("--base64");
      const rawIn = await readStreamBytes(ctx.stdin);
      const input =
        mode === "gunzip" && asBase64
          ? base64ToBytes(textDecoder.decode(rawIn).trim())
          : rawIn;
      const tz = performance.now();
      const out = await gzipTransform(mode, input);
      const zlibMs = performance.now() - tz;
      const totalMs = performance.now() - t0;
      onTrace({
        layer: "moonbit",
        title: `Linux PID ${ctx.pid ?? "?"} → moon-node-zlib (${mode})`,
        detail: `${input.byteLength} B → ${out.byteLength} B | host ${zlibMs.toFixed(2)} ms | total ${totalMs.toFixed(2)} ms`,
      });
      if (mode === "gzip" && asBase64) {
        return bytesToBase64(out) + "\n";
      }
      return out;
    },

    "moon-node-wasm": async (ctx) => {
      const t0 = performance.now();
      const args = ctx.args || [];
      const exportName = args[0];
      if (!exportName) {
        throw new Error("Usage: moon-node-wasm <exportName> [numArg1 ...] < module.wasm");
      }
      const numArgs = args.slice(1).map((a) => {
        const n = Number(a);
        if (!Number.isFinite(n)) throw new Error(`Invalid numeric Wasm argument: ${a}`);
        return n;
      });
      const wasmBytes = await readStreamBytes(ctx.stdin);
      if (wasmBytes.byteLength < 8) {
        throw new Error("moon-node-wasm requires a WebAssembly binary on stdin");
      }
      const hash = await digestBytes("sha256", wasmBytes);
      const tw = performance.now();
      const { mod, cached } = getCachedWasm(hash, wasmBytes);
      const inst = new WebAssembly.Instance(mod, {});
      const fn = inst.exports[exportName];
      if (typeof fn !== "function") {
        throw new Error(`Export '${exportName}' is not a function in Wasm module`);
      }
      const result = fn(...numArgs);
      const execMs = performance.now() - tw;
      const totalMs = performance.now() - t0;
      onTrace({
        layer: "wasm",
        title: `Linux PID ${ctx.pid ?? "?"} → moon-node-wasm (${exportName})`,
        detail: `host Wasm ${execMs.toFixed(2)} ms (cached=${cached}) | total ${totalMs.toFixed(2)} ms`,
      });
      return (
        JSON.stringify({
          ok: true,
          export: exportName,
          result: typeof result === "bigint" ? result.toString() : result,
          cached,
          execMs: Number(execMs.toFixed(2)),
          totalMs: Number(totalMs.toFixed(2)),
        }) + "\n"
      );
    },

    "moon-node-sqlite": async (ctx) => {
      const t0 = performance.now();
      const raw = textDecoder.decode(await readStreamBytes(ctx.stdin));
      const req = JSON.parse(raw || "{}");
      const bridge = await getSqliteBridge();
      const ts = performance.now();
      const res = dispatchMoonBitSqliteRpc(bridge, req);
      const sqlMs = performance.now() - ts;
      const totalMs = performance.now() - t0;
      onTrace({
        layer: "moonbit",
        title: `Linux PID ${ctx.pid ?? "?"} → moon-node-sqlite (${req.op || "?"})`,
        detail: `wasm2moon Pure MoonBit JS ${sqlMs.toFixed(2)} ms | total ${totalMs.toFixed(2)} ms`,
      });
      return JSON.stringify(res) + "\n";
    },
  };
}

export const VP_CLI_SOURCE = `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const OPT_DIR = "/opt/moon-node";

function loadAddon(name) {
  return require(path.join(OPT_DIR, name + ".linux-arm64-musl.node"));
}

async function runFmt(files, checkOnly) {
  const oxfmt = loadAddon("oxfmt");
  let changed = 0;
  for (const file of files) {
    const abs = path.resolve(file);
    const src = fs.readFileSync(abs, "utf8");
    const res = await oxfmt.format(
      path.basename(abs),
      src,
      { semi: true },
      async () => [],
      async () => "",
      async () => "",
      async () => "",
    );
    if (res.errors && res.errors.length > 0) {
      for (const e of res.errors) {
        console.error(e.message || String(e));
      }
      process.exitCode = 1;
      continue;
    }
    if (res.code !== src) {
      changed += 1;
      if (checkOnly) {
        console.log("Needs formatting: " + file);
      } else {
        fs.writeFileSync(abs, res.code, "utf8");
        console.log("Formatted: " + file);
      }
    } else {
      console.log("Already formatted: " + file);
    }
  }
  if (checkOnly && changed > 0) process.exitCode = 1;
}

async function runLint(files) {
  const oxlint = loadAddon("oxlint");
  const args = [...files.map((f) => path.resolve(f)), "--threads=1"];
  const ok = await oxlint.lint(
    args,
    async () => JSON.stringify({ Success: { name: "", ruleNames: [] } }),
    () => {},
    () => JSON.stringify({ Success: [] }),
    async () => {},
    () => {},
    async () => JSON.stringify({ Success: [] }),
  );
  if (!ok) process.exitCode = 1;
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === "-v" || sub === "--version" || sub === "version") {
    console.log("vp (moon-node Vite+ compatible CLI) | oxlint 1.43.0 + oxfmt 0.28.0 + Node " + process.version);
    return;
  }
  const files = rest.filter((a) => !a.startsWith("-"));
  if (sub === "fmt") {
    if (files.length === 0) throw new Error("Usage: vp fmt [--check] <file...>");
    await runFmt(files, rest.includes("--check"));
    return;
  }
  if (sub === "lint") {
    if (files.length === 0) throw new Error("Usage: vp lint <file...>");
    await runLint(files);
    return;
  }
  if (sub === "check") {
    if (files.length === 0) throw new Error("Usage: vp check <file...>");
    await runFmt(files, true);
    await runLint(files);
    return;
  }
  if (sub === "test") {
    const res = spawnSync(process.execPath, ["--test", ...rest], { stdio: "inherit" });
    process.exitCode = res.status ?? 1;
    return;
  }
  throw new Error("Unknown vp subcommand: " + sub + " (supported: fmt, lint, check, test, --version)");
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
`;

export const ZYGOTE_SERVER_SOURCE = `"use strict";
const net = require("node:net");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const PORT = Number(process.env.MOON_NODE_ZYGOTE_PORT || 18080);
const READY_FILE = process.env.MOON_NODE_ZYGOTE_READY || "/tmp/moon-node-zygote.ready";
const OPT_DIR = "/opt/moon-node";
const startedAt = Date.now();
let evalCount = 0;
let honoModulePromise = null;
let honoCache = { hash: null, app: null };
let oxfmtAddon = null;

function getHonoCtor() {
  if (!honoModulePromise) {
    honoModulePromise = import(path.join(OPT_DIR, "node_modules/hono/dist/index.js")).then((m) => m.Hono);
  }
  return honoModulePromise;
}

function getOxfmt() {
  if (!oxfmtAddon) {
    oxfmtAddon = require(path.join(OPT_DIR, "oxfmt.linux-arm64-musl.node"));
  }
  return oxfmtAddon;
}

async function handleHono(req) {
  const t0 = performance.now();
  const code = String(req.code || "");
  if (!code.trim()) throw new Error("Missing Hono app code");
  const sqliteBackend = req.sqliteBackend === "moonbit" ? "moonbit" : "alpine";
  const hash = crypto.createHash("sha256").update(sqliteBackend + ":" + code).digest("hex");
  let compiled = false;

  if (req.reset || !honoCache.app || honoCache.hash !== hash) {
    const Hono = await getHonoCtor();
    const { DatabaseSync } = sqliteBackend === "moonbit" && globalThis.__moonNode && globalThis.__moonNode.sqlite
      ? globalThis.__moonNode.sqlite
      : require("node:sqlite");
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const normalized = code.replace(/\\bexport\\s+default\\s+/, "return ");
    const factory = new AsyncFunction(
      "Hono",
      "DatabaseSync",
      "require",
      "process",
      "Buffer",
      "URL",
      "Request",
      "Response",
      "Headers",
      "__moonNode",
      normalized,
    );
    const app = await factory(
      Hono,
      DatabaseSync,
      require,
      process,
      Buffer,
      URL,
      Request,
      Response,
      Headers,
      globalThis.__moonNode,
    );
    if (!app || typeof app.fetch !== "function") {
      throw new Error("Hono script must return a Hono instance (e.g. \`return app;\`)");
    }
    honoCache = { hash, app };
    compiled = true;
  }

  const spec = req.req || {};
  const method = String(spec.method || "GET").toUpperCase();
  const reqPath = String(spec.path || "/");
  const url = new URL(reqPath.startsWith("/") ? reqPath : "/" + reqPath, "http://moon-node.local");
  const init = { method, headers: spec.headers || {} };
  if (spec.body !== undefined && spec.body !== null && method !== "GET" && method !== "HEAD") {
    init.body = typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body);
  }
  const res = await honoCache.app.fetch(new Request(url, init));
  const body = await res.text();
  const headers = Object.fromEntries(res.headers.entries());
  const innerMs = Number((performance.now() - t0).toFixed(2));
  evalCount += 1;
  return {
    ok: true,
    status: res.status,
    headers,
    body,
    compiled,
    sqliteEngine: sqliteBackend === "moonbit" ? "wasm2moon-pure-moonbit-js" : "alpine-node-sqlite-c",
    innerMs,
  };
}

async function handleVp(req) {
  const t0 = performance.now();
  const subcmd = String(req.subcmd || "check");
  const code = String(req.code || "");
  const safeName = path.basename(String(req.filename || "demo.js")).replace(/[^a-zA-Z0-9._-]/g, "_") || "demo.js";
  const workDir = "/tmp/moon-node-vp";
  fs.mkdirSync(workDir, { recursive: true });
  const targetFile = path.join(workDir, safeName);
  fs.writeFileSync(targetFile, code, "utf8");
  evalCount += 1;

  if (subcmd === "version") {
    const out = spawnSync(process.execPath, [path.join(OPT_DIR, "vp.cjs"), "--version"], { encoding: "utf8" });
    return {
      ok: true,
      subcmd,
      exitCode: out.status ?? 0,
      stdout: (out.stdout || "").trim(),
      stderr: (out.stderr || "").trim(),
      innerMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  if (subcmd === "fmt") {
    const oxfmt = getOxfmt();
    const res = await oxfmt.format(
      safeName,
      code,
      { semi: true },
      async () => [],
      async () => "",
      async () => "",
      async () => "",
    );
    const errors = (res.errors || []).map((e) => e.message || String(e));
    const formatted = errors.length === 0 ? res.code : code;
    const changed = formatted !== code;
    return {
      ok: errors.length === 0,
      subcmd,
      exitCode: errors.length === 0 ? 0 : 1,
      formatted,
      changed,
      stdout: errors.length === 0
        ? (changed ? "Formatted " + safeName + " via Rust oxfmt N-API." : safeName + " is already formatted.")
        : "",
      stderr: errors.join("\\n"),
      innerMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  if (subcmd === "lint") {
    const out = spawnSync(process.execPath, [path.join(OPT_DIR, "vp.cjs"), "lint", targetFile], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    return {
      ok: true,
      subcmd,
      exitCode: out.status ?? 0,
      stdout: (out.stdout || "").trim(),
      stderr: (out.stderr || "").trim(),
      innerMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  if (subcmd === "check") {
    const oxfmt = getOxfmt();
    const fmtRes = await oxfmt.format(
      safeName,
      code,
      { semi: true },
      async () => [],
      async () => "",
      async () => "",
      async () => "",
    );
    const fmtChanged = fmtRes.code !== code;
    const lintOut = spawnSync(process.execPath, [path.join(OPT_DIR, "vp.cjs"), "lint", targetFile], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    const fmtSummary = fmtChanged
      ? "[oxfmt] Formatting differences detected (click 'vp fmt' to auto-format)."
      : "[oxfmt] Formatting OK.";
    const combinedStdout = [fmtSummary, "", "[oxlint]", (lintOut.stdout || "").trim()].join("\\n").trim();
    const exitCode = (fmtChanged ? 1 : 0) || (lintOut.status ?? 0);
    return {
      ok: true,
      subcmd,
      exitCode,
      formatted: fmtRes.code,
      changed: fmtChanged,
      stdout: combinedStdout,
      stderr: (lintOut.stderr || "").trim(),
      innerMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  if (subcmd === "test") {
    const out = spawnSync(process.execPath, ["--test", targetFile], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    return {
      ok: true,
      subcmd,
      exitCode: out.status ?? 0,
      stdout: (out.stdout || "").trim(),
      stderr: (out.stderr || "").trim(),
      innerMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  throw new Error("Unsupported vp subcmd: " + subcmd);
}

async function handleRequest(rawLine) {
  const t0 = performance.now();
  let req;
  try {
    req = JSON.parse(rawLine);
  } catch {
    req = { op: "eval", code: rawLine };
  }
  const op = req.op || "eval";
  if (op === "ping") {
    return { ok: true, pong: true, pid: process.pid, node: process.version, evalCount, uptimeMs: Date.now() - startedAt };
  }
  if (op === "stats") {
    return { ok: true, pid: process.pid, node: process.version, evalCount, mem: process.memoryUsage() };
  }
  if (op === "hono") {
    return handleHono(req);
  }
  if (op === "vp") {
    return handleVp(req);
  }
  let code = req.code || "";
  if (op === "runFile") {
    const file = path.resolve(String(req.file || ""));
    code = fs.readFileSync(file, "utf8");
  }
  const logs = [];
  const sandboxConsole = {
    log: (...a) => logs.push(a.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")),
    error: (...a) => logs.push(a.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")),
  };
  evalCount += 1;
  const ctx = vm.createContext({
    console: sandboxConsole,
    require,
    process,
    Buffer,
    performance,
    setTimeout,
    clearTimeout,
    URL,
    TextEncoder,
    TextDecoder,
    __moonNode: globalThis.__moonNode,
  });
  const value = vm.runInContext(code, ctx, { filename: req.file || "zygote-eval.js" });
  const innerMs = Number((performance.now() - t0).toFixed(2));
  return {
    ok: true,
    value: value === undefined ? null : value,
    stdout: logs.join("\\n"),
    innerMs,
  };
}

const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  let buf = "";
  let pending = 0;
  let ended = false;
  const maybeClose = () => {
    if (ended && pending === 0 && !socket.writableEnded) {
      socket.end();
    }
  };
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      pending += 1;
      handleRequest(line)
        .then((resp) => {
          socket.end(JSON.stringify(resp) + "\\n");
        })
        .catch((err) => {
          socket.end(JSON.stringify({ ok: false, error: String(err && err.stack ? err.stack : err) }) + "\\n");
        })
        .finally(() => {
          pending -= 1;
          maybeClose();
        });
    }
  });
  socket.on("end", () => {
    ended = true;
    maybeClose();
  });
});

server.listen(PORT, "127.0.0.1", () => {
  fs.writeFileSync(READY_FILE, String(process.pid) + "\\n");
});
`;

export const PRELOAD_ACCEL_SOURCE = `"use strict";
const { execFileSync } = require("node:child_process");

function runHostCommand(cmd, args, input) {
  return execFileSync(cmd, args, {
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

globalThis.__moonNode = Object.freeze({
  evalHost(code, stdin = "") {
    return runHostCommand("moon-node-eval", ["-e", String(code)], stdin).toString("utf8").trimEnd();
  },
  sha256Host(data) {
    return runHostCommand("moon-node-crypto", ["sha256"], data).toString("utf8").trim();
  },
  gzipHost(data) {
    return runHostCommand("moon-node-zlib", ["gzip"], data);
  },
  gunzipHost(data) {
    return runHostCommand("moon-node-zlib", ["gunzip"], data);
  },
  wasmCall(wasmBytes, exportName, args = []) {
    const out = runHostCommand(
      "moon-node-wasm",
      [String(exportName), ...args.map(String)],
      Buffer.isBuffer(wasmBytes) ? wasmBytes : Buffer.from(wasmBytes),
    ).toString("utf8");
    return JSON.parse(out);
  },
  sqlite: (() => {
    function rpc(req) {
      const raw = runHostCommand("moon-node-sqlite", [], JSON.stringify(req)).toString("utf8").trim();
      const res = JSON.parse(raw);
      if (!res.ok) throw new Error(res.error || "moon-node-sqlite RPC failed");
      return res;
    }
    function encVal(v) {
      if (v === undefined || v === null) return null;
      if (typeof v === "bigint") return Number(v);
      if (Buffer.isBuffer(v)) return { __blob_b64: v.toString("base64") };
      if (ArrayBuffer.isView(v)) {
        return { __blob_b64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64") };
      }
      return v;
    }
    function decVal(v) {
      if (v && typeof v === "object" && typeof v.__blob_b64 === "string") {
        return new Uint8Array(Buffer.from(v.__blob_b64, "base64"));
      }
      return v;
    }
    function encParams(args) {
      if (!args || args.length === 0) return "[]";
      if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && !ArrayBuffer.isView(args[0])) {
        const o = {};
        for (const [k, v] of Object.entries(args[0])) o[k] = encVal(v);
        return JSON.stringify(o);
      }
      return JSON.stringify(args.map(encVal));
    }
    class StatementSync {
      constructor(db, sql) { this._db = db; this._sql = String(sql); }
      get sourceSQL() { return this._sql; }
      run(...params) {
        const r = rpc({ op: "run", dbId: this._db._id(), sql: this._sql, paramsJson: encParams(params) });
        return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
      }
      all(...params) {
        const r = rpc({ op: "query", dbId: this._db._id(), sql: this._sql, paramsJson: encParams(params) });
        const cols = r.columns || [];
        return (r.rows || []).map((row) => {
          const obj = Object.create(null);
          for (let i = 0; i < cols.length; i++) obj[cols[i]] = decVal(row[i]);
          return obj;
        });
      }
      get(...params) {
        const rows = this.all(...params);
        return rows.length > 0 ? rows[0] : undefined;
      }
      *iterate(...params) {
        for (const row of this.all(...params)) yield row;
      }
    }
    class DatabaseSync {
      static engine = "wasm2moon-pure-moonbit-js";
      constructor(location = ":memory:", options = {}) {
        if (location instanceof Uint8Array) {
          this._handle = rpc({ op: "openB64", base64: Buffer.from(location).toString("base64"), readOnly: Boolean(options && options.readOnly) }).dbId;
        } else {
          this._handle = rpc({ op: "open" }).dbId;
        }
      }
      _id() {
        if (this._handle < 0) throw new Error("Database is closed");
        return this._handle;
      }
      exec(sql) { rpc({ op: "exec", dbId: this._id(), sql: String(sql) }); }
      prepare(sql) { this._id(); return new StatementSync(this, sql); }
      close() { if (this._handle >= 0) { rpc({ op: "close", dbId: this._handle }); this._handle = -1; } }
      serialize() { return new Uint8Array(Buffer.from(rpc({ op: "serialize", dbId: this._id() }).base64, "base64")); }
      snapshot() { return rpc({ op: "snapshot", dbId: this._id() }).snapId; }
      restore(snapId) { rpc({ op: "restore", dbId: this._id(), snapId: Number(snapId) }); return true; }
    }
    return Object.freeze({ DatabaseSync, StatementSync, version: () => rpc({ op: "version" }).version });
  })(),
});

if (process.env.MOON_NODE_SQLITE_BACKEND === "moonbit") {
  const Module = require("node:module");
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "node:sqlite") return globalThis.__moonNode.sqlite;
    return origLoad.apply(this, arguments);
  };
}
`;
