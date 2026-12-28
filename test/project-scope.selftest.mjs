// D01-D10. The DSH session registry is a fixture. The plugin, RPC routes, profile file and workspaces are real.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';

const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-scope-')));
const user=path.join(tmp,'profile');
Object.assign(process.env,{ DSH_HOME:user, DSH_PROFILE:'first', AGY_SKIP_LIVE_MODELS:'1', HOME:tmp, USERPROFILE:tmp });
delete process.env.DSH_DISPATCH_ROOT;
const mkdir=(...p)=>{const dir=path.join(...p);fs.mkdirSync(dir,{recursive:true});return dir};
const a=mkdir(tmp,'project'), b=mkdir(tmp,'project-b'), c=mkdir(tmp,'ordinary'), child=mkdir(a,'src'),
 sub=mkdir(a,'workspace'), nested=mkdir(a,'other-repo'), look=mkdir(tmp,'project-copy');
mkdir(nested,'.git'); mkdir(c,'ideas');
const roots=[a,b,c,sub];
const sessions = new Map(Object.entries({a,b,c,child,sub,nested,look,internal:mkdir(user,'profiles','desktop')} )
 .map(([id,cwd])=>[id,{id,header:{cwd,id}}]));
const allocated = new Set();
const host=async (web=false)=>{
 const routes=new Map(), listeners=[],registered=[],subscriptions=[];
 const on=(k,fn)=>{subscriptions.push(k);if(k==='dispose')listeners.push(fn);return ()=>{}};
 const ctx={
   logger:{info(){},error(){}}, on,settings:{installSection(){}},
   sessions:{get:id=>sessions.get(id)}, workspaceRegistry:{list:()=>roots.map((x,i)=>({path:x,title:path.basename(x),id:'ws'+i}))},
   tools:{register:tool=>{registered.push(tool);return ()=>{}}},
   get:key=>ctx[key],
   inject(keys,fn){if(keys.every(k=>ctx[k]))return fn(ctx)}
 };
 const register=r=>{routes.set(r.path.split('/').pop(),r);return ()=>routes.delete(r.path.split('/').pop())};
 if(web)ctx.webServer={register};else ctx.connection={fetch:{register}};
 const plugin=await import('../lib/index.js');
 plugin.apply(ctx,plugin.Config({repoRoot:a}));
 assert.ok(!subscriptions.includes('loader/volatile-update')&&!subscriptions.includes('settings/updated'),
   'project-only DSH must not subscribe to the global lineup writer');
 const call=async (method,params={})=>{
   const route=routes.get(method);
   assert.ok(route,'registered '+method);
   if(!web) {
     const msg={type:'client-request', method:'research-dispatch/'+method,rpcId:'fixture',payload:params};
     const r=await route.fetch(new Request('http://dsh.internal'+route.path,{method:'POST',body:JSON.stringify(msg)}));
     return (await r.json()).result;
   }
   const req=Readable.from([Buffer.from(JSON.stringify(params))]);
   Object.assign(req,{headers:{host:'127.0.0.1:3080',origin:'http://127.0.0.1:3080'},method:'POST',socket:{remoteAddress:'127.0.0.1'}});
   let data;
   await route.handler(req,{setHeader(){},writeHead(){},end:b=>{data=JSON.parse(String(b))}});
   return data;
 };
 const projects=(op,fields={})=>call('projects',{op,...fields});
 const resolve=async(id)=> (await projects('resolve',{sessionId:id})).value;
 const close=()=>listeners.forEach(f=>f());
 allocated.add(close);
 return {ctx,call,projects,resolve,tool:registered.find(x=>x.name==='research_dispatch'),close};
};
const reads=[];
const orig=fs.readFileSync,origDir=fs.readdirSync;
const watch=(p)=>[a,b,c].some(dir=>String(p).startsWith(dir+path.sep));
fs.readFileSync=function(file,...rest){if(watch(file)) reads.push(String(file));return orig.call(this,file,...rest)};
fs.readdirSync=function(file,...rest){if(watch(file)) reads.push(String(file));return origDir.call(this,file,...rest)};
try{
 const { initProject }=await import('../lib/workflow.mjs');
 initProject(a,{topic:'alpha'});
 const seats=path.join(a,'dispatch','seats.json');
 const bytes=orig(seats,'utf8');
 reads.length=0;
 const first=await host();
 const list=await first.projects('list');
 assert.equal(list.ok,true,JSON.stringify(list));
 assert.equal(list.value.items.length,4);
 assert.equal(list.value.items.find(x=>x.dir===a).configured,true);
 assert.deepEqual(list.value.enabled,[]);
 assert.equal((await first.resolve('a')).enabled,false);
 assert.equal((await first.call('swarm-state',{repoRoot:a})).ok,false);
 assert.deepEqual(reads,[],'no research reads during bootstrap/list or denied access');
 console.log('D01 defaults, marker-only management, old client denied');
 const save=async(host,rev,dirs)=>host.projects('save',{expectedRevision:rev,enabled:dirs});
 const saved=await save(first,list.value.revision,[a,b]);
 assert.equal(saved.ok,true,JSON.stringify(saved));
 assert.equal(orig(seats,'utf8'),bytes);
 assert.deepEqual(origDir(b),[]);
 assert.deepEqual(reads,[]);
 assert.equal((await save(first,list.value.revision,[c])).ok,false);
 assert.equal((await save(first,saved.value.revision,[look])).ok,false);
 const again=await host(true);
 assert.deepEqual((await again.projects('list')).value.enabled.sort(),[a,b].sort());
 process.env.DSH_PROFILE='another';
 const other=await host();
 assert.deepEqual((await other.projects('list')).value.enabled,[]);
 process.env.DSH_PROFILE='first';
 console.log('D02 D10 save, stale and invalid writes, restart and separate profiles');
 const bound=await first.resolve('a'), req=bound.access;
 assert.equal(req.repoRoot,a);
 assert.equal(bound.initialized,true);
 for(const key of ['armCas','disarmCas','resync']){
   const denied=await first.call('executors',{...req,[key]:true});
   assert.equal(denied.ok,false,key+' should never write via global settings');
   assert.equal(orig(seats,'utf8'),bytes);
 }
 console.log('D08 project scope uses only the project writer and rejects all three legacy write requests');
 const rb=await first.resolve('b');
 assert.equal(rb.initialized,false);
 assert.deepEqual(origDir(b),[]);
 assert.equal((await first.call('action',{...rb.access,kind:'run-brief',ideaId:'idea_01'})).ok,false);
 assert.equal((await first.call('action',{...rb.access,kind:'init',topic:'beta'})).ok,true);
 assert.equal((await first.resolve('b')).initialized,true);
 console.log('D03 explicit initialization only');
 assert.equal((await first.resolve('child')).access.repoRoot,a);
 for(const id of ['sub','nested','look','internal','unavailable','c',''])assert.equal((await first.resolve(id))?.enabled,false,id);
 const alias=path.join(a,'outside');
 fs.symlinkSync(c,alias,process.platform==='win32'?'junction':'dir');
 sessions.set('alias',{id:'alias',header:{cwd:alias}});
 assert.equal((await first.resolve('alias')).enabled,false);
 console.log('D04 D07 nearest boundary, symlink, missing and internal contexts');
 reads.length=0;
 for(const bind of [first,again]){
   const local=(await bind.resolve('a')).access;
   for(const method of ['swarm-state','action','executors']){
     for(const payload of [{},{repoRoot:c},{...local,repoRoot:b},{...local,sessionId:'c'},{...local,repoRoot:c}]){
       const result=await bind.call(method,{...payload,kind:'pool'});
       assert.equal(result.ok,false,JSON.stringify({method,payload,result}));
     }
   }
 }
 assert.equal((await first.tool.execute({action:'status'})).ok,false);
 assert.equal((await first.tool.execute({action:'state_set',state:{a:1}},{agent:{session:sessions.get('c')}})).ok,false);
 assert.deepEqual(reads,[]);
 assert.equal((await first.tool.execute({action:'classify'},{agent:{session:sessions.get('a')}})).root,a);
 assert.equal((await first.tool.execute({action:'auto_list'},{agent:{session:sessions.get('a')}})).ok,true);
 assert.equal((await first.tool.execute({action:'auto_list'},{agent:{session:sessions.get('c')}})).ok,false);
 assert.equal((await first.call('action',{...req,kind:'run-brief',topic:'alpha',ideaId:'idea_01'})).ok,false,
   'legacy request without a single-use preview cannot launch model processes');
 assert.equal((await first.projects('workflow',{...req,repoRoot:b,request:{op:'list'}})).ok,false);
 const state=await first.call('swarm-state',req);
 assert.equal(state.value.repoRoot,a);
 assert.equal(JSON.stringify(state).includes('project-b'),false);
 assert.deepEqual(state.value.workspaces,[]);
 console.log('D05 D06 D08 target locked across HTTP, RPC and tools');
 const panel=(await first.projects('panel',req)).value;
 assert.equal(panel.value.repoRoot,a);
 const update={...req,expectedRevision:panel.revision,patch:{divergeCount:'12'}};
 assert.equal((await first.projects('save-panel',update)).ok,true);
 assert.equal(JSON.parse(orig(seats,'utf8')).lineup.diverge.count,12);
 assert.equal((await first.projects('save-panel',{...update,patch:{divergeCount:'14'}})).ok,false);
 assert.equal((await first.projects('save-panel',{...update,repoRoot:b})).ok,false);
 console.log('D06 D08 project settings persistence, no cross-root or stale write');
 const off=await save(first,saved.value.revision,[b]);
 assert.equal(off.ok,true);
 assert.equal((await first.call('swarm-state',req)).ok,false);
 assert.equal((await save(first,off.value.revision,[a,b])).ok,true);
 assert.equal((await first.call('swarm-state',req)).ok,false);
 assert.equal((await first.call('swarm-state',(await first.resolve('a')).access)).ok,true);
 assert.equal((await first.call('swarm-state',rb.access)).ok,true);
 console.log('D09 stale authorization stays revoked, B unaffected');
}finally{
 fs.readFileSync=orig;fs.readdirSync=origDir;
 for(const close of allocated)close();
 fs.rmSync(tmp,{recursive:true,force:true});
}
