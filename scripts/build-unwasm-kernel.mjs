#!/usr/bin/env node
// Builds `dist/unwasm-kernel/`: a 100% Pure JS (0 Wasm, no JSPI required)
// Async Split-ESM Linux 7.x kernel transpiled from `node_modules/unkernel/dist/unkernel.wasm`
// via `f4ah6o/unwasm` into Pure MoonBit and compiled with `scripts/build_split_js.py --async`.
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const UNWASM_VERSION = process.env.UNWASM_VERSION || "0.1.1";
const UNWASM_REPO = process.env.UNWASM_REPO || "";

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
  if (process.env.MOON_HOME) return join(process.env.MOON_HOME, "bin", "moon");
  return join(homedir(), ".moon", "bin", "moon");
}

function gitOut(cwd, args, env) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

async function resolveUnwasmPackage({ cacheDir, moonBin, env }) {
  if (UNWASM_REPO) {
    const unwasmDir = join(cacheDir, "unwasm");
    let updated = false;
    if (!(await fileExists(join(unwasmDir, "moon.mod")))) {
      await mkdir(cacheDir, { recursive: true });
      console.log(`[unwasm-kernel] Cloning ${UNWASM_REPO} -> ${unwasmDir}`);
      execFileSync("git", ["clone", "--depth", "1", UNWASM_REPO, unwasmDir], {
        stdio: "inherit",
        env,
      });
      updated = true;
    } else {
      try {
        execFileSync("git", ["fetch", "--depth", "1", "origin", "main"], {
          cwd: unwasmDir,
          stdio: "ignore",
          env,
        });
        const localHead = gitOut(unwasmDir, ["rev-parse", "HEAD"], env);
        const remoteHead = gitOut(unwasmDir, ["rev-parse", "origin/main"], env);
        if (localHead !== remoteHead) {
          console.log(`[unwasm-kernel] Updating unwasm ${localHead.slice(0, 7)} -> ${remoteHead.slice(0, 7)}`);
          execFileSync("git", ["reset", "--hard", "origin/main"], {
            cwd: unwasmDir,
            stdio: "inherit",
            env,
          });
          updated = true;
        }
      } catch (err) {
        console.warn(`[unwasm-kernel] Offline or fetch skipped: ${err.message}`);
      }
    }
    const stamp = gitOut(unwasmDir, ["rev-parse", "HEAD"], env);
    return { unwasmDir, updated, stamp };
  }

  const modDir = join(cacheDir, "unwasm-mod");
  const modFile = join(modDir, "moon.mod");
  const pkgDir = join(modDir, ".mooncakes/f4ah6o/unwasm");
  const expectedMod = [
    `name = "f4ah6o/moon_node_unwasm_cache"`,
    `version = "0.0.1"`,
    ``,
    `import {`,
    `  "f4ah6o/unwasm@${UNWASM_VERSION}",`,
    `}`,
    ``,
  ].join("\n");

  await mkdir(modDir, { recursive: true });
  let prevMod = "";
  if (await fileExists(modFile)) {
    prevMod = await readFile(modFile, "utf8");
  }
  const modChanged = prevMod !== expectedMod;
  if (modChanged) {
    await writeFile(modFile, expectedMod, "utf8");
  }

  let updated = false;
  if (modChanged || !(await fileExists(join(pkgDir, "moon.mod")))) {
    console.log(`[unwasm-kernel] Resolving f4ah6o/unwasm@${UNWASM_VERSION} from mooncakes…`);
    try {
      execFileSync(moonBin, ["update"], { cwd: modDir, stdio: "inherit", env });
    } catch (err) {
      if (!(await fileExists(join(pkgDir, "moon.mod")))) {
        console.warn(`[unwasm-kernel] moon update warning: ${err.message}`);
      }
    }
    execFileSync(moonBin, ["check"], { cwd: modDir, stdio: "inherit", env });
    updated = true;
  }

  if (!(await fileExists(join(pkgDir, "moon.mod")))) {
    throw new Error(`Failed to resolve f4ah6o/unwasm@${UNWASM_VERSION} at ${pkgDir}`);
  }
  return { unwasmDir: pkgDir, updated, stamp: `mooncakes:f4ah6o/unwasm@${UNWASM_VERSION}` };
}

