#!/usr/bin/env node
// Builds `dist/moonbit-sqlite.mjs`: a 100% Pure JS (0 Wasm, 0 C FFI) SQLite 3.55.0
// engine transpiled from `@sqlite.org/sqlite-wasm` via `f4ah6o/unwasm` into Pure MoonBit
// and compiled with `moon build --target js --release`.
import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const SQLITE_WASM_VERSION = process.env.SQLITE_WASM_VERSION || "3.55.0-build1";
const SQLITE_WASM_URL = `https://unpkg.com/@sqlite.org/sqlite-wasm@${SQLITE_WASM_VERSION}/dist/sqlite3.wasm`;
const UNWASM_VERSION = process.env.UNWASM_VERSION || "0.1.2";
const UNWASM_REPO = process.env.UNWASM_REPO || "";

const JS_BRIDGE_PKG = `import {
  "sqlite_pure/sqlite",
  "sqlite_pure/rt",
  "moonbitlang/core/json",
  "moonbitlang/core/encoding/utf8",
}

options(
  link: {
    "js": {
      "exports": [
        "sqlite_version",
        "db_open",
        "db_open_b64",
        "db_close",
        "db_exec",
        "db_run_json",
        "db_query_json",
        "db_prepare_json",
        "stmt_run_json",
        "stmt_query_json",
        "stmt_finalize",
        "db_serialize_b64",
        "db_snapshot",
        "db_restore",
      ],
      "format": "esm",
    },
  },
)
`;

