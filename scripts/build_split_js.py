#!/usr/bin/env python3
"""
Split-ESM JS builder for wasm2moon-generated moon-linux projects.

Compiles each `chunk_NNN` independently to a standalone ES module
(`_split_js/chunk_NNN.mjs`) via `moonc link-core -target js -js-format esm`,
generates `_split_js/index.mjs` and `_split_js/manifest.json` for direct
loading by `docs/aot-host.mjs`.

Flags:
  --async
      Perform call-graph reachability analysis from suspending host imports
      (`unkernel_wasm_switch_to`, `unkernel_wasm_snapshot_point`,
      `wasi_snapshot_preview1_{poll_oneoff,sched_yield,proc_exit}`, plus any
      `--suspending-import` additions), convert only reachable functions to
      `async function` / conditional `await`, and emit a full
      `createRuntime` / `initRuntime` / `EXPORTS` / `IMPORTS` runtime in
      `index.mjs` (plus `data.bin`). Enables booting Linux 7.x in pure JS
      without WebAssembly JSPI.
  --suspending-import <host_field>
      Mark an additional host import field (repeatable) as suspending during
      `--async` reachability analysis (e.g. async GPU/WebGPU host calls).
  --wasm-custom-sections <path.wasm>
      Extract `target_features`, `unkernel.initrd`, `unkernel.cmdline`, and
      `unkernel.datadisk` custom sections into `<out_dir>/custom/`.
"""

import argparse
from collections import defaultdict, deque
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

MOON_HOME = os.environ.get("MOON_HOME", os.path.expanduser("~/.moon"))
MOONC = os.path.join(MOON_HOME, "bin", "moonc")
MOON_LIB = os.path.join(MOON_HOME, "lib")
JS_CORE_DIR = os.path.join(MOON_LIB, "core", "_build", "js", "release", "bundle")

SUSPENDING_IMPORTS = {
    "unkernel_wasm_switch_to",
    "unkernel_wasm_snapshot_point",
    "wasi_snapshot_preview1_poll_oneoff",
    "wasi_snapshot_preview1_sched_yield",
    "wasi_snapshot_preview1_proc_exit",
}

KEEP_CUSTOM_SECTIONS = {
    "target_features",
    "unkernel.initrd",
    "unkernel.cmdline",
    "unkernel.datadisk",
}

ATOMIC_METHODS = {
    "fence",
    "notify",
    "wait32",
    "wait64",
    "load_i32",
    "load_i64",
    "load_i8_u",
    "load_i16_u",
    "load_i64_8_u",
    "load_i64_16_u",
    "load_i64_32_u",
    "store_i32",
    "store_i64",
    "store_8",
    "store_16",
    "rmw_add_i32",
    "rmw_add_i64",
    "rmw8_add_u",
    "rmw16_add_u",
    "rmw32_add_u",
    "rmw_sub_i32",
    "rmw_sub_i64",
    "rmw8_sub_u",
    "rmw16_sub_u",
    "rmw32_sub_u",
    "rmw_and_i32",
    "rmw_and_i64",
    "rmw8_and_u",
    "rmw16_and_u",
    "rmw32_and_u",
    "rmw_or_i32",
    "rmw_or_i64",
    "rmw8_or_u",
    "rmw16_or_u",
    "rmw32_or_u",
    "rmw_xor_i32",
    "rmw_xor_i64",
    "rmw8_xor_u",
    "rmw16_xor_u",
    "rmw32_xor_u",
    "rmw_xchg_i32",
    "rmw_xchg_i64",
    "rmw8_xchg_u",
    "rmw16_xchg_u",
    "rmw32_xchg_u",
    "rmw_cmpxchg_i32",
    "rmw_cmpxchg_i64",
    "rmw8_cmpxchg_u",
    "rmw16_cmpxchg_u",
    "rmw32_cmpxchg_u",
}


def run(cmd, cwd=None):
    res = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(
            f"Command failed ({res.returncode}): {' '.join(cmd[:8])}...\n"
            f"STDOUT:\n{res.stdout[-1000:]}\nSTDERR:\n{res.stderr[-1500:]}"
        )
    return res


def parse_chunk_funcs(funcs_mbt_path):
    pat = re.compile(r"^pub fn (f_\d+)\(", re.MULTILINE)
    with open(funcs_mbt_path, "r", encoding="utf-8") as f:
        return pat.findall(f.read())


def compile_chunk_js(proj_dir, mod_name, chunk_name, rt_core, split_dir, core_deps):
    funcs_path = os.path.join(proj_dir, chunk_name, "funcs.mbt")
    funcs = parse_chunk_funcs(funcs_path)
    if not funcs:
        return chunk_name, None, funcs

    chunk_core = os.path.join(
        proj_dir, "_build", "js", "release", "build", chunk_name, f"{chunk_name}.core"
    )
    mjs_path = os.path.join(split_dir, f"{chunk_name}.mjs")
    if os.path.exists(mjs_path) and os.path.exists(chunk_core):
        if os.path.getmtime(mjs_path) >= os.path.getmtime(chunk_core):
            return chunk_name, mjs_path, funcs

    export_arg = ",".join(f"{fn}:{fn}" for fn in funcs)
    run([
        MOONC,
        "link-core",
        *core_deps,
        rt_core,
        chunk_core,
        "-main",
        f"{mod_name}/{chunk_name}",
        "-exported_functions",
        export_arg,
        "-target",
        "js",
        "-js-format",
        "esm",
        "-o",
        mjs_path,
    ])
    dts_path = os.path.join(split_dir, f"{chunk_name}.d.ts")
    if os.path.exists(dts_path):
        os.remove(dts_path)
    return chunk_name, mjs_path, funcs


