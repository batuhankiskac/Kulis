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
const MAX_BYTES = 32 * 1024 * 1024;

export const historyPath = (home) => path.join(kulisStateDir(home), FILE);

/**
 * @param {{home:string, now?:()=>number}} o
 * @returns {{load:()=>{stats:object|null, limits:object|null, savedAt:number|null}, save:(data:{stats:object, limits:object})=>boolean, status:()=>object, path:string}}
 */
export function createHistory({ home, now = Date.now }) {
  const file = historyPath(home);
  let lastWritten = null;
  /** @type {string|null} why the existing file could not be used (null: fine or absent) */
  let issue = null;
  let movedTo = null;
  let saveDisabled = false;

  function load() {
    const empty = { stats: null, limits: null, savedAt: null };
    issue = null;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return (issue = 'not a plain file'), empty;
      if (st.size > MAX_BYTES) return (issue = 'file too large'), empty;
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!j || typeof j !== 'object' || j.v !== 1) return (issue = 'unknown version'), empty;
      return {
        stats: j.stats && typeof j.stats === 'object' ? j.stats : null,
        limits: j.limits && typeof j.limits === 'object' ? j.limits : null,
        savedAt: Number.isFinite(j.savedAt) ? j.savedAt : null,
      };
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) issue = e instanceof SyntaxError ? 'parse error' : 'unreadable';
      return empty;
    }
  }

  function save(data) {
    if (saveDisabled) return false;
    try {
      const body = JSON.stringify({ stats: data?.stats ?? null, limits: data?.limits ?? null });
      if (body === lastWritten) return false;
      const dir = kulisStateDir(home);
      assertKulisWritable(file, home);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      assertKulisWritable(file, home); // re-check now that the directory exists (symlink / realpath checks)
      const tmp = path.join(dir, `.${FILE}.${process.pid}.tmp`);
      assertKulisWritable(tmp, home);
      if (issue && !movedTo) {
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
      const out = JSON.stringify({ v: 1, savedAt: now(), stats: data?.stats ?? null, limits: data?.limits ?? null });
      fs.writeFileSync(tmp, out, { mode: 0o600, flag: 'w' });
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
      lastWritten = body;
      return true;
    } catch {
      return false;
    }
  }

  /** Health view of the file: {state:'ok'|'unusable', reason?, movedTo?}. No paths, only a file name. */
  function status() {
    if (!issue) return { state: 'ok' };
    return { state: 'unusable', reason: issue, ...(movedTo ? { movedTo } : {}), ...(saveDisabled ? { savingDisabled: true } : {}) };
  }

  return { load, save, status, path: file };
}