const JS_BRIDGE_MBT = `///|
priv struct Entry {
  sqlite : @sqlite.Sqlite
  db : @sqlite.Database
  snaps : Array[@rt.Snapshot]
  mut epoch : Int
  stmt_ids : Array[Int]
}

///|
priv struct StmtEntry {
  db_id : Int
  mut epoch : Int
  sql : String
  mut stmt : @sqlite.Statement
}

///|
let entries : Array[Entry?] = []

///|
let stmts : Array[StmtEntry?] = []

///|
let free_stmt_ids : Array[Int] = []

///|
fn get_entry(id : Int) -> Entry? {
  if id < 0 || id >= entries.length() {
    None
  } else {
    entries[id]
  }
}

///|
fn get_stmt(id : Int) -> StmtEntry? {
  if id < 0 || id >= stmts.length() {
    None
  } else {
    stmts[id]
  }
}

///|
let b64_chars : FixedArray[Char] = [
  'A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P',
  'Q','R','S','T','U','V','W','X','Y','Z','a','b','c','d','e','f',
  'g','h','i','j','k','l','m','n','o','p','q','r','s','t','u','v',
  'w','x','y','z','0','1','2','3','4','5','6','7','8','9','+','/',
]

///|
fn b64_encode(bytes : Bytes) -> String {
  let len = bytes.length()
  let buf = StringBuilder(capacity=((len + 2) / 3) * 4)
  let mut i = 0
  while i < len {
    let b0 = bytes[i].to_int()
    let b1 = if i + 1 < len { bytes[i + 1].to_int() } else { 0 }
    let b2 = if i + 2 < len { bytes[i + 2].to_int() } else { 0 }
    let n = (b0 << 16) | (b1 << 8) | b2
    buf.write_char(b64_chars[(n >> 18) & 63])
    buf.write_char(b64_chars[(n >> 12) & 63])
    if i + 1 < len {
      buf.write_char(b64_chars[(n >> 6) & 63])
    } else {
      buf.write_char('=')
    }
    if i + 2 < len {
      buf.write_char(b64_chars[n & 63])
    } else {
      buf.write_char('=')
    }
    i = i + 3
  }
  buf.to_string()
}

///|
fn b64_val(c : Int) -> Int {
  if c >= 65 && c <= 90 {
    c - 65
  } else if c >= 97 && c <= 122 {
    c - 71
  } else if c >= 48 && c <= 57 {
    c + 4
  } else if c == 43 {
    62
  } else if c == 47 {
    63
  } else {
    -1
  }
}

///|
fn b64_decode(s : String) -> Bytes {
  let raw = @utf8.encode(s[:])
  let n = raw.length()
  let mut valid = 0
  for i = 0; i < n; i = i + 1 {
    if b64_val(raw[i].to_int()) >= 0 {
      valid = valid + 1
    }
  }
  let out_len = (valid * 3) / 4
  if out_len == 0 {
    return b""
  }
  let out = FixedArray::make(out_len, b'\\x00')
  let mut oi = 0
  let mut acc = 0
  let mut bits = 0
  for i = 0; i < n; i = i + 1 {
    let v = b64_val(raw[i].to_int())
    if v >= 0 {
      acc = (acc << 6) | v
      bits = bits + 6
      if bits >= 8 {
        bits = bits - 8
        if oi < out_len {
          out[oi] = ((acc >> bits) & 0xFF).to_byte()
          oi = oi + 1
        }
      }
    }
  }
  Bytes::from_array(out)
}

///|
fn json_to_value(j : Json) -> @sqlite.Value {
  match j {
    Null => @sqlite.Value::Null
    True => @sqlite.Value::Int(1L)
    False => @sqlite.Value::Int(0L)
    Number(n, ..) => {
      let i = n.to_int64()
      if i.to_double() == n {
        @sqlite.Value::Int(i)
      } else {
        @sqlite.Value::Float(n)
      }
    }
    String(s) => @sqlite.Value::Text(s)
    Object(m) =>
      match m.get("__blob_b64") {
        Some(String(b64)) => @sqlite.Value::Blob(b64_decode(b64))
        _ => @sqlite.Value::Text(j.stringify())
      }
    Array(_) => @sqlite.Value::Text(j.stringify())
  }
}

///|
fn value_to_json(v : @sqlite.Value) -> Json {
  match v {
    Null => Json::null()
    Int(i) => Json::number(i.to_double())
    Float(f) => Json::number(f)
    Text(s) => Json::string(s)
    Blob(b) => Json::object({ "__blob_b64": Json::string(b64_encode(b)) })
  }
}

///|
fn bind_params_json(stmt : @sqlite.Statement, params_json : String) -> Result[Unit, String] {
  if params_json == "" || params_json == "[]" || params_json == "{}" {
    return Ok(())
  }
  let parsed : Json = @json.parse(params_json) catch {
    e => return Err("invalid params JSON: \\{e}")
  }
  match parsed {
    Array(arr) => {
      let vals : Array[@sqlite.Value] = []
      for item in arr {
        vals.push(json_to_value(item))
      }
      stmt.bind_all(vals)
    }
    Object(map) => {
      for k, v in map {
        let val = json_to_value(v)
        let bound = match stmt.bind_named(k, val) {
          Ok(_) => Ok(())
          Err(_) =>
            match stmt.bind_named(":" + k, val) {
              Ok(_) => Ok(())
              Err(_) =>
                match stmt.bind_named("$" + k, val) {
                  Ok(_) => Ok(())
                  Err(_) => stmt.bind_named("@" + k, val)
                }
            }
        }
        match bound {
          Err(e) => return Err(e)
          Ok(_) => ()
        }
      }
      Ok(())
    }
    _ => Err("params JSON must be an array or object")
  }
}

///|
fn err_json(msg : String) -> String {
  Json::object({ "ok": Json::boolean(false), "error": Json::string(msg) }).stringify()
}

///|
pub fn sqlite_version() -> String {
  match @sqlite.Sqlite::new() {
    Ok(s) => s.version()
    Err(e) => "error: " + e
  }
}

///|
pub fn db_open() -> Int {
  match @sqlite.Sqlite::new() {
    Err(_) => -1
    Ok(s) =>
      match s.open() {
        Err(_) => -1
        Ok(db) => {
          let id = entries.length()
          entries.push(Some({ sqlite: s, db, snaps: [], epoch: 0, stmt_ids: [] }))
          id
        }
      }
  }
}

///|
pub fn db_open_b64(b64 : String, read_only : Bool) -> Int {
  let bytes = b64_decode(b64)
  match @sqlite.Sqlite::new() {
    Err(_) => -1
    Ok(s) =>
      match s.open_bytes(bytes, read_only~) {
        Err(_) => -1
        Ok(db) => {
          let id = entries.length()
          entries.push(Some({ sqlite: s, db, snaps: [], epoch: 0, stmt_ids: [] }))
          id
        }
      }
  }
}

///|
pub fn db_close(db_id : Int) -> Unit {
  match get_entry(db_id) {
    Some(e) => {
      for sid in e.stmt_ids {
        match get_stmt(sid) {
          Some(se) => {
            if se.epoch == e.epoch {
              se.stmt.finalize()
            }
            stmts[sid] = None
            free_stmt_ids.push(sid)
          }
          None => ()
        }
      }
      e.db.close()
      entries[db_id] = None
    }
    None => ()
  }
}

///|
fn ensure_stmt_epoch(se : StmtEntry, e : Entry) -> Result[Unit, String] {
  if se.epoch == e.epoch {
    return Ok(())
  }
  // Memory was rewound by db_restore: NEVER finalize old se.stmt!
  match e.db.prepare(se.sql) {
    Err(msg) => Err(msg)
    Ok(new_stmt) => {
      se.stmt = new_stmt
      se.epoch = e.epoch
      Ok(())
    }
  }
}

///|
pub fn db_prepare_json(db_id : Int, sql : String) -> String {
  match get_entry(db_id) {
    None => err_json("invalid database handle")
    Some(e) =>
      match e.db.prepare(sql) {
        Err(msg) => err_json(msg)
        Ok(stmt) => {
          let sid = if free_stmt_ids.length() > 0 {
            free_stmt_ids.pop().unwrap()
          } else {
            let id = stmts.length()
            stmts.push(None)
            id
          }
          stmts[sid] = Some({ db_id, epoch: e.epoch, sql, stmt })
          e.stmt_ids.push(sid)
          Json::object({
            "ok": Json::boolean(true),
            "stmtId": Json::number(sid.to_double()),
          }).stringify()
        }
      }
  }
}

///|
pub fn stmt_run_json(stmt_id : Int, params_json : String) -> String {
  match get_stmt(stmt_id) {
    None => err_json("invalid statement handle")
    Some(se) =>
      match get_entry(se.db_id) {
        None => err_json("database is closed")
        Some(e) =>
          match ensure_stmt_epoch(se, e) {
            Err(msg) => err_json(msg)
            Ok(_) => {
              let _ = se.stmt.reset()
              let _ = se.stmt.clear_bindings()
              let res = match bind_params_json(se.stmt, params_json) {
                Err(msg) => Err(msg)
                Ok(_) => se.stmt.exec()
              }
              let _ = se.stmt.reset()
              match res {
                Err(msg) => err_json(msg)
                Ok(_) =>
                  Json::object({
                    "ok": Json::boolean(true),
                    "changes": Json::number(e.db.changes().to_double()),
                    "lastInsertRowid": Json::number(e.db.last_insert_rowid().to_double()),
                  }).stringify()
              }
            }
          }
      }
  }
}

///|
pub fn stmt_query_json(stmt_id : Int, params_json : String) -> String {
  match get_stmt(stmt_id) {
    None => err_json("invalid statement handle")
    Some(se) =>
      match get_entry(se.db_id) {
        None => err_json("database is closed")
        Some(e) =>
          match ensure_stmt_epoch(se, e) {
            Err(msg) => err_json(msg)
            Ok(_) => {
              let _ = se.stmt.reset()
              let _ = se.stmt.clear_bindings()
              let res = match bind_params_json(se.stmt, params_json) {
                Err(msg) => Err(msg)
                Ok(_) => se.stmt.query()
              }
              let _ = se.stmt.reset()
              match res {
                Err(msg) => err_json(msg)
                Ok(qr) => {
                  let cols : Array[Json] = []
                  for c in qr.columns {
                    cols.push(Json::string(c))
                  }
                  let rows : Array[Json] = []
                  for r in qr.rows {
                    let row : Array[Json] = []
                    for v in r {
                      row.push(value_to_json(v))
                    }
                    rows.push(Json::array(row))
                  }
                  Json::object({
                    "ok": Json::boolean(true),
                    "columns": Json::array(cols),
                    "rows": Json::array(rows),
                  }).stringify()
                }
              }
            }
          }
      }
  }
}

///|
pub fn stmt_finalize(stmt_id : Int) -> Unit {
  match get_stmt(stmt_id) {
    Some(se) => {
      match get_entry(se.db_id) {
        Some(e) => if se.epoch == e.epoch { se.stmt.finalize() }
        None => ()
      }
      stmts[stmt_id] = None
      free_stmt_ids.push(stmt_id)
    }
    None => ()
  }
}

///|
pub fn db_exec(db_id : Int, sql : String) -> String {
  match get_entry(db_id) {
    None => "invalid database handle"
    Some(e) =>
      match e.db.exec(sql) {
        Ok(_) => ""
        Err(msg) => msg
      }
  }
}

///|
pub fn db_run_json(db_id : Int, sql : String, params_json : String) -> String {
  match get_entry(db_id) {
    None => err_json("invalid database handle")
    Some(e) =>
      match e.db.prepare(sql) {
        Err(msg) => err_json(msg)
        Ok(stmt) => {
          let res = match bind_params_json(stmt, params_json) {
            Err(msg) => Err(msg)
            Ok(_) => stmt.exec()
          }
          stmt.finalize()
          match res {
            Err(msg) => err_json(msg)
            Ok(_) =>
              Json::object({
                "ok": Json::boolean(true),
                "changes": Json::number(e.db.changes().to_double()),
                "lastInsertRowid": Json::number(e.db.last_insert_rowid().to_double()),
              }).stringify()
          }
        }
      }
  }
}

///|
pub fn db_query_json(db_id : Int, sql : String, params_json : String) -> String {
  match get_entry(db_id) {
    None => err_json("invalid database handle")
    Some(e) =>
      match e.db.prepare(sql) {
        Err(msg) => err_json(msg)
        Ok(stmt) => {
          let res = match bind_params_json(stmt, params_json) {
            Err(msg) => Err(msg)
            Ok(_) => stmt.query()
          }
          stmt.finalize()
          match res {
            Err(msg) => err_json(msg)
            Ok(qr) => {
              let cols : Array[Json] = []
              for c in qr.columns {
                cols.push(Json::string(c))
              }
              let rows : Array[Json] = []
              for r in qr.rows {
                let row : Array[Json] = []
                for v in r {
                  row.push(value_to_json(v))
                }
                rows.push(Json::array(row))
              }
              Json::object({
                "ok": Json::boolean(true),
                "columns": Json::array(cols),
                "rows": Json::array(rows),
              }).stringify()
            }
          }
        }
      }
  }
}

///|
pub fn db_serialize_b64(db_id : Int) -> String {
  match get_entry(db_id) {
    None => err_json("invalid database handle")
    Some(e) =>
      match e.db.serialize() {
        Err(msg) => err_json(msg)
        Ok(bytes) =>
          Json::object({
            "ok": Json::boolean(true),
            "base64": Json::string(b64_encode(bytes)),
            "byteLength": Json::number(bytes.length().to_double()),
          }).stringify()
      }
  }
}

///|
pub fn db_snapshot(db_id : Int) -> Int {
  match get_entry(db_id) {
    None => -1
    Some(e) => {
      let sid = e.snaps.length()
      e.snaps.push(e.sqlite.snapshot())
      sid
    }
  }
}

///|
pub fn db_restore(db_id : Int, snap_id : Int) -> Bool {
  match get_entry(db_id) {
    None => false
    Some(e) =>
      if snap_id < 0 || snap_id >= e.snaps.length() {
        false
      } else {
        e.sqlite.restore(e.snaps[snap_id])
        e.epoch = e.epoch + 1
        true
      }
  }
}
`;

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

