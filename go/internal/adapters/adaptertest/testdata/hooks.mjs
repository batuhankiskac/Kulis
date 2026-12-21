// Loader hooks for gen.mjs: wraps the exported functions of the adapter helper modules so every call made while
// the JS test suite runs is recorded (globalThis.__kulisRec) as a parity corpus for the Go port.
const WRAP = /\/src\/adapters\/(safe|kit|codex)\.js$/;

export async function load(url, context, nextLoad) {
  const m = WRAP.exec(url);
  if (!m) return nextLoad(url, context);
  const orig = await nextLoad(url, { ...context, format: 'module' });
  const src = String(orig.source);
  const names = new Set();
  for (const x of src.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)) names.add(`f:${x[1]}`);
  for (const x of src.matchAll(/^export\s+const\s+([A-Za-z_$][\w$]*)/gm)) names.add(`c:${x[1]}`);
  const mod = m[1];
  let out = `import * as o from ${JSON.stringify(url + '?orig')};\n`;
  for (const n of names) {
    const [kind, name] = n.split(':');
    if (kind === 'c') out += `export const ${name} = o.${name};\n`;
    else out += `export function ${name}(...a) { const r = globalThis.__kulisRec ? globalThis.__kulisRec(${JSON.stringify(mod)}, ${JSON.stringify(name)}, a, () => o.${name}(...a)) : o.${name}(...a); return r; }\n`;
  }
  if (/^export\s+default\b/m.test(src)) out += 'export default o.default;\n';
  return { format: 'module', source: out, shortCircuit: true };
}

export async function resolve(specifier, context, nextResolve) {
  return nextResolve(specifier, context);
}
