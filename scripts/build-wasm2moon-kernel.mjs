#!/usr/bin/env node
// Builds `dist/wasm2moon-kernel/`: a 100% Pure JS (0 Wasm, no JSPI required)
// Async Split-ESM Linux 7.x kernel transpiled from `node_modules/unkernel/dist/unkernel.wasm`
// via `f4ah6o/wasm2moon` into Pure MoonBit and compiled with `scripts/build_split_js.py --async`.
import { execFileSync } from "node:child_process";
import { access, mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const WASM2MOON_REPO = process.env.WASM2MOON_REPO || "https://github.com/f4ah6o/wasm2moon.git";

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function resolveMoonBin() {
  if (process.env.MOON_BIN) return process.env.MOON_BIN;
  return join(homedir(), ".moon", "bin", "moon");
}

export async function buildWasm2MoonKernel({
  wasmPath = resolve("node_modules/unkernel/dist/unkernel.wasm"),
  outDir = resolve("dist/wasm2moon-kernel"),
  cacheDir = resolve(".cache"),
  aotDir = process.env.WASM2MOON_KERNEL_AOT_DIR
    ? resolve(process.env.WASM2MOON_KERNEL_AOT_DIR)
    : resolve(".cache/wasm2moon-kernel-aot"),
} = {}) {
  const moonBin = (await fileExists(resolveMoonBin())) ? resolveMoonBin() : "moon";
  const env = {
    ...process.env,
    PATH: `${join(homedir(), ".moon", "bin")}:${process.env.PATH || ""}`,
  };

  if (!(await fileExists(wasmPath))) {
    throw new Error(`unkernel.wasm not found at ${wasmPath}. Run npm install first.`);
  }

  const wasm2moonDir = join(cacheDir, "wasm2moon");
  if (!(await fileExists(join(wasm2moonDir, "moon.mod")))) {
    await mkdir(cacheDir, { recursive: true });
    console.log(`[wasm2moon-kernel] Cloning ${WASM2MOON_REPO} -> ${wasm2moonDir}`);
    execFileSync("git", ["clone", "--depth", "1", WASM2MOON_REPO, wasm2moonDir], {
      stdio: "inherit",
      env,
    });
  }

  const cliBin = join(wasm2moonDir, "_build/native/debug/build/cmd/main/main.exe");
  if (!(await fileExists(cliBin))) {
    console.log("[wasm2moon-kernel] Building wasm2moon native CLI…");
    execFileSync(moonBin, ["build", "--target", "native", "cmd/main"], {
      cwd: wasm2moonDir,
      stdio: "inherit",
      env,
    });
  }

  const regMbt = join(aotDir, "boot/register.mbt");
  if (!(await fileExists(regMbt))) {
    await rm(aotDir, { recursive: true, force: true });
    await mkdir(aotDir, { recursive: true });
    const st = await stat(wasmPath);
    console.log(
      `[wasm2moon-kernel] Transpiling unkernel.wasm (${(st.size / 1048576).toFixed(2)} MiB) -> Pure MoonBit (${aotDir})…`,
    );
    execFileSync(
      cliBin,
      [wasmPath, aotDir, "--mod-name", "f4ah6o/moon-node-kernel", "--chunk-size", "250"],
      { stdio: "inherit", env },
    );
  } else {
    console.log(`[wasm2moon-kernel] Reusing transpiled MoonBit kernel at ${aotDir}`);
  }

  await mkdir(outDir, { recursive: true });
  console.log(`[wasm2moon-kernel] Compiling Async Split-ESM JS kernel (0 Wasm, no JSPI) -> ${outDir}…`);
  execFileSync(
    "python3",
    [
      resolve("scripts/build_split_js.py"),
      "--async",
      "--wasm-custom-sections",
      wasmPath,
      aotDir,
      outDir,
    ],
    { stdio: "inherit", env },
  );

  const idxStat = await stat(join(outDir, "index.mjs"));
  const manifestStat = await stat(join(outDir, "manifest.json"));
  console.log(
    `[wasm2moon-kernel] Built ${outDir} (index.mjs ${(idxStat.size / 1024).toFixed(1)} KiB, manifest.json ${manifestStat.size} B)`,
  );
  return { outDir };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const outArg = process.argv[2] ? resolve(process.argv[2]) : resolve("dist/wasm2moon-kernel");
  await buildWasm2MoonKernel({ outDir: outArg });
}
