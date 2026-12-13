// `node:sqlite`-compatible `DatabaseSync` & `StatementSync` adapter backed by
// `f4ah6o/wasm2moon`'s Pure MoonBit SQLite compiled to Pure JS (0 Wasm, 0 C FFI).
//
// Works identically:
//   - Directly in browsers / Node.js with the `moonbit-sqlite.mjs` ESM bundle
//   - Over Tier 1 AF_VSOCK offload (`moon-node-sqlite` host command) from Alpine Node.js

function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === "function") {
    return bytes.toBase64();
  }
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
  if (typeof Uint8Array.fromBase64 === "function") {
    return Uint8Array.fromBase64(b64);
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeValue(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === "bigint") return Number(val);
  if (val instanceof Uint8Array) {
    return { __blob_b64: bytesToBase64(val) };
  }
  if (ArrayBuffer.isView(val)) {
    return { __blob_b64: bytesToBase64(new Uint8Array(val.buffer, val.byteOffset, val.byteLength)) };
  }
  return val;
}

function decodeValue(val) {
  if (val && typeof val === "object" && typeof val.__blob_b64 === "string") {
    return base64ToBytes(val.__blob_b64);
  }
  return val;
}

function encodeParams(args) {
  if (!args || args.length === 0) return "[]";
  if (
    args.length === 1 &&
    args[0] !== null &&
    typeof args[0] === "object" &&
    !Array.isArray(args[0]) &&
    !(args[0] instanceof Uint8Array) &&
    !ArrayBuffer.isView(args[0])
  ) {
    const obj = {};
    for (const [k, v] of Object.entries(args[0])) {
      obj[k] = encodeValue(v);
    }
    return JSON.stringify(obj);
  }
  return JSON.stringify(args.map(encodeValue));
}

function rowsToObjects(columns, rows) {
  const out = new Array(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const obj = Object.create(null);
    const row = rows[r];
    for (let c = 0; c < columns.length; c++) {
      obj[columns[c]] = decodeValue(row[c]);
    }
    out[r] = obj;
  }
  return out;
}

/**
 * Wraps a `wasm2moon` Pure MoonBit SQLite JS bridge (or synchronous RPC bridge)
 * into a `node:sqlite`-compatible API.
 */
