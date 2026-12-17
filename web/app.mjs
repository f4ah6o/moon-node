import { createMoonNodeCommands, evalHostJs, selectKernelEngine } from "./src/runtime.mjs";
import { createNodeSqliteAdapter } from "./src/node-sqlite-adapter.mjs";
import { installWasm2MoonRuntime, loadWasm2MoonKernel } from "./src/wasm2moon-kernel-host.mjs";

const WASM_SUM_BYTES = [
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
];

const DEFAULT_HONO_CODE = `// Real Hono 5 + node:sqlite (Alpine C or wasm2moon 0-Wasm Pure MoonBit SQLite)
// Runs on JSPI Wasm, 0-Wasm Pure JS Linux 7.x, or 0-Wasm Instant Host Mode
const os = require("node:os");
const app = new Hono();
const db = new DatabaseSync(":memory:");

db.exec(\`
  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0
  )
\`);

if (db.prepare("SELECT COUNT(*) AS c FROM todos").get().c === 0) {
  const ins = db.prepare("INSERT INTO todos (title, done) VALUES (?, ?)");
  ins.run("Boot Alpine 3.24 + Node.js v24 (JSPI Wasm or 0-Wasm Pure JS Linux)", 1);
  ins.run("Serve Hono + node:sqlite (Alpine C or Pure MoonBit 0-Wasm)", 0);
  ins.run("Run Rust oxfmt & oxlint N-API addons", 0);
}

app.get("/api/todos", (c) => {
  const items = db.prepare("SELECT id, title, done FROM todos ORDER BY id DESC").all();
  return c.json({ node: process.version, arch: process.arch, kernel: os.release(), items });
});

app.post("/api/todos", async (c) => {
  const body = await c.req.json();
  const title = String(body.title || "").trim();
  if (!title) return c.json({ error: "title required" }, 400);
  const info = db.prepare("INSERT INTO todos (title) VALUES (?)").run(title);
  return c.json({ id: Number(info.lastInsertRowid), title, done: 0 }, 201);
});

app.post("/api/todos/:id/toggle", (c) => {
  const id = Number(c.req.param("id"));
  db.prepare("UPDATE todos SET done = CASE WHEN done = 1 THEN 0 ELSE 1 END WHERE id = ?").run(id);
  return c.json({ ok: true });
});

app.delete("/api/todos/:id", (c) => {
  const id = Number(c.req.param("id"));
  db.prepare("DELETE FROM todos WHERE id = ?").run(id);
  return c.json({ ok: true });
});

app.get("/", (c) => {
  return c.html(\`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 18px; background: #f6f8fa; color: #1f2328; }
  .box { max-width: 520px; margin: 0 auto; background: #fff; border: 1px solid #d0d7de; border-radius: 12px; padding: 16px; box-shadow: 0 2px 8px rgba(0,0,0,.04); }
  h2 { margin: 0 0 4px; font-size: 1.1rem; }
  .meta { font-size: 0.78rem; color: #57606a; font-family: ui-monospace, monospace; margin-bottom: 12px; }
  form { display: flex; gap: 6px; margin-bottom: 12px; }
  input { flex: 1; padding: 7px 10px; border: 1px solid #d0d7de; border-radius: 7px; font-size: 0.9rem; }
  button { padding: 7px 12px; border: 1px solid #1f883d; background: #1f883d; color: #fff; border-radius: 7px; font-weight: 600; cursor: pointer; }
  ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
  li { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid #e5e9ef; border-radius: 8px; }
  li.done span { text-decoration: line-through; color: #6e7781; }
  .del { background: #fff; color: #cf222e; border-color: #d0d7de; padding: 4px 8px; font-size: 0.78rem; }
</style>
</head>
<body>
  <div class="box">
    <h2>Hono + node:sqlite Todos</h2>
    <div id="meta" class="meta">Loading from moon-node…</div>
    <form id="add-form">
      <input id="title" placeholder="Add a todo stored in SQLite…" required />
      <button type="submit">Add</button>
    </form>
    <ul id="list"></ul>
  </div>
  <script>
    async function load() {
      const res = await fetch("/api/todos");
      const data = await res.json();
      document.getElementById("meta").textContent =
        "Node " + data.node + " (" + data.arch + ") • Linux " + data.kernel + " • " + data.items.length + " rows";
      const ul = document.getElementById("list");
      ul.innerHTML = "";
      for (const item of data.items) {
        const li = document.createElement("li");
        if (item.done) li.className = "done";
        const span = document.createElement("span");
        span.textContent = (item.done ? "✓ " : "○ ") + item.title;
        span.style.cursor = "pointer";
        span.onclick = async () => { await fetch("/api/todos/" + item.id + "/toggle", { method: "POST" }); load(); };
        const del = document.createElement("button");
        del.className = "del";
        del.textContent = "Delete";
        del.onclick = async () => { await fetch("/api/todos/" + item.id, { method: "DELETE" }); load(); };
        li.append(span, del);
        ul.appendChild(li);
      }
    }
    document.getElementById("add-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = document.getElementById("title");
      const title = input.value.trim();
      if (!title) return;
      input.value = "";
      await fetch("/api/todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });
      load();
    });
    load();
  </script>
</body>
</html>\`);
});

return app;`;

