import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCollabTools } from "../src/mcp/collab-tools.js";
import { afterEach, describe, expect, it } from "vitest";
import { executeBatch } from "../src/batch.js";
import { ensureUserConfigFile } from "../src/config.js";
import { handleStartTask, registerTaskTools } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner, type TaskInput, type TaskSnapshot } from "../src/runner.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import {
  awaitDependencies, buildDependencyFailureResult, validateAsyncDependencies,
} from "../src/runner/dependencies.js";
import {
  allocateSummaryBudgets, buildHandoffContext, fenceRawUpstreamContext,
  normalizeWorkspaceRoot, renderStructuredHandoff, type HandoffSource,
} from "../src/runner/handoff.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { ModelInfo, TaskResult, TaskStatus } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setupModelsConfig(dataDir: string, maxConcurrency = 3): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = maxConcurrency;
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

function makeResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: "t1", role: "explorer", baseRole: "explorer", status: "completed", modelUsed: "mock/m1",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "", truncated: false, logPath: "",
    toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...overrides,
  };
}

function makeManaged(taskId: string, status: TaskStatus, cwd: string, result?: TaskResult): ManagedTask {
  return {
    taskId, role: "explorer", baseRole: "explorer", cwd, writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 1000, status, phase: status, turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(), startedAt: 1, lastEventAt: 1, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve(result ?? makeResult({ taskId, status })), ...(result ? { result } : {}),
  } as ManagedTask;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (check()) return; await sleep(10); }
  throw new Error("Timed out waiting for condition");
}

function createRunnerHarness(dataDir: string, manualKeys: string[] = []) {
  setupModelsConfig(dataDir, 3);
  const manual = new Set(manualKeys);
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const sessions: Array<{ sid: string; key: string }> = [];
  const promptedKeys: string[] = [];
  const instructions = new Map<string, string[]>();
  let seq = 0;
  const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
  const keyFor = (title: string) => /TASK_[A-Z0-9_]+/.exec(title)?.[0] ?? title;

  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    createSession: async (o: { title?: string }) => {
      const sid = `ses_rev_${++seq}`;
      sessions.push({ sid, key: keyFor(String(o.title ?? "")) });
      return { id: sid };
    },
    putSessionInstruction: async (sid: string, _key: string, text: string) => { const key = sessions.find(s=>s.sid===sid)?.key ?? sid; instructions.set(key,[...(instructions.get(key)??[]),text]); },
    promptSession: async (sid: string) => {
      const s = sessions.find((entry) => entry.sid === sid);
      if (!s) return;
      promptedKeys.push(s.key);
      if (manual.has(s.key)) return;
      setTimeout(() => emit({ type: "session.execution.succeeded", data: { sessionID: sid } }), 5);
    },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async () => [{
      info: { id: "msg_1", role: "assistant" },
      parts: [{ type: "text", text: "done" }],
    }],
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    replyPermission: async () => undefined,
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  } as unknown as OpenCodeClient;

  const cooldowns = new ProviderCooldownTracker();
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client: async () => client, cooldowns }),
    cooldowns,
    runLogs: new RunLogStore(dataDir),
  });
  return {
    runner,
    instructions,
    promptedKeys,
    sessionsForKey: (key: string) => sessions.filter((s) => s.key === key),
  };
}


