#!/usr/bin/env node
// setup/ico.mjs - packs PNG files into one Windows .ico (PNG-compressed entries, Windows Vista and later).
// Usage: node setup/ico.mjs <out.ico> <png>...   Used by setup/package.sh to give Kulis.exe and its installer an icon
// from the PNGs that native/KulisWindow.swift draws (--make-icon), so the repo ships no binary icon files.
import { readFileSync, writeFileSync } from 'node:fs';

const [out, ...pngs] = process.argv.slice(2);
if (!out || !pngs.length) { console.error('usage: node setup/ico.mjs <out.ico> <png>...'); process.exit(2); }
const imgs = pngs.map((f) => {
  const b = readFileSync(f);
  if (b.readUInt32BE(0) !== 0x89504e47) throw new Error(`${f} is not a PNG`);
  return { b, w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
});
const head = Buffer.alloc(6 + 16 * imgs.length);
head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(imgs.length, 4);
let off = head.length;
imgs.forEach((im, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(im.w >= 256 ? 0 : im.w, e); head.writeUInt8(im.h >= 256 ? 0 : im.h, e + 1); // 0 means 256
  head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(im.b.length, e + 8); head.writeUInt32LE(off, e + 12);
  off += im.b.length;
});
writeFileSync(out, Buffer.concat([head, ...imgs.map((im) => im.b)]));
