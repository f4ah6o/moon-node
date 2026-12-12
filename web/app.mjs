import { createMoonNodeCommands, evalHostJs, selectKernelEngine } from "./src/runtime.mjs";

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
const elBoot = $("m-boot");
const elEval = $("m-eval");
const elSize = $("m-size");
const elStatus = $("status-line");
const elEditor = $("code-editor");
const elOutput = $("output");
const elRunHint = $("run-hint");
const btnRestore = $("btn-restore");
const btnCold = $("btn-cold");
const btnHost = $("btn-host");
const btnRun = $("btn-run");
const btnClear = $("btn-clear");

let vm = null;
let mode = null; // "vm" | "host"
let reportMeta = null;

function setStatus(text, kind = "") {
  elStatus.textContent = text;
  elStatus.className = `status ${kind}`.trim();
}

function logLine(text) {
  elOutput.textContent += (elOutput.textContent ? "\n" : "") + text;
  elOutput.scrollTop = elOutput.scrollHeight;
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
    elSize.textContent = `${erofsMiB ?? "~29.5"} / ${snapGz ?? "?"} MiB`;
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
  const engine = selectKernelEngine(globalThis);
  if (!engine.jspi) {
    setStatus("WebAssembly JSPI is not available in this browser. Use Host-Only Tier 1/2 or Chrome/Edge.", "err");
    return;
  }

  setBootButtonsDisabled(true);
  btnRun.disabled = true;
  await stopActiveVm();

  try {
    elState.textContent = "Loading…";
    const { createKernel, decodeSnapshot, gunzipIfNeeded, openDistroDisk } = await loadUnkernelWeb();
    const commands = createMoonNodeCommands();
    const erofsSha256 = reportMeta?.env?.erofsSha256;

    setStatus("Opening moon-node.erofs (HTTP Range)…");
    const distro = await openDistroDisk("./assets/moon-node.erofs", {
      ...(erofsSha256 ? { sha256: erofsSha256 } : {}),
    });

    if (useSnapshot) {
      setStatus("Downloading & decompressing node-zygote.snap.gz…");
      const tFetch0 = performance.now();
      const resp = await fetch("./assets/node-zygote.snap.gz");
      if (!resp.ok) throw new Error(`Failed to fetch snapshot: HTTP ${resp.status}`);
      const rawGz = new Uint8Array(await resp.arrayBuffer());
      const snapBytes = await gunzipIfNeeded(rawGz);
      const fetchMs = (performance.now() - tFetch0).toFixed(0);

      setStatus(`Restoring Zygote VM snapshot (${(snapBytes.byteLength / 1048576).toFixed(1)} MiB raw)…`);
      const tRest0 = performance.now();
      vm = await createKernel({
        distro,
        restore: decodeSnapshot(snapBytes),
        memoryMiB: 1024,
        commands,
      });
      const restoreMs = (performance.now() - tRest0).toFixed(1);
      elBoot.textContent = `${restoreMs} ms (dl ${fetchMs} ms)`;
      elState.textContent = "Zygote Ready";
      setStatus(`Restored real Alpine Node.js v24 Zygote in ${restoreMs} ms.`, "ok");
    } else {
      setStatus("Cold-booting Linux 7.x + Alpine Node.js Zygote…");
      const t0 = performance.now();
      vm = await createKernel({ distro, memoryMiB: 1024, commands });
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
      elState.textContent = "Zygote Ready";
      setStatus(`Cold-booted real Alpine Node.js v24 Zygote in ${bootMs} ms.`, "ok");
    }

    mode = "vm";
    btnRun.disabled = false;
    elRunHint.textContent = "Connected to guest Zygote (127.0.0.1:18080). Ctrl/Cmd + Enter to run.";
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
  elState.textContent = "Host Tier 1/2";
  elBoot.textContent = "0.0 ms";
  btnRun.disabled = false;
  setStatus("Host-only Tier 1/2 mode ready (runs directly on browser JS/Wasm).", "ok");
  elRunHint.textContent = "Host-only mode (no Linux guest). Ctrl/Cmd + Enter to run.";
}

async function runCode() {
  const code = elEditor.value;
  if (!code.trim()) return;
  btnRun.disabled = true;
  const t0 = performance.now();
  try {
    if (mode === "vm" && vm) {
      const payload = JSON.stringify({ op: "eval", code });
      const res = await vm.exec("/bin/sh", ["-c", `printf '%s\\n' "$1" | nc 127.0.0.1 18080`, "sh", payload], {
        user: "root",
      });
      const wallMs = (performance.now() - t0).toFixed(1);
      elEval.textContent = `${wallMs} ms`;
      if (res.exitCode !== 0) {
        logLine(`[guest error] ${res.stderr || res.stdout}`);
        return;
      }
      const parsed = JSON.parse(res.stdout.trim());
      if (!parsed.ok) {
        logLine(`[eval error] (${wallMs} ms)\n${parsed.error}`);
      } else {
        const val = typeof parsed.value === "string" ? parsed.value : JSON.stringify(parsed.value, null, 2);
        logLine(`> [zygote wall=${wallMs} ms, inner=${parsed.execMs} ms]\n${val}`);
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

// Wire UI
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
const detected = selectKernelEngine(globalThis);
elEngine.textContent = detected.jspi ? "JSPI Wasm Ready" : "No JSPI (Host-only)";
elEngine.className = `badge ${detected.jspi ? "ok" : "warn"}`;
registerCoiServiceWorker();
loadReportMeta();