const DEFAULT_VP_CODE = `// Try: "vp fmt" (Rust oxfmt), "vp lint" (Rust oxlint), "vp check", or "vp test"!
const test = require("node:test");
const assert = require("node:assert/strict");

const unusedDebugFlag = true;

function   sumRange(n){
let total=0
for(let i=1;i<=n;i++){total+=i}
return total
}

test("sumRange computes 1..100", () => {
  assert.equal(sumRange(100), 5050);
});

test("process runs real Alpine Node.js v24", () => {
  assert.match(process.version, /^v24\\./);
});
`;

const PRESETS = {
  node: `const os = require("node:os");
const fs = require("node:fs");
JSON.stringify({
  node: process.version,
  arch: process.arch,
  platform: process.platform,
  kernel: os.release(),
  optMoonNode: fs.readdirSync("/opt/moon-node"),
}, null, 2);`,
  tier1: `const evalRes = __moonNode.evalHost("return 21 * 2;");
const sha256 = __moonNode.sha256Host(Buffer.from("moon-node"));
const gz = __moonNode.gzipHost(Buffer.from("hello moon-node ".repeat(40)));
const roundtrip = __moonNode.gunzipHost(gz).toString("utf8").length;
JSON.stringify({ evalRes, sha256, gzipBytes: gz.length, roundtrip }, null, 2);`,
  tier2: `const wasm = new Uint8Array(${JSON.stringify(WASM_SUM_BYTES)});
const first = __moonNode.wasmCall(wasm, "sum", [50_000_000]);
const cached = __moonNode.wasmCall(wasm, "sum", [50_000_000]);
JSON.stringify({ first, cached }, null, 2);`,
  bench: `function sieve(limit) {
  const s = new Uint8Array(limit + 1);
  let count = 0;
  for (let i = 2; i <= limit; i++) {
    if (!s[i]) {
      count++;
      for (let j = i * i; j <= limit; j += i) s[j] = 1;
    }
  }
  return count;
}
const t0 = performance.now();
const guestCount = sieve(500_000);
const guestMs = +(performance.now() - t0).toFixed(2);

const t1 = performance.now();
const hostCount = Number(__moonNode.evalHost(\`
  const limit = 500000;
  const s = new Uint8Array(limit + 1);
  let count = 0;
  for (let i = 2; i <= limit; i++) {
    if (!s[i]) {
      count++;
      for (let j = i * i; j <= limit; j += i) s[j] = 1;
    }
  }
  return count;
\`));
const hostMs = +(performance.now() - t1).toFixed(2);
JSON.stringify({ guestCount, guestMs, hostCount, hostMs, speedup: +(guestMs / hostMs).toFixed(1) + "x" }, null, 2);`,
};

const $ = (id) => document.getElementById(id);
const elEngine = $("engine-badge");
const elState = $("m-state");
const elKernelMetric = $("m-kernel");
const elBoot = $("m-boot");
const elEval = $("m-eval");
const elSize = $("m-size");
const elStatus = $("status-line");
const elArchLine = $("arch-line");

const btnRestore = $("btn-restore");
const btnCold = $("btn-cold");
const btnHost = $("btn-host");
const elKernelEngine = $("kernel-engine");

// Tab 1: Hono
const elHonoEditor = $("hono-editor");
const elHonoPath = $("hono-path");
const elHonoPreview = $("hono-preview");
const elHonoLog = $("hono-log");
const elHonoTiming = $("hono-timing");
const btnHonoRun = $("btn-hono-run");
const btnHonoReset = $("btn-hono-reset");
const btnHonoGo = $("btn-hono-go");
const elHonoSqliteBackend = $("hono-sqlite-backend");

// Tab 2: vp
const elVpEditor = $("vp-editor");
const elVpOutput = $("vp-output");
const elVpTiming = $("vp-timing");
const elVpExit = $("vp-exit");
const btnVpReset = $("btn-vp-reset");
const vpActionBtns = Array.from(document.querySelectorAll(".vp-action"));

