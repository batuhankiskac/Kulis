/**
 * history.js - Kulis' own persistent state: ~/.config/kulis/history.json. THE ONLY FILE KULIS WRITES.
 *
 * Why: harnesses delete old transcripts (Claude Code prunes after ~30 days) and every start re-scans only the
 * last 30 days, so without this file stats would forget everything older. It also keeps the limits
 * calibration and the last official plan-usage readings (core/limits.js), which would otherwise be lost
 * when ~/.claude.json drops its cached reading or a Codex rollout ages out of the scan window.
 *
 * Maintainer notes (invariants):
 *  - Content: {v:1, savedAt, stats:{days, records}, limits:{...}}. stats is stats.exportArchive() (aggregated
 *    hour buckets per local day and harness, model names, project folder names, record summaries); limits is
 *    limits.exportState() (numbers, plan ids and timestamps only). Never transcripts, prompts, paths,
 *    credentials or account data: nothing that is not already shown on the dashboard. stats.models (optional,
 *    absent in older v:1 files, which load unchanged) holds per-day model cells: provider/model names, counters,
 *    sparse log-bucket histograms and a redacted error snippet of at most 120 chars (never raw bodies). Numbers
 *    and names only; at most 64 cells per day keeps even 400 days far below the size cap.
 *  - Optional top-level keys (absent in older v:1 files, which load unchanged with null): `net` (the OpenRouter
 *    price cache: {openrouter:{fetchedAt, prices}} limited to models seen locally as unpriced, at most 200;
 *    prices and timestamps only) and `alerts` (limit alert tracker state, planning.js: ids, levels, timestamps).
 *    `budget` (budget tracker state, numbers/timestamps only), `prices` (price watch snapshots and change log,
 *    model names and numbers only), `limitSamples` (limit history samples: provider/window ids, reset times
 *    and [timestamp, percent] pairs) and `sessions` (compact session archive: sha1-prefix hashes, timestamps,
 *    harness/model/project names clipped, token counts and USD numbers). None of these hold raw session ids,
 *    transcripts, prompts, paths or tokens: only what the dashboard shows. They are written only when non-null,
 *    so a run without these sections produces the same file as before (same pattern as net/alerts).
 *    stats.projects (per-day project/branch cells) lives inside `stats`. Replay and search are never persisted.
 *  - Double counting is impossible by construction: stats.loadArchive() uses an archive cell only INSTEAD of
 *    the live cell (per local day and harness, richer source wins), never in addition to it.
 *  - Writes: assertKulisWritable() first, directory 0700, file written to a temp name in the same directory
 *    with mode 0600 then renamed over the target (atomic on POSIX), then chmod 0600 (an older file with a
 *    looser mode is tightened). A write that would not change the content is skipped.
 *  - Never used in demo mode (app.js does not create a history in demo), never throws to callers: load
 *    returns an empty state on any problem, save returns false.
 *  - An EXISTING file that cannot be used (parse error, unknown version, too large, not a plain file) is never
 *    overwritten blindly: the first save moves it aside to history.json.bad-<timestamp> (kept for the owner)
 *    and only then writes a fresh file. If the move fails, saving is disabled for this run. status() reports
 *    this ({state:'unusable', reason, movedTo}) and app.js surfaces it in the health payload.
 *  - Reads are size capped (32 MiB) and the parsed value is validated by the consumers (stats/limits).
 * Side effects: mkdir/write/rename/chmod inside ~/.config/kulis only; reads of that one file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertKulisWritable, kulisStateDir } from '../adapters/safe.js';

const FILE = 'history.json';
const MAX_BYTES = 32 * 1024 * 1024; // write cap: save() never writes more
/**
 * Read cap: a file between MAX_BYTES and this (written before the write cap existed, R84-01) is still loaded and
 * trimmed AT LOAD, so only what fits ever reaches the in-memory archive. Parsing costs several times the file size in
 * heap: 3x the write cap keeps that well inside a small machine (a 220 MiB file crash-looped a 1.5 GB heap, R86-02).
 */
const READ_MAX_BYTES = 96 * 1024 * 1024;

const plainObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

export const historyPath = (home) => path.join(kulisStateDir(home), FILE);

