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
 * - Truncation (size < offset) or inode change => offset 0, carry dropped, result.reset=true. A file rewritten in
 *   place (same inode) that regrew past the old offset is caught by `tail`: the last bytes consumed are compared
 *   with what the file now holds at that position, and a mismatch is a reset too.
 *   Replayed records are harmless because event keys are deterministic (store replaces by key).
 * - Lines longer than `maxLine` are skipped (never buffered beyond maxLine) and counted in badLines.
 * - record.offset = byte offset of the START of the line (useful for deterministic keys).
 * - result.badLines is per call; state(path).badLines is cumulative.
 * - A missing file resolves to an empty result (and drops its state).
 */
import { open } from 'node:fs/promises';
import { constants as fsc } from 'node:fs';

// O_NONBLOCK: a transcript swapped for a FIFO must not block open() (and with it every later scan) before the
// isFile() check can refuse it. No effect on regular files.
const OPEN_FLAGS = fsc.O_RDONLY | (fsc.O_NONBLOCK ?? 0);

const EMPTY = Buffer.alloc(0);
const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);
const TAIL = 32;

/** True when the file still holds, just before s.offset, the bytes we consumed there last time. */
async function sameTail(fh, s) {
  const n = s.tail.length;
  if (!n || s.offset < n) return true;
  const b = Buffer.alloc(n);
  const { bytesRead } = await fh.read(b, 0, n, s.offset - n);
  return bytesRead === n && b.equals(s.tail);
}

export function createTailer({ maxChunk = 1 << 20, maxLine = 8 << 20, maxBytes = 32 << 20, guard } = {}) {
  /** @type {Map<string, {ino:number,size:number,offset:number,carry:Buffer,badLines:number,skipping:boolean}>} */
  const states = new Map();

  async function read(path, again = false) {
    if (guard) guard(path);
    let fh;
    try {
      fh = await open(path, OPEN_FLAGS);
    } catch (e) {
      if (e && MISSING_CODES.has(e.code)) {
        // A file we were reading is gone: report it as a reset, so a recreated file (unlink + create) read from 0
        // later does not continue the adapter's old running state.
        const had = states.delete(path);
        return { records: [], badLines: 0, reset: had };
      }
      throw e;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) return { records: [], badLines: 0, reset: false };
      let s = states.get(path);
      let reset = false;
      if (!s) {
        s = { ino: st.ino, size: 0, offset: 0, carry: EMPTY, badLines: 0, skipping: false, tail: EMPTY };
        states.set(path, s);
      } else if (st.ino !== s.ino || st.size < s.offset || !(await sameTail(fh, s))) {
        s.ino = st.ino;
        s.offset = 0;
        s.carry = EMPTY;
        s.skipping = false;
        s.tail = EMPTY;
        reset = true;
      }
      s.size = st.size;

      const records = [];
      let bad = 0;
      const end = st.size;
      let pos = s.offset;
      let pending = s.carry;
      let tail = s.tail;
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
          if (!txt.trim()) return; // a blank or whitespace-only line is not a bad record (R46-02)
          records.push({ obj: JSON.parse(txt), offset: off });
        } catch {
          bad++;
        }
      };

      // At most ~maxBytes per call: a first read of a GB transcript would otherwise hold every parsed record at once.
      // The rest is reported as `more`; offset and carry are committed as usual, so the next call resumes exactly.
      const stop = pos + Math.max(maxBytes, maxLine + 1);
      let capped = false; // more is reported only for a stop at the cap: a short read must not look like progress
      while (pos < end) {
        if (pos >= stop) { capped = true; break; }
        const want = Math.min(buf.length, end - pos);
        const { bytesRead } = await fh.read(buf, 0, want, pos);
        if (bytesRead === 0) break; // file shrank under us; next read detects truncation
        pos += bytesRead;
        const chunk = buf.subarray(0, bytesRead);
        const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        tail = Buffer.concat([tail, chunk]).subarray(-TAIL); // the last bytes of the file read so far (copied)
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
      // The tail check ran before the reads: a same-inode rewrite landing during them would be read as the old file's
      // continuation (and its fingerprint then accepted forever). Appends leave both fingerprints intact.
      if (pos > s.offset) {
        const n = tail.length;
        const b = Buffer.alloc(n);
        const { bytesRead } = n ? await fh.read(b, 0, n, pos - n) : { bytesRead: 0 };
        if (bytesRead !== n || !b.equals(tail) || !(await sameTail(fh, s))) {
          states.delete(path);
          if (again) return { records: [], badLines: 0, reset: true }; // still churning: the next read starts over
          const r = await read(path, true);
          return { ...r, reset: true };
        }
      }
      s.offset = pos;
      s.carry = pending;
      s.tail = Buffer.from(tail);
      s.badLines += bad;
      return { records, badLines: bad, reset, more: capped };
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
