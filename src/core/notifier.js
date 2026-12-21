/**
 * notifier.js - turns "session finished" transitions into toast events and native OS notifications (macOS, Linux, Windows).
 *
 * Maintainer notes (invariants):
 *  - Nothing is returned before markReady() (first full scan seeds state silently). Finish keys seen
 *    before ready are still remembered so they can never fire later.
 *  - A finish is emitted at most once per (sessionId, lastActivityAt); the key set lives in memory only and is
 *    an LRU bounded to `maxSeen` entries. If a transition lacks lastActivityAt, its own timestamp (ts/at/
 *    finishedAt) is used, else the observation time, so the key never degenerates to "id:undefined".
 *  - Native notifications: only root sessions, at most `maxNative` per `windowMs` sliding window.
 *    Excess root items are collapsed into ONE batched item per window ("N agents finished" when every
 *    folded item is a finish, else "N agents need you"); if that
 *    batch was already sent in the window, further overflow items are toast-only. So natives per window
 *    <= maxNative + 1 regardless of call pattern.
 *  - Subagent (isRoot === false) finishes are toast-only and merged: one toast per observe() call and at
 *    most one per `subWindowMs` (later ones are folded into the next toast). Subagent attention is dropped.
 *  - Attention transitions ({to:'attention', kind: input|permission|stalled}) notify like finishes. 'input'
 *    shares the finish key (sessionId, lastActivityAt), so a session never pings for both.
 *  - Rate-limit decisions are made even when native delivery is disabled (notify:false / unsupported platform),
 *    so dashboard toasts are batched the same way; item.native then stays false.
 *  - alert(key, title, body) is the generic channel for non-session alerts (limits, conflicts, stuck loops):
 *    null before markReady() and for a key already in the `seen` LRU (keys are remembered only once ready, so
 *    an initial scan never consumes them), otherwise the note {key,title,body,kind:'alert'}. It shares the
 *    native rate cap with observe(); over the cap (or with native delivery off) the note is still returned for
 *    the toast, only the native send is skipped. Never throws.
 *  - Native senders (one per platform, picked in createNotifier; `send` can be injected): execFile of exactly
 *    'osascript' (macOS), 'notify-send' (Linux) or 'powershell.exe' (Windows), never a shell, fire-and-forget,
 *    errors swallowed (a missing notify-send is just "no native notification"). Title/body are clipped and
 *    control chars stripped. They are escaped into the AppleScript literal on macOS, passed as plain argv on
 *    Linux, and reach the FIXED PowerShell script only through environment variables (never interpolated).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Make a string safe inside a double-quoted AppleScript literal (single line, no control chars). */