/**
 * @param {{home:string, now?:()=>number}} o
 * @returns {{load:()=>{stats:object|null, limits:object|null, net:object|null, alerts:object|null, budget:object|null, prices:object|null, limitSamples:object|null, sessions:Array|null, savedAt:number|null}, save:(data:{stats:object, limits:object, net?:object|null, alerts?:object|null, budget?:object|null, prices?:object|null, limitSamples?:object|null, sessions?:Array|null})=>boolean, status:()=>object, path:string}}
 */
const DAY_LABEL = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MAPS = ['days', 'models', 'projects'];

/** Copy of an archive without the day labels (days/models/projects keyed YYYY-MM-DD) before `cutoff`. */
function dropBefore(stats, cutoff) {
  if (!cutoff || !stats || typeof stats !== 'object') return stats;
  const next = { ...stats };
  for (const k of DAY_MAPS) if (plainObj(stats[k])) next[k] = Object.fromEntries(Object.entries(stats[k]).filter(([l]) => !(DAY_LABEL.test(l) && l < cutoff)));
  return next;
}

/**
 * The oldest day label to keep so the archive drops about `excess` bytes, measured per label in one pass (the
 * newest days are the heaviest, so cutting a tenth of the labels at a time cost many full re-serialisations).
 * null when no label can go (fewer than 2 labels).
 */
function trimCutoff(stats, excess) {
  if (!stats || typeof stats !== 'object') return null;
  const size = new Map();
  for (const k of DAY_MAPS) {
    if (!plainObj(stats[k])) continue;
    for (const [l, v] of Object.entries(stats[k])) if (DAY_LABEL.test(l)) size.set(l, (size.get(l) ?? 0) + Buffer.byteLength(JSON.stringify(v) ?? '') + l.length + 4);
  }
  const labels = [...size.keys()].sort();
  if (labels.length < 2) return null;
  let freed = 0, i = 0;
  while (i < labels.length - 1 && freed < excess) freed += size.get(labels[i++]);
  return labels[i];
}