// Temporary independent review probes against the pinned source; deliberately assert the desired behavior.
function parseResponse(r: Awaited<ReturnType<typeof handleStartTask>>) { return JSON.parse((r.content[0] as {text:string}).text); }
function context(h: ReturnType<typeof createRunnerHarness>, dataDir: string, roots: string[]) {
  return { runner: h.runner, runLogs: new RunLogStore(dataDir), getMcpRoots: () => roots,
    resolveToolCwd: (cwd?: string) => cwd ?? roots[0]! };
}
function fixture() {
  const dir=makeTmp('aom-fresh-'); const a=path.join(dir,'a'), b=path.join(dir,'b'), data=path.join(dir,'data');
  fs.mkdirSync(a); fs.mkdirSync(b); fs.mkdirSync(data);
  return {a,b,data};
}
function groupFixture() {
  const {a,data}=fixture(); const store=new CollaborationStore(data,'owner');
  const groupId=store.createGroup({workspaceRoot:a,ownerInstanceId:'owner'}).groupId;
  store.enrollTask(groupId,'member',a,[a]);
  const publish=(x: Omit<Parameters<typeof store.publish>[0],'groupId'|'caller'|'workspaceRoots'>)=>store.publish({groupId,caller:{kind:'manager'},workspaceRoots:[a],...x});
  return {a,data,store,groupId,publish};
}
describe('Fresh audit round 01',()=>{
  it('N01: per-item group response must reflect actual enrollment', async()=>{
    const {a,data}=fixture();const h=createRunnerHarness(data);const ctx=context(h,data,[a]);
    try {
      const g1=h.runner.createCollaborationGroup({workspaceRoot:a}).groupId;
      const g2=h.runner.createCollaborationGroup({workspaceRoot:a}).groupId;
      const res=parseResponse(await handleStartTask(ctx as never,{collaborationGroupId:g1,tasks:[
        {role:'explorer',prompt:'TASK_A',cwd:a},{role:'explorer',prompt:'TASK_B',cwd:a,collaborationGroupId:g2}]}));
      const actual=h.runner.getTeamGroupStatus(g2,{workspaceRoots:[a]}).members.map(m=>m.taskId);
      console.log('N01 second returned group matches actual group:',res.tasks[1].collaborationGroupId===g2,'actual member:',actual.includes(res.tasks[1].taskId));
      expect(actual).toContain(res.tasks[1].taskId);
      expect(res.tasks[1].collaborationGroupId).toBe(g2);
    } finally { await h.runner.cancelAll(); }
  });
  it('N02: invalid derived group membership must not partially launch or leak a group',async()=>{
    const {a,b,data}=fixture();const h=createRunnerHarness(data);const ctx=context(h,data,[a,b]);
    try {
      await expect(handleStartTask(ctx as never,{createCollaborationGroup:true,tasks:[
        {role:'explorer',prompt:'TASK_GOOD',cwd:a},{role:'explorer',prompt:'TASK_BAD',cwd:b}]})).rejects.toThrow(/group workspace boundary|group workspace/);
      const tasks=h.runner.getStatus() as TaskSnapshot[];
      const groups=h.runner.listTeamGroups({workspaceRoots:[a,b]}).groups;
      console.log('N02 registered tasks:',tasks.length,'open groups:',groups.length);
      expect({tasks:tasks.length,groups:groups.length}).toEqual({tasks:0,groups:0});
    } finally { await h.runner.cancelAll(); }
  });
  it('N03: static batch handoff must not cross unrelated workspace boundaries',async()=>{
    const {a,b,data}=fixture();const h=createRunnerHarness(data);
    try {
      const res=await executeBatch(h.runner,{tasks:[{id:'p',role:'explorer',cwd:a,prompt:'TASK_PRODUCER'},
        {id:'c',role:'explorer',cwd:b,prompt:'TASK_CONSUMER',dependsOn:['p']}],mcpRoots:[a,b]});
      const consumer=h.instructions.get('TASK_CONSUMER')?.join('\n')??'';
      console.log('N03 batch status:',res.status,'foreign handoff injected:',consumer.includes('Source task:')&&consumer.includes('batchItem: p'));
      expect(consumer).not.toContain('batchItem: p');
    }finally{await h.runner.cancelAll()}
  });
  it('N04: compact collaboration reads must respect the 8000-character cap even for one entry',()=>{
    const {store,groupId,publish,a}=groupFixture();
    const refs=Array.from({length:8},(_,i)=>({path:'src/'+String(i)+'x'.repeat(1150)+'.ts'}));
    try {publish({kind:'evidence',text:'evidence',references:refs})} catch(e){console.log('N04 oversized entry safely rejected:',String(e));return;}
    const r=store.read({groupId,caller:{kind:'manager'},workspaceRoots:[a]});
    const chars=r.entries.reduce((s,e)=>s+JSON.stringify(e).length,0);
    console.log('N04 returned entry chars:',chars);
    expect(chars).toBeLessThanOrEqual(8000);
  });
  it('N05: initial group context must show decisive references and mark corrected statements',()=>{
    const {store,groupId,publish,a}=groupFixture();
    const old=publish({kind:'evidence',text:'OLD_CONTRACT',references:[{path:'src/old.ts',line:12}]}).entry;
    publish({kind:'evidence',text:'NEW_CONTRACT',supersedes:old.id,references:[{path:'src/current.ts',line:22,revision:'rev-2'}]});
    const c=store.buildInitialGroupContext(groupId,'member',a,[a])!;
    console.log('N05 old rendered:',c.includes('OLD_CONTRACT'),'new reference rendered:',c.includes('src/current.ts'),'supersession indicated:',/superseded|corrects|obsolete/.test(c));
    expect(c).toContain('src/current.ts');
    if(c.includes('OLD_CONTRACT'))expect(c).toMatch(/superseded|corrects|obsolete/);
  });
  it('N06: an inform reply must not be mistaken for a technical answer',()=>{
    const {store,groupId,publish,a}=groupFixture();
    const q=publish({kind:'question',text:'Which API version?'}).entry;
    publish({kind:'inform',text:'Still investigating; no answer yet.',replyTo:q.id});
    const r=store.read({groupId,caller:{kind:'manager'},workspaceRoots:[a]});
    console.log('N06 unresolved questions:',r.group.unresolvedQuestions);
    expect(r.group.unresolvedQuestions).toBe(1);
  });
  it('N07: persisted evidence must preserve observed command exit codes',()=>{
    const {a,data}=fixture();const logs=new RunLogStore(data);
    const record={taskId:'tsk_evidence',role:'coder',baseRole:'coder',cwd:a,modelUsed:'mock/m1',status:'completed',startedAt:100,durationMs:1,toolCount:2,tokens:makeResult().tokens,costUsd:0,filesChanged:[],summaryExcerpt:'test run',logPath:logs.getLogPath('tsk_evidence'),structured:{verification:{ok:false,failingTests:['a'],verifiedByToolEvents:true,verificationEvidence:'complete',verifiedCommands:[{command:'npm test',exitCode:1,status:'completed'},{command:'npm run lint',exitCode:0,status:'completed'}]}},verification:{ok:false,commands:['npm test','npm run lint'],failedTests:['a'],verifiedByToolEvents:true}} as const;
    logs.saveTaskRecord(record as never,{strict:true});
    const state={tasks:new Map(),runLogs:logs} as unknown as RunnerState;
    const c=buildHandoffContext(state,['tsk_evidence'],[],{cwd:a,workspaceRoots:[a]})!;
    console.log('N07 rendered observed exits:',c.match(/command: .*? -> .*$/gm));
    expect(c).toContain('npm test -> exit 1');expect(c).toContain('npm run lint -> exit 0');
  });
});

