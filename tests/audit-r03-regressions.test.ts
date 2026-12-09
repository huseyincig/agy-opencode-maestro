import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';
import {FileOwnershipLockManager, validateWriteScope} from '../src/locks.js';
import {auditCoderDiff, intersectWriteScopes, matchesGlobPattern} from '../src/roles.js';
import {auditSessionFiles, capturePreDirtySnapshot} from '../src/runner/write-audit.js';
import {createCoderWorktree, cleanupEmptyWorktree, listWorktrees} from '../src/runner/worktree.js';
import {acquireIndexLock, releaseIndexLock, parseIndexRecords} from '../src/run-log-lock.js';
import {captureReviewerGitDiff} from '../src/runner/reviewer-diff.js';
import type {RunnerState, ManagedTask} from '../src/runner/types.js';
import type {OpenCodeClient} from '../src/opencode/client.js';
const roots:string[]=[];
function tmp(){const d=fs.mkdtempSync(path.join(os.tmpdir(),'maestro-r03-')); roots.push(d);return d;}
afterEach(()=>{while(roots.length)fs.rmSync(roots.pop()!,{recursive:true,force:true});});
function git(cwd:string,...args:string[]){return execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']});}
function repo(){const d=tmp(); git(d,'init','-q');git(d,'config','user.name','Audit');git(d,'config','user.email','audit@example.invalid');git(d,'config','core.fileMode','true');fs.writeFileSync(path.join(d,'seed.txt'),'seed\n');git(d,'add','.');git(d,'commit','-qm','seed');return d;}
function task(cwd:string):ManagedTask{return {taskId:'self',cwd,role:'coder',baseRole:'coder',startedAt:Date.now()-1000,confirmedTouchedPaths:new Set(),status:'running',turnGeneration:1} as unknown as ManagedTask;}
async function audit(cwd:string, p:string, options: {snapshot?:Map<string,string>,scope?:string[],touched?:string[]}={}){
 const managed=task(cwd);const state={tasks:new Map([[managed.taskId,managed]]),fileLocks:new FileOwnershipLockManager()} as unknown as RunnerState;
 const client={getSessionDiff:async()=>[{path:p}]} as unknown as OpenCodeClient;
 return auditSessionFiles(state,{client,managed,sessionId:'test',baseRole:'coder',execDir:cwd,allowedWriteGlobs:['**/*'],writeScope:options.scope,sessionTouchedPaths:options.touched,preDirtySnapshot:options.snapshot,warnings:[]});
}
describe('R03 independent safety regressions',()=>{
 it('N25 rejects wildcard prefix resolving outside workspace',()=>{const d=tmp(),outside=tmp();fs.symlinkSync(outside,path.join(d,'alias'),'dir');expect(()=>validateWriteScope(d,['alias/**'])).toThrow(/escape|outside/i);});
 it('N26 preserves significant wildcard whitespace when narrowing',()=>{expect(()=>intersectWriteScopes(['src/*'],[' src/*'])).toThrow(/exceeds/);});
 it('control: literal glob match must not accept a distinct trailing-newline filename',()=>{expect(matchesGlobPattern('allowed.txt\n','allowed.txt')).toBe(false);});
 it('N27 serializes distinct wildcard and literal scopes through a nested symlink',async()=>{const d=tmp();fs.mkdirSync(path.join(d,'a'));fs.mkdirSync(path.join(d,'b'));fs.writeFileSync(path.join(d,'b','same.txt'),'same');fs.symlinkSync(path.join(d,'b','same.txt'),path.join(d,'a','alias.txt'));const lm=new FileOwnershipLockManager();const a=await lm.acquire(d,['a/*.txt']);const ac=new AbortController();let granted=false;const pending=lm.acquire(d,['b/same.txt'],ac.signal).then(release=>{granted=true;release();},()=>{});try{await Promise.resolve();await Promise.resolve();expect(granted).toBe(false);}finally{ac.abort();a();await pending;}});
 it('N28 quarantine remains effective when the authorized root narrows',async()=>{const d=tmp(),sub=path.join(d,'sub');fs.mkdirSync(sub);const lm=new FileOwnershipLockManager();lm.quarantine(sub,[d]);const attempt=lm.acquire(sub,['x.txt'],undefined,[sub]).then(release=>{release();});await expect(attempt).rejects.toThrow(/quarantined/);});
 it('N29 pre-dirty snapshot must notice a later mode-only modification',async()=>{const d=repo(),file=path.join(d,'seed.txt');fs.writeFileSync(file,'already dirty\n');const snap=capturePreDirtySnapshot(d);expect(snap.has('seed.txt')).toBe(true);fs.chmodSync(file,0o755);expect(git(d,'diff','--summary')).toContain('mode change');const r=await audit(d,'seed.txt',{snapshot:snap,scope:['unrelated.txt']});expect(r.boundaryViolation).toBe(true);});
 it('N30 preserves protected lexical name when a diff path resolves to an allowed target',async()=>{const d=tmp();fs.writeFileSync(path.join(d,'allowed.txt'),'fixture');fs.symlinkSync('allowed.txt',path.join(d,'.env'));expect(auditCoderDiff(d,['.env'],['allowed.txt']).violations.length).toBeGreaterThan(0);const r=await audit(d,'.env',{scope:['allowed.txt'],touched:['.env']});expect(r.boundaryViolation).toBe(true);});
 it('N31 automatic cleanup retains a clean worktree with an unintegrated commit',()=>{const d=repo(),data=tmp();const w=createCoderWorktree(d,data,'probe');fs.writeFileSync(path.join(w.worktreePath,'seed.txt'),'committed fixture');git(w.worktreePath,'add','.');git(w.worktreePath,'commit','-qm','detached work');expect(git(w.worktreePath,'status','--porcelain')).toBe('');expect(git(w.worktreePath,'for-each-ref','--contains','HEAD','--format=%(refname)','refs/heads','refs/remotes','refs/tags')).toBe('');const r=cleanupEmptyWorktree(d,w.worktreePath);expect({kept:r.kept,exists:fs.existsSync(w.worktreePath)}).toEqual({kept:true,exists:true});});
 it('N32 mapped HEAD path must be a directory, not a regular file',()=>{const d=repo(),data=tmp();fs.writeFileSync(path.join(d,'sub'),'tracked file');git(d,'add','.');git(d,'commit','-qm','file');fs.unlinkSync(path.join(d,'sub'));fs.mkdirSync(path.join(d,'sub'));expect(()=>createCoderWorktree(path.join(d,'sub'),data,'probe')).toThrow(/directory|mapped/i);});
 it('N33 elapsed lock age must not evict a live owner',()=>{const d=tmp(),p=path.join(d,'index.lock');const owner=acquireIndexLock(p);let contender:ReturnType<typeof acquireIndexLock>|undefined;try{const old=new Date(Date.now()-60_000);fs.utimesSync(p,old,old);expect(()=>{contender=acquireIndexLock(p);}).toThrow(/timed out/i);}finally{if(contender)releaseIndexLock(contender);releaseIndexLock(owner);}});
 it('N34 excluded-only reviewer diff remains within requested budget',()=>{const d=repo();for(let i=0;i<120;i++){fs.writeFileSync(path.join(d,`excluded-${i}-${'x'.repeat(42)}.txt`),'old');}git(d,'add','.');git(d,'commit','-qm','files');for(const f of fs.readdirSync(d).filter(f=>f.startsWith('excluded-')))fs.writeFileSync(path.join(d,f),'new');const r=captureReviewerGitDiff(d,{mode:'working-tree',maxChars:4000,excludePaths:['excluded-*']});expect(r.fenced.length).toBeLessThanOrEqual(4200);});
 it('N35 status failure is not displayed as clean worktree',()=>{const data=tmp();fs.mkdirSync(path.join(data,'worktrees','bad'),{recursive:true});fs.writeFileSync(path.join(data,'worktrees','bad','.git'),'gitdir: /nonexistent');const r=listWorktrees(data);expect(r.find(x=>x.taskId==='bad')?.dirty).not.toBe(false);});
 it('N30 POSIX backslash in a filename must not alias a slash-separated allowed path',async()=>{const d=repo();fs.mkdirSync(path.join(d,'a'));fs.writeFileSync(path.join(d,'a','b.txt'),'allowed');const literal='a\\b.txt';fs.writeFileSync(path.join(d,literal),'outside scope');expect(fs.statSync(path.join(d,literal)).ino).not.toBe(fs.statSync(path.join(d,'a','b.txt')).ino);const r=await audit(d,literal,{scope:['a/b.txt'],touched:[literal]});expect(r.boundaryViolation).toBe(true);});
 it('N36 strict durable record decoding rejects malformed nested evidence',()=>{const d=tmp();const record={taskId:'tsk_bad',role:'explorer',baseRole:'explorer',cwd:d,modelUsed:'mock/model',status:'completed',startedAt:1,durationMs:1,toolCount:0,tokens:{input:0,output:0,reasoning:0,cacheRead:0,cacheWrite:0,total:0},costUsd:0,filesChanged:[],summaryExcerpt:'ok',logPath:path.join(d,'tsk_bad.jsonl'),structured:{findings:'not an array'}};expect(()=>parseIndexRecords(JSON.stringify([record]),true,path.join(d,'index.json'))).toThrow(/malformed/i);});
});