// Tab 3: REPL
const elEditor = $("code-editor");
const elOutput = $("output");
const elRunHint = $("run-hint");
const btnRun = $("btn-run");
const btnClear = $("btn-clear");

let vm = null;
let mode = null; // "vm" | "host"
let activeKernelEngine = null; // "wasm2moon-split-esm" | "unkernel-wasm-jspi" | "host"
let reportMeta = null;
let moonBitSqliteBridgePromise = null;
let wasm2moonKernelPromise = null;
let hostHonoCtorPromise = null;
let hostHonoCache = { hash: null, app: null };

function updateArchitectureDisplay(engineKind) {
  if (!elArchLine || !elKernelMetric) return;
  if (engineKind === "host") {
    elKernelMetric.textContent = "Host JS (0 Wasm)";
    elArchLine.innerHTML =
      "Active Stack: Browser JS Engine → <strong>Hono 5 + wasm2moon Pure MoonBit SQLite (0 Wasm / 0 C FFI)</strong>";
    btnCold.title = "";
    return;
  }
  const isPureJs = engineKind === "wasm2moon-split-esm";
  elKernelMetric.textContent = isPureJs ? "Pure JS (0 Wasm)" : "unkernel.wasm (JSPI)";
  elArchLine.innerHTML = isPureJs
    ? "Stack: Browser JS → <strong>MoonBit Pure JS Linux 7.x (0 Wasm / No JSPI)</strong> → Alpine 3.24 (Zygote) → Real Node.js v24 + 0-Wasm MoonBit SQLite"
    : "Stack: Browser JS → <strong>unkernel.wasm (JSPI + AArch64 JIT)</strong> → Alpine 3.24 (Zygote) → Real Node.js v24 + AF_VSOCK Offload";
  btnCold.title = isPureJs
    ? "Pure JS Linux runs with JIT off; V8 cold boot is very slow. Use Instant Boot (Zygote Snapshot) instead."
    : "";
}

function getWasm2MoonKernel() {
  if (!wasm2moonKernelPromise) {
    wasm2moonKernelPromise = loadWasm2MoonKernel(
      new URL("./vendor/wasm2moon-kernel/", import.meta.url),
    ).catch((err) => {
      wasm2moonKernelPromise = null;
      throw err;
    });
  }
  return wasm2moonKernelPromise;
}

function getMoonBitSqliteBridge() {
  if (!moonBitSqliteBridgePromise) {
    moonBitSqliteBridgePromise = import("./assets/moonbit-sqlite.mjs");
  }
  return moonBitSqliteBridgePromise;
}

function getHostHonoCtor() {
  if (!hostHonoCtorPromise) {
    hostHonoCtorPromise = import("./assets/hono/index.js").then((m) => m.Hono);
  }
  return hostHonoCtorPromise;
}

function resolveSqliteBackend() {
  const chosen = elHonoSqliteBackend?.value || "auto";
  if (mode === "host") return "moonbit";
  if (chosen === "moonbit") return "moonbit";
  if (chosen === "alpine") return "alpine";
  return activeKernelEngine === "wasm2moon-split-esm" ? "moonbit" : "alpine";
}

async function runHostHono({ code, reset = false, req = {} }) {
  const t0 = performance.now();
  const key = code;
  let compiled = false;
  if (reset || !hostHonoCache.app || hostHonoCache.hash !== key) {
    const [Hono, mbBridge] = await Promise.all([getHostHonoCtor(), getMoonBitSqliteBridge()]);
    const sqliteMod = createNodeSqliteAdapter(mbBridge);
    const { DatabaseSync } = sqliteMod;
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const normalized = String(code || "").replace(/\bexport\s+default\s+/, "return ");
    const hostProcess = {
      version: "v24 (Host JS + wasm2moon Pure MoonBit SQLite " + DatabaseSync.sqliteVersion + ")",
      platform: "browser-host",
      arch: "js",
    };
    const hostRequire = (id) => {
      if (id === "node:sqlite" || id === "sqlite") return sqliteMod;
      if (id === "node:os" || id === "os") return { release: () => "browser-host (0 Wasm)" };
      throw new Error("Module '" + id + "' is only available in Alpine VM mode");
    };
    const factory = new AsyncFunction(
      "Hono",
      "DatabaseSync",
      "require",
      "process",
      "URL",
      "Request",
      "Response",
      "Headers",
      normalized,
    );
    const hApp = await factory(Hono, DatabaseSync, hostRequire, hostProcess, URL, Request, Response, Headers);
    if (!hApp || typeof hApp.fetch !== "function") {
      throw new Error("Hono script must return a Hono instance (e.g. return app;)");
    }
    hostHonoCache = { hash: key, app: hApp };
    compiled = true;
  }
  const method = String(req.method || "GET").toUpperCase();
  const reqPath = String(req.path || "/");
  const url = new URL(reqPath.startsWith("/") ? reqPath : "/" + reqPath, "http://moon-node.local");
  const init = { method, headers: req.headers || {} };
  if (req.body !== undefined && req.body !== null && method !== "GET" && method !== "HEAD") {
    init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  }
  const res = await hostHonoCache.app.fetch(new Request(url, init));
  const body = await res.text();
  const headers = Object.fromEntries(res.headers.entries());
  const innerMs = Number((performance.now() - t0).toFixed(2));
  return {
    wallMs: innerMs.toFixed(1),
    parsed: {
      ok: true,
      status: res.status,
      headers,
      body,
      compiled,
      sqliteEngine: "wasm2moon-pure-moonbit-js",
      innerMs,
    },
  };
}

