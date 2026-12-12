#!/usr/bin/env node
// Zero-dependency ELF64 LE stripper for Linux executables (e.g. aarch64 Node.js).
// Truncates non-loaded trailing sections (.debug_*, .symtab, .strtab, .shstrtab)
// beyond the highest PT_LOAD segment and clears the section header table fields.
// Linux kernel execve() and ld-musl rely exclusively on program headers (PT_LOAD/PT_DYNAMIC).
import { chmod, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const PT_LOAD = 1;

export function stripElf64Le(inputBytes) {
  const bytes =
    inputBytes instanceof Uint8Array
      ? inputBytes
      : new Uint8Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  if (
    bytes.byteLength < 64 ||
    bytes[0] !== 0x7f ||
    bytes[1] !== 0x45 ||
    bytes[2] !== 0x4c ||
    bytes[3] !== 0x46
  ) {
    throw new Error("Input is not a valid ELF binary");
  }
  if (bytes[4] !== 2 || bytes[5] !== 1) {
    throw new Error("Only 64-bit little-endian ELF binaries are supported");
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ePhoff = Number(dv.getBigUint64(32, true));
  const ePhentsize = dv.getUint16(54, true);
  const ePhnum = dv.getUint16(56, true);
  if (ePhoff === 0 || ePhnum === 0 || ePhoff + ePhentsize * ePhnum > bytes.byteLength) {
    throw new Error("Invalid ELF program header table");
  }

  let maxLoadEnd = ePhoff + ePhentsize * ePhnum;
  for (let i = 0; i < ePhnum; i++) {
    const off = ePhoff + i * ePhentsize;
    const pType = dv.getUint32(off, true);
    if (pType === PT_LOAD) {
      const pOffset = Number(dv.getBigUint64(off + 8, true));
      const pFilesz = Number(dv.getBigUint64(off + 32, true));
      if (pOffset + pFilesz > maxLoadEnd) {
        maxLoadEnd = pOffset + pFilesz;
      }
    }
  }

  const out = new Uint8Array(bytes.subarray(0, Math.min(maxLoadEnd, bytes.byteLength)));
  const outDv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  outDv.setBigUint64(40, 0n, true); // e_shoff = 0
  outDv.setUint16(58, 0, true);     // e_shentsize = 0
  outDv.setUint16(60, 0, true);     // e_shnum = 0
  outDv.setUint16(62, 0, true);     // e_shstrndx = 0

  return {
    bytes: out,
    originalSize: bytes.byteLength,
    strippedSize: out.byteLength,
    savedBytes: bytes.byteLength - out.byteLength,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [src, dst] = process.argv.slice(2);
  if (!src || !dst) {
    console.error("Usage: node scripts/strip-elf.mjs <input-elf> <output-elf>");
    process.exit(1);
  }
  const raw = await readFile(src);
  const res = stripElf64Le(raw);
  await writeFile(dst, res.bytes);
  await chmod(dst, 0o755);
  const pct = ((res.savedBytes / res.originalSize) * 100).toFixed(1);
  console.log(
    `Stripped ${src} -> ${dst}: ${(res.originalSize / 1048576).toFixed(2)} MiB -> ${(res.strippedSize / 1048576).toFixed(2)} MiB (-${pct}%)`,
  );
}
