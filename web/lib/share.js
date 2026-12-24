// share.js - save what a canvas shows as a PNG or a short WebM clip, for sharing a frame of the dashboard.
//
// Invariants (for the AI maintainer):
//  - Nothing leaves the machine: the result is a local download (an <a download> click on an object URL).
//  - The caller is responsible for what is on the canvas; views switch to their anonymous drawing (no titles,
//    no project names, no file names) before calling in and switch back afterwards.
//  - Feature-detected: without toBlob / captureStream / MediaRecorder the functions resolve to false.
//  - Side effects: one temporary object URL (revoked), one temporary link element (removed), one recorder that
//    always stops after `ms`.
import { pad2 } from './format.js';

/** kulis-<what>-YYYYMMDD-HHMM.<ext> */
export function shareName(what, ext, now = new Date()) {
  const safe = String(what ?? 'frame').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'frame';
  return `kulis-${safe}-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}.${ext}`;
}

/** Neutral names for a shared frame: "Agent 1", "Agent 2", ... and "Subagent" below them. */
export function anonLabel(index, depth = 0) { return depth > 0 ? 'Subagent' : `Agent ${index + 1}`; }

/** Start a local download of a Blob. False when the browser lacks support. */
export function download(blob, name, doc = globalThis.document) {
  const URL_ = globalThis.URL;
  if (!doc?.createElement || !URL_?.createObjectURL || !blob) return false;
  const url = URL_.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  (doc.body ?? doc.documentElement)?.append?.(a);
  a.click?.();
  a.remove?.();
  setTimeout(() => URL_.revokeObjectURL(url), 10_000).unref?.();
  return true;
}

/** Saves the canvas as a PNG. Resolves to true when a download was started. */
export function savePng(canvas, name) {
  return new Promise((resolve) => {
    if (typeof canvas?.toBlob !== 'function') { resolve(false); return; }
    try { canvas.toBlob((blob) => resolve(download(blob, name, canvas.ownerDocument ?? undefined)), 'image/png'); } catch { resolve(false); }
  });
}

/** Records the canvas for `ms` and saves a WebM clip. Resolves to true when a download was started. */
export function recordCanvas(canvas, name, ms = 8000) {
  return new Promise((resolve) => {
    const MR = globalThis.MediaRecorder;
    if (typeof canvas?.captureStream !== 'function' || typeof MR !== 'function') { resolve(false); return; }
    let rec, stream;
    const chunks = [];
    const release = () => { for (const t of stream?.getTracks?.() ?? []) { try { t.stop?.(); } catch { /* already stopped */ } } };
    try {
      stream = canvas.captureStream(30);
      rec = new MR(stream, { mimeType: MR.isTypeSupported?.('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm' });
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      rec.onerror = () => { release(); resolve(false); };
      rec.onstop = () => {
        release();
        resolve(chunks.length ? download(new Blob(chunks, { type: 'video/webm' }), name, canvas.ownerDocument ?? undefined) : false);
      };
      rec.start();
    } catch { release(); resolve(false); return; }
    setTimeout(() => { try { if (rec.state !== 'inactive') rec.stop(); } catch { release(); resolve(false); } }, Math.min(30_000, Math.max(500, ms))).unref?.();
  });
}