async function resolveUnwasmPackage({ cacheDir, moonBin, env }) {
  if (UNWASM_REPO) {
    const unwasmDir = join(cacheDir, "unwasm");
    if (!(await fileExists(join(unwasmDir, "moon.mod")))) {
      await mkdir(cacheDir, { recursive: true });
      console.log(`Cloning ${UNWASM_REPO} -> ${unwasmDir}`);
      execFileSync("git", ["clone", "--depth", "1", UNWASM_REPO, unwasmDir], {
        stdio: "inherit",
        env,
      });
    } else {
      try {
        execFileSync("git", ["fetch", "--depth", "1", "origin", "main"], {
          cwd: unwasmDir,
          stdio: "ignore",
          env,
        });
        const localHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: unwasmDir, env, encoding: "utf8" }).trim();
        const remoteHead = execFileSync("git", ["rev-parse", "origin/main"], { cwd: unwasmDir, env, encoding: "utf8" }).trim();
        if (localHead !== remoteHead) {
          console.log(`Updating unwasm ${localHead.slice(0, 7)} -> ${remoteHead.slice(0, 7)}`);
          execFileSync("git", ["reset", "--hard", "origin/main"], {
            cwd: unwasmDir,
            stdio: "inherit",
            env,
          });
        }
      } catch (err) {
        console.warn(`unwasm fetch skipped: ${err.message}`);
      }
    }
    return unwasmDir;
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

  if (modChanged || !(await fileExists(join(pkgDir, "moon.mod")))) {
    console.log(`Resolving f4ah6o/unwasm@${UNWASM_VERSION} from mooncakes…`);
    try {
      execFileSync(moonBin, ["update"], { cwd: modDir, stdio: "inherit", env });
    } catch (err) {
      if (!(await fileExists(join(pkgDir, "moon.mod")))) {
        console.warn(`moon update warning: ${err.message}`);
      }
    }
    execFileSync(moonBin, ["check"], { cwd: modDir, stdio: "inherit", env });
  }

  if (!(await fileExists(join(pkgDir, "moon.mod")))) {
    throw new Error(`Failed to resolve f4ah6o/unwasm@${UNWASM_VERSION} at ${pkgDir}`);
  }
  return pkgDir;
}