export async function buildUnwasmKernel({
  wasmPath = resolve("node_modules/unkernel/dist/unkernel.wasm"),
  outDir = resolve("dist/unwasm-kernel"),
  cacheDir = resolve(".cache"),
  aotDir = process.env.UNWASM_KERNEL_AOT_DIR
    ? resolve(process.env.UNWASM_KERNEL_AOT_DIR)
    : resolve(".cache/unwasm-kernel-aot"),
} = {}) {
  const moonBin = (await fileExists(resolveMoonBin())) ? resolveMoonBin() : "moon";
  const moonBinDirs = [
    ...(process.env.MOON_HOME ? [join(process.env.MOON_HOME, "bin")] : []),
    join(homedir(), ".moon", "bin"),
  ];
  const env = {
    ...process.env,
    PATH: `${moonBinDirs.join(":")}:${process.env.PATH || ""}`,
  };

  if (!(await fileExists(wasmPath))) {
    throw new Error(`unkernel.wasm not found at ${wasmPath}. Run npm install first.`);
  }

  const { unwasmDir, updated: unwasmUpdated, stamp: unwasmStamp } = await resolveUnwasmPackage({
    cacheDir,
    moonBin,
    env,
  });

  const cliBin = join(unwasmDir, "_build/native/release/build/cmd/main/main.exe");
  if (unwasmUpdated || !(await fileExists(cliBin))) {
    console.log("[unwasm-kernel] Building unwasm native CLI (--release)…");
    execFileSync(moonBin, ["build", "--target", "native", "--release", "cmd/main"], {
      cwd: unwasmDir,
      stdio: "inherit",
      env,
    });
  }

  const minifyBin = join(unwasmDir, "_build/native/release/build/tools/minify_js/minify_js.exe");
  if (unwasmUpdated || !(await fileExists(minifyBin))) {
    console.log("[unwasm-kernel] Building unwasm Pure MoonBit JS minifier (--release)…");
    execFileSync(moonBin, ["build", "--target", "native", "--release", "tools/minify_js"], {
      cwd: unwasmDir,
      stdio: "inherit",
      env,
    });
  }

  const regMbt = join(aotDir, "boot/register.mbt");
  const stampFile = join(aotDir, ".unwasm-stamp");
  let existingStamp = "";
  if (await fileExists(stampFile)) {
    existingStamp = (await readFile(stampFile, "utf8")).trim();
  }
  if (!(await fileExists(regMbt)) || existingStamp !== unwasmStamp) {
    await rm(aotDir, { recursive: true, force: true });
    await mkdir(aotDir, { recursive: true });
    const st = await stat(wasmPath);
    console.log(
      `[unwasm-kernel] Transpiling unkernel.wasm (${(st.size / 1048576).toFixed(2)} MiB) -> Pure MoonBit (${aotDir})…`,
    );
    execFileSync(
      cliBin,
      [
        wasmPath,
        aotDir,
        "--mod-name",
        "f4ah6o/moon-node-kernel",
        "--chunk-size",
        "250",
        "--fast-memory",
        "--override",
        ".La64.jit.*,.Lemu.jitcore.*",
        "--drop-overridden",
      ],
      { stdio: "inherit", env },
    );
    await writeFile(stampFile, `${unwasmStamp}\n`, "utf8");
  } else {
    console.log(`[unwasm-kernel] Reusing transpiled MoonBit kernel at ${aotDir} (${unwasmStamp})`);
  }

  await mkdir(outDir, { recursive: true });
  console.log(`[unwasm-kernel] Compiling Async Split-ESM JS kernel (0 Wasm, no JSPI) -> ${outDir}…`);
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

  console.log(`[unwasm-kernel] Minifying Split-ESM chunks via Pure MoonBit tools/minify_js -> ${outDir}…`);
  execFileSync(minifyBin, [outDir], { stdio: "inherit", env });

  const idxStat = await stat(join(outDir, "index.mjs"));
  const manifestStat = await stat(join(outDir, "manifest.json"));
  console.log(
    `[unwasm-kernel] Built ${outDir} (index.mjs ${(idxStat.size / 1024).toFixed(1)} KiB, manifest.json ${manifestStat.size} B)`,
  );
  return { outDir };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const outArg = process.argv[2] ? resolve(process.argv[2]) : resolve("dist/unwasm-kernel");
  await buildUnwasmKernel({ outDir: outArg });
}
