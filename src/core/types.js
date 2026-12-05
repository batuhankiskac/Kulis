/**
 * core/types.js - JSDoc typedefs shared across lanes (no runtime code).
 * Invariants: no side effects.
 * @typedef {{adapterId:string, path:string, kind:'jsonl'|'sqlite'|'mtime', sessionHint?:string, parentHint?:string}} SourceRef
 * @typedef {{key:string, harness:string, sessionId:string, parentSessionId?:string, inferredParent?:boolean, agentId?:string, ts:number, type:'session'|'usage'|'tool'|'message'|'title'|'model'|'end', cwd?:string, model?:string, provider?:string, title?:string, tokens?:{in:number,out:number,cacheRead:number,cacheWrite:number}, reportedCost?:number, stopReason?:string, tool?:{name:string,summary:string}, text?:string}} NormalizedEvent
 */
export {};
