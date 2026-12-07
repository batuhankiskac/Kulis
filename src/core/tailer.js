/**
 * tailer.js - the SOLE reader of transcript (jsonl) content in kulis.
 *
 * MAINTAINER NOTES
 * - Read-only: opens files with flag 'r'. Never writes, locks or touches agent dirs.
 * - Every read first calls the injected `guard(path)` (safe.assertReadable in the app).
 *   Guard errors propagate as promise rejections; they are never swallowed here.
 * - Incremental: per file we remember {ino, size, offset, carry, badLines}. A read only
 *   fetches bytes [offset, EOF), in chunks of `maxChunk`.
 * - `offset` = number of bytes consumed from the file INCLUDING the bytes held in `carry`
 *   (the trailing partial line). `carry` is kept as bytes internally so a multibyte
 *   character split across reads is never corrupted; state().carry exposes it as a string.
 * - A partial last line is emitted only after its newline arrives (exactly once).
 * - Truncation (size < offset) or inode change => offset 0, carry dropped, result.reset=true.
 *   Replayed records are harmless because event keys are deterministic (store replaces by key).
 * - Lines longer than `maxLine` are skipped (never buffered beyond maxLine) and counted in badLines.
 * - record.offset = byte offset of the START of the line (useful for deterministic keys).
 * - result.badLines is per call; state(path).badLines is cumulative.
 * - A missing file resolves to an empty result (and drops its state).
 */
import { open } from 'node:fs/promises';

const EMPTY = Buffer.alloc(0);
const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

export function createTailer({ maxChunk = 1 << 20, maxLine = 8 << 20, guard } = {}) {
  /** @type {Map<string, {ino:number,size:number,offset:number,carry:Buffer,badLines:number,skipping:boolean}>} */
  const states = new Map();

  async function read(path) {
    if (guard) guard(path);
    let fh;
    try {
      fh = await open(path, 'r');
    } catch (e) {
      if (e && MISSING_CODES.has(e.code)) {
        states.delete(path);
        return { records: [], badLines: 0, reset: false };
      }
      throw e;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) return { records: [], badLines: 0, reset: false };
      let s = states.get(path);
      let reset = false;
      if (!s) {
        s = { ino: st.ino, size: 0, offset: 0, carry: EMPTY, badLines: 0, skipping: false };
        states.set(path, s);
      } else if (st.ino !== s.ino || st.size < s.offset) {
        s.ino = st.ino;
        s.offset = 0;
        s.carry = EMPTY;
        s.skipping = false;
        reset = true;
      }
      s.size = st.size;

      const records = [];
      let bad = 0;
      const end = st.size;
      let pos = s.offset;
      let pending = s.carry;
      const buf = Buffer.allocUnsafe(Math.max(1, Math.min(maxChunk, Math.max(1, end - pos))));

      const handleLine = (data, a, b, off) => {
        let e = b;
        if (e > a && data[e - 1] === 13) e--; // CRLF
        const len = e - a;
        if (len === 0) return;
        if (len > maxLine) {
          bad++;
          return;
        }
        try {
          let txt = data.toString('utf8', a, e);
          if (off === 0 && txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1); // UTF-8 BOM at file start
          records.push({ obj: JSON.parse(txt), offset: off });
        } catch {
          bad++;
        }
      };

      while (pos < end) {
        const want = Math.min(buf.length, end - pos);
        const { bytesRead } = await fh.read(buf, 0, want, pos);
        if (bytesRead === 0) break; // file shrank under us; next read detects truncation
        pos += bytesRead;
        const chunk = buf.subarray(0, bytesRead);
        const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        const base = pos - data.length; // file offset of data[0]
        let start = 0;
        if (s.skipping) {
          const nl = data.indexOf(10);
          if (nl === -1) {
            pending = EMPTY;
            continue;
          }
          start = nl + 1;
          s.skipping = false;
        }
        for (;;) {
          const nl = data.indexOf(10, start);
          if (nl === -1) break;
          handleLine(data, start, nl, base + start);
          start = nl + 1;
        }
        const rest = data.length - start;
        if (rest > maxLine) {
          // Oversized line still without newline: drop it and skip to the next newline.
          s.skipping = true;
          bad++;
          pending = EMPTY;
        } else {
          // Copy: `buf` is reused on the next iteration.
          pending = rest > 0 ? Buffer.from(data.subarray(start)) : EMPTY;
        }
      }
      s.offset = pos;
      s.carry = pending;
      s.badLines += bad;
      return { records, badLines: bad, reset };
    } finally {
      await fh.close().catch(() => {});
    }
  }

  return {
    read,
    forget(path) {
      states.delete(path);
    },
    state(path) {
      const s = states.get(path);
      if (!s) return undefined;
      return { ino: s.ino, size: s.size, offset: s.offset, carry: s.carry.toString('utf8'), badLines: s.badLines };
    },
  };
}
