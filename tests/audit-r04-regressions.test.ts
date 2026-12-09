import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { applyRoleConfigPatch, loadEffectiveConfig, resolveEffectiveConfigFromFiles } from '../src/config.js';
import { parseModelString } from '../src/security.js';
import { ModelCatalogService, ProviderCooldownTracker } from '../src/models.js';
import { OpenCodeGoQuotaRotator, type GoAccountUsage, type OpenCodeCredentialEntry } from '../src/opencode/go-quota.js';
import type { ModelInfo } from '../src/types.js';
const dirs:string[]=[];
const tmp=()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'maestro-r04-'));dirs.push(d);return d;};
afterEach(()=>{while(dirs.length)fs.rmSync(dirs.pop()!,{recursive:true,force:true});});
const now0=Date.parse('2026-12-09T12:00:00Z');
const usage=(n:number, reset:number=now0+3600000):GoAccountUsage=>({rolling:{status:n>=100?'rate-limited':'ok',percent:n,resetsAt:new Date(reset).toISOString()},weekly:{status:'ok',percent:0,resetsAt:null},monthly:{status:'ok',percent:0,resetsAt:null}});
const explicit=new Error('provider.go-limit: OpenCode Go usage limit reached');
const generic=new Error('HTTP 429 upstream saturation');
function cred(id:string,active:boolean):OpenCodeCredentialEntry{return {id,active,integrationID:'opencode',label:id,value:{key:`fixture-${id}`}};}
function harness(cs:OpenCodeCredentialEntry[]){const activated:string[]=[];return {activated,client:{listCredentials:async()=>cs.map(c=>({...c})),activateCredential:async(id:string)=>{activated.push(id);cs.forEach(c=>{c.active=c.id===id;});}}};}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};}
describe('R04 source audit desired invariants',()=>{
 it('N37 partial workspace effort patch preserves other inherited user variants',()=>{
  const dataDir=tmp(),cwd=tmp();
  fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({roles:{explorer:{variantsByEffort:{fast:'user-fast',balanced:'user-balanced',deep:'user-deep'}}}}));
  const res=applyRoleConfigPatch({dataDir,cwd,scope:'workspace',role:'explorer',mode:'replace',patch:{variantsByEffort:{deep:'workspace-deep'}},caller:'mcp'});
  expect(res.effective.roles.explorer.variantsByEffort).toEqual({fast:'user-fast',balanced:'user-balanced',deep:'workspace-deep'});
 });
 it('N38 additive workspace skill update does not pin inherited user skills after removal',()=>{
  const dataDir=tmp(),cwd=tmp();
  fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({roles:{explorer:{defaultSkills:['user-old']}}}));
  applyRoleConfigPatch({dataDir,cwd,scope:'workspace',role:'explorer',mode:'add',patch:{defaultSkills:['workspace-new']},caller:'mcp'});
  applyRoleConfigPatch({dataDir,scope:'user',role:'explorer',mode:'replace',patch:{defaultSkills:[]},caller:'direct'});
  expect(loadEffectiveConfig({dataDir,cwd}).roles.explorer.defaultSkills).toEqual(['workspace-new']);
 });
 it('N38 additive workspace keyword update does not pin inherited user keywords after removal',()=>{
  const dataDir=tmp(),cwd=tmp();
  fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({roles:{explorer:{routingKeywords:['old-keyword']}}}));
  applyRoleConfigPatch({dataDir,cwd,scope:'workspace',role:'explorer',mode:'add',patch:{routingKeywords:['new-keyword']},caller:'mcp'});
  applyRoleConfigPatch({dataDir,scope:'user',role:'explorer',mode:'replace',patch:{routingKeywords:[]},caller:'direct'});
  expect(loadEffectiveConfig({dataDir,cwd}).roles.explorer.routingKeywords).toEqual(['new-keyword']);
 });
 it('N39 invalid explicit variant rejected before mutating user config',()=>{
  const dataDir=tmp();const file=path.join(dataDir,'config.json');const initial=JSON.stringify({roles:{explorer:{model:'mock/primary'}}});fs.writeFileSync(file,initial);
  let err:unknown;try{applyRoleConfigPatch({dataDir,scope:'user',role:'explorer',mode:'replace',patch:{variant:'invalid variant'},caller:'mcp'});}catch(e){err=e;}
  const current=loadEffectiveConfig({dataDir});let valid=true;try{parseModelString(current.roles.explorer.model);}catch{valid=false;}
  expect({rejected:!!err,unchanged:fs.readFileSync(file,'utf8')===initial,valid}).toEqual({rejected:true,unchanged:true,valid:true});
 });
 it('N40 refreshes a depleted cached account immediately after its observed reset',async()=>{
  let now=now0,calls=0;const {client}=harness([cred('a',true)]);
  const r=new OpenCodeGoQuotaRotator({now:()=>now,fetchUsage:async()=>{calls++;return now<now0+1000?usage(100,now0+1000):usage(10);}});
  expect((await r.getAccountsSummary(client))[0].healthy).toBe(false);now+=1001;
  const status=(await r.getAccountsSummary(client))[0];
  expect({healthy:status.healthy,calls}).toEqual({healthy:true,calls:2});
 });
 it('N41 does not reuse cached usage after credential material changes under the same id',async()=>{
  const c=cred('a',true);let calls=0;const {client}=harness([c]);
  const r=new OpenCodeGoQuotaRotator({now:()=>now0,fetchUsage:async key=>{calls++;return usage(key==='fixture-a'?10:100);}});
  expect((await r.getAccountsSummary(client))[0].healthy).toBe(true);c.value={key:'fixture-replacement'};
  const status=(await r.getAccountsSummary(client))[0];expect({healthy:status.healthy,calls}).toEqual({healthy:false,calls:2});
 });
 it('N42 ambiguous active credential inventory cannot authorize rotation on a generic 429',async()=>{
  const {client,activated}=harness([cred('a',false),cred('b',false)]);
  const r=new OpenCodeGoQuotaRotator({now:()=>now0,fetchUsage:async key=>usage(key==='fixture-a'?100:5)});
  const d=await r.handleRateLimitError(client,generic);expect({action:d.action,activated}).toEqual({action:'model_fallback',activated:[]});
 });
 it('N43 fresh quota failure of just-activated account is not automatically classified as stale',async()=>{
  let now=now0;const {client,activated}=harness([cred('a',true),cred('b',false),cred('c',false)]);
  const r=new OpenCodeGoQuotaRotator({now:()=>now,fetchUsage:async key=>usage(key==='fixture-a'?100:key==='fixture-b'?(now===now0?5:100):25)});
  expect((await r.handleRateLimitError(client,explicit)).toLabel).toBe('b');now+=1000;
  const d=await r.handleRateLimitError(client,explicit);
  expect({to:d.toLabel,activated}).toEqual({to:'c',activated:['b','c']});
 });
 it('N44 generic upstream rate limit with delay metadata is not proof of Go account exhaustion',async()=>{
  const {client,activated}=harness([cred('a',true),cred('b',false)]);
  const r=new OpenCodeGoQuotaRotator({now:()=>now0,fetchUsage:async()=>usage(15)});
  const d=await r.handleRateLimitError(client,new Error('HTTP 429 upstream model saturation; retryAfterMs: 1000'));
  expect({action:d.action,activated}).toEqual({action:'model_fallback',activated:[]});
 });
 it('N45 older in-flight usage probe must not erase a later explicit quota lock',async()=>{
  const {client}=harness([cred('a',true),cred('b',false)]);const started=deferred(),release=deferred();let aCalls=0;
  const r=new OpenCodeGoQuotaRotator({now:()=>now0,fetchUsage:async key=>{if(key==='fixture-a'){aCalls++;if(aCalls===1){started.resolve();await release.promise;}}return usage(10);}});
  const summary=r.getAccountsSummary(client);await started.promise;
  try{expect((await r.handleRateLimitError(client,explicit)).action).toBe('retry_same_model');}finally{release.resolve();await summary;}
  const a=(await r.getAccountsSummary(client)).find(x=>x.id==='a')!;
  expect({healthy:a.healthy,locked:!!a.rateLimitedUntil}).toEqual({healthy:false,locked:true});
 });
 it('N46 non-strict catalog fallback can reach another eligible tool model after primary',async()=>{
  const config=resolveEffectiveConfigFromFiles({global:{strictModelPolicy:false},roles:{explorer:{model:'mock/main',fallbacks:[]}}});
  const model=(id:string):ModelInfo=>({id:`mock/${id}`,providerID:'mock',modelID:id,name:id,isFree:true,supportsTools:true,variants:[]});
  const svc=new ModelCatalogService({client:{listAgents:async()=>[],listModels:async()=>[model('main'),model('alt')],getDefaultModel:async()=>({providerID:'mock',modelID:'main'})},cooldowns:new ProviderCooldownTracker()});
  const chain=await svc.resolveModelChain({directory:'/fixture',role:'explorer',config});
  expect(chain.candidates.map(x=>x.modelID)).toEqual(['main','alt']);
 });
});