describe('Fresh audit round 01 additional group boundaries',()=>{
  it('N08: shrinking authorized roots must not allow parent group content via enrollment',async()=>{
    const {a,data}=fixture();const child=path.join(a,'child');fs.mkdirSync(child);const h=createRunnerHarness(data);
    try {
      const g=h.runner.createCollaborationGroup({workspaceRoot:a}).groupId;
      h.runner.publishCollaborationEntry({groupId:g,kind:'evidence',text:'PARENT_WORKSPACE_EVIDENCE',workspaceRoots:[a]});
      expect(()=>h.runner.readCollaborationGroup({groupId:g,workspaceRoots:[child]})).toThrow(/no longer authorize/);
      let started;
      try {started=await h.runner.startAsync({role:'explorer',prompt:'TASK_NARROW',cwd:child,collaborationGroupId:g},{mcpRoots:[child]});} catch(e) {console.log('N08 rejected enrollment:',String(e));return;}
      await h.runner.waitTasks([started.taskId],{timeoutMs:2500});
      const context=h.instructions.get('TASK_NARROW')?.join('\n')??'';
      console.log('N08 manager read denied, worker context received parent evidence:',context.includes('PARENT_WORKSPACE_EVIDENCE'));
      expect(context.includes('PARENT_WORKSPACE_EVIDENCE')).toBe(false);
    }finally{await h.runner.cancelAll()}
  });
  it('N09: retained group messages remain available to an authorized manager after restart',async()=>{
    const {a,data}=fixture();const h=createRunnerHarness(data);
    const g=h.runner.createCollaborationGroup({workspaceRoot:a}).groupId;
    const t=await h.runner.startAsync({role:'explorer',prompt:'TASK_HISTORY',cwd:a,collaborationGroupId:g},{mcpRoots:[a]});
    await h.runner.waitTasks([t.taskId],{timeoutMs:2500});
    const sent=h.runner.publishCollaborationEntry({groupId:g,kind:'question',text:'Retained question',workspaceRoots:[a]});
    expect(sent.persisted).toBe(true);
    h.runner.closeTeamGroup(g,{workspaceRoots:[a]});await h.runner.cancelAll();
    const rehydrated=createRunnerHarness(data);
    try {
      const status=rehydrated.runner.getTeamGroupStatus(g,{workspaceRoots:[a]});
      const log=path.join(data,'runs',`collab-${g}.jsonl`);
      expect(fs.readFileSync(log,'utf8')).toContain('Retained question');
      let read: ReturnType<TaskRunner['readCollaborationGroup']>|undefined;
      try {read=rehydrated.runner.readCollaborationGroup({groupId:g,workspaceRoots:[a]});} catch(e){console.log('N09 authorized historical read error:',String(e));}
      console.log('N09 historical status:',status.state,'entry count:',status.entryCount,'open questions:',status.openQuestions,'retained log:',fs.existsSync(log));
      expect(read?.entries.map(e=>e.text)??[]).toContain('Retained question');
    }finally{await rehydrated.runner.cancelAll()}
  });
});


