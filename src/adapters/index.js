/**
 * adapters/index.js - integration list of built-in adapters (default export: array).
 * Invariants: pure imports, no side effects; adapters never throw from detect/discover/parse.
 */
import claude from './claude.js';
import omp from './omp.js';
import codex from './codex.js';
import vibe from './vibe.js';
import agy from './agy.js';

export default [claude, omp, codex, vibe, agy];
