// sound.js - optional WebAudio chime. OFF by default; toggle persisted in localStorage 'kulis.sound'.
// Invariant: no audio is created before a user gesture enables it (autoplay policy friendly).

const KEY = 'kulis.sound';
let ctx = null;

export function soundEnabled() {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

export function setSound(on) {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* storage blocked */ }
  if (on) chime(true);
}

/** Two-note rising chime; `force` plays even if called from the toggle itself. */
export function chime(force = false) {
  if (!force && !soundEnabled()) return;
  try {
    ctx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    const t0 = ctx.currentTime;
    [[659.25, 0], [880, 0.12]].forEach(([f, d]) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + d);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.55);
      o.connect(g).connect(ctx.destination);
      o.start(t0 + d);
      o.stop(t0 + d + 0.6);
    });
  } catch { /* no audio device */ }
}