export function escapeAppleScript(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function clip(s, max) {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (t.length <= max) return t;
  let end = max - 1;
  const c = t.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // do not leave half a surrogate pair
  return `${t.slice(0, end)}…`;
}

/** A hung osascript (a permission prompt, a wedged UI agent) is killed after OSASCRIPT_TIMEOUT_MS, so hung children never pile up. */
export const OSASCRIPT_TIMEOUT_MS = 10000;
export function osascriptSend(title, body, execFileImpl = execFile) {
  try {
    const script = `display notification "${escapeAppleScript(clip(body, 200))}" with title "${escapeAppleScript(clip(title, 80))}"`;
    const child = execFileImpl('osascript', ['-e', script], { timeout: OSASCRIPT_TIMEOUT_MS, killSignal: 'SIGKILL' }, () => {});
    child.on?.('error', () => {});
  } catch {
    /* notifications are best-effort */
  }
}

/** Native senders are killed after this long, so hung children never pile up. */
export const NATIVE_TIMEOUT_MS = 10000;

/** Windows PowerShell's own AppUserModelID: the fallback toast source when the Kulis shortcut is not installed. */
export const POWERSHELL_AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
export const KULIS_AUMID = 'Kulis.Kulis';

/**
 * Pick the toast AppUserModelID: 'Kulis.Kulis' when the installer's Start menu shortcut (which carries that ID)
 * exists, else the Windows PowerShell one. `exists` and `env` are injectable for tests.
 */
export function windowsAppId({ exists = existsSync, env = process.env } = {}) {
  try {
    if (env.APPDATA && exists(join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Kulis.lnk'))) return KULIS_AUMID;
  } catch {
    /* fall through */
  }
  return POWERSHELL_AUMID;
}

/**
 * Fixed PowerShell script: title, body and app id arrive ONLY through environment variables, never by
 * string interpolation, so no notification text can become code.
 */
export const TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$title = [Security.SecurityElement]::Escape($env:KULIS_NOTE_TITLE)',
  '$body = [Security.SecurityElement]::Escape($env:KULIS_NOTE_BODY)',
  '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
  "$xml.LoadXml('<toast><visual><binding template=\"ToastText02\"><text id=\"1\">' + $title + '</text><text id=\"2\">' + $body + '</text></binding></visual></toast>')",
  '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:KULIS_NOTE_APPID).Show($toast)',
].join('; ');

export function notifySendSend(title, body, execFileImpl = execFile) {
  try {
    const child = execFileImpl('notify-send', ['--app-name=Kulis', clip(title, 80), clip(body, 200)], { timeout: NATIVE_TIMEOUT_MS, killSignal: 'SIGKILL' }, () => {});
    child?.on?.('error', () => {}); // ENOENT (no notify-send installed) just means no native notification
  } catch {
    /* notifications are best-effort */
  }
}

export function powershellSend(title, body, execFileImpl = execFile, { exists, env = process.env } = {}) {
  try {
    const appId = windowsAppId({ exists, env });
    const child = execFileImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', TOAST_SCRIPT],
      {
        timeout: NATIVE_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        windowsHide: true,
        env: { ...env, KULIS_NOTE_TITLE: clip(title, 80), KULIS_NOTE_BODY: clip(body, 200), KULIS_NOTE_APPID: appId },
      },
      () => {},
    );
    child?.on?.('error', () => {});
  } catch {
    /* notifications are best-effort */
  }
}

const SENDERS = { darwin: osascriptSend, linux: notifySendSend, win32: powershellSend };

/** Attention kinds that notify (store.tick never sends 'tool-quiet'). */
const ATTENTION = {
  input: { title: 'Your turn', level: 'success' },
  permission: { title: 'Waiting for approval', level: 'warn' },
  stalled: { title: 'Agent went quiet', level: 'warn' },
};

export function createNotifier({
  now = Date.now,
  notify = true,
  platform = process.platform,
  send,
  maxNative = 3,
  windowMs = 10000,
  maxSeen = 5000,
  subWindowMs = 5000,
} = {}) {
  const nativeEnabled = !!notify && Object.hasOwn(SENDERS, platform);
  const sender = send || SENDERS[platform] || osascriptSend;
  const seen = new Map(); // key -> true, insertion order = recency (LRU)
  let ready = false;
  let nativeTimes = []; // timestamps of root slots granted in the window
  let batchAt = -Infinity; // when the batch item was last emitted
  let subAt = -Infinity; // when the last subagent toast was emitted
  let subBacklog = []; // subagent names waiting for the next toast

  const deliver = (title, body) => {
    if (!nativeEnabled) return false;
    try {
      sender(title, body);
      return true;
    } catch {
      return false;
    }
  };

  return {
    markReady() {
      ready = true;
    },
    alert(key, title, body) {
      try {
        if (!ready || typeof key !== 'string' || !key || seen.has(key)) return null;
        seen.set(key, true);
        while (seen.size > maxSeen) seen.delete(seen.keys().next().value);
        const t = now();
        nativeTimes = nativeTimes.filter((x) => t - x < windowMs && x <= t); // x > t: the clock stepped back
        if (nativeTimes.length < maxNative) {
          nativeTimes.push(t);
          deliver(title, body);
        }
        return { key, title, body, kind: 'alert' };
      } catch {
        return null;
      }
    },
    observe(transitions) {
      const out = [];
      if (!Array.isArray(transitions)) return out;
      const t = now();
      nativeTimes = nativeTimes.filter((x) => t - x < windowMs && x <= t); // x > t: the clock stepped back
      if (subAt > t) subAt = -Infinity;
      if (batchAt > t) batchAt = -Infinity;
      const overflow = [];
      const subs = [];
      for (const tr of transitions) {
        if (!tr) continue;
        const isFinish = tr.to === 'finished' && tr.from !== 'finished';
        const isAttention = tr.to === 'attention' && Object.hasOwn(ATTENTION, tr.kind);
        if (!isFinish && !isAttention) continue;
        const stamp = [tr.lastActivityAt, tr.ts, tr.at, tr.finishedAt].find((x) => x !== undefined && x !== null) ?? t;
        // "Your turn" and "finished" describe the same moment (the last activity): whichever comes first wins.
        const key = isAttention && tr.kind !== 'input' ? `${tr.id}:${tr.kind}:${stamp}` : `${tr.id}:${stamp}`;
        if (seen.has(key)) {
          seen.delete(key); // refresh recency
          seen.set(key, true);
          continue;
        }
        seen.set(key, true);
        while (seen.size > maxSeen) seen.delete(seen.keys().next().value);
        if (!ready) continue;
        const name = clip(tr.label || tr.id, 80);
        if (!tr.isRoot) {
          if (isFinish) subs.push(name); // attention of a subagent is its parent's business: no toast at all
          continue;
        }
        const a = isAttention ? ATTENTION[tr.kind] : null;
        const item = {
          id: tr.id,
          kind: isAttention ? tr.kind : 'finished',
          title: a ? a.title : tr.midTurn ? 'Agent stopped mid-turn' : 'Agent finished',
          body: a && tr.kind === 'permission' && tr.tool ? clip(`${name} - ${tr.tool}`, 120) : name,
          level: a ? a.level : tr.midTurn ? 'warn' : 'success',
          native: false,
        };
        if (nativeTimes.length < maxNative) {
          nativeTimes.push(t);
          item.native = deliver(item.title, item.body);
        } else {
          overflow.push({ item, name });
          continue;
        }
        out.push(item);
      }
      // Subagents: never native, and never one toast each. A burst (an orchestrator's children ending
      // together) becomes one toast; toasts closer than subWindowMs are folded into the next one.
      if (subs.length || (subBacklog.length && t - subAt >= subWindowMs)) {
        subBacklog.push(...subs);
        if (t - subAt >= subWindowMs) {
          subAt = t;
          const n = subBacklog.length;
          out.push({ id: `subs:${t}`, kind: 'finished', title: n === 1 ? 'Subagent finished' : `${n} subagents finished`, body: clip(subBacklog.join(', '), 160), level: 'info', native: false });
          subBacklog = [];
        } else if (subBacklog.length > 50) subBacklog = subBacklog.slice(-50);
      }
      if (overflow.length) {
        if (t - batchAt >= windowMs) {
          batchAt = t;
          const count = overflow.length;
          // Pure finish bursts keep the familiar "N agents finished"; once an attention item is folded in
          // the batch is a call to action instead.
          const allFinished = overflow.every((o) => o.item.kind === 'finished');
          const title = allFinished
            ? `${count} ${count === 1 ? 'agent' : 'agents'} finished`
            : `${count} ${count === 1 ? 'agent needs' : 'agents need'} you`;
          const body = clip(overflow.map((o) => o.name).join(', '), 160);
          out.push({ id: `batch:${t}:${overflow[0].item.id}`, kind: 'batch', title, body, level: 'info', native: deliver(title, body) });
        } else {
          for (const o of overflow) out.push(o.item); // batch already sent: toast-only
        }
      }
      return out;
    },
  };
}