async function dispatchHonoRequest({ code, reset = false, req = {} }) {
  if (mode === "host") {
    return runHostHono({ code, reset, req });
  }
  return queryZygote({
    op: "hono",
    code,
    reset,
    sqliteBackend: resolveSqliteBackend(),
    req,
  });
}

function setStatus(text, kind = "") {
  elStatus.textContent = text;
  elStatus.className = `status ${kind}`.trim();
}

function logLine(text) {
  elOutput.textContent += (elOutput.textContent ? "\n" : "") + text;
  elOutput.scrollTop = elOutput.scrollHeight;
}

function logHono(text) {
  elHonoLog.textContent = text + (elHonoLog.textContent ? "\n" + elHonoLog.textContent : "");
}

function setVmActionButtons(enabled) {
  btnRun.disabled = !enabled && mode !== "host";
  btnHonoRun.disabled = !enabled;
  btnHonoReset.disabled = !enabled;
  btnHonoGo.disabled = !enabled;
  vpActionBtns.forEach((b) => {
    b.disabled = !enabled;
  });
}

async function queryZygote(payload) {
  if (mode !== "vm" || !vm) {
    throw new Error("Guest Linux VM is not booted. Click Instant Boot first.");
  }
  const t0 = performance.now();
  const res = await vm.exec(
    "/bin/sh",
    ["-c", `printf '%s\\n' "$1" | nc 127.0.0.1 18080`, "sh", JSON.stringify(payload)],
    { user: "root" },
  );
  const wallMs = Number((performance.now() - t0).toFixed(1));
  elEval.textContent = `${wallMs} ms`;
  if (res.exitCode !== 0) {
    throw new Error(res.stderr || res.stdout || "Guest Zygote command failed");
  }
  const parsed = JSON.parse(res.stdout.trim());
  return { wallMs, parsed };
}

function injectIframeBridge(html) {
  const bridge = `<script>
(function () {
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!url.startsWith("/")) return origFetch(input, init);
    return new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      function onMsg(ev) {
        if (ev.data && ev.data.__moonRes && ev.data.id === id) {
          window.removeEventListener("message", onMsg);
          const r = ev.data;
          resolve({
            ok: r.status >= 200 && r.status < 300,
            status: r.status,
            headers: new Headers(r.headers || {}),
            text: async () => r.body,
            json: async () => JSON.parse(r.body),
          });
        }
      }
      window.addEventListener("message", onMsg);
      window.parent.postMessage({
        __moonReq: true,
        id,
        path: url,
        method: (init && init.method) || "GET",
        headers: (init && init.headers) || {},
        body: init && init.body !== undefined ? init.body : null,
      }, "*");
    });
  };
})();
</script>`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => m + bridge);
  }
  return bridge + html;
}