export function createNodeSqliteAdapter(bridge) {
  if (!bridge || typeof bridge.db_open !== "function") {
    throw new Error("createNodeSqliteAdapter requires a valid MoonBit SQLite bridge");
  }

  const sqliteVersion = typeof bridge.sqlite_version === "function" ? bridge.sqlite_version() : "unknown";
  const hasPrepared =
    typeof bridge.db_prepare_json === "function" &&
    typeof bridge.stmt_run_json === "function" &&
    typeof bridge.stmt_query_json === "function" &&
    typeof bridge.stmt_finalize === "function";

  const stmtRegistry =
    hasPrepared && typeof FinalizationRegistry !== "undefined"
      ? new FinalizationRegistry((stmtId) => {
          try {
            bridge.stmt_finalize(stmtId);
          } catch {
            // ignore GC cleanup errors
          }
        })
      : null;

  class StatementSync {
    #db;
    #sql;
    #stmtId = -1;

    constructor(db, sql) {
      this.#db = db;
      this.#sql = String(sql);
      if (hasPrepared) {
        const dbId = this.#db._requireHandle();
        const res = JSON.parse(bridge.db_prepare_json(dbId, this.#sql));
        if (!res.ok) throw new Error(res.error || "SQLite prepare failed");
        this.#stmtId = res.stmtId;
        if (stmtRegistry) {
          stmtRegistry.register(this, this.#stmtId, this);
        }
      }
    }

    get sourceSQL() {
      return this.#sql;
    }

    get expandedSQL() {
      return this.#sql;
    }

    finalize() {
      if (this.#stmtId >= 0) {
        const sid = this.#stmtId;
        this.#stmtId = -1;
        if (stmtRegistry) stmtRegistry.unregister(this);
        bridge.stmt_finalize(sid);
      }
    }

    run(...params) {
      const dbId = this.#db._requireHandle();
      const raw =
        this.#stmtId >= 0
          ? bridge.stmt_run_json(this.#stmtId, encodeParams(params))
          : bridge.db_run_json(dbId, this.#sql, encodeParams(params));
      const res = JSON.parse(raw);
      if (!res.ok) throw new Error(res.error || "SQLite statement run failed");
      return {
        changes: res.changes,
        lastInsertRowid: res.lastInsertRowid,
      };
    }

    all(...params) {
      const dbId = this.#db._requireHandle();
      const raw =
        this.#stmtId >= 0
          ? bridge.stmt_query_json(this.#stmtId, encodeParams(params))
          : bridge.db_query_json(dbId, this.#sql, encodeParams(params));
      const res = JSON.parse(raw);
      if (!res.ok) throw new Error(res.error || "SQLite statement query failed");
      return rowsToObjects(res.columns || [], res.rows || []);
    }

    get(...params) {
      const rows = this.all(...params);
      return rows.length > 0 ? rows[0] : undefined;
    }

    *iterate(...params) {
      const rows = this.all(...params);
      for (const row of rows) {
        yield row;
      }
    }
  }

  class DatabaseSync {
    static engine = "wasm2moon-pure-moonbit-js";
    static sqliteVersion = sqliteVersion;

    #handle = -1;
    #location;

    constructor(location = ":memory:", options = {}) {
      this.#location = location instanceof Uint8Array ? ":bytes:" : String(location || ":memory:");
      const readOnly = Boolean(options?.readOnly);
      if (location instanceof Uint8Array) {
        this.#handle = bridge.db_open_b64(bytesToBase64(location), readOnly);
      } else {
        this.#handle = bridge.db_open();
      }
      if (this.#handle < 0) {
        throw new Error(`Failed to open MoonBit SQLite database (${this.#location})`);
      }
    }

    get isOpen() {
      return this.#handle >= 0;
    }

    get location() {
      return this.#location;
    }

    _requireHandle() {
      if (this.#handle < 0) throw new Error("Database is closed");
      return this.#handle;
    }

    exec(sql) {
      const dbId = this._requireHandle();
      const err = bridge.db_exec(dbId, String(sql));
      if (err) throw new Error(err);
    }

    prepare(sql) {
      this._requireHandle();
      return new StatementSync(this, sql);
    }

    close() {
      if (this.#handle >= 0) {
        bridge.db_close(this.#handle);
        this.#handle = -1;
      }
    }

    /** Export the in-memory database as standard `"SQLite format 3\0"` bytes. */
    serialize() {
      const dbId = this._requireHandle();
      const res = JSON.parse(bridge.db_serialize_b64(dbId));
      if (!res.ok) throw new Error(res.error || "SQLite serialize failed");
      return base64ToBytes(res.base64);
    }

    /** Capture an instant `wasm2moon` VM-level snapshot of this SQLite instance. */
    snapshot() {
      const dbId = this._requireHandle();
      const snapId = bridge.db_snapshot(dbId);
      if (snapId < 0) throw new Error("Failed to snapshot MoonBit SQLite database");
      return snapId;
    }

    /** Restore this SQLite instance back to a previously captured snapshot ID. */
    restore(snapId) {
      const dbId = this._requireHandle();
      const ok = bridge.db_restore(dbId, Number(snapId));
      if (!ok) throw new Error(`Invalid MoonBit SQLite snapshot ID: ${snapId}`);
      return true;
    }
  }

  return {
    DatabaseSync,
    StatementSync,
    engine: DatabaseSync.engine,
    sqliteVersion,
  };
}

/**
 * Handles a single JSON RPC payload for the `moon-node-sqlite` AF_VSOCK host command.
 */
export function dispatchMoonBitSqliteRpc(bridge, req) {
  const op = String(req?.op || "");
  if (op === "version") {
    return { ok: true, version: bridge.sqlite_version(), engine: "wasm2moon-pure-moonbit-js" };
  }
  if (op === "open") {
    const dbId = bridge.db_open();
    return dbId >= 0 ? { ok: true, dbId } : { ok: false, error: "db_open failed" };
  }
  if (op === "openB64") {
    const dbId = bridge.db_open_b64(String(req.base64 || ""), Boolean(req.readOnly));
    return dbId >= 0 ? { ok: true, dbId } : { ok: false, error: "db_open_b64 failed" };
  }
  if (op === "close") {
    bridge.db_close(Number(req.dbId));
    return { ok: true };
  }
  if (op === "exec") {
    const err = bridge.db_exec(Number(req.dbId), String(req.sql || ""));
    return err ? { ok: false, error: err } : { ok: true };
  }
  if (op === "run") {
    return JSON.parse(bridge.db_run_json(Number(req.dbId), String(req.sql || ""), String(req.paramsJson || "[]")));
  }
  if (op === "query") {
    return JSON.parse(bridge.db_query_json(Number(req.dbId), String(req.sql || ""), String(req.paramsJson || "[]")));
  }
  if (op === "prepare") {
    return JSON.parse(bridge.db_prepare_json(Number(req.dbId), String(req.sql || "")));
  }
  if (op === "stmtRun") {
    return JSON.parse(bridge.stmt_run_json(Number(req.stmtId), String(req.paramsJson || "[]")));
  }
  if (op === "stmtQuery") {
    return JSON.parse(bridge.stmt_query_json(Number(req.stmtId), String(req.paramsJson || "[]")));
  }
  if (op === "stmtFinalize") {
    bridge.stmt_finalize(Number(req.stmtId));
    return { ok: true };
  }
  if (op === "serialize") {
    return JSON.parse(bridge.db_serialize_b64(Number(req.dbId)));
  }
  if (op === "snapshot") {
    const snapId = bridge.db_snapshot(Number(req.dbId));
    return snapId >= 0 ? { ok: true, snapId } : { ok: false, error: "db_snapshot failed" };
  }
  if (op === "restore") {
    const restored = bridge.db_restore(Number(req.dbId), Number(req.snapId));
    return restored ? { ok: true } : { ok: false, error: `Invalid snapshot ID: ${req.snapId}` };
  }
  return { ok: false, error: `Unsupported moon-node-sqlite op: ${op}` };
}
