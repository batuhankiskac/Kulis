/**
 * adapters/kilo.js - Kilo Code. Two generations, one adapter id:
 *  - v7+ (OpenCode fork): <XDG_DATA_HOME | ~/.local/share>/kilo/kilo.db, same schema as OpenCode (see opencode.js).
 *  - legacy (<7, Cline/Roo fork): VS Code globalStorage kilocode.kilo-code/tasks/<id>/{ui_messages,history_item}.json
 *    parsed with the shared Cline task parser (see cline.js).
 * Confidence: FROM DOCS (kilocode sources on GitHub; not run against real Kilo data).
 * Never read: <data>/auth.json, kilo.db tables account/credential (not in the table allowlist).
 */
import { createOpenCodeAdapter } from './opencode.js';
import { parseTask, discoverTasks } from './cline.js';
import { detectRoots } from './kit.js';

const ID = 'kilo';
const sqliteAdapter = createOpenCodeAdapter({
  id: ID,
  label: 'Kilo Code',
  color: '#facc15',
  dbStem: 'kilo',
  extraDetect: (env) => detectRoots(ID, env, { present: 'Kilo legacy task storage present (Cline-style files, parser written from source)', absent: 'no Kilo storage', confidence: 'from docs' }),
  extraDiscover: (env, opts) => discoverTasks(ID, env, opts).filter((r) => /\.json$/.test(r.path)),
});

export default {
  ...sqliteAdapter,
  parse: (ref, records, ctx) => parseTask(ID, ref, records, ctx),
};