async function renderHonoRoute({ reset = false } = {}) {
  const reqPath = elHonoPath.value.trim() || "/";
  btnHonoRun.disabled = true;
  btnHonoGo.disabled = true;
  const isPureJsVm = mode === "vm" && activeKernelEngine === "wasm2moon-split-esm";
  elHonoTiming.textContent = isPureJsVm
    ? `GET ${reqPath} — running in Pure JS Linux (JIT off)…`
    : `GET ${reqPath} — running…`;
  logHono(`GET ${reqPath} → running${isPureJsVm ? " (Pure JS Linux, JIT off — first request may take ~15-30s)" : ""}…`);
  elHonoPreview.srcdoc = `<!doctype html><html><body style="margin:0;padding:20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f6f8fa;color:#1f2328;"><div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #d0d7de;border-radius:12px;padding:16px;"><div style="font-weight:600;margin-bottom:6px;">Running Hono + node:sqlite (GET ${reqPath.replace(/</g, "&lt;")})…</div><div style="font-size:0.84rem;color:#57606a;">${isPureJsVm ? "Executing real Alpine aarch64 Node.js v24 inside 0-Wasm Pure JS Linux (JIT off). First request typically takes ~15–30s; switch to unkernel.wasm (JSPI) or Instant Host Mode for instant responses." : "Dispatching request to Hono + SQLite…"}</div></div></body></html>`;
  try {
    const { wallMs, parsed } = await dispatchHonoRequest({
      code: elHonoEditor.value,
      reset,
      req: { method: "GET", path: reqPath },
    });
    if (!parsed.ok) {
      elHonoTiming.textContent = `error (${wallMs} ms)`;
      logHono(`[hono error] ${parsed.error}`);
      elHonoPreview.srcdoc = `<pre style="padding:14px;color:#cf222e;font-family:monospace;white-space:pre-wrap;">${parsed.error.replace(/</g, "&lt;")}</pre>`;
      return;
    }
    const engLabel = parsed.sqliteEngine === "wasm2moon-pure-moonbit-js" ? "MoonBit SQLite" : "Alpine C SQLite";
    elHonoTiming.textContent = `HTTP ${parsed.status} • ${engLabel} • ${parsed.innerMs} ms (wall ${wallMs} ms)`;
    logHono(`GET ${reqPath} → ${parsed.status} [${engLabel}] (${parsed.innerMs} ms / wall ${wallMs} ms${parsed.compiled ? ", compiled" : ""})`);
    const ct = String(parsed.headers?.["content-type"] || "");
    if (ct.includes("text/html")) {
      elHonoPreview.srcdoc = injectIframeBridge(parsed.body);
    } else {
      const escaped = parsed.body.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      elHonoPreview.srcdoc = `<!doctype html><html><body style="margin:0;padding:14px;font-family:ui-monospace,monospace;background:#0d1117;color:#e6edf3;"><pre style="margin:0;white-space:pre-wrap;">${escaped}</pre></body></html>`;
    }
  } catch (err) {
    logHono(`[error] ${err.message}`);
  } finally {
    if (mode === "vm" || mode === "host") {
      btnHonoRun.disabled = false;
      btnHonoGo.disabled = false;
    }
  }
}

window.addEventListener("message", async (ev) => {
  if (ev.source !== elHonoPreview.contentWindow || !ev.data?.__moonReq) return;
  const { id, path, method, headers, body } = ev.data;
  elHonoTiming.textContent = `${method} ${path} — running…`;
  logHono(`${method} ${path} → running…`);
  try {
    const { wallMs, parsed } = await dispatchHonoRequest({
      code: elHonoEditor.value,
      req: { method, path, headers, body },
    });
    if (!parsed.ok) {
      logHono(`${method} ${path} → 500 (${wallMs} ms) ${parsed.error}`);
      ev.source.postMessage({ __moonRes: true, id, status: 500, headers: {}, body: JSON.stringify({ error: parsed.error }) }, "*");
      return;
    }
    const engLabel = parsed.sqliteEngine === "wasm2moon-pure-moonbit-js" ? "MoonBit SQLite" : "Alpine C SQLite";
    elHonoTiming.textContent = `${method} ${path} → ${parsed.status} • ${engLabel} • ${parsed.innerMs} ms`;
    logHono(`${method} ${path} → ${parsed.status} [${engLabel}] (${parsed.innerMs} ms / wall ${wallMs} ms)`);
    ev.source.postMessage(
      { __moonRes: true, id, status: parsed.status, headers: parsed.headers, body: parsed.body },
      "*",
    );
  } catch (err) {
    ev.source.postMessage({ __moonRes: true, id, status: 500, headers: {}, body: JSON.stringify({ error: err.message }) }, "*");
  }
});

async function runVp(subcmd) {
  vpActionBtns.forEach((b) => {
    b.disabled = true;
  });
  elVpTiming.textContent = `Running vp ${subcmd}…`;
  try {
    const { wallMs, parsed } = await queryZygote({
      op: "vp",
      subcmd,
      filename: "demo.js",
      code: elVpEditor.value,
    });
    if (subcmd === "fmt" && parsed.ok && typeof parsed.formatted === "string") {
      elVpEditor.value = parsed.formatted;
    }
    elVpTiming.textContent = `vp ${subcmd}: guest ${parsed.innerMs} ms (wall ${wallMs} ms)`;
    elVpExit.textContent = `exit ${parsed.exitCode ?? (parsed.ok ? 0 : 1)}`;
    const out = [parsed.stdout, parsed.stderr, parsed.error].filter(Boolean).join("\n");
    elVpOutput.textContent = out || "(no output)";
  } catch (err) {
    elVpTiming.textContent = `vp ${subcmd} failed`;
    elVpOutput.textContent = `[error] ${err.message}`;
  } finally {
    if (mode === "vm") {
      vpActionBtns.forEach((b) => {
        b.disabled = false;
      });
    }
  }
}

