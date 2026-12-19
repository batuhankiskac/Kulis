// curtain.js - pure masking layer for the live Curtain privacy mode (no DOM, tested from Node).
// Aliases live in memory per instance, so the same original keeps one label across calls and views,
// while original names never appear in masked output. Inputs are never mutated; missing or malformed
// fields are tolerated and fail closed.

const KEY = 'kulis.curtain';

const isObj = (v) => v !== null && typeof v === 'object';
const isPlainObj = (v) => isObj(v) && !Array.isArray(v);

function cloneDeep(v, seen = new WeakMap()) {
  if (!isObj(v)) return v;
  if (seen.has(v)) return seen.get(v);
  if (Array.isArray(v)) {
    const a = [];
    seen.set(v, a);
    for (let i = 0; i < v.length; i++) a[i] = cloneDeep(v[i], seen);
    return a;
  }
  const o = {};
  seen.set(v, o);
  for (const k of Object.keys(v)) o[k] = cloneDeep(v[k], seen);
  return o;
}

function aliasMap(prefix) {
  const map = new Map();
  let next = 1;
  return (v) => {
    if (typeof v !== 'string' || v === '') return v;
    let alias = map.get(v);
    if (!alias) {
      alias = `${prefix} ${next++}`;
      map.set(v, alias);
    }
    return alias;
  };
}

const maskErrors = (errors) => {
  const hide = (e) => (isObj(e) ? { ...e, text: '[hidden]' } : e == null ? e : { text: '[hidden]' });
  if (Array.isArray(errors)) return errors.map(hide);
  if (!isObj(errors)) return errors == null ? errors : null;
  if (Array.isArray(errors.recent)) errors.recent = errors.recent.map(hide);
  return errors;
};

function toastBody(kind) {
  switch (kind) {
    case 'finished':
    case 'batch':
      return 'An agent finished.';
    case 'stalled':
      return 'An agent went quiet.';
    case 'permission':
      return 'An agent is waiting for approval.';
    case 'input':
      return 'An agent is waiting for you.';
    default:
      return 'Agent update.';
  }
}

/**
 * @param {{storage?: {getItem?: Function, setItem?: Function} | null}} [opts]
 */