describe('Fresh audit round 01 log ownership',()=>{
  it('N10a: task-log endpoint must not bypass collaboration workspace authorization',async()=>{
    const {a,b,data}=fixture();const h=createRunnerHarness(data);let roots=[a];const runLogs=new RunLogStore(data);
    const server=new McpServer({name:'fresh-audit',version:'1.0.0'});
    registerTaskTools({server,runner:h.runner,runLogs,awaitRootsReady:async()=>{},getMcpRoots:()=>roots,resolveToolCwd:(cwd)=>cwd??roots[0]!});
    registerCollabTools({server,runner:h.runner,awaitRootsReady:async()=>{},getMcpRoots:()=>roots});
    const [ct,st]=InMemoryTransport.createLinkedPair();const client=new Client({name:'audit-client',version:'1.0.0'});
    await Promise.all([server.connect(st),client.connect(ct)]);
    try {
      const g=h.runner.createCollaborationGroup({workspaceRoot:a}).groupId;
      h.runner.publishCollaborationEntry({groupId:g,kind:'evidence',text:'PRIVATE_GROUP_EVIDENCE',workspaceRoots:[a]});
      roots=[b];
      const denied=await client.callTool({name:'aom_collab_read',arguments:{groupId:g}});
      expect(denied.isError).toBe(true);
      const leaked=await client.callTool({name:'aom_task_logs',arguments:{taskId:`collab-${g}`}});
      console.log('N10a authorized endpoint rejected:',denied.isError,'task-log result contains private group evidence:',JSON.stringify(leaked).includes('PRIVATE_GROUP_EVIDENCE'));
      expect(JSON.stringify(leaked)).not.toContain('PRIVATE_GROUP_EVIDENCE');
    } finally {await client.close();await server.close();await h.runner.cancelAll()}
  });
  it('N10b: task-log pruning must not remove active group audit logs',()=>{
    const {store,groupId,publish,data}=groupFixture();
    const entry=publish({kind:'evidence',text:'retained active group evidence'});expect(entry.persisted).toBe(true);
    const log=path.join(data,'runs',`collab-${groupId}.jsonl`);expect(fs.existsSync(log)).toBe(true);
    const logs=new RunLogStore(data,1);
    logs.append('tsk_new',{ts:new Date().toISOString(),type:'start',summary:'ordinary task'});
    console.log('N10b active group log still exists after ordinary task pruning:',fs.existsSync(log));
    expect(fs.existsSync(log)).toBe(true);
  });
});