export function createHistory({ home, now = Date.now }) {
  const file = historyPath(home);
  let lastWritten = null;
  /** @type {string|null} why the existing file could not be used (null: fine or absent) */
  let issue = null;
  let movedTo = null;
  let saveDisabled = false;
  let trimFrom = null; // oldest day label still saved once the archive outgrew MAX_BYTES (memory only)
  let saveFailed = false; // the last save attempt threw (read-only or full state dir): surfaced in status()

  function load() {
    const empty = { stats: null, limits: null, net: null, alerts: null, budget: null, prices: null, limitSamples: null, sessions: null, savedAt: null };
    issue = null;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return (issue = 'not a plain file'), empty;
      if (st.size > READ_MAX_BYTES) return (issue = 'file too large'), empty;
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!j || typeof j !== 'object' || j.v !== 1) return (issue = 'unknown version'), empty;
      if (st.size > MAX_BYTES && j.stats && typeof j.stats === 'object') {
        // Trim here, not at the first save: the dropped days must never reach the in-memory archive (every stats
        // compute and every save would walk them all session long, R86-03).
        const cut = trimCutoff(j.stats, st.size - MAX_BYTES * 0.9);
        // trimFrom is NOT set here: the label is in the file's UTC offset, and after stats.js shifts the archive to this
        // process' offset the cut day's early hours sit under the previous label; re-applying it at save would delete
        // them though the archive already fits (R87-04). save() trims again only if it is still over the cap.
        if (cut) j.stats = dropBefore(j.stats, cut);
      }
      return {
        stats: j.stats && typeof j.stats === 'object' ? j.stats : null,
        limits: j.limits && typeof j.limits === 'object' ? j.limits : null,
        net: plainObj(j.net),
        alerts: plainObj(j.alerts),
        budget: plainObj(j.budget),
        prices: plainObj(j.prices),
        limitSamples: plainObj(j.limitSamples),
        sessions: Array.isArray(j.sessions) ? j.sessions : null,
        savedAt: Number.isFinite(j.savedAt) ? j.savedAt : null,
      };
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) issue = e instanceof SyntaxError ? 'parse error' : 'unreadable';
      return empty;
    }
  }

  /** Re-check at save time: the file judged unusable at load may since have been replaced or removed. */
  function stillUnusable() {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.size > READ_MAX_BYTES) return true;
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return !j || typeof j !== 'object' || j.v !== 1;
    } catch (e) {
      return !(e && e.code === 'ENOENT');
    }
  }

  function save(data) {
    if (saveDisabled) return false;
    let tmpPath = null;
    try {
      const extra = {};
      if (plainObj(data?.net)) extra.net = data.net;
      if (plainObj(data?.alerts)) extra.alerts = data.alerts;
      if (plainObj(data?.budget)) extra.budget = data.budget;
      if (plainObj(data?.prices)) extra.prices = data.prices;
      if (plainObj(data?.limitSamples)) extra.limitSamples = data.limitSamples;
      if (Array.isArray(data?.sessions)) extra.sessions = data.sessions;
      const body = JSON.stringify({ stats: data?.stats ?? null, limits: data?.limits ?? null, ...extra });
      if (body === lastWritten) return false;
      const dir = kulisStateDir(home);
      assertKulisWritable(file, home);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      assertKulisWritable(file, home); // re-check now that the directory exists (symlink / realpath checks)
      const tmp = (tmpPath = path.join(dir, `.${FILE}.${process.pid}.tmp`));
      assertKulisWritable(tmp, home);
      const pack = (stats) => JSON.stringify({ v: 1, savedAt: now(), stats, limits: data?.limits ?? null, ...extra });
      // load() refuses a file over READ_MAX_BYTES and anything over MAX_BYTES must never be written: drop the oldest
      // days (cutoff remembered, so later saves skip the measuring), and keep the last file if even that cannot fit.
      // Sized BEFORE any move-aside below, so a 'too large' outcome never leaves the directory without a history file.
      let from = trimFrom; // committed only once a trimmed archive fits (a failed attempt must not advance it)
      let stats = dropBefore(data?.stats ?? null, from);
      let out = pack(stats);
      for (let tries = 0; Buffer.byteLength(out) > MAX_BYTES; tries++) {
        const cut = tries < 4 ? trimCutoff(stats, Buffer.byteLength(out) - MAX_BYTES * 0.9) : null;
        if (!cut) { saveFailed = 'too large'; return false; }
        from = from && from > cut ? from : cut;
        stats = dropBefore(stats, from);
        out = pack(stats);
      }
      if (issue && movedTo === null && !stillUnusable()) movedTo = ''; // replaced meanwhile (another instance): nothing to keep
      if (issue && movedTo === null) {
        // Never overwrite a file we could not read: keep it next to the new one.
        const bad = path.join(dir, `${FILE}.bad-${now()}`);
        assertKulisWritable(bad, home);
        try {
          fs.renameSync(file, bad);
          movedTo = path.basename(bad);
        } catch (e) {
          if (e && e.code === 'ENOENT') movedTo = ''; // vanished meanwhile: nothing to keep
          else {
            saveDisabled = true;
            return false;
          }
        }
      }
      fs.writeFileSync(tmp, out, { mode: 0o600, flag: 'w' });
      // The data must be on disk before the rename publishes it: after a power loss a renamed-but-empty file would
      // be moved aside as unreadable and every day older than the rescan window lost.
      const fd = fs.openSync(tmp, 'r+'); // Windows' FlushFileBuffers needs a writable handle
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
      lastWritten = body;
      trimFrom = from;
      saveFailed = false;
      return true;
    } catch {
      if (tmpPath) try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
      saveFailed = true;
      return false;
    }
  }

  /** Health view of the file: {state:'ok'|'unusable', reason?, movedTo?}. No paths, only a file name. */
  function status() {
    if (saveFailed === 'too large') return { state: 'unusable', reason: 'history too large to save (last saved file kept)', savingFailed: true };
    if (!issue) return saveFailed ? { state: 'unusable', reason: 'save failed (read-only or full)', savingFailed: true } : { state: 'ok' };
    return { state: 'unusable', reason: issue, ...(movedTo ? { movedTo } : {}), ...(saveDisabled ? { savingDisabled: true } : {}) };
  }

  return { load, save, status, path: file };
}
