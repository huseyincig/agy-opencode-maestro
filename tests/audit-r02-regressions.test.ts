import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncSemaphore, acquireExecutionSlots } from '../src/runner/admission.js';
import { extractAssistantOutput } from '../src/runner/output.js';
import { mergeVerifiedCommands, isSilentTurn } from '../src/runner/turn-helpers.js';
import { mergeVerifiedCommandEvidence, cleanupResumeWorktreeIfComplete, planResumedSkills } from '../src/runner/resume-helpers.js';
import { extractStructuredOutput, parseVerifierSummary, extractNeedsInputQuestion } from '../src/structured.js';
import { cancelTask } from '../src/runner/session-control.js';
import { subscribeTurnEvents } from '../src/runner/session-events.js';
import { runSessionTurn } from '../src/runner/session-turn.js';
import { formatToolBreadcrumb, parseExitCodeFromUnknown } from '../src/runner/helpers.js';
import { redactText } from '../src/security.js';
import { execFileSync } from 'node:child_process';
import { createCoderWorktree } from '../src/runner/worktree.js';
import { prepareModelsAndSkills, type ExecCtx } from '../src/runner/execution-helpers.js';
import { loadEffectiveConfig, getEffectiveRoleConfig } from '../src/config.js';
import { analyzeTaskRouting } from '../src/router.js';
import { toSnapshot } from '../src/runner/task-store.js';
import { RunLogStore } from '../src/run-log.js';
import { FileOwnershipLockManager } from '../src/locks.js';
import { ProviderCooldownTracker, ModelCatalogService } from '../src/models.js';
import type { OpenCodeClient, OpenCodeEvent } from '../src/opencode/client.js';
import type { ManagedTask, RunnerState } from '../src/runner/types.js';
import type { TaskResult, VerifiedCommandRecord } from '../src/types.js';
const tmp: string[]=[];
function dir(){const d=fs.mkdtempSync(path.join(os.tmpdir(),'maestro-r02-'));tmp.push(d);return d;}
afterEach(()=>{for(const d of tmp.splice(0))fs.rmSync(d,{recursive:true,force:true});});
function result(t:ManagedTask,status:TaskResult['status']='completed'):TaskResult{return {taskId:t.taskId,sessionId:t.sessionId,role:t.role,baseRole:t.baseRole,status,modelUsed:t.modelUsed,fallbackUsed:false,durationMs:1,skillsInjected:[],summary:'done',truncated:false,logPath:'',toolCount:0,tokens:{input:0,output:0,reasoning:0,cacheRead:0,cacheWrite:0,total:0},costUsd:0,filesChanged:[],warnings:[]};}
function fixture(overrides:Partial<OpenCodeClient>={}){
 const dataDir=dir(),cwd=dir();const listeners=new Set<(e:OpenCodeEvent)=>void>();const archive:boolean[]=[];const replies:string[]=[];
 const emit=(e:OpenCodeEvent)=>{for(const l of listeners)l(e)};
 const client={subscribeEvents:(l:(e:OpenCodeEvent)=>void)=>{listeners.add(l);return()=>listeners.delete(l)},promptSession:async()=>{},waitSession:async()=>{},getSessionContext:async()=>[{info:{role:'assistant'},parts:[{type:'text',text:'Work complete'}]}],getSessionDiff:async()=>[],interruptSession:async()=>({interrupted:false}),listActiveSessions:async()=>['ses_a'],updateSession:async(_id:string,p:{archived?:boolean})=>{archive.push(!!p.archived)},replyPermission:async(_id:string,req:string)=>{replies.push(req)},...overrides} as unknown as OpenCodeClient;
 const t:ManagedTask={taskId:'tsk_a',role:'explorer',baseRole:'explorer',cwd,writeScopeRecorded:true,sessionId:'ses_a',modelUsed:'mock/m1',stallThresholdMs:60000,status:'running',phase:'running',turnGeneration:1,confirmedTouchedPaths:new Set(),startedAt:Date.now(),lastEventAt:Date.now(),toolCount:0,recentBreadcrumbs:[],abortController:new AbortController(),promise:Promise.resolve({} as TaskResult)};
 const cooldowns=new ProviderCooldownTracker();const logs=new RunLogStore(dataDir);
 const state={instanceId:'r02',dataDir,getClient:async()=>client,models:new ModelCatalogService({client,cooldowns}),cooldowns,runLogs:logs,liveStatus:{sync:()=>undefined},semaphore:new AsyncSemaphore(5),workspaceSemaphores:new Map(),modelSemaphores:new Map(),fileLocks:new FileOwnershipLockManager(),inflightInterrupts:new Map(),resumingTasks:new Set(),tasks:new Map([[t.taskId,t]]),hydratedInFlightSessions:[],reconcilePromise:null,maxRetainedTasks:50} as unknown as RunnerState;
 return{t,state,client,logs,emit,archive,replies,listeners};
}
function tracked(f:ReturnType<typeof fixture>){return subscribeTurnEvents(f.state,{client:f.client,managed:f.t,sessionId:'ses_a',baseRole:'explorer',execDir:f.t.cwd,waitAbort:new AbortController(),warnings:[]});}
describe('R02 independent regression probes',()=>{
 it('N11 conflicting same-call REST and SSE exit codes must not become passing verification',()=>{
  const records=mergeVerifiedCommands([{command:'npm test',exitCode:0,callID:'same'} as VerifiedCommandRecord],[{command:'npm test',exitCode:1,callID:'same'} as VerifiedCommandRecord]);
  const v=extractStructuredOutput('coder','',records)?.verification;console.log('N11',JSON.stringify(v));expect(v?.ok).not.toBe(true);
 });
 it('N12 cancelled REST tool-only turn must not count as completed work',()=>{
  const x=extractAssistantOutput([{info:{role:'assistant'},parts:[{type:'tool',tool:'read',state:{status:'cancelled',input:{filePath:'a.ts'}}}]}]);
  console.log('N12',JSON.stringify(x));expect(isSilentTurn({text:x.text,executedToolCalls:x.successfulToolCalls,currentTurnFileCount:0,pendingQuestion:undefined})).toBe(true);
 });
 it('N13 later failed test summary must not disappear behind an earlier passing summary',()=>{
  const v=parseVerifierSummary('Unit suite\nTests 12 passed (12)\nIntegration suite\nTests 2 failed (2)');console.log('N13',JSON.stringify(v));expect(v?.ok).not.toBe(true);
 });
 it('N14 older capture without a model cap must not bypass newly installed cap',async()=>{
  const {state,t}=fixture();const signal=new AbortController();const base={needsWriteLock:false,lockDir:t.cwd,writeScope:[],modelBaseKey:'mock/m1',globalLimit:5,signal:signal.signal};
  const hold=await acquireExecutionSlots(state,{...base,userModelCap:1,configCapturedAtMs:2000});let staleAdmitted=false;let staleRelease:(()=>void)|undefined;
  const p=acquireExecutionSlots(state,{...base,configCapturedAtMs:1000}).then(r=>{staleAdmitted=true;staleRelease=r;},()=>{});
  try{await new Promise(r=>setTimeout(r,20));console.log('N14',JSON.stringify({staleAdmitted}));expect(staleAdmitted).toBe(false);}finally{signal.abort();hold();await p;staleRelease?.();}
 });
 it('N15 bounded resume evidence must retain a late observed nonzero command',()=>{
  const rest=Array.from({length:30},(_,i)=>({command:`check-${i}`,exitCode:0}));const merged=mergeVerifiedCommandEvidence(rest,[{command:'npm test',exitCode:1}]);const v=extractStructuredOutput('coder','',merged)?.verification;console.log('N15',JSON.stringify({count:merged.length,ok:v?.ok}));expect(v?.ok).not.toBe(true);
 });
 it('N16 cancellation of unresolved needs_input must not archive an unconfirmed session',async()=>{
  const f=fixture();f.t.status='needs_input';f.t.phase='needs_input';f.t.needsReconciliation=true;f.t.confirmedSessionTerminal=false;f.t.result=result(f.t,'needs_input');f.t.promise=Promise.resolve(f.t.result);
  f.state.hydratedInFlightSessions.push({taskId:f.t.taskId,sessionId:f.t.sessionId!,baseRole:f.t.baseRole,execDir:f.t.cwd});
  const cancelled=await cancelTask(f.state,f.t.taskId);console.log('N16',JSON.stringify({cancelled,archive:f.archive,pending:f.t.needsReconciliation}));expect(f.archive).not.toContain(true);
 });
 it('N17 diagnostic failure must not prevent interactive permission rejection',async()=>{
  const f=fixture();const tracker=tracked(f);f.logs.append=()=>{throw new Error('synthetic log ENOSPC')};
  try{try{f.emit({type:'permission.asked',sessionID:'ses_a',data:{id:'p1'}})}catch{}await Promise.resolve();console.log('N17',JSON.stringify(f.replies));expect(f.replies).toEqual(['p1']);}finally{tracker.cleanup();}
 });
 it('N18 completed turn result survives diagnostic append failure',async()=>{
  const f=fixture();f.logs.append=(_id,entry)=>{if(entry.type==='result')throw new Error('synthetic log ENOSPC');return ''};
  const p=runSessionTurn(f.state,{client:f.client,managed:f.t,sessionId:'ses_a',execDir:f.t.cwd,promptText:'work',sendPrompt:true,resolvedRole:'explorer',baseRole:'explorer',modelStr:'mock/m1',fallbackUsed:false,skillsInjected:[],skillsRecommended:[],allowedWriteGlobs:[],maxOutputChars:1000,logPath:'',warnings:[],queueMs:0,execStartMs:Date.now()});
  await expect(p).resolves.toMatchObject({status:'completed',summary:'Work complete'});
 });
 it('N19 breadcrumb must redact a synthetic secret before clipping',()=>{
  const secret='sk-proj-1234567890abcdefghijklmnop';const full='x'.repeat(88)+' '+secret;
  const crumb=formatToolBreadcrumb({type:'session.tool.started',data:{tool:'shell',input:{command:full}}},new Map());const visible=redactText(crumb);console.log('N19',JSON.stringify({visible}));expect(visible).not.toContain('sk-proj-123');
 });
 it('N19b pending question must redact the full synthetic secret before clipping',()=>{
  const q='x'.repeat(988)+' '+'sk-proj-1234567890abcdefghijklmnop';
  const out=redactText(extractNeedsInputQuestion('[NEEDS_INPUT]: '+q)??'');
  console.log('N19b',JSON.stringify({suffix:out.slice(-20)}));expect(out).not.toContain('sk-proj-123');
 });
 it('N20 examples of control marker must not suspend a completed worker',()=>{
  const out=extractNeedsInputQuestion('The example syntax is:\n```text\n[NEEDS_INPUT]: Example question?\n```\nImplementation and tests complete.');
  console.log('N20',JSON.stringify({out}));expect(out).toBeUndefined();
 });
 it('N21 finalizing clean resumed worktree must actually clean it up',()=>{
  const f=fixture();const git=(...args:string[])=>execFileSync('git',args,{cwd:f.t.cwd,stdio:'ignore'});
  git('init','-q');git('config','user.email','audit@example.invalid');git('config','user.name','Audit');fs.writeFileSync(path.join(f.t.cwd,'a.txt'),'a');git('add','.');git('commit','-qm','initial');
  const wt=createCoderWorktree(f.t.cwd,f.state.dataDir,f.t.taskId);f.t.worktreePath=wt.worktreePath;f.t.worktreeExecDir=wt.worktreeExecDir;f.t.status='running';f.t.baseRole='coder';f.t.confirmedSessionTerminal=true;
  const warnings:string[]=[];cleanupResumeWorktreeIfComplete(f.state,f.t,'completed',warnings);
  console.log('N21',JSON.stringify({exists:fs.existsSync(wt.worktreePath),warnings}));expect(fs.existsSync(wt.worktreePath)).toBe(false);
 });
 it('N22 automatically selected relevant task skill must survive a fresh resumed session',async()=>{
  const f=fixture({listSkills:async()=>[]});const skillName='audit-sqlite-durability';const p=path.join(f.t.cwd,'.agents','skills',skillName);fs.mkdirSync(p,{recursive:true});fs.writeFileSync(path.join(p,'SKILL.md'),'---\nname: '+skillName+'\ndescription: SQLite WAL checkpoints and FTS5 database migrations\n---\nCheck transaction durability.');
  const config=loadEffectiveConfig({dataDir:f.state.dataDir,cwd:f.t.cwd,strictUserPolicy:true});const roleCfg=getEffectiveRoleConfig(config,'explorer');const input={role:'explorer' as const,prompt:'Audit SQLite WAL checkpoints and FTS5 database migrations'};
  const routing=analyzeTaskRouting({prompt:input.prompt,requestedRole:'explorer',requestedEffort:'auto',config});
  f.state.models.resolveModelChain=async()=>({selected:{providerID:'mock',modelID:'m1'},candidates:[{providerID:'mock',modelID:'m1'}],warnings:[],fallbackUsed:false} as never);
  const ctx={state:f.state,managed:f.t,input,config,roleCfg,resolvedRole:'explorer',routing,warnings:[],skillsInjected:[],skillsRecommended:[],skillBodies:[]} as unknown as ExecCtx;
  await prepareModelsAndSkills(ctx);expect(ctx.skillsInjected).toContain(skillName);
  f.t.result={...result(f.t),skillsInjected:ctx.skillsInjected,skillsRecommended:ctx.skillsRecommended,routing:ctx.routing};
  const plan=await planResumedSkills({state:f.state,client:f.client,managed:f.t,roleDefaultSkills:roleCfg.defaultSkills,signal:f.t.abortController.signal});
  console.log('N22',JSON.stringify({injectedInitially:ctx.skillsInjected,injectedOnRotation:plan.skillsInjected}));expect(plan.skillsInjected).toContain(skillName);
 });
 it('N23 live snapshot must preserve the known queue duration when execution begins',async()=>{
  const f=fixture();f.t.turnStartedAt=Date.now()-5000;const execStartMs=Date.now();f.t.execStartedAt=execStartMs;
  await runSessionTurn(f.state,{client:f.client,managed:f.t,sessionId:'ses_a',execDir:f.t.cwd,promptText:'work',sendPrompt:true,resolvedRole:'explorer',baseRole:'explorer',modelStr:'mock/m1',fallbackUsed:false,skillsInjected:[],skillsRecommended:[],allowedWriteGlobs:[],maxOutputChars:1000,logPath:'',warnings:[],queueMs:5000,execStartMs});
  const snapshot=toSnapshot(f.t);console.log('N23',JSON.stringify({queueMs:snapshot.queueMs,expectedQueueMs:5000}));expect(snapshot.queueMs).toBeGreaterThanOrEqual(4990);
 });
 it('N24 out-of-range integer strings are not valid finite exit codes',()=>{
  const actual=parseExitCodeFromUnknown('9'.repeat(400));console.log('N24',String(actual));expect(actual).toBeUndefined();
 });
});
