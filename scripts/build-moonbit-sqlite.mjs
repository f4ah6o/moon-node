#!/usr/bin/env node
// Builds `dist/moonbit-sqlite.mjs`: a 100% Pure JS (0 Wasm, 0 C FFI) SQLite 3.55.0
// engine transpiled from `@sqlite.org/sqlite-wasm` via `f4ah6o/wasm2moon` into Pure MoonBit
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
const WASM2MOON_REPO = process.env.WASM2MOON_REPO || "https://github.com/f4ah6o/wasm2moon.git";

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
}

///|
let entries : Array[Entry?] = []

///|
fn get_entry(id : Int) -> Entry? {
  if id < 0 || id >= entries.length() {
    None
  } else {
    entries[id]
  }
}

///|
fn b64_encode(bytes : Bytes) -> String {
  let table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  let len = bytes.length()
  let buf = StringBuilder()
  let mut i = 0
  while i < len {
    let b0 = bytes[i].to_int()
    let b1 = if i + 1 < len { bytes[i + 1].to_int() } else { 0 }
    let b2 = if i + 2 < len { bytes[i + 2].to_int() } else { 0 }
    let n = (b0 << 16) | (b1 << 8) | b2
    buf.write_char(table.get_char((n >> 18) & 63).unwrap())
    buf.write_char(table.get_char((n >> 12) & 63).unwrap())
    if i + 1 < len {
      buf.write_char(table.get_char((n >> 6) & 63).unwrap())
    } else {
      buf.write_char('=')
    }
    if i + 2 < len {
      buf.write_char(table.get_char(n & 63).unwrap())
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
  let vals : Array[Int] = []
  for i = 0; i < raw.length(); i = i + 1 {
    let v = b64_val(raw[i].to_int())
    if v >= 0 {
      vals.push(v)
    }
  }
  let out : Array[Byte] = []
  let mut i = 0
  while i + 1 < vals.length() {
    let a = vals[i]
    let b = vals[i + 1]
    out.push(((a << 2) | (b >> 4)).to_byte())
    if i + 2 < vals.length() {
      let c = vals[i + 2]
      out.push((((b & 15) << 4) | (c >> 2)).to_byte())
      if i + 3 < vals.length() {
        let d = vals[i + 3]
        out.push((((c & 3) << 6) | d).to_byte())
      }
    }
    i = i + 4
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
          entries.push(Some({ sqlite: s, db, snaps: [] }))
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
          entries.push(Some({ sqlite: s, db, snaps: [] }))
          id
        }
      }
  }
}

///|
pub fn db_close(db_id : Int) -> Unit {
  match get_entry(db_id) {
    Some(e) => {
      e.db.close()
      entries[db_id] = None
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
  const envPath = process.env.MOON_BIN;
  if (envPath) return envPath;
  const homeMoon = join(homedir(), ".moon", "bin", "moon");
  return homeMoon;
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
  const env = {
    ...process.env,
    PATH: `${join(homedir(), ".moon", "bin")}:${process.env.PATH || ""}`,
  };

  const wasm2moonDir = join(cacheDir, "wasm2moon");
  if (!(await fileExists(join(wasm2moonDir, "moon.mod")))) {
    await mkdir(cacheDir, { recursive: true });
    console.log(`Cloning ${WASM2MOON_REPO} -> ${wasm2moonDir}`);
    execFileSync("git", ["clone", "--depth", "1", WASM2MOON_REPO, wasm2moonDir], {
      stdio: "inherit",
      env,
    });
  }

  console.log("Building wasm2moon native CLI…");
  execFileSync(moonBin, ["build", "--target", "native", "cmd/main"], {
    cwd: wasm2moonDir,
    stdio: "inherit",
    env,
  });
  const cliBin = join(wasm2moonDir, "_build/native/debug/build/cmd/main/main.exe");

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
    execFileSync(cliBin, [wasmPath, workDir, "--inline-data", "--mod-name", "sqlite_pure"], {
      stdio: "inherit",
      env,
    });

    await cp(join(wasm2moonDir, "examples/sqlite_pure/sqlite"), join(workDir, "sqlite"), {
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