async function registerCoiServiceWorker() {
  if (globalThis.crossOriginIsolated || !("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("./coi-serviceworker.js");
    if (reg.active && !navigator.serviceWorker.controller) {
      logLine("[coi] Service worker active; reload once if SharedArrayBuffer is needed.");
    }
  } catch (err) {
    logLine(`[coi] Skipped service worker registration: ${err.message}`);
  }
}

async function loadReportMeta() {
  try {
    const resp = await fetch("./assets/report.json");
    if (!resp.ok) return;
    reportMeta = await resp.json();
    const erofsMiB = reportMeta?.env?.erofsMiB;
    const snapGz = reportMeta?.snapshot?.gzipMiB;
    elSize.textContent = `${erofsMiB ?? "~37"} / ${snapGz ?? "?"} MiB`;
  } catch {
    elSize.textContent = "local";
  }
}

async function loadUnkernelWeb() {
  return import("./vendor/unkernel/dist/web.mjs");
}

function setBootButtonsDisabled(disabled) {
  btnRestore.disabled = disabled;
  btnCold.disabled = disabled;
  btnHost.disabled = disabled;
}

function isMobileDevice() {
  const nav = globalThis.navigator;
  if (!nav) return false;
  return (
    (typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(pointer: coarse)").matches) ||
    /Android|iPhone|iPad|iPod|Mobi/i.test(nav.userAgent ?? "")
  );
}

function getColdBootMemoryOptions() {
  if (isMobileDevice()) {
    return { memoryMiB: 256, memoryFallbackMiB: [192, 128] };
  }
  return { memoryMiB: 512, memoryFallbackMiB: [384, 256, 192, 128] };
}

function isOutOfMemoryError(err) {
  const text = `${err?.name ?? ""} ${err?.message ?? String(err ?? "")}`;
  return /out of memory|memory allocation|cannot allocate|MemoryAllocationError/i.test(text);
}

async function stopActiveVm() {
  if (vm) {
    try {
      await vm.stop();
    } catch {
      // ignore
    }
    vm = null;
  }
}

async function bootVm({ useSnapshot }) {
  const preferredEngine = elKernelEngine?.value || "wasm2moon-split-esm";
  const engine = selectKernelEngine(globalThis, { preferredEngine });
  const usePureJsKernel = engine.engine === "wasm2moon-split-esm";
  activeKernelEngine = engine.engine;
  updateArchitectureDisplay(engine.engine);

  setBootButtonsDisabled(true);
  setVmActionButtons(false);
  await stopActiveVm();

  try {
    elState.textContent = usePureJsKernel ? "Loading Pure JS Linux…" : "Loading…";
    if (usePureJsKernel) {
      installWasm2MoonRuntime();
      setStatus("Loading wasm2moon Pure JS Linux 7.x kernel (Async Split-ESM, 0 Wasm / No JSPI)…");
    }
    const [{ createKernel, decodeSnapshot, gunzipIfNeeded, openDistroDisk }, pureJsKernel] = await Promise.all([
      loadUnkernelWeb(),
      usePureJsKernel ? getWasm2MoonKernel() : Promise.resolve(null),
    ]);
    const kernelOpts = pureJsKernel ? { kernel: pureJsKernel } : {};
    const engineLabel = usePureJsKernel ? "Pure JS Linux (0 Wasm)" : "unkernel.wasm (JSPI)";
    const commands = createMoonNodeCommands({ sqliteBridge: getMoonBitSqliteBridge });
    const erofsSha256 = reportMeta?.env?.erofsSha256;

    setStatus("Opening moon-node.erofs (HTTP Range)…");
    const distro = await openDistroDisk("./assets/moon-node.erofs", {
      ...(erofsSha256 ? { sha256: erofsSha256 } : {}),
    });

    const coldBootZygote = async (reasonPrefix = "") => {
      const memOpts = getColdBootMemoryOptions();
      setStatus(
        usePureJsKernel
          ? `${reasonPrefix}Cold-booting ${engineLabel} (${memOpts.memoryMiB} MiB, JIT off) — V8 cold startup is slow; Instant Boot (Zygote Snapshot) is recommended…`
          : `${reasonPrefix}Cold-booting ${engineLabel} + Alpine Node.js Zygote (${memOpts.memoryMiB} MiB)…`,
      );
      const t0 = performance.now();
      vm = await createKernel({ ...kernelOpts, distro, ...memOpts, commands });
      const res = await vm.exec(
        "/bin/sh",
        [
          "-c",
          `LD_LIBRARY_PATH=/opt/moon-node NODE_OPTIONS='--require /opt/moon-node/accel.cjs' nohup /opt/moon-node/node /opt/moon-node/zygote.cjs </dev/null >/tmp/zygote.log 2>&1 &
for i in $(seq 1 120); do [ -f /tmp/moon-node-zygote.ready ] && echo READY && exit 0; sleep 0.1; done
cat /tmp/zygote.log >&2; exit 1`,
        ],
        { user: "root" },
      );
      if (res.exitCode !== 0) throw new Error(res.stderr || "Failed to start Zygote daemon");
      const bootMs = (performance.now() - t0).toFixed(1);
      elBoot.textContent = `${bootMs} ms (cold)`;
      elState.textContent = usePureJsKernel ? "Zygote (Pure JS)" : "Zygote Ready";
      setStatus(
        `${reasonPrefix}Cold-booted real Alpine Node.js v24 Zygote on ${engineLabel} (${vm.memoryMiB || memOpts.memoryMiB} MiB) in ${bootMs} ms.`,
        "ok",
      );
    };

    if (useSnapshot) {
      let restored = false;
      try {
        setStatus("Downloading & decompressing node-zygote.snap.gz…");
        const tFetch0 = performance.now();
        const resp = await fetch("./assets/node-zygote.snap.gz");
        if (!resp.ok) throw new Error(`Failed to fetch snapshot: HTTP ${resp.status}`);
        let rawGz = new Uint8Array(await resp.arrayBuffer());
        let snapBytes = await gunzipIfNeeded(rawGz);
        rawGz = null;
        const rawMiB = (snapBytes.byteLength / 1048576).toFixed(1);
        const fetchMs = (performance.now() - tFetch0).toFixed(0);

        setStatus(`Restoring Zygote VM snapshot on ${engineLabel} (${rawMiB} MiB raw)…`);
        const tRest0 = performance.now();
        let snapshot = decodeSnapshot(snapBytes);
        snapBytes = null;
        const snapMemMiB = Math.round(snapshot.memory.byteLength / 1048576);
        vm = await createKernel({
          ...kernelOpts,
          distro,
          restore: snapshot,
          commands,
        });
        snapshot = null;
        const restoreMs = (performance.now() - tRest0).toFixed(1);
        elBoot.textContent = `${restoreMs} ms (dl ${fetchMs} ms)`;
        elState.textContent = usePureJsKernel ? "Zygote (Pure JS)" : "Zygote Ready";
        setStatus(
          `Restored real Alpine Node.js v24 Zygote on ${engineLabel} (${snapMemMiB} MiB) in ${restoreMs} ms.`,
          "ok",
        );
        restored = true;
      } catch (snapErr) {
        if (!isOutOfMemoryError(snapErr)) throw snapErr;
        logLine(`[memory] Snapshot restore hit Out of memory (${snapErr.message}); falling back to low-memory Cold Boot.`);
        await stopActiveVm();
        await coldBootZygote("Snapshot OOM fallback — ");
        restored = true;
      }
      if (!restored) throw new Error("Snapshot restore did not complete.");
    } else {
      await coldBootZygote();
    }

    mode = "vm";
    setBootButtonsDisabled(false);
    setVmActionButtons(true);
    elRunHint.textContent = "Connected to guest Zygote (127.0.0.1:18080). Ctrl/Cmd + Enter to run.";
    elHonoLog.textContent = "";
    await renderHonoRoute({ reset: true });
  } catch (err) {
    elState.textContent = "Error";
    setStatus(`Boot failed: ${err.message}`, "err");
    logLine(`[error] ${err.stack || err.message}`);
  } finally {
    setBootButtonsDisabled(false);
  }
}

async function bootHostOnly() {
  await stopActiveVm();
  mode = "host";
  activeKernelEngine = "host";
  updateArchitectureDisplay("host");
  elState.textContent = "Host (0 Wasm SQLite)";
  elBoot.textContent = "0.0 ms";
  setVmActionButtons(false);
  btnHonoRun.disabled = false;
  btnHonoReset.disabled = false;
  btnHonoGo.disabled = false;
  btnRun.disabled = false;
  setStatus("Instant Host Mode ready: Hono + wasm2moon Pure MoonBit SQLite (0 Wasm) & REPL active.", "ok");
  elRunHint.textContent = "Host-only mode (no Linux guest). Ctrl/Cmd + Enter to run.";
  elHonoLog.textContent = "";
  await renderHonoRoute({ reset: true });
}

async function runCode() {
  const code = elEditor.value;
  if (!code.trim()) return;
  btnRun.disabled = true;
  const t0 = performance.now();
  try {
    if (mode === "vm" && vm) {
      const { wallMs, parsed } = await queryZygote({ op: "eval", code });
      if (!parsed.ok) {
        logLine(`[eval error] (${wallMs} ms)\n${parsed.error}`);
      } else {
        const val = typeof parsed.value === "string" ? parsed.value : JSON.stringify(parsed.value, null, 2);
        const out = [parsed.stdout, val].filter((s) => s && s !== "null").join("\n");
        logLine(`> [zygote wall=${wallMs} ms, inner=${parsed.innerMs} ms]\n${out || "(undefined)"}`);
      }
    } else if (mode === "host") {
      const out = await evalHostJs(code);
      const wallMs = (performance.now() - t0).toFixed(1);
      elEval.textContent = `${wallMs} ms`;
      logLine(`> [host wall=${wallMs} ms]\n${out.stdout || "(no output)"}`);
    }
  } catch (err) {
    logLine(`[run error] ${err.message}`);
  } finally {
    btnRun.disabled = false;
  }
}

// Tabs
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.getAttribute("data-tab");
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
  });
});

