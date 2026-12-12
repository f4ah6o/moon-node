// Hybrid Node.js acceleration runtime for `moon-node`.
//
// Combines three execution tiers over `unkernel`'s Linux 7.x guest:
//   - Tier 3 (Real Node.js): Alpine aarch64 `node` (JIT enabled) + Zygote daemon + VM snapshot
//   - Tier 1 (Host JS / Crypto / Zlib): AF_VSOCK commands offloaded to the host JS engine
//   - Tier 2 (Host WebAssembly): AF_VSOCK direct host `WebAssembly.Module` cached execution
//
// Runs identically in modern browsers (Web Crypto + CompressionStream) and Node.js 24+.

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_WASM_CACHE_ENTRIES = 32;

const textDecoder = new TextDecoder();

/**
 * Selects the optimal kernel execution engine for the current host environment.
 * Native `unkernel.wasm` (JSPI) maximizes throughput for real Node.js guests;
 * `wasm2moon` Async Split-ESM JS provides universal fallback (e.g. non-JSPI browsers).
 */
export function selectKernelEngine(env = globalThis, { preferNativeWasm = true } = {}) {
  const hasWasm = typeof env?.WebAssembly !== "undefined";
  const hasJspi = hasWasm && typeof env.WebAssembly.Suspending === "function";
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
      ? "Configured to prefer wasm2moon Async Split-ESM JS kernel"
      : "WebAssembly JSPI unavailable; falling back to wasm2moon Async Split-ESM JS kernel",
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

export function createMoonNodeCommands({ onTrace = () => {} } = {}) {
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
  };
}

export const ZYGOTE_SERVER_SOURCE = `"use strict";
const net = require("node:net");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const PORT = Number(process.env.MOON_NODE_ZYGOTE_PORT || 18080);
const READY_FILE = process.env.MOON_NODE_ZYGOTE_READY || "/tmp/moon-node-zygote.ready";
const startedAt = Date.now();
let evalCount = 0;

function handleRequest(rawLine) {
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

const server = net.createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let resp;
      try {
        resp = handleRequest(line);
      } catch (err) {
        resp = { ok: false, error: String(err && err.stack ? err.stack : err) };
      }
      socket.end(JSON.stringify(resp) + "\\n");
    }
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
});
`;
