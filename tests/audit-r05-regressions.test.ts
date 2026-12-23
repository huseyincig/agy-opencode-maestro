import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenCodeDaemonManager } from '../src/opencode/daemon.js';
import { SseEventHub } from '../src/opencode/events.js';
import { OpenCodeClient } from '../src/opencode/client.js';
import { discoverSkills, loadSkillsForInjection } from '../src/skills.js';
const dirs: string[] = [];
function tmp(){ const d=fs.mkdtempSync(path.join(os.tmpdir(),'maestro-r05-')); dirs.push(d); return d; }
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
function fakeBinary(dir:string, liveVersion:string){
 const bin=path.join(dir,'opencode');
 fs.writeFileSync(bin,`#!${process.execPath}\nconst http=require('node:http');const a=process.argv.slice(2);if(a.includes('--version')){console.log('2.4.6');process.exit(0);}const s=http.createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify(q.url==='/api/info'?{version:${JSON.stringify(liveVersion)}}:[{id:'m'}]));});s.listen(Number(a[a.indexOf('--port')+1]),'127.0.0.1');process.on('SIGTERM',()=>s.close(()=>process.exit(0)));`,{mode:0o755});
 return bin;
}
function manager(dir:string,bin:string){return new OpenCodeDaemonManager({dataDir:dir,env:{HOME:dir,XDG_STATE_HOME:path.join(dir,'state'),OPENCODE_BIN:bin,PATH:process.env.PATH}});}
it('N47 private startup refuses incompatible LIVE server even when binary --version is v2',async()=>{
 const d=tmp();const m=manager(d,fakeBinary(d,'1.9.0'));
 try{await expect(m.ensureEndpoint()).rejects.toThrow(/version|compatible|v2/i);}finally{await m.shutdown();}
},10000);
it('N48 shutting down one private daemon preserves another owner record in shared dataDir',async()=>{
 const d=tmp();const bin=fakeBinary(d,'2.4.6');const a=manager(d,bin);let b:OpenCodeDaemonManager|undefined;
 try{const first=await a.ensureEndpoint();b=manager(d,bin);const second=await b.ensureEndpoint();expect(first.pid).not.toBe(second.pid);const file=path.join(d,'daemon.json');expect(JSON.parse(fs.readFileSync(file,'utf8')).pid).toBe(second.pid);await a.shutdown();expect(fs.existsSync(file)).toBe(true);expect(JSON.parse(fs.readFileSync(file,'utf8')).pid).toBe(second.pid);}finally{await a.shutdown();await b?.shutdown();}
},12000);
it('N49 SSE enforces the per-frame cap when the final chunk completes an oversized frame',async()=>{
 const big='X'.repeat(4 * 1024 * 1024);const payload=`data: {"type":"normal"}\n\ndata: ${JSON.stringify({type:'oversized',text:big})}\n\n`;
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(new ReadableStream({start(c){const bytes=new TextEncoder().encode(payload);for(let i=0;i<bytes.length;i+=65536)c.enqueue(bytes.subarray(i,i+65536));c.close();}}),{headers:{'content-type':'text/event-stream'}})));
 const hub=new SseEventHub({getUrl:()=> 'http://fixture.invalid',getHeaders:()=>({})});const received:string[]=[];const unsub=hub.subscribe(e=>received.push(e.type));
 try{await vi.waitFor(()=>expect(received).toContain('normal'));expect(received).not.toContain('oversized');}finally{unsub();hub.close();}
});
it('N50 empty session id is not a valid successful creation response',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({id:''})));const c=new OpenCodeClient({baseUrl:'http://fixture.invalid'});
 try{await expect(c.createSession({directory:'/fixture',title:'test',model:{providerID:'p',modelID:'m'},permissions:[]})).rejects.toThrow(/session id/i);}finally{c.close();}
});
it('N51 project skill discovery and injection must not bypass non-overridable secrets-directory floor',()=>{
 const d=tmp();const secretDir=path.join(d,'.agents','skills','secrets');fs.mkdirSync(secretDir,{recursive:true});const source=path.join(secretDir,'private.txt');const marker='AUDIT_SYNTHETIC_PROTECTED_CONTENT';fs.writeFileSync(source,`---\nname: fixture-skill\ndescription: fixture\n---\n${marker}`);
 const skillDir=path.join(d,'.agents','skills','fixture-skill');fs.mkdirSync(skillDir,{recursive:true});fs.symlinkSync(source,path.join(skillDir,'SKILL.md'));
 const found=discoverSkills({cwd:d,globalDirs:[],includeBuiltinSkills:false});const loaded=loadSkillsForInjection(found.skills,['fixture-skill']);expect(loaded.injected.map(x=>x.content).join('\n')).not.toContain(marker);
});
it('N52 HTTP error metadata is not a second unredacted channel',async()=>{
 const marker='sk-AuditSynthetic0123456789';vi.stubGlobal('fetch',vi.fn(async()=>Response.json({code:marker,message:'test'},{status:429})));const c=new OpenCodeClient({baseUrl:'http://fixture.invalid'});
 try{let error:any;try{await c.info();}catch(e){error=e;}expect(error).toBeDefined();expect(error.body).not.toContain(marker);expect(JSON.stringify({message:error.message,meta:error.quotaMeta})).not.toContain(marker);}finally{c.close();}
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMaestroServer } from '../src/server.js';
it('N53 same-URL endpoint authentication change invalidates catalog after client replacement',async()=>{
 const d=tmp();const work=path.join(d,'work');fs.mkdirSync(work);fs.writeFileSync(path.join(d,'config.json'),JSON.stringify({global:{allowedExternalRoots:[work]}}));
 let account='first';
 const daemon={ensureEndpoint:async()=>({url:'http://fixture.invalid',headers:{authorization:`Bearer fixture-${account}`},source:'env'}),shutdown:async()=>undefined,orphanWarnings:[]} as unknown as OpenCodeDaemonManager;
 vi.stubGlobal('fetch',vi.fn(async(url: string,opts?:RequestInit)=>{
   const route=new URL(url).pathname;const isSecond=new Headers(opts?.headers).get('authorization')==='Bearer fixture-second';
   return Response.json({data:route==='/api/model'?[{id:isSecond?'two':'one',providerID:'p',capabilities:{tools:true}}]:route==='/api/model/default'?null:[]});
 }));
 const {server,shutdown}=createMaestroServer({dataDir:d,daemon});const [ct,st]=InMemoryTransport.createLinkedPair();const client=new Client({name:'audit',version:'1.0.0'});
 await Promise.all([server.connect(st),client.connect(ct)]);
 async function call(name:string){const result=await client.callTool({name,arguments:{cwd:work}});expect(result.isError).not.toBe(true);return JSON.parse((result.content as Array<{text:string}>)[0].text);}
 try{expect((await call('aom_list_models')).models.map((x:{id:string})=>x.id)).toEqual(['p/one']);account='second';await call('aom_find_skills');expect((await call('aom_list_models')).models.map((x:{id:string})=>x.id)).toEqual(['p/two']);}finally{await client.close();await shutdown();}
});