// Wire UI
elHonoEditor.value = DEFAULT_HONO_CODE;
elVpEditor.value = DEFAULT_VP_CODE;
elEditor.value = PRESETS.node;

document.querySelectorAll(".preset").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.getAttribute("data-preset");
    if (PRESETS[key]) elEditor.value = PRESETS[key];
  });
});

btnRestore.addEventListener("click", () => bootVm({ useSnapshot: true }));
btnCold.addEventListener("click", () => bootVm({ useSnapshot: false }));
btnHost.addEventListener("click", () => bootHostOnly());
elKernelEngine?.addEventListener("change", () => {
  const resolved = selectKernelEngine(globalThis, { preferredEngine: elKernelEngine.value });
  updateArchitectureDisplay(resolved.engine);
  if (resolved.engine === "wasm2moon-split-esm") {
    setStatus("Pure JS Linux (0 Wasm / No JSPI, JIT off): click Instant Boot (Zygote Snapshot) to skip V8 cold startup.");
  } else {
    setStatus("unkernel.wasm (JSPI + AArch64 JIT): click Instant Boot or Cold Boot to start Alpine Node.js v24.");
  }
});

btnHonoRun.addEventListener("click", () => renderHonoRoute({ reset: false }));
btnHonoReset.addEventListener("click", () => renderHonoRoute({ reset: true }));
btnHonoGo.addEventListener("click", () => renderHonoRoute({ reset: false }));
elHonoSqliteBackend?.addEventListener("change", () => {
  if (mode === "vm" || mode === "host") {
    renderHonoRoute({ reset: true });
  }
});
elHonoPath.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !btnHonoGo.disabled) {
    e.preventDefault();
    renderHonoRoute({ reset: false });
  }
});

vpActionBtns.forEach((btn) => {
  btn.addEventListener("click", () => runVp(btn.getAttribute("data-vp")));
});
btnVpReset.addEventListener("click", () => {
  elVpEditor.value = DEFAULT_VP_CODE;
});

btnRun.addEventListener("click", () => runCode());
btnClear.addEventListener("click", () => {
  elOutput.textContent = "";
});
elEditor.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !btnRun.disabled) {
    e.preventDefault();
    runCode();
  }
});

// Init
const detected = selectKernelEngine(globalThis, {
  preferredEngine: elKernelEngine?.value || "wasm2moon-split-esm",
});
elEngine.textContent = detected.jspi
  ? "0-Wasm Pure JS Default (JSPI Optional)"
  : "0-Wasm Pure JS Ready (No JSPI)";
elEngine.className = "badge ok";
updateArchitectureDisplay(detected.engine);
if (detected.engine === "wasm2moon-split-esm") {
  setStatus("Default: 0-Wasm Pure JS Linux (wasm2moon, no JSPI). Click Instant Boot (Zygote Snapshot) to start Node.js v24.");
}
registerCoiServiceWorker();
loadReportMeta();