async function downloadFile(url, dest) {
  const resp = await fetch(url, {
    headers: { "User-Agent": "moon-node-sqlite-builder/0.1" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed (${url}): HTTP ${resp.status}`);
  }
  await pipeline(Readable.fromWeb(resp.body), createWriteStream(dest));
}

export async function buildMoonBitSqlite({
  outPath = resolve("dist/moonbit-sqlite.mjs"),
  cacheDir = fileURLToPath(new URL("../.cache/", import.meta.url)),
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

  const unwasmDir = await resolveUnwasmPackage({ cacheDir, moonBin, env });

  console.log("Building unwasm native CLI (--release)…");
  execFileSync(moonBin, ["build", "--target", "native", "--release", "cmd/main"], {
    cwd: unwasmDir,
    stdio: "inherit",
    env,
  });
  const cliBin = join(unwasmDir, "_build/native/release/build/cmd/main/main.exe");

  const wasmDir = join(cacheDir, "sqlite-wasm");
  await mkdir(wasmDir, { recursive: true });
  const wasmPath = process.env.SQLITE_WASM || join(wasmDir, `sqlite3-${SQLITE_WASM_VERSION}.wasm`);
  if (!(await fileExists(wasmPath))) {
    console.log(`Downloading ${SQLITE_WASM_URL} -> ${wasmPath}`);
    await downloadFile(SQLITE_WASM_URL, wasmPath);
  }

  const workDir = await mkdtemp(join(tmpdir(), "moon-node-sqlite-"));
  try {
    console.log(`Transpiling sqlite3.wasm -> Pure MoonBit (${workDir})…`);
    execFileSync(cliBin, [wasmPath, workDir, "--inline-data", "--fast-memory", "--mod-name", "sqlite_pure"], {
      stdio: "inherit",
      env,
    });

    await cp(join(unwasmDir, "examples/sqlite_pure/sqlite"), join(workDir, "sqlite"), {
      recursive: true,
    });
    await copyFile(join(workDir, "sqlite/moon.pkg.template"), join(workDir, "sqlite/moon.pkg"));
    await rm(join(workDir, "sqlite/moon.pkg.template"), { force: true });

    await mkdir(join(workDir, "js_bridge"), { recursive: true });
    await writeFile(join(workDir, "js_bridge/moon.pkg"), JS_BRIDGE_PKG);
    await writeFile(join(workDir, "js_bridge/bridge.mbt"), JS_BRIDGE_MBT);

    console.log("Compiling Pure MoonBit SQLite -> Pure JS ESM (0 Wasm)…");
    execFileSync(moonBin, ["build", "--target", "js", "--release", "js_bridge"], {
      cwd: workDir,
      stdio: "inherit",
      env,
    });

    const builtJs = join(workDir, "_build/js/release/build/js_bridge/js_bridge.js");
    await mkdir(dirname(outPath), { recursive: true });
    await copyFile(builtJs, outPath);

    const rawBytes = await readFile(outPath);
    const gzBytes = gzipSync(rawBytes, { level: 6 });
    const rawMiB = (rawBytes.byteLength / 1048576).toFixed(2);
    const gzMiB = (gzBytes.byteLength / 1048576).toFixed(2);
    console.log(`Built ${outPath} (${rawMiB} MiB raw, ${gzMiB} MiB gzip, 0 Wasm)`);
    return { outPath, rawBytes: rawBytes.byteLength, gzipBytes: gzBytes.byteLength };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outArg = process.argv[2] ? resolve(process.argv[2]) : resolve("dist/moonbit-sqlite.mjs");
  await buildMoonBitSqlite({ outPath: outArg });
}
