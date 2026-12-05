/**
 * core/types.js - JSDoc typedefs shared across lanes (no runtime code).
 * Invariants: no side effects.
 * @typedef {{adapterId:string, path:string, kind:'jsonl'|'sqlite'|'mtime', sessionHint?:string, parentHint?:string}} SourceRef
 * @typedef {{key:string, harness:string, sessionId:string, parentSessionId?:string, inferredParent?:boolean, agentId?:string, ts:number, type:'session'|'usage'|'tool'|'message'|'title'|'model'|'end'|'progress'|'exit'|'spawn'|'limits', cwd?:string, model?:string, provider?:string, title?:string, tokens?:{in:number,out:number,cacheRead:number,cacheWrite:number}, reportedCost?:number, stopReason?:string, tool?:{name:string,summary:string}, text?:string, role?:'user'|'assistant', toolStarted?:boolean, heartbeat?:boolean, callId?:string, spawn?:{harness:string}, limits?:{provider:string, planType:string|null, primary:{usedPct:number, windowMinutes:number, resetsAt:number|null}|null, secondary:{usedPct:number, windowMinutes:number, resetsAt:number|null}|null}}} NormalizedEvent
 * progress: proof of life on a pending tool call (toolStarted=true: the tool really began, so it is not waiting
 *   for approval; heartbeat=true: life only, keeps the pending call; otherwise it is a tool RESULT). callId on a
 *   tool / progress event names the call (parallel calls are tracked one by one; without it the store falls
 *   back to a single newest-call slot). exit: the harness recorded its own process end. spawn: a shell tool call started another
 *   agent CLI (store adopts the matching session). limits: an official plan-usage reading (core/limits.js).
 */
export {};