def load_w2m_meta(proj_dir):
    meta_path = os.path.join(proj_dir, "w2m_meta.json")
    if not os.path.exists(meta_path):
        return None
    with open(meta_path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if raw.get("schema") != 2:
        return None
    func_packed = raw.get("funcPacked", [])
    func_sig_arr = [(p >> 20) if p >= 0 else -1 for p in func_packed]
    func_slot_arr = [(p & 0xFFFFF) if p >= 0 else 0 for p in func_packed]
    host_assigns = [(a[0], int(a[1]), a[2]) for a in raw.get("hostAssigns", [])]
    chunk_assigns = []
    overridden_fns = set()
    for a in raw.get("chunkAssigns", []):
        chunk_assigns.append((a[0], int(a[1]), a[2], a[3]))
        if len(a) >= 6 and a[5]:
            overridden_fns.add(a[3])
    imports_meta = [[x[0], x[1], x[2]] for x in raw.get("imports", [])]
    globals_init = {}
    globals_types = raw.get("globalsTypes", {})
    for g, v in raw.get("globalsInit", {}).items():
        if isinstance(v, str) and v.endswith("n"):
            globals_init[g] = int(v[:-1])
        elif isinstance(v, int):
            globals_init[g] = v
    exports_fn = {k: [v[0], int(v[1])] for k, v in raw.get("exportsFn", {}).items()}
    start_call = tuple(raw["startCall"]) if raw.get("startCall") else None
    return {
        "sig_lens": raw.get("sigLengths", {}),
        "host_assigns": host_assigns,
        "chunk_assigns": chunk_assigns,
        "overridden_fns": overridden_fns,
        "func_packed_arr": func_packed,
        "func_sig_arr": func_sig_arr,
        "func_slot_arr": func_slot_arr,
        "table0": raw.get("table0", []),
        "data_writes": raw.get("dataWrites", []),
        "globals_init": globals_init,
        "globals_types": globals_types,
        "mem_initial": int(raw.get("memInitial", 1)),
        "mem_max": int(raw.get("memMax", 65536)),
        "mem_shared": bool(raw.get("memShared", False)),
        "imports": imports_meta,
        "start_call": start_call,
        "exports_fn": exports_fn,
        "exports_global": raw.get("exportsGlobal", {}),
        "call_graph": raw.get("callGraph", {}),
        "address_taken_by_sig": raw.get("addressTakenBySig", {}),
    }


def parse_register_and_runtime(proj_dir):
    meta_v2 = load_w2m_meta(proj_dir)
    if meta_v2 is not None:
        return meta_v2

    with open(os.path.join(proj_dir, "boot", "register.mbt"), "r", encoding="utf-8") as f:
        reg = f.read()
    with open(os.path.join(proj_dir, "rt", "runtime.mbt"), "r", encoding="utf-8") as f:
        rt_src = f.read()
    with open(os.path.join(proj_dir, "boot", "module.mbt"), "r", encoding="utf-8") as f:
        mod_src = f.read()

    sig_lens = {}
    for m in re.finditer(r"(fn_sig_\d+):\s*FixedArray::make\((\d+),", rt_src):
        sig_lens[m.group(1)] = int(m.group(2))

    m_fs = re.search(r"func_(?:packed|sig):\s*FixedArray::make\((\d+),", rt_src)
    num_funcs = int(m_fs.group(1)) if m_fs else 0
    m_tbl = re.search(r"tables\s*:\s*FixedArray\[FixedArray\[Int\]\]\s*=\s*\[\s*FixedArray::make\((\d+),\s*-1\)", rt_src)
    tbl_len = int(m_tbl.group(1)) if m_tbl else 0
    m_mem = re.search(r"mem\s*:\s*Memory::new\((\d+),\s*(\d+)\)", rt_src)
    mem_initial = int(m_mem.group(1)) if m_mem else 1
    mem_max = int(m_mem.group(2)) if m_mem else 65536
    m_shared = re.search(r"pub\s+const\s+MEM_SHARED\s*:\s*Bool\s*=\s*(true|false)", rt_src)
    mem_shared = (m_shared.group(1) == "true") if m_shared else False
    globals_types = {}
    for mg in re.finditer(r"mut\s+(g_\d+)\s*:\s*(\w+)", rt_src):
        globals_types[mg.group(1)] = mg.group(2)

    imports_meta = []
    pending_import = None
    in_host_struct = False
    for line in rt_src.splitlines():
        s = line.strip()
        if re.match(r"pub\(all\)\s+struct\s+Host\b", s):
            in_host_struct = True
            pending_import = None
            continue
        if in_host_struct:
            if s == "}":
                in_host_struct = False
                pending_import = None
                continue
            mi = re.match(r'//\s*import:\s*"([^"]+)"\."([^"]+)"', s)
            if mi:
                pending_import = (mi.group(1), mi.group(2))
                continue
            mf = re.match(r"(\w+)\s*:", s)
            if mf and pending_import is not None:
                imports_meta.append([pending_import[0], pending_import[1], mf.group(1)])
                pending_import = None

    host_assigns = []
    chunk_assigns = []
    func_packed_arr = [-1] * num_funcs
    func_sig_arr = [-1] * num_funcs
    func_slot_arr = [0] * num_funcs
    table0 = [-1] * tbl_len
    data_writes = []
    globals_init = {}
    start_call = None

    for line in reg.splitlines():
        s = line.strip()
        m = re.match(r"rt\.func_packed\[(\d+)\]\s*=\s*(-?\d+)", s)
        if m:
            idx, packed = int(m.group(1)), int(m.group(2))
            func_packed_arr[idx] = packed
            if packed >= 0:
                func_sig_arr[idx] = packed >> 20
                func_slot_arr[idx] = packed & 0xFFFFF
            continue
        m = re.match(r"rt\.func_sig\[(\d+)\]\s*=\s*(\d+)", s)
        if m:
            idx, sid = int(m.group(1)), int(m.group(2))
            func_sig_arr[idx] = sid
            func_packed_arr[idx] = (sid << 20) | func_slot_arr[idx]
            continue
        m = re.match(r"rt\.func_slot\[(\d+)\]\s*=\s*(\d+)", s)
        if m:
            idx, slot = int(m.group(1)), int(m.group(2))
            func_slot_arr[idx] = slot
            if func_sig_arr[idx] >= 0:
                func_packed_arr[idx] = (func_sig_arr[idx] << 20) | slot
            continue
        m = re.match(r"rt\.(fn_sig_\d+)\[(\d+)\]\s*=\s*rt\.host\.(\w+)", s)
        if m:
            host_assigns.append((m.group(1), int(m.group(2)), m.group(3)))
            continue
        m = re.match(r"rt\.(fn_sig_\d+)\[(\d+)\]\s*=\s*@(chunk_\d+)\.(f_\d+)", s)
        if m:
            chunk_assigns.append((m.group(1), int(m.group(2)), m.group(3), m.group(4)))
            continue
        m = re.match(r"rt\.table_set\(0,\s*(\d+),\s*(\d+)\)", s)
        if m:
            table0[int(m.group(1))] = int(m.group(2))
            continue
        m = re.match(r"rt\.mem\.write_slice\((\d+),\s*data_bin,\s*(\d+),\s*(\d+)\)", s)
        if m:
            data_writes.append([int(m.group(1)), int(m.group(2)), int(m.group(3))])
            continue
        m = re.match(r"rt\.(g_\d+)\s*=\s*(-?\d+)(L)?", s)
        if m:
            globals_init[m.group(1)] = int(m.group(2))
            if m.group(1) not in globals_types:
                globals_types[m.group(1)] = "Int64" if m.group(3) else "Int"
            continue
        m = re.match(r"\(rt\.(fn_sig_\d+)\[(\d+)\]\)\(rt\)", s)
        if m:
            start_call = (m.group(1), int(m.group(2)))
            continue

    exports_fn = {}
    exports_global = {}
    cur_export = None
    for line in mod_src.splitlines():
        s = line.strip()
        m = re.match(r"pub fn Module::(\w+)\(", s)
        if m:
            name = m.group(1)
            cur_export = None if name in ("new", "snapshot", "restore") else name
            continue
        if cur_export:
            mf = re.search(r"\(self\.rt\.(fn_sig_\d+)\[(\d+)\]\)", s)
            if mf:
                exports_fn[cur_export] = [mf.group(1), int(mf.group(2))]
                cur_export = None
                continue
            mg = re.match(r"self\.rt\.(g_\d+)$", s)
            if mg:
                exports_global[cur_export] = mg.group(1)
                cur_export = None
                continue

    return {
        "sig_lens": sig_lens,
        "host_assigns": host_assigns,
        "chunk_assigns": chunk_assigns,
        "overridden_fns": set(),
        "func_packed_arr": func_packed_arr,
        "func_sig_arr": func_sig_arr,
        "func_slot_arr": func_slot_arr,
        "table0": table0,
        "data_writes": data_writes,
        "globals_init": globals_init,
        "globals_types": globals_types,
        "mem_initial": mem_initial,
        "mem_max": mem_max,
        "mem_shared": mem_shared,
        "imports": imports_meta,
        "start_call": start_call,
        "exports_fn": exports_fn,
        "exports_global": exports_global,
        "call_graph": None,
        "address_taken_by_sig": None,
    }


def apply_shared_atomics(split_dir, built_chunks):
    """Patch compiled `Memory::atomic_*` methods in chunk ESM files to delegate
    to `self.atomics.*` (backed by JS `Atomics` on `SharedArrayBuffer`) when
    present, preserving the compiled sequential fallback on non-shared memory.
    """
    atomic_fn_re = re.compile(
        r"^function (_M0MP\w+6Memory\d+atomic__([a-z0-9_]+))\(([^)]*)\)\s*\{\s*$"
    )
    patched_count = 0
    for cname in built_chunks:
        p = os.path.join(split_dir, f"{cname}.mjs")
        with open(p, "r", encoding="utf-8") as f:
            lines = f.readlines()
        out_lines = []
        changed = False
        i = 0
        while i < len(lines):
            line = lines[i]
            out_lines.append(line)
            m = atomic_fn_re.match(line)
            if m:
                method_name = m.group(2).replace("__", "_")
                params = [param.strip() for param in m.group(3).split(",") if param.strip()]
                if method_name in ATOMIC_METHODS and params:
                    self_param = params[0]
                    rest_args = ", ".join(params[1:])
                    guard = f"  if ({self_param}.atomics) return {self_param}.atomics.{method_name}({rest_args});\n"
                    if i + 1 >= len(lines) or lines[i + 1] != guard:
                        out_lines.append(guard)
                        changed = True
                        patched_count += 1
            i += 1
        if changed:
            with open(p, "w", encoding="utf-8") as f:
                f.writelines(out_lines)
    return patched_count


DATAVIEW_MEMORY_BODY = {
    "load_i32": "  if ({s}.dv) return {s}.dv.getInt32({a}, true);\n",
    "load_i32_unchecked": "  if ({s}.dv) return {s}.dv.getInt32({a}, true);\n",
    "load_i16_u": "  if ({s}.dv) return {s}.dv.getUint16({a}, true);\n",
    "load_i16_u_unchecked": "  if ({s}.dv) return {s}.dv.getUint16({a}, true);\n",
    "load_i16_s": "  if ({s}.dv) return {s}.dv.getInt16({a}, true);\n",
    "load_i16_s_unchecked": "  if ({s}.dv) return {s}.dv.getInt16({a}, true);\n",
    "load_i64": "  if ({s}.dv) return {s}.dv.getBigInt64({a}, true);\n",
    "load_i64_unchecked": "  if ({s}.dv) return {s}.dv.getBigInt64({a}, true);\n",
    "load_i64_32_u": "  if ({s}.dv) return BigInt({s}.dv.getUint32({a}, true));\n",
    "load_i64_32_u_unchecked": "  if ({s}.dv) return BigInt({s}.dv.getUint32({a}, true));\n",
    "load_i64_32_s": "  if ({s}.dv) return BigInt({s}.dv.getInt32({a}, true));\n",
    "load_i64_32_s_unchecked": "  if ({s}.dv) return BigInt({s}.dv.getInt32({a}, true));\n",
    "load_f32": "  if ({s}.dv) return {s}.dv.getFloat32({a}, true);\n",
    "load_f32_unchecked": "  if ({s}.dv) return {s}.dv.getFloat32({a}, true);\n",
    "load_f64": "  if ({s}.dv) return {s}.dv.getFloat64({a}, true);\n",
    "load_f64_unchecked": "  if ({s}.dv) return {s}.dv.getFloat64({a}, true);\n",
    "store_16": "  if ({s}.dv) {{ {s}.dv.setUint16({a}, {v}, true); return; }}\n",
    "store_16_unchecked": "  if ({s}.dv) {{ {s}.dv.setUint16({a}, {v}, true); return; }}\n",
    "store_i32": "  if ({s}.dv) {{ {s}.dv.setInt32({a}, {v}, true); return; }}\n",
    "store_i32_unchecked": "  if ({s}.dv) {{ {s}.dv.setInt32({a}, {v}, true); return; }}\n",
    "store_i64": "  if ({s}.dv) {{ {s}.dv.setBigInt64({a}, {v}, true); return; }}\n",
    "store_i64_unchecked": "  if ({s}.dv) {{ {s}.dv.setBigInt64({a}, {v}, true); return; }}\n",
    "store_f32": "  if ({s}.dv) {{ {s}.dv.setFloat32({a}, {v}, true); return; }}\n",
    "store_f32_unchecked": "  if ({s}.dv) {{ {s}.dv.setFloat32({a}, {v}, true); return; }}\n",
    "store_f64": "  if ({s}.dv) {{ {s}.dv.setFloat64({a}, {v}, true); return; }}\n",
    "store_f64_unchecked": "  if ({s}.dv) {{ {s}.dv.setFloat64({a}, {v}, true); return; }}\n",
}


def apply_dataview_memory(split_dir, built_chunks):
    """Patch compiled `Memory::load_*` / `Memory::store_*` methods in chunk ESM
    files to use `self.dv` (DataView little-endian) directly, and refresh
    `self.dv` inside `Memory::grow` after replacing `self.data`.
    """
    mem_fn_re = re.compile(
        r"^function (_M0MP\w+6Memory\d+([a-z0-9_]+))\(([^)]*)\)\s*\{\s*$"
    )
    grow_update_re = re.compile(r"^(\s*)([a-zA-Z0-9_$]+)\.byte_len\s*=\s*")
    patched = 0
    for cname in built_chunks:
        p = os.path.join(split_dir, f"{cname}.mjs")
        with open(p, "r", encoding="utf-8") as f:
            lines = f.readlines()
        out_lines = []
        changed = False
        in_grow = False
        i = 0
        while i < len(lines):
            line = lines[i]
            out_lines.append(line)
            m = mem_fn_re.match(line)
            if m:
                method_name = m.group(2).replace("__", "_")
                params = [param.strip() for param in m.group(3).split(",") if param.strip()]
                in_grow = method_name == "grow"
                tmpl = DATAVIEW_MEMORY_BODY.get(method_name)
                if tmpl and len(params) >= 2:
                    s_p = params[0]
                    a_p = params[1]
                    v_p = params[2] if len(params) >= 3 else ""
                    guard = tmpl.format(s=s_p, a=a_p, v=v_p)
                    if i + 1 >= len(lines) or lines[i + 1] != guard:
                        out_lines.append(guard)
                        changed = True
                        patched += 1
            elif in_grow:
                if line.startswith("}"):
                    in_grow = False
                else:
                    mg = grow_update_re.match(line)
                    if mg:
                        indent, s_p = mg.group(1), mg.group(2)
                        dv_line = f"{indent}{s_p}.dv = new DataView({s_p}.data.buffer, {s_p}.data.byteOffset, {s_p}.data.byteLength);\n"
                        if i + 1 >= len(lines) or lines[i + 1] != dv_line:
                            out_lines.append(dv_line)
                            changed = True
                            patched += 1
            i += 1
        if changed:
            with open(p, "w", encoding="utf-8") as f:
                f.writelines(out_lines)
    return patched


def _rewrite_call_in_expr(line, target_sym, await_mode):
    """Rewrite all occurrences of `target_sym(...)` in `line` using balanced
    parenthesis matching. `await_mode` is 'await' (always await) or 'maybe'.
    """
    out = []
    pos = 0
    n = len(line)
    tlen = len(target_sym)
    changed = False
    while pos < n:
        idx = line.find(target_sym, pos)
        if idx == -1:
            out.append(line[pos:])
            break
        left_ok = idx == 0 or not (line[idx - 1].isalnum() or line[idx - 1] in "_$.")
        after = idx + tlen
        if left_ok and after < n and line[after] == "(":
            # Avoid double-awaiting
            prefix = line[:idx].rstrip()
            if prefix.endswith("await"):
                out.append(line[pos : after + 1])
                pos = after + 1
                continue
            depth = 0
            j = after
            in_str = None
            while j < n:
                ch = line[j]
                if in_str:
                    if ch == "\\":
                        j += 2
                        continue
                    if ch == in_str:
                        in_str = None
                else:
                    if ch in ('"', "'", "`"):
                        in_str = ch
                    elif ch == "(":
                        depth += 1
                    elif ch == ")":
                        depth -= 1
                        if depth == 0:
                            break
                j += 1
            if j < n and depth == 0:
                call_txt = line[idx : j + 1]
                out.append(line[pos:idx])
                out.append(f"(await {call_txt})")
                pos = j + 1
                changed = True
                continue
        out.append(line[pos : idx + 1])
        pos = idx + 1
    return ("".join(out), changed)


def apply_selective_async(split_dir, built_chunks, meta, suspending_imports=None):
    """Typed Call-Graph Least Fixed-Point Async Coloring + --release JS rewriter
    + cross-chunk direct ESM import optimization + post-transform validator.
    Returns (async_count, async_sig_slots).
    """
    if suspending_imports is None:
        suspending_imports = SUSPENDING_IMPORTS

    sig_slot_to_fn = {}
    sig_slot_to_chunk_fn = {}
    overridden_fns = meta.get("overridden_fns", set())
    suspending_host_fns = set()
    suspending_keys = set()
    for sig, slot, hname in meta["host_assigns"]:
        sym = f"host.{hname}"
        sig_slot_to_fn[(sig, slot)] = sym
        if hname in suspending_imports:
            suspending_host_fns.add(sym)
            suspending_keys.add((sig, slot))
    for sig, slot, cname, fname in meta["chunk_assigns"]:
        sig_slot_to_fn[(sig, slot)] = fname
        if fname not in overridden_fns:
            sig_slot_to_chunk_fn[(sig, slot)] = (cname, fname)

    fn_def_re = re.compile(r"^(?:async )?function _M0FP\w+chunk__\d+\d+f__(\d+)\(")
    same_chunk_call_re = re.compile(r"_M0FP\w+chunk__\d+\d+f__(\d+)\(")
    tmp_sig_re = re.compile(r"^\s*const (_tmp(?:\$\d+)?)\s*=\s*rt\.(fn_sig_\d+);")
    func_slot_re = re.compile(r"^\s*const (_func(?:\$\d+)?)\s*=\s*(\d+) >>> 0 < (_tmp(?:\$\d+)?)\.length")
    func_ind_re = re.compile(r"^\s*const (_func(?:\$\d+)?)\s*=\s*")

    call_graph = meta.get("call_graph")
    address_taken_by_sig = meta.get("address_taken_by_sig")

    if call_graph is not None and address_taken_by_sig is not None:
        # Step 1: Exact Typed Call-Graph Least Fixed-Point from w2m_meta.json
        fn_to_taken_sigs = defaultdict(set)
        async_sigs = set()
        for sig, syms in address_taken_by_sig.items():
            for sym in syms:
                fn_to_taken_sigs[sym].add(sig)
                if sym in suspending_host_fns:
                    async_sigs.add(sig)

        async_fns = set()
        changed = True
        while changed:
            changed = False
            for fname, entry in call_graph.items():
                if fname in async_fns:
                    continue
                is_a = False
                for callee in entry.get("direct", ()):
                    if callee in suspending_host_fns or callee in async_fns:
                        is_a = True
                        break
                if not is_a:
                    for isig in entry.get("indirectSigs", ()):
                        if isig in async_sigs:
                            is_a = True
                            break
                if is_a:
                    async_fns.add(fname)
                    for sig in fn_to_taken_sigs.get(fname, ()):
                        async_sigs.add(sig)
                    changed = True

        # Also scan compiled JS in case moonc --release inlined a small async helper
        js_callers_of = defaultdict(set)
        for cname in built_chunks:
            p = os.path.join(split_dir, f"{cname}.mjs")
            with open(p, "r", encoding="utf-8") as f:
                cur_fn = None
                tmp_to_sig = {}
                for line in f:
                    m = fn_def_re.match(line)
                    if m:
                        cur_fn = f"f_{m.group(1)}"
                        tmp_to_sig.clear()
                        continue
                    if not cur_fn:
                        continue
                    ms = tmp_sig_re.match(line)
                    if ms:
                        tmp_to_sig[ms.group(1)] = ms.group(2)
                        continue
                    mf = func_slot_re.match(line)
                    if mf:
                        callee = sig_slot_to_fn.get((tmp_to_sig.get(mf.group(3)), int(mf.group(2))))
                        if callee:
                            js_callers_of[callee].add(cur_fn)
                        continue
                    for sc in same_chunk_call_re.finditer(line):
                        js_callers_of[f"f_{sc.group(1)}"].add(cur_fn)

        q = deque(list(async_fns) + list(suspending_host_fns))
        while q:
            node = q.popleft()
            for caller in js_callers_of.get(node, ()):
                if caller not in async_fns:
                    async_fns.add(caller)
                    q.append(caller)
    else:
        # Legacy fallback without w2m_meta.json
        callers_of = defaultdict(set)
        indirect_callers = set()
        for cname in built_chunks:
            p = os.path.join(split_dir, f"{cname}.mjs")
            with open(p, "r", encoding="utf-8") as f:
                cur_fn = None
                tmp_to_sig = {}
                for line in f:
                    m = fn_def_re.match(line)
                    if m:
                        cur_fn = f"f_{m.group(1)}"
                        tmp_to_sig.clear()
                        continue
                    if not cur_fn:
                        continue
                    ms = tmp_sig_re.match(line)
                    if ms:
                        tmp_to_sig[ms.group(1)] = ms.group(2)
                        continue
                    mf = func_slot_re.match(line)
                    if mf:
                        callee = sig_slot_to_fn.get((tmp_to_sig.get(mf.group(3)), int(mf.group(2))))
                        if callee:
                            callers_of[callee].add(cur_fn)
                        continue
                    if func_ind_re.match(line):
                        indirect_callers.add(cur_fn)
                        continue
                    for sc in same_chunk_call_re.finditer(line):
                        callers_of[f"f_{sc.group(1)}"].add(cur_fn)
        async_fns = set(indirect_callers)
        async_sigs = set(meta["sig_lens"].keys())
        q = deque(list(indirect_callers) + list(suspending_host_fns))
        while q:
            node = q.popleft()
            for caller in callers_of.get(node, ()):
                if caller not in async_fns:
                    async_fns.add(caller)
                    q.append(caller)

    async_sig_slots = set(suspending_keys)
    for sig, slot, _, fname in meta["chunk_assigns"]:
        if fname in async_fns:
            async_sig_slots.add((sig, slot))

    # Step 2: Transform chunk ESM files (async/await + direct cross-chunk ESM imports)
    stmt_call_re = re.compile(
        r"^(\s*)(?:((?:const |let )?[a-zA-Z0-9_$.]+)\s*=\s*|return\s+)?(_func(?:\$\d+)?)\((.*)\);$"
    )
    sc_stmt_re = re.compile(
        r"^(\s*)(?:((?:const |let )?[a-zA-Z0-9_$.]+)\s*=\s*|return\s+)?(_M0FP\w+chunk__\d+\d+f__(\d+))\((.*)\);$"
    )

    for cname in built_chunks:
        p = os.path.join(split_dir, f"{cname}.mjs")
        with open(p, "r", encoding="utf-8") as f:
            lines = f.readlines()
        out_lines = []
        in_async = False
        cur_fn = None
        tmp_to_sig = {}
        func_is_async = {}
        func_direct_alias = {}
        needed_imports = defaultdict(set)  # target_chunk -> set of fname

        for line in lines:
            m = fn_def_re.match(line)
            if m:
                cur_fn = f"f_{m.group(1)}"
                in_async = cur_fn in async_fns
                tmp_to_sig.clear()
                func_is_async.clear()
                func_direct_alias.clear()
                if in_async and not line.startswith("async "):
                    line = "async " + line
                out_lines.append(line)
                continue

            ms = tmp_sig_re.match(line)
            if ms:
                tmp_to_sig[ms.group(1)] = ms.group(2)
                out_lines.append(line)
                continue

            mf = func_slot_re.match(line)
            if mf:
                fvar, slot_i, tvar = mf.group(1), int(mf.group(2)), mf.group(3)
                sig_name = tmp_to_sig.get(tvar)
                func_is_async[fvar] = (sig_name, slot_i) in async_sig_slots
                target = sig_slot_to_chunk_fn.get((sig_name, slot_i))
                if target and target[0] != cname:
                    tchunk, tfname = target
                    needed_imports[tchunk].add(tfname)
                    func_direct_alias[fvar] = f"_xf_{tfname}"
                    continue  # elide rt.fn_sig_K[slot] bounds check & lookup!
                out_lines.append(line)
                continue

            mfi = func_ind_re.match(line)
            if mfi:
                # Indirect call: only async if its signature is in async_sigs!
                fvar = mfi.group(1)
                # Find which _tmp variable is referenced in this line
                is_ind_async = False
                for tvar, sig_name in tmp_to_sig.items():
                    if tvar in line and sig_name in async_sigs:
                        is_ind_async = True
                        break
                func_is_async[fvar] = is_ind_async
                out_lines.append(line)
                continue

            # Rewrite direct cross-chunk call aliases even in sync functions
            if func_direct_alias:
                for fvar, alias in func_direct_alias.items():
                    if fvar + "(" in line:
                        line = line.replace(fvar + "(", alias + "(")

            if in_async:
                mc = stmt_call_re.match(line)
                if mc:
                    indent, lhs, fvar, args = mc.groups()
                    if func_is_async.get(fvar, False):
                        if line.lstrip().startswith("return "):
                            out_lines.append(f"{indent}return await {fvar}({args});\n")
                        elif lhs:
                            if lhs.startswith("const ") or lhs.startswith("let "):
                                out_lines.append(f"{indent}{lhs} = await {fvar}({args});\n")
                            else:
                                out_lines.append(
                                    f"{indent}{{ const _r = {fvar}({args}); {lhs} = _r instanceof Promise ? await _r : _r; }}\n"
                                )
                        else:
                            out_lines.append(
                                f"{indent}{{ const _r = {fvar}({args}); if (_r instanceof Promise) await _r; }}\n"
                            )
                        continue
                # Also check direct alias calls that are async
                rewrote_alias = False
                for fvar, alias in func_direct_alias.items():
                    if func_is_async.get(fvar, False) and alias + "(" in line:
                        new_line, chg = _rewrite_call_in_expr(line, alias, "await")
                        if chg:
                            line = new_line
                            rewrote_alias = True
                if rewrote_alias:
                    out_lines.append(line)
                    continue

                msc = sc_stmt_re.match(line)
                if msc:
                    indent, lhs, fn_sym, fn_num, args = msc.groups()
                    if f"f_{fn_num}" in async_fns:
                        if line.lstrip().startswith("return "):
                            out_lines.append(f"{indent}return await {fn_sym}({args});\n")
                        elif lhs:
                            if lhs.startswith("const ") or lhs.startswith("let "):
                                out_lines.append(f"{indent}{lhs} = await {fn_sym}({args});\n")
                            else:
                                out_lines.append(
                                    f"{indent}{{ const _r = {fn_sym}({args}); {lhs} = _r instanceof Promise ? await _r : _r; }}\n"
                                )
                        else:
                            out_lines.append(
                                f"{indent}{{ const _r = {fn_sym}({args}); if (_r instanceof Promise) await _r; }}\n"
                            )
                        continue

                # Fallback subexpression rewriter for any nested async calls in --release output
                for fvar, is_a in func_is_async.items():
                    if is_a and fvar + "(" in line:
                        line, _ = _rewrite_call_in_expr(line, fvar, "await")
                for sc in list(same_chunk_call_re.finditer(line)):
                    if f"f_{sc.group(1)}" in async_fns:
                        sym = sc.group(0)[:-1]
                        line, _ = _rewrite_call_in_expr(line, sym, "await")

            out_lines.append(line)

        if needed_imports:
            imp_lines = []
            for tchunk in sorted(needed_imports.keys()):
                specs = ", ".join(f"{fn} as _xf_{fn}" for fn in sorted(needed_imports[tchunk]))
                imp_lines.append(f'import {{ {specs} }} from "./{tchunk}.mjs";\n')
            out_lines = imp_lines + out_lines

        with open(p, "w", encoding="utf-8") as f:
            f.writelines(out_lines)

    return len(async_fns), async_sig_slots


def extract_wasm_custom_sections(wasm_path, split_dir):
    with open(wasm_path, "rb") as f:
        b = f.read()

    def read_leb(data, p):
        v = 0
        s = 0
        while True:
            x = data[p]
            p += 1
            v |= (x & 0x7F) << s
            if not (x & 0x80):
                return v, p
            s += 7

    out_dir = os.path.join(split_dir, "custom")
    os.makedirs(out_dir, exist_ok=True)
    pos = 8
    manifest = {}
    while pos < len(b):
        sec_id = b[pos]
        pos += 1
        sec_len, pos = read_leb(b, pos)
        end = pos + sec_len
        if sec_id == 0:
            nlen, p2 = read_leb(b, pos)
            name = b[p2 : p2 + nlen].decode("utf-8", errors="replace")
            if name in KEEP_CUSTOM_SECTIONS:
                payload = b[p2 + nlen : end]
                fname = name.replace(".", "_") + ".bin"
                with open(os.path.join(out_dir, fname), "wb") as out:
                    out.write(payload)
                manifest[name] = fname
        pos = end

    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    return manifest


SHARED_ATOMICS_HELPER_JS = """
export function createSharedAtomics(memData) {
  const buf = memData.buffer;
  const off = memData.byteOffset;
  const len = memData.byteLength;
  const u8 = new Uint8Array(buf, off, len);
  const u16 = new Uint16Array(buf, off, len >>> 1);
  const i32 = new Int32Array(buf, off, len >>> 2);
  const i64 = new BigInt64Array(buf, off, len >>> 3);
  const mapWait = (res) => (res === "ok" ? 0 : res === "not-equal" ? 1 : 2);
  const toTimeoutMs = (ns) => (ns < 0n ? Infinity : Number(ns) / 1e6);
  return {
    fence: () => { Atomics.load(i32, 0); },
    notify: (addr, count) => Atomics.notify(i32, addr >>> 2, count >>> 0) | 0,
    wait32: (addr, expected, timeout) => {
      try {
        return mapWait(Atomics.wait(i32, addr >>> 2, expected | 0, toTimeoutMs(timeout)));
      } catch {
        return (Atomics.load(i32, addr >>> 2) | 0) !== (expected | 0) ? 1 : 2;
      }
    },
    wait64: (addr, expected, timeout) => {
      const exp = BigInt.asIntN(64, expected);
      try {
        return mapWait(Atomics.wait(i64, addr >>> 3, exp, toTimeoutMs(timeout)));
      } catch {
        return Atomics.load(i64, addr >>> 3) !== exp ? 1 : 2;
      }
    },
    load_i32: (addr) => Atomics.load(i32, addr >>> 2) | 0,
    load_i64: (addr) => Atomics.load(i64, addr >>> 3),
    load_i8_u: (addr) => Atomics.load(u8, addr >>> 0) & 0xff,
    load_i16_u: (addr) => Atomics.load(u16, addr >>> 1) & 0xffff,
    load_i64_8_u: (addr) => BigInt(Atomics.load(u8, addr >>> 0) & 0xff),
    load_i64_16_u: (addr) => BigInt(Atomics.load(u16, addr >>> 1) & 0xffff),
    load_i64_32_u: (addr) => BigInt(Atomics.load(i32, addr >>> 2) >>> 0),
    store_i32: (addr, v) => { Atomics.store(i32, addr >>> 2, v | 0); },
    store_i64: (addr, v) => { Atomics.store(i64, addr >>> 3, BigInt.asIntN(64, v)); },
    store_8: (addr, v) => { Atomics.store(u8, addr >>> 0, v & 0xff); },
    store_16: (addr, v) => { Atomics.store(u16, addr >>> 1, v & 0xffff); },
    rmw_add_i32: (addr, v) => Atomics.add(i32, addr >>> 2, v | 0) | 0,
    rmw_add_i64: (addr, v) => Atomics.add(i64, addr >>> 3, BigInt.asIntN(64, v)),
    rmw8_add_u: (addr, v) => Atomics.add(u8, addr >>> 0, v & 0xff) & 0xff,
    rmw16_add_u: (addr, v) => Atomics.add(u16, addr >>> 1, v & 0xffff) & 0xffff,
    rmw32_add_u: (addr, v) => BigInt(Atomics.add(i32, addr >>> 2, Number(BigInt.asUintN(32, v)) | 0) >>> 0),
    rmw_sub_i32: (addr, v) => Atomics.sub(i32, addr >>> 2, v | 0) | 0,
    rmw_sub_i64: (addr, v) => Atomics.sub(i64, addr >>> 3, BigInt.asIntN(64, v)),
    rmw8_sub_u: (addr, v) => Atomics.sub(u8, addr >>> 0, v & 0xff) & 0xff,
    rmw16_sub_u: (addr, v) => Atomics.sub(u16, addr >>> 1, v & 0xffff) & 0xffff,
    rmw32_sub_u: (addr, v) => BigInt(Atomics.sub(i32, addr >>> 2, Number(BigInt.asUintN(32, v)) | 0) >>> 0),
    rmw_and_i32: (addr, v) => Atomics.and(i32, addr >>> 2, v | 0) | 0,
    rmw_and_i64: (addr, v) => Atomics.and(i64, addr >>> 3, BigInt.asIntN(64, v)),
    rmw8_and_u: (addr, v) => Atomics.and(u8, addr >>> 0, v & 0xff) & 0xff,
    rmw16_and_u: (addr, v) => Atomics.and(u16, addr >>> 1, v & 0xffff) & 0xffff,
    rmw32_and_u: (addr, v) => BigInt(Atomics.and(i32, addr >>> 2, Number(BigInt.asUintN(32, v)) | 0) >>> 0),
    rmw_or_i32: (addr, v) => Atomics.or(i32, addr >>> 2, v | 0) | 0,
    rmw_or_i64: (addr, v) => Atomics.or(i64, addr >>> 3, BigInt.asIntN(64, v)),
    rmw8_or_u: (addr, v) => Atomics.or(u8, addr >>> 0, v & 0xff) & 0xff,
    rmw16_or_u: (addr, v) => Atomics.or(u16, addr >>> 1, v & 0xffff) & 0xffff,
    rmw32_or_u: (addr, v) => BigInt(Atomics.or(i32, addr >>> 2, Number(BigInt.asUintN(32, v)) | 0) >>> 0),
    rmw_xor_i32: (addr, v) => Atomics.xor(i32, addr >>> 2, v | 0) | 0,
    rmw_xor_i64: (addr, v) => Atomics.xor(i64, addr >>> 3, BigInt.asIntN(64, v)),
    rmw8_xor_u: (addr, v) => Atomics.xor(u8, addr >>> 0, v & 0xff) & 0xff,
    rmw16_xor_u: (addr, v) => Atomics.xor(u16, addr >>> 1, v & 0xffff) & 0xffff,
    rmw32_xor_u: (addr, v) => BigInt(Atomics.xor(i32, addr >>> 2, Number(BigInt.asUintN(32, v)) | 0) >>> 0),
    rmw_xchg_i32: (addr, v) => Atomics.exchange(i32, addr >>> 2, v | 0) | 0,
    rmw_xchg_i64: (addr, v) => Atomics.exchange(i64, addr >>> 3, BigInt.asIntN(64, v)),
    rmw8_xchg_u: (addr, v) => Atomics.exchange(u8, addr >>> 0, v & 0xff) & 0xff,
    rmw16_xchg_u: (addr, v) => Atomics.exchange(u16, addr >>> 1, v & 0xffff) & 0xffff,
    rmw32_xchg_u: (addr, v) => BigInt(Atomics.exchange(i32, addr >>> 2, Number(BigInt.asUintN(32, v)) | 0) >>> 0),
    rmw_cmpxchg_i32: (addr, exp, rep) => Atomics.compareExchange(i32, addr >>> 2, exp | 0, rep | 0) | 0,
    rmw_cmpxchg_i64: (addr, exp, rep) => Atomics.compareExchange(i64, addr >>> 3, BigInt.asIntN(64, exp), BigInt.asIntN(64, rep)),
    rmw8_cmpxchg_u: (addr, exp, rep) => Atomics.compareExchange(u8, addr >>> 0, exp & 0xff, rep & 0xff) & 0xff,
    rmw16_cmpxchg_u: (addr, exp, rep) => Atomics.compareExchange(u16, addr >>> 1, exp & 0xffff, rep & 0xffff) & 0xffff,
    rmw32_cmpxchg_u: (addr, exp, rep) => BigInt(Atomics.compareExchange(i32, addr >>> 2, Number(BigInt.asUintN(32, exp)) | 0, Number(BigInt.asUintN(32, rep)) | 0) >>> 0),
  };
}
""".strip()


def generate_index_js(chunks, meta, async_mode, runtime_mode=False, async_exports=None):
    if async_exports is None:
        async_exports = []
    lines = [
        "// Auto-generated by scripts/aot/build_split_js.py — wasm2moon Split-ESM runtime",
    ]
    for c in chunks:
        lines.append(f'import * as {c} from "./{c}.mjs";')
    lines.append("")
    lines.append("export const chunks = {")
    for c in chunks:
        lines.append(f"  {c},")
    lines.append("};")
    lines.append("")
    lines.append("export function registerAll(rt) {")
    for sig, slot, cname, fn in meta["chunk_assigns"]:
        lines.append(f"  rt.{sig}[{slot}] = {cname}.{fn};")
    lines.append("}")

    if async_mode or runtime_mode:
        lines.append("")
        lines.append(f"export const ASYNC_MODE = {'true' if async_mode else 'false'};")
        lines.append("export const ASYNC_EXPORTS = " + json.dumps(sorted(async_exports)) + ";")
        lines.append(f"export const MEM_INITIAL_PAGES = {meta['mem_initial']};")
        lines.append(f"export const MEM_MAX_PAGES = {meta['mem_max']};")
        lines.append(f"export const MEM_SHARED = {'true' if meta.get('mem_shared') else 'false'};")
        lines.append("export const IMPORTS = " + json.dumps(meta.get("imports", [])) + ";")
        lines.append("export const sigLengths = " + json.dumps(meta["sig_lens"]) + ";")
        lines.append("export const globalsInit = " + json.dumps(meta["globals_init"]) + ";")
        lines.append("export const globalsTypes = " + json.dumps(meta["globals_types"]) + ";")
        lines.append("export const dataWrites = " + json.dumps(meta["data_writes"]) + ";")
        lines.append("export const funcPacked = new Int32Array(" + json.dumps(meta.get("func_packed_arr", [])) + ");")
        lines.append("export const funcSig = new Int32Array(" + json.dumps(meta["func_sig_arr"]) + ");")
        lines.append("export const funcSlot = new Int32Array(" + json.dumps(meta["func_slot_arr"]) + ");")
        lines.append("export const table0 = new Int32Array(" + json.dumps(meta["table0"]) + ");")
        lines.append("export const EXPORTS = " + json.dumps(meta["exports_fn"]) + ";")
        lines.append("export const GLOBAL_EXPORTS = " + json.dumps(meta["exports_global"]) + ";")
        lines.append("")
        lines.append(SHARED_ATOMICS_HELPER_JS)
        lines.append("")
        lines.append("export function createRuntime({ memory, host, dataBin, initData = true }) {")
        lines.append("  const memData = memory")
        lines.append("    ? (memory instanceof Uint8Array ? memory : new Uint8Array(memory.buffer))")
        lines.append("    : new Uint8Array(MEM_INITIAL_PAGES * 65536);")
        lines.append('  const isShared = typeof SharedArrayBuffer !== "undefined" && memData.buffer instanceof SharedArrayBuffer;')
        lines.append("  const memObj = {")
        lines.append("    data: memData,")
        lines.append("    pages: Math.floor(memData.byteLength / 65536),")
        lines.append("    byte_len: memData.byteLength,")
        lines.append("    max_pages: Math.max(MEM_MAX_PAGES, Math.floor(memData.byteLength / 65536)),")
        lines.append("    dv: new DataView(memData.buffer, memData.byteOffset, memData.byteLength),")
        lines.append("  };")
        lines.append("  if (isShared) memObj.atomics = createSharedAtomics(memData);")
        lines.append("  const rt = {")
        lines.append("    mem: memObj,")
        lines.append("    host,")
        lines.append("    tables: [table0.slice()],")
        lines.append("    data_segs: [],")
        lines.append("    elem_segs: [[]],")
        lines.append("    func_packed: funcPacked,")
        lines.append("    func_sig: funcSig,")
        lines.append("    func_slot: funcSlot,")
        for g, v in sorted(meta["globals_init"].items()):
            gtype = meta["globals_types"].get(g, "Int64")
            lit = f"{v}n" if gtype == "Int64" else str(v)
            lines.append(f"    {g}: {lit},")
        lines.append("  };")
        lines.append("  for (const [k, len] of Object.entries(sigLengths)) rt[k] = new Array(len);")
        for sig, slot, hname in meta["host_assigns"]:
            lines.append(f"  rt.{sig}[{slot}] = host.{hname};")
        lines.append("  registerAll(rt);")
        lines.append("  if (initData && dataBin) {")
        lines.append("    for (const [dst, srcOff, len] of dataWrites) {")
        lines.append("      memData.set(dataBin.subarray(srcOff, srcOff + len), dst);")
        lines.append("    }")
        lines.append("  }")
        lines.append("  return rt;")
        lines.append("}")
        lines.append("")
        lines.append("export async function initRuntime(rt) {")
        if meta["start_call"]:
            sc_sig, sc_slot = meta["start_call"]
            lines.append(f"  const r = rt.{sc_sig}[{sc_slot}](rt);")
            lines.append("  if (r instanceof Promise) await r;")
        lines.append("}")

    lines.append("")
    return "\n".join(lines), len(meta["chunk_assigns"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("proj_dir", help="wasm2moon generated MoonBit project directory")
    ap.add_argument("out_dir", nargs="?", default=None, help="Output directory (default: <proj_dir>/_split_js)")
    ap.add_argument("--async", dest="async_mode", action="store_true", help="Enable selective async/await transformation")
    ap.add_argument(
        "--suspending-import",
        action="append",
        default=[],
        help="Additional host import field name to treat as suspending under --async (repeatable)",
    )
    ap.add_argument("--runtime", dest="runtime_mode", action="store_true", help="Emit full createRuntime/EXPORTS runtime and data.bin (sync or async)")
    ap.add_argument("--wasm-custom-sections", default=None, help="Source .wasm to extract custom sections from")
    args = ap.parse_args()

    proj_dir = os.path.abspath(args.proj_dir)
    split_dir = os.path.abspath(args.out_dir) if args.out_dir else os.path.join(proj_dir, "_split_js")
    os.makedirs(split_dir, exist_ok=True)

    with open(os.path.join(proj_dir, "moon.mod"), encoding="utf-8") as f:
        m = re.search(r'name\s*=\s*"([^"]+)"', f.read())
    mod_name = m.group(1)

    chunks = sorted(
        os.path.basename(p)
        for p in glob.glob(os.path.join(proj_dir, "chunk_*"))
        if os.path.isdir(p)
    )
    print(f"[split-js] Project: {mod_name} ({len(chunks)} chunks, async={args.async_mode}) -> {split_dir}")

    t0 = time.time()
    rt_core = os.path.join(proj_dir, "_build", "js", "release", "build", "rt", "rt.core")
    stale_pkgs = []
    if not os.path.exists(rt_core):
        stale_pkgs.append("rt")
    for c in chunks:
        c_core = os.path.join(proj_dir, "_build", "js", "release", "build", c, f"{c}.core")
        c_src = os.path.join(proj_dir, c, "funcs.mbt")
        if not os.path.exists(c_core) or os.path.getmtime(c_core) < os.path.getmtime(c_src):
            stale_pkgs.append(c)
    if stale_pkgs:
        print(f"[split-js] Building {len(stale_pkgs)} missing/stale JS --release .core files...")
        run(["moon", "build", "--target", "js", "--release", *stale_pkgs], cwd=proj_dir)

    core_deps = [
        os.path.join(JS_CORE_DIR, pkg, f"{pkg}.core")
        for pkg in ["builtin", "int", "int64", "uint", "uint64", "float", "double", "ref"]
        if os.path.exists(os.path.join(JS_CORE_DIR, pkg, f"{pkg}.core"))
    ]

    print(f"[split-js] Compiling {len(chunks)} chunks independently to ESM .mjs ...")
    workers = min(8, os.cpu_count() or 2)
    built_chunks = []
    total_funcs = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {
            ex.submit(compile_chunk_js, proj_dir, mod_name, c, rt_core, split_dir, core_deps): c
            for c in chunks
        }
        done = 0
        for fut in as_completed(futs):
            cname, mjs_path, funcs = fut.result()
            done += 1
            if mjs_path:
                built_chunks.append(cname)
                total_funcs += len(funcs)
            if done % 16 == 0 or done == len(chunks):
                print(f"  compiled {done}/{len(chunks)} chunks ({time.time() - t0:.1f}s)")

    built_chunks.sort()
    n_assigns = 0
    async_count = 0
    async_exports = []
    atomic_count = 0
    reg_mbt_path = os.path.join(proj_dir, "boot", "register.mbt")
    if os.path.exists(reg_mbt_path):
        meta = parse_register_and_runtime(proj_dir)
        emit_runtime = args.async_mode or args.runtime_mode
        suspending_imports = set(SUSPENDING_IMPORTS) | set(args.suspending_import)
        if emit_runtime:
            atomic_count = apply_shared_atomics(split_dir, built_chunks)
            if atomic_count:
                print(f"[split-js] Patched {atomic_count} Memory::atomic_* methods for SharedArrayBuffer Atomics")
            dv_count = apply_dataview_memory(split_dir, built_chunks)
            if dv_count:
                print(f"[split-js] Patched {dv_count} Memory::* methods for DataView direct access")
        if args.async_mode:
            print("[split-js] Applying typed least fixed-point async/await transformation...")
            async_count, async_sig_slots = apply_selective_async(
                split_dir, built_chunks, meta, suspending_imports=suspending_imports
            )
            for exp_name, (esig, eslot) in sorted(meta["exports_fn"].items()):
                if (esig, eslot) in async_sig_slots:
                    async_exports.append(exp_name)
            print(f"  colored {async_count}/{total_funcs} functions as async, {len(async_exports)}/{len(meta['exports_fn'])} exports async ({time.time() - t0:.1f}s)")
        if emit_runtime:
            data_bin = os.path.join(proj_dir, "data.bin")
            if os.path.exists(data_bin):
                shutil.copy2(data_bin, os.path.join(split_dir, "data.bin"))
        index_js, n_assigns = generate_index_js(
            built_chunks, meta, args.async_mode, args.runtime_mode, async_exports=async_exports
        )
        with open(os.path.join(split_dir, "index.mjs"), "w", encoding="utf-8") as f:
            f.write(index_js)

    custom_manifest = None
    if args.wasm_custom_sections:
        custom_manifest = extract_wasm_custom_sections(args.wasm_custom_sections, split_dir)
        print(f"[split-js] Extracted custom sections: {list(custom_manifest.keys())}")

    manifest = {
        "module": mod_name,
        "format": "wasm2moon-split-esm-async" if args.async_mode else "wasm2moon-split-esm",
        "async": args.async_mode,
        "asyncExports": async_exports,
        "asyncFuncs": async_count,
        "sharedMemory": bool(meta.get("mem_shared")) if os.path.exists(reg_mbt_path) else False,
        "atomicMethodsPatched": atomic_count,
        "chunks": built_chunks,
        "totalFuncs": total_funcs,
        "registrations": n_assigns,
        "entry": "./index.mjs",
        "dataBin": "./data.bin" if (args.async_mode or args.runtime_mode) else None,
        "customSections": "./custom/manifest.json" if custom_manifest else None,
    }
    with open(os.path.join(split_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")

    print(
        f"[split-js] SUCCESS! Generated {len(built_chunks)} ESM chunks "
        f"({total_funcs} funcs, {n_assigns} registrations, async={async_count}, atomics={atomic_count}) "
        f"in {time.time() - t0:.1f}s -> {split_dir}"
    )


if __name__ == "__main__":
    main()
