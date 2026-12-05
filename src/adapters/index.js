/**
 * adapters/index.js - integration list of built-in adapters (default export: array).
 * Invariants: pure imports, no side effects; adapters never throw from detect/discover/parse.
 */
import claude from './claude.js';
import omp from './omp.js';
import codex from './codex.js';
import vibe from './vibe.js';
import agy from './agy.js';
import pi from './pi.js';
import qwen from './qwen.js';
import gemini from './gemini.js';
import copilot from './copilot.js';
import droid from './droid.js';
import amp from './amp.js';
import opencode from './opencode.js';
import kilo from './kilo.js';
import goose from './goose.js';
import cline from './cline.js';
import roo from './roo.js';

export default [claude, omp, codex, vibe, agy, pi, qwen, gemini, copilot, droid, amp, opencode, kilo, goose, cline, roo];