export function createCurtain({ storage = null } = {}) {
  let active = false;
  try {
    if (storage && typeof storage.getItem === 'function') active = storage.getItem(KEY) === '1';
  } catch { active = false; }

  const persist = () => {
    try {
      if (storage && typeof storage.setItem === 'function') storage.setItem(KEY, active ? '1' : '0');
    } catch { /* storage blocked */ }
  };

  const projectAlias = aliasMap('Project');
  const agentAlias = aliasMap('Agent');
  const fileAlias = aliasMap('File');
  const branchAlias = aliasMap('Branch');
  const toolAlias = aliasMap('Tool');
  const mcpAlias = aliasMap('MCP');

  function maskSession(s) {
    if (!isObj(s)) return s;
    const out = cloneDeep(s);
    if (Object.hasOwn(out, 'title') && typeof out.title === 'string' && out.title !== '') {
      const key = typeof s.id === 'string' && s.id !== '' ? s.id : out.title;
      out.title = agentAlias(key);
    }
    if (Object.hasOwn(out, 'project')) out.project = projectAlias(out.project);
    if (Object.hasOwn(out, 'cwd') && out.cwd != null && out.cwd !== '') out.cwd = null;
    if (Object.hasOwn(out, 'activity')) {
      out.activity = Array.isArray(out.activity)
        ? out.activity.map((a) => (isObj(a) ? { ...a, text: '[hidden]' } : a == null ? a : { text: '[hidden]' }))
        : (out.activity == null ? out.activity : []);
    }
    if (Object.hasOwn(out, 'attention')) {
      const a = out.attention;
      if (isPlainObj(a)) {
        if (Object.hasOwn(a, 'tool') && a.tool != null && a.tool !== '') a.tool = 'tool';
      } else if (a != null) out.attention = null;
    }
    if (Object.hasOwn(out, 'stuck')) {
      const st = out.stuck;
      if (isPlainObj(st)) {
        if (Object.hasOwn(st, 'tool') && st.tool != null && st.tool !== '') st.tool = 'tool';
      } else if (st != null) out.stuck = null;
    }
    if (Object.hasOwn(out, 'conflicts')) {
      out.conflicts = Array.isArray(out.conflicts)
        ? out.conflicts.map((c) => (isObj(c) ? { ...c, path: fileAlias(c.path) } : c))
        : (out.conflicts == null ? out.conflicts : []);
    }
    if (Object.hasOwn(out, 'progress')) {
      const p = out.progress;
      if (isPlainObj(p)) {
        if (Array.isArray(p.steps)) {
          p.steps = p.steps.map((st, i) => (isObj(st) ? { ...st, text: `Step ${i + 1}` } : { text: `Step ${i + 1}` }));
        }
        if (Object.hasOwn(p, 'current') && p.current != null && p.current !== '') p.current = 'current step';
      } else if (p != null) out.progress = null;
    }
    if (Object.hasOwn(out, 'errors')) out.errors = maskErrors(out.errors);
    return out;
  }

  function maskSessions(x) {
    if (x instanceof Map) {
      const out = new Map();
      for (const [k, v] of x) out.set(k, maskSession(v));
      return out;
    }
    if (Array.isArray(x)) return x.map(maskSession);
    return x;
  }

  function maskDetail(d) {
    if (!isObj(d)) return d;
    const out = cloneDeep(d);
    if (Object.hasOwn(out, 'timeline')) {
      out.timeline = Array.isArray(out.timeline)
        ? out.timeline.map((e) => (isObj(e) ? { ...e, text: e.type === 'tool' ? 'tool call' : '[message hidden]' } : e == null ? e : '[message hidden]'))
        : (out.timeline == null ? out.timeline : []);
    }
    if (Object.hasOwn(out, 'pendingTool') && out.pendingTool != null) {
      const p = out.pendingTool;
      out.pendingTool = isPlainObj(p) ? { name: 'tool', since: p.since, started: p.started } : null;
    }
    if (Object.hasOwn(out, 'files')) {
      out.files = Array.isArray(out.files)
        ? out.files.map((f) => (isObj(f) ? { ...f, path: fileAlias(f.path) } : f))
        : (out.files == null ? out.files : []);
    }
    out.vaultNotes = [];
    if (Object.hasOwn(out, 'stuckLast')) {
      const st = out.stuckLast;
      if (isPlainObj(st)) {
        if (Object.hasOwn(st, 'tool') && st.tool != null && st.tool !== '') st.tool = 'tool';
      } else if (st != null) out.stuckLast = null;
    }
    if (Object.hasOwn(out, 'errors')) out.errors = maskErrors(out.errors);
    return out;
  }

  const maskBreakdown = (b) => {
    if (!isPlainObj(b)) return b;
    if (Array.isArray(b.project)) {
      b.project = b.project.map((e) => (isObj(e) ? { ...e, name: projectAlias(e.name ?? e.key) } : e));
    }
    return b;
  };

  const maskRecord = (r) => {
    if (!isPlainObj(r)) return r;
    if (Object.hasOwn(r, 'project')) r.project = projectAlias(r.project);
    if (Object.hasOwn(r, 'projectName')) r.projectName = projectAlias(r.projectName);
    return r;
  };

  function maskStats(stats) {
    if (!isObj(stats)) return stats;
    const out = cloneDeep(stats);
    if (Object.hasOwn(out, 'by')) out.by = maskBreakdown(out.by);
    if (isPlainObj(out.byWindow)) {
      for (const k of Object.keys(out.byWindow)) out.byWindow[k] = maskBreakdown(out.byWindow[k]);
    }
    if (isPlainObj(out.records)) {
      for (const k of Object.keys(out.records)) {
        const v = out.records[k];
        out.records[k] = Array.isArray(v) ? v.map(maskRecord) : maskRecord(v);
      }
    }
    return out;
  }

  function maskProjects(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.projects)) {
      out.projects = out.projects.map((p) => {
        if (typeof p === 'string') return projectAlias(p);
        if (!isPlainObj(p)) return p;
        if (Object.hasOwn(p, 'name')) p.name = projectAlias(p.name);
        if (Array.isArray(p.branches)) {
          p.branches = p.branches.map((b) => {
            if (typeof b === 'string') return branchAlias(b);
            if (!isPlainObj(b)) return b;
            if (Object.hasOwn(b, 'branch')) b.branch = branchAlias(b.branch);
            return b;
          });
        }
        return p;
      });
    }
    return out;
  }

  function maskActivity(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.projects)) {
      out.projects = out.projects.map((p) => {
        if (typeof p === 'string') return projectAlias(p);
        if (isPlainObj(p) && Object.hasOwn(p, 'name')) p.name = projectAlias(p.name);
        return p;
      });
    }
    return out;
  }

  function maskHotspots(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    const maskFile = (f) => {
      if (typeof f === 'string') return fileAlias(f);
      if (!isPlainObj(f)) return f;
      if (Object.hasOwn(f, 'path')) f.path = fileAlias(f.path);
      if (Object.hasOwn(f, 'rawPath')) f.rawPath = fileAlias(f.rawPath);
      if (Object.hasOwn(f, 'project')) f.project = projectAlias(f.project);
      return f;
    };
    if (Array.isArray(out.files)) out.files = out.files.map(maskFile);
    if (Object.hasOwn(out, 'name')) out.name = projectAlias(out.name);
    if (Object.hasOwn(out, 'project')) out.project = projectAlias(out.project);
    if (Array.isArray(out.projects)) {
      out.projects = out.projects.map((p) => {
        if (typeof p === 'string') return projectAlias(p);
        if (isPlainObj(p)) {
          if (Object.hasOwn(p, 'name')) p.name = projectAlias(p.name);
          if (Object.hasOwn(p, 'project')) p.project = projectAlias(p.project);
        }
        return p;
      });
    }
    return out;
  }

  function maskWaiting(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    const maskEntry = (e) => {
      if (!isPlainObj(e)) return e;
      const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
      const key = str(e.id) ?? str(e.label) ?? str(e.title);
      if (key !== null) {
        for (const f of ['title', 'label']) {
          if (str(e[f]) !== null) e[f] = agentAlias(key);
        }
      }
      if (Object.hasOwn(e, 'project')) e.project = projectAlias(e.project);
      if (Object.hasOwn(e, 'tool') && e.tool != null && e.tool !== '') e.tool = 'tool';
      return e;
    };
    for (const key of ['queue', 'recent']) {
      if (Array.isArray(out[key])) out[key] = out[key].map(maskEntry);
      else if (isPlainObj(out[key])) out[key] = maskEntry(out[key]);
    }
    return out;
  }

  function maskBudget(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.projects)) {
      out.projects = out.projects.map((p) => {
        if (typeof p === 'string') return projectAlias(p);
        if (isPlainObj(p) && Object.hasOwn(p, 'name')) p.name = projectAlias(p.name);
        return p;
      });
    }
    const cfg = out.config;
    if (isPlainObj(cfg) && isPlainObj(cfg.projects)) {
      const mapped = {};
      for (const [k, v] of Object.entries(cfg.projects)) mapped[projectAlias(k)] = v;
      cfg.projects = mapped;
    }
    return out;
  }

  function maskToast(item) {
    if (!isObj(item) || Array.isArray(item)) return item;
    const out = cloneDeep(item);
    out.title = 'Kulis';
    out.body = toastBody(out.kind);
    return out;
  }

  function maskRuns(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.runs)) {
      out.runs = out.runs.map((r) => {
        if (!isPlainObj(r)) return r;
        const who = agentAlias(typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : (r.key ?? r.runId ?? 'run'));
        if (typeof r.label === 'string' && r.label !== '') r.label = who;
        if (typeof r.title === 'string' && r.title !== '') r.title = who;
        if (typeof r.project === 'string' && r.project !== '') r.project = projectAlias(r.project);
        if (typeof r.current === 'string' && r.current !== '') r.current = 'current phase';
        if (typeof r.runId === 'string' && r.runId !== '') r.runId = 'run';
        if (typeof r.key === 'string' && r.key !== '') r.key = 'run';
        if (Array.isArray(r.phases)) {
          r.phases = r.phases.map((p, i) => (isPlainObj(p) ? { ...p, title: `Phase ${i + 1}` } : p));
        }
        if (Array.isArray(r.agents)) {
          r.agents = r.agents.map((a, i) => (isPlainObj(a)
            ? { ...a, label: typeof a.label === 'string' && a.label !== '' ? `Subagent ${i + 1}` : a.label, phase: typeof a.phase === 'string' && a.phase !== '' ? 'phase' : a.phase }
            : a));
        }
        if (Array.isArray(r.phaseTimeline)) {
          r.phaseTimeline = r.phaseTimeline.map((p, i) => (isPlainObj(p) ? { ...p, title: `Phase ${i + 1}` } : p));
        }
        if (isPlainObj(r.phaseEconomics) && Array.isArray(r.phaseEconomics.phases)) {
          r.phaseEconomics.phases = r.phaseEconomics.phases.map((p, i) => (isPlainObj(p) ? { ...p, title: `Phase ${i + 1}` } : p));
        }
        return r;
      });
    }
    return out;
  }

  function maskTools(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.tools)) {
      out.tools = out.tools.map((t) => {
        if (!isPlainObj(t)) return t;
        if (typeof t.name === 'string' && t.name !== '') t.name = toolAlias(t.name);
        if (typeof t.mcp === 'string' && t.mcp !== '') t.mcp = mcpAlias(t.mcp);
        return t;
      });
    }
    if (Array.isArray(out.mcp)) {
      out.mcp = out.mcp.map((m) => {
        if (!isPlainObj(m)) return m;
        if (typeof m.server === 'string' && m.server !== '') m.server = mcpAlias(m.server);
        return m;
      });
    }
    return out;
  }

  function maskTests(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    const hideRun = (run) => {
      if (!isPlainObj(run)) return run;
      if (typeof run.command === 'string' && run.command !== '') run.command = 'command hidden';
      return run;
    };
    if (Array.isArray(out.projects)) {
      out.projects = out.projects.map((p) => {
        if (!isPlainObj(p)) return p;
        if (typeof p.project === 'string' && p.project !== '') p.project = projectAlias(p.project);
        if (isPlainObj(p.lastTest)) p.lastTest = hideRun(p.lastTest);
        if (isPlainObj(p.lastBuild)) p.lastBuild = hideRun(p.lastBuild);
        if (Array.isArray(p.timeline)) p.timeline = p.timeline.map(hideRun);
        return p;
      });
    }
    return out;
  }

  function maskWaste(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (isPlainObj(out.rows) && Array.isArray(out.rows.byProject)) {
      out.rows.byProject = out.rows.byProject.map((r) => (isPlainObj(r) && typeof r.name === 'string' && r.name !== ''
        ? { ...r, name: projectAlias(r.name) }
        : r));
    }
    if (isPlainObj(out.stuck) && Array.isArray(out.stuck.sessions)) {
      out.stuck.sessions = out.stuck.sessions.map((s) => (isPlainObj(s) && typeof s.project === 'string' && s.project !== ''
        ? { ...s, project: projectAlias(s.project) }
        : s));
    }
    return out;
  }

  function maskToday(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.events)) {
      out.events = out.events.map((e) => {
        if (!isPlainObj(e)) return e;
        if (typeof e.project === 'string' && e.project !== '') e.project = projectAlias(e.project);
        if (typeof e.title === 'string' && e.title !== '') e.title = agentAlias(typeof e.sessionId === 'string' && e.sessionId ? e.sessionId : e.title);
        if (typeof e.label === 'string' && e.label !== '') e.label = agentAlias(typeof e.sessionId === 'string' && e.sessionId ? e.sessionId : e.label);
        return e;
      });
    }
    if (isPlainObj(out.top) && typeof out.top.project === 'string' && out.top.project !== '') out.top.project = projectAlias(out.top.project);
    return out;
  }

  function maskCommits(payload) {
    if (!isObj(payload)) return payload;
    const out = cloneDeep(payload);
    if (Array.isArray(out.projects)) {
      out.projects = out.projects.map((p) => {
        if (!isPlainObj(p)) return p;
        if (typeof p.key === 'string' && p.key !== '') p.key = projectAlias(p.key);
        if (typeof p.name === 'string' && p.name !== '') p.name = projectAlias(p.name);
        if (typeof p.branch === 'string' && p.branch !== '') p.branch = branchAlias(p.branch);
        if (Array.isArray(p.commits)) {
          p.commits = p.commits.map((c) => {
            if (!isPlainObj(c)) return c;
            if (typeof c.message === 'string' && c.message !== '') c.message = 'Commit message hidden';
            if (typeof c.ref === 'string' && c.ref !== '') c.ref = branchAlias(c.ref);
            return c;
          });
        }
        return p;
      });
    }
    return out;
  }

  return {
    active: () => active,
    setActive(on) { active = !!on; persist(); },
    toggle() { active = !active; persist(); return active; },
    maskSession,
    maskSessions,
    maskDetail,
    maskStats,
    maskProjects,
    maskActivity,
    maskHotspots,
    maskWaiting,
    maskBudget,
    maskToast,
    maskRuns,
    maskTools,
    maskTests,
    maskWaste,
    maskToday,
    maskCommits,
  };
}
