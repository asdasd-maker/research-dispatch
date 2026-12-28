// A01–A15. Fake papers and CLI seats, real sandboxed dispatch, score/merge machinery,
// local execution of approved fixture code, real persistent state and CLI readback.
// Test-only transport substitutes for an SSH/Docker endpoint. It never evaluates
// sources outside the fixed set shipped in test/fixtures/offline-programs.mjs.
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {initProject} from '../lib/workflow.mjs';
import {buildSwarmSnapshot} from '../lib/telemetry.mjs';
import {summarizeTopic, currentVerdictEvidence} from '../lib/validators.mjs';
import {workflowRequest} from '../lib/auto/service.mjs';
import {drive} from '../lib/auto/engine.mjs';
import {auditCandidate,verifyLedger,checkGo} from '../lib/auto/proof.mjs';
import {applyEdits} from '../lib/auto/executor.mjs';
import {readTask,sha,jobDir} from '../lib/auto/store.mjs';
import {metricFor,protocol,edits,ablate} from './fixtures/offline-programs.mjs';

const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'rd-automatic-')));
const script=fileURLToPath(new URL('./fixtures/offline-model.mjs',import.meta.url));
const bin=fileURLToPath(new URL('../bin/dispatch.mjs',import.meta.url));
const original=process.cwd();
const safe=new Set();
for(const mode of ['acc','sim']){
 const p=protocol(mode);
 safe.add(sha(p.base));safe.add(sha(p.scorer));safe.add(sha(applyEdits(p.base,[ablate(mode)])));
 for(const edit of mode==='acc'?edits.slice(0,3):edits.slice(3))safe.add(sha(applyEdits(p.base,[edit])));
}
const cleanup=()=>{process.chdir(original);if(!process.env.RD_TEST_RETAIN)fs.rmSync(tmp,{recursive:true,force:true})};
const fixtureRoot=path.join(tmp,'home');
fs.mkdirSync(fixtureRoot);
for(const k of Object.keys(process.env))if(/(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY|OPENAI_|DSH_DISPATCH_|ALLOW_REANCHOR|CALIBRATION|REVIEW_LINEUP|BACKENDS|API_VOTES)/i.test(k))delete process.env[k];
Object.assign(process.env,{HOME:fixtureRoot,USERPROFILE:fixtureRoot,AGY_SKIP_LIVE_MODELS:'1',DSH_HOME:path.join(fixtureRoot,'.dsh')});
const environment={HOME:fixtureRoot,USERPROFILE:fixtureRoot,SystemRoot:process.env.SystemRoot,TEMP:tmp,TMP:tmp};
function runLocal(program,input,cwd) {
 assert.ok(safe.has(sha(program)),'fixture-only runner refused untrusted program');
 fs.mkdirSync(cwd,{recursive:true});
 for(const [file,body] of Object.entries(program.files))fs.writeFileSync(path.join(cwd,file),body,{flag:'wx'});
 const res=spawnSync(process.execPath,[program.entry],{cwd,env:environment,windowsHide:true,encoding:'utf8',input:JSON.stringify(input),timeout:5000});
 assert.equal(res.status,0,res.stderr);
 return res.stdout.trim().split(/\r?\n/).map(x=>JSON.parse(x));
}

function offline(config={}) {
 const jobs=new Map(), calls=[];
 let lost=false;
 const execute=async req=>{
  calls.push([req.id,req.action]);
  if(req.action==='query')return jobs.get(req.id)||{id:req.id,status:'missing'};
  assert.ok(!jobs.has(req.id),'duplicate remote submission');
  const spec=req.spec;
  let output;
  const start=Date.now();
  const base={task:req.task,id:req.id,hash:sha({spec,t:req.target,deadline:req.deadline})};
  if(spec.type==='inspect') {
    if(spec.url.endsWith('/missing-source')||config.failAll)return {...base,status:'failed',error:'该工作没有可用代码',elapsedMs:1};
    output={url:spec.url,commit:'2'.repeat(40),treeSha:sha('fixture'),files:['README.md'],excerpts:[]};
  }else{
    const arms={},executions=[];
    for(const arm of spec.candidate?['base','candidate','ablation']:['base']){
      const before=Date.now();
      const folder=path.join(tmp,'machine',req.id);
      const predictions=runLocal(spec[arm],spec.inputs,path.join(folder,arm));
      arms[arm]=runLocal(spec.scorer,{condition:spec.inputs,predictions},path.join(folder,arm+'-score'));
      executions.push({arm,programMs:Date.now()-before,programSha:sha(spec[arm]),methodSha:sha({program:spec[arm],repoFiles:[]}),
        treeSha:spec.source.treeSha,predictionsSha:sha(predictions),rowsSha:sha(arms[arm])});
    }
    output={arms,image:'sha256:'+'1'.repeat(64),assets:[],source:spec.source,execution:{
      version:2,jobId:req.id,requestSha:base.hash,inputSha:sha(spec.inputs),scorerSha:sha(spec.scorer),
      sourceSha:spec.source.treeSha,devices:[],executions}};
  }
  const receipt={...base,status:'succeeded',elapsedMs:Math.max(1,Date.now()-start),output};
  jobs.set(req.id,receipt);
  if(config.drop && spec.type==='trial' && !lost){lost=true;throw Error('offline test · receipt lost');}
  return receipt;
 };
 return {execute,jobs,calls};
}

function fixture(mode,config={}){
 const root=fs.mkdtempSync(path.join(tmp,'case-'));
 const topic='test-'+mode;
 initProject(root,{topic});
 const seats=path.join(root,'dispatch','seats.json');
 const layout=JSON.parse(fs.readFileSync(seats,'utf8'));
 layout.seats=['codex','claude'].map((id,i)=>({
    id,command:process.execPath,argv:[script,mode,id],enabled:true,kind:'cli',payload_position:'stdin',
    output:'stdout',identity:{kind:'fixed',model:'fixture-'+i},model_override:'fixture-'+i,
 }));
 if(config.api)layout.seats=layout.seats.map(s=>({id:s.id,enabled:true,kind:'api',
   base_env_default:'RD_FAKE_BASE',key_env_default:'RD_FAKE_KEY',model:{default:'fixture-'+s.id},
   temperature:{default:0.25},...(s.id==='claude'?{max_tokens:{env:'RD_FIXTURE_MAX_TOKENS'}}:{})}));
 layout.lineup={scout:{seat:'codex',model:'offline-scout'},novelty:{seat:'claude',model:'offline-search'},
    diverge:{seat:'codex',model:'alpha',count:1,use_dead_ends:true},
    review:[{seat:'codex',model:'alpha'},{seat:'claude',model:'beta'}]};
 fs.writeFileSync(seats,JSON.stringify(layout,null,2));
 const cfg={target:{kind:'ssh',host:'offline',workDir:'/lab/fixtures',interpreter:'node',image:'sha256:'+'1'.repeat(64),
   devices:[],seconds:20,allowGithub:true},workers:{generators:['codex:alpha','claude:beta'],perModel:1},
   metric:metricFor(mode),paperCount:2,maxRepairs:0,limits:{modelCalls:60,gpuHours:0,wallMinutes:35,rounds:mode==='sim'?1:2}};
 if(config.policy)cfg.policy=config.policy;
 if(config.api)cfg.maxRepairs=1;
 if(config.api)cfg.pricing={currency:'CNY',models:{alpha:{inputPerMillion:2,outputPerMillion:5}}};
 fs.writeFileSync(path.join(root,'dispatch/automation.json'),JSON.stringify(cfg,null,2));
 const backend=offline(config);
 const request=(op,args={})=>workflowRequest(root,{op,topic,...args},{executor:backend.execute,onUpdate:s=>{
   if(process.env.RD_TRACE)console.log(s.revision,s.phase,s.events.at(-1)?.message);
 }});
 const stat=()=>readTask(root,topic);
 const cli=(...argv)=>spawnSync(process.execPath,[bin,'auto',...argv,'--topic',topic,'--json'],{cwd:root,env:process.env,encoding:'utf8',windowsHide:true,timeout:25000});
 return {root,topic,backend,request,stat,cli};
}
async function authorizeTest(f) {
 const preview=f.cli('plan','合成数据上的低成本对照与独立复验');
 assert.equal(preview.status,0,preview.stdout+preview.stderr);
 const plan=JSON.parse(preview.stdout);
 assert.equal(plan.phase,'preview');assert.equal(f.backend.calls.length,0);
 assert.equal(f.stat().receipts,undefined);
 await assert.rejects(f.request('start',{revision:plan.revision,confirm:'stale'}),{code:'NEEDS_APPROVAL'});
 return f.request('start',{revision:plan.revision,confirm:plan.planSha});
}
async function baseline(f){
 const ready=await authorizeTest(f);
 assert.equal(ready.phase,'awaiting_baseline',JSON.stringify(ready.events));
 assert.equal(ready.exclusions.length,1);
 assert.equal(ready.baseline.signed,false);
 assert.equal(ready.candidates.length,0);
 const file=path.join(f.root,ready.baseline.dir,'REPRO.md');
 assert.doesNotMatch(fs.readFileSync(file,'utf8'),/SIGNOFF: PASS/);
 await assert.rejects(f.request('accept',{revision:ready.revision,confirm:'stale'}),{code:'EVIDENCE_CHANGED'});
 const result=await f.request('accept',{revision:ready.revision,confirm:ready.baseline.confirm});
 assert.match(fs.readFileSync(file,'utf8'),/SIGNOFF: PASS/);
 return result;
}
function copyEvidence(f){
 if(!process.env.RD_EVIDENCE)return;
 const out=path.join(process.env.RD_EVIDENCE,f.topic);
 fs.mkdirSync(out,{recursive:true});
 const source=path.join(f.root,jobDir(f.topic));
 fs.copyFileSync(path.join(source,'report.md'),path.join(out,'report.md'));
 const read=f.stat();
 fs.writeFileSync(path.join(out,'trace.json'),JSON.stringify({environment:'offline synthetic fixtures',phase:read.phase,history:read.history,
    usage:read.usage,operations:read.receipts.map(({key,id,status,elapsedMs})=>({key,id,status,elapsedMs}))},null,2));
 if(fs.existsSync(path.join(source,'handoff'))){
   const packageDir=path.join(source,'handoff');
   for(const p of fs.readdirSync(packageDir,{recursive:true})){
     const from=path.join(packageDir,p),to=path.join(out,'handoff',p);
     if(!fs.lstatSync(from).isFile())continue;
     fs.mkdirSync(path.dirname(to),{recursive:true});
     fs.copyFileSync(from,to);
   }
 }
 for(const i of read.candidates){
   for(const stage of ['trial','replica'])if(i[stage])fs.writeFileSync(path.join(out,i.id+'-'+stage+'.json'),JSON.stringify(i[stage].measurement,null,2));
 }
}

try{
 const lab=fixture('acc',{drop:true});
 const lost=await baseline(lab);
 assert.ok(lost.pending?.diagnostic,JSON.stringify(lost.events));
 const id=lost.pending.id;
 const paused=await lab.request('pause',{revision:lost.revision});
 assert.ok(paused.paused);
 const status=lab.cli('status');
 assert.equal(JSON.parse(status.stdout).pending.id,id);
 // Recover via the same persisted interface in a different caller and race an extra continue request.
 const [finished]=await Promise.all([lab.request('resume',{revision:paused.revision}),drive(lab.root,lab.topic,{executor:lab.backend.execute})]);
 assert.equal(finished.phase,'awaiting_verdict',JSON.stringify(finished.events));
 assert.equal(lab.backend.calls.filter(([job,op])=>job===id&&op==='submit').length,1);
 assert.equal(lab.stat().receipts.filter(x=>x.id===id).length,1);
 assert.equal(finished.round,2);
 const first=finished.candidates[0], winning=finished.candidates.find(x=>x.id===finished.winner);
 assert.equal(first.status,'unsupported');
 assert.equal(first.trial.delta,-30);
 assert.equal(first.sources.length,2,'multi-model merge did not preserve sources');
 assert.equal(first.score,21);
 assert.equal(first.risk,'low');
 assert.equal(finished.candidates.length,3,'second round must keep distinct ideas with identical original labels');
 assert.equal(winning.status,'reliable');
 assert.deepEqual(winning.parents,[first.id]);
 assert.ok(!fs.readFileSync(path.join(lab.root,winning.brief),'utf8').includes(first.id),'feedback metadata must stay outside the blind review');
 assert.equal(winning.risk,'low');
 assert.equal(winning.score,21);
 assert.ok(winning.trial && winning.replica && winning.canGo);
 assert.equal(winning.trial.mechanism.status,'supported');
 assert.equal(winning.replica.ablation.control,74);
 assert.equal(first.trial.mechanism.status,'refuted');
 assert.equal(finished.billing.unknownCalls,finished.usage.modelCalls);
 assert.equal(finished.billing.tokens,null);
 assert.ok(first.diagnosis?.scope);
 assert.equal((await lab.request('verify')).checks.length,3);
 assert.ok(!fs.existsSync(path.join(lab.root,'ideas',lab.topic,'verdict-'+winning.id+'.md')));
 console.log('A01–05/A07/A11/A14: real CLI seats, independent review, code changes, score, lost reply and second-round verification');
 const graph=buildSwarmSnapshot(lab.root,{topic:lab.topic,focusStage:'S4.5',focusIdeaId:winning.id});
 assert.equal(graph.stages.find(x=>x.id==='S1').status,'done');
 assert.equal(graph.ideas.find(x=>x.ideaId===winning.id).validation.status,'reliable');
 const forged=lab.stat();
 const best=forged.candidates.find(c=>c.id===forged.winner);
 assert.equal(checkGo(lab.root,forged,best).canGo,true);
 best.novelty.risk='high';
 assert.equal(checkGo(lab.root,forged,best).canGo,false);
 best.novelty.risk='low';
 best.replica.measurement.b=100;
 assert.throws(()=>auditCandidate(lab.root,forged,best),/复算不一致/);
 forged.receipts[0].billing.unreportedCalls=0;
 assert.throws(()=>verifyLedger(lab.root,forged),/费用复算/);
 const legacy=lab.stat();
 delete legacy.validationVersion;
 assert.equal(checkGo(lab.root,legacy,legacy.candidates.find(c=>c.id===legacy.winner)).canGo,false);
 console.log('R01–R06 modified risk, measurement, cost and legacy status cannot bypass audit');
 const decision={revision:finished.revision,idea:winning.id,confirm:winning.evidenceSha,decision:'go',note:'仅限离线合成验收夹具'};
 await assert.rejects(lab.request('decide',{...decision,revision:1}),{code:'STALE_TASK'});
 const report=path.join(lab.root,winning.references.find(x=>x.file.endsWith('/replica/measurement.json')).file);
 const old=fs.readFileSync(report);
 fs.appendFileSync(report,' ');
 await assert.rejects(lab.request('decide',decision),{code:'EVIDENCE_CHANGED'});
 fs.writeFileSync(report,old);
 const log=fs.readFileSync(path.join(lab.root,'contract/CHANGELOG.md'));
 const done=await lab.request('decide',decision);
 assert.equal(done.phase,'decided');
 assert.deepEqual(fs.readFileSync(path.join(lab.root,'contract/CHANGELOG.md')),log);
 const verdictPath=path.join(lab.root,done.decision.file);
 const verdictBody=fs.readFileSync(verdictPath,'utf8');
 assert.equal(currentVerdictEvidence(lab.root,verdictPath,verdictBody),true);
 assert.equal(currentVerdictEvidence(lab.root,verdictPath,verdictBody.replace('决定: go','决定: kill')),false);
 fs.appendFileSync(verdictPath,'\n');
 const outOfDate=await lab.request('status');
 assert.equal(outOfDate.drift,true);
 assert.equal(outOfDate.handoff,null);
 assert.equal(outOfDate.decision,null);
 await assert.rejects(lab.request('verify'),{code:'EVIDENCE_CHANGED'});
 await assert.rejects(lab.request('export'));
 fs.writeFileSync(verdictPath,verdictBody);
 assert.equal((await lab.request('status')).decision.verdict,'go');
 const readDecision=()=>summarizeTopic(lab.root,{topic:lab.topic,writeFile:false}).items.find(x=>x.rawId===winning.id).humanVerdict;
 assert.equal(readDecision(),'go');
 fs.appendFileSync(report,' ');
 assert.equal(readDecision(),'旧版已过期');
 assert.equal(currentVerdictEvidence(lab.root,verdictPath,verdictBody),false);
 fs.writeFileSync(report,old);
 assert.equal(readDecision(),'go');
 const execute=spawnSync(process.execPath,[path.join(lab.root,done.handoff,'replay.mjs')],{cwd:lab.root,encoding:'utf8',windowsHide:true});
 assert.equal(execute.status,0,execute.stderr);
 assert.ok(execute.stdout.includes('replica')&&execute.stdout.includes('supported'));
 assert.ok(fs.existsSync(path.join(lab.root,done.handoff,'contract-draft.md')));
 copyEvidence(lab);
 const exported=path.join(lab.root,done.handoff);
 fs.appendFileSync(path.join(exported,'replica','ablation.jsonl'),' ');
 const damaged=spawnSync(process.execPath,[path.join(exported,'replay.mjs')],{cwd:lab.root,encoding:'utf8',windowsHide:true});
 assert.notEqual(damaged.status,0);
 assert.match(damaged.stderr,/复算材料已变更/);
 console.log('A15: stale version and evidence blocked. Explicit fixture GO creates a replayable package, no freeze');
 const simulation=fixture('sim');
 const sim=await baseline(simulation);
 assert.equal(sim.stop?.code,'rounds',JSON.stringify(sim.events));
 const result=sim.candidates[0];
 assert.equal(result.status,'unsupported');
 assert.deepEqual([result.trial.a,result.trial.b,result.replica.a,result.replica.b],[20,16,25,20]);
 assert.equal(result.replica.constraints[0].b,.026);
 assert.equal(result.trial.constraints[0].b,.018);
 assert.equal((await simulation.request('verify')).checks.length,2);
 copyEvidence(simulation);
 console.log('A08/A12: numerical integration recomputed in child processes. Simulated cost fell by 20%, holdout error exceeded 0.02 m');
 // Exercise all real API dispatch paths against a local in-memory transport.
 const fetchOriginal=globalThis.fetch;
 process.env.RD_FAKE_BASE='https://offline.invalid';
 process.env.RD_FAKE_KEY='test-credential-only';
 process.env.RD_FIXTURE_MAX_TOKENS='5250';
 const stages=[];let partial=false,retried=false;
 try {
   globalThis.fetch=async (url,options)=>{
     assert.equal(new URL(url).hostname,'offline.invalid');
     const {model,messages,max_tokens,temperature}=JSON.parse(options.body);
     const input=messages[0].content;
     const structured=/^\[research-dispatch\//.test(input);
     const longForm=input.includes('文献检索与近邻初筛')||input.includes('候选方案发散器');
     const expected=structured?12000:['beta','offline-search'].includes(model)?5250:longForm?8192:4096;
     assert.equal(max_tokens,expected,'stage-specific output limit for '+model);
     assert.equal(temperature,structured?undefined:0.25,'stage-specific temperature for '+model);
     const seat=model==='beta'?'claude':'codex';
     const modelOutput=spawnSync(process.execPath,[script,'acc',seat],{cwd:fixtureRoot,encoding:'utf8',env:environment,windowsHide:true,input,timeout:5000});
     assert.equal(modelOutput.status,0,modelOutput.stderr);
     stages.push(model);
     let content=modelOutput.stdout;
     if(input.includes('Novelty Checker') && !partial){
       content=content.replace('search_status: complete','search_status: partial');
       partial=true;
     }else if(input.includes('上次检索证据不足'))retried=true;
     return {ok:true,json:async()=>({choices:[{message:{content}}],
       usage:{prompt_tokens:100,completion_tokens:30,...(model==='alpha'?{}:{cost:.01,currency:'USD'})}})};
   };
   const api=fixture('acc',{api:true,policy:{topK:2,ranking:'economy'}});
   const board=await baseline(api);
   assert.equal(board.phase,'awaiting_verdict',JSON.stringify(board.events));
   assert.ok(partial&&retried,'one incomplete search retried independently');
   assert.equal(api.stat().candidates[0].searchAttempts.length,1);
   assert.equal(board.winners.length,2);
   assert.deepEqual(board.candidates.map(c=>c.canGo),[false,true,true]);
   assert.equal(board.billing.calls,stages.length);
   assert.equal(board.billing.tokenCalls,stages.length);
   assert.equal(board.billing.tokens,stages.length*130);
   assert.equal(board.billing.partial,false);
   assert.ok(board.billing.reported.USD>0 && board.billing.estimated.CNY>0);
   assert.equal(api.stat().holdouts.length,2);
   const verification=await api.request('verify');
   assert.equal(verification.checks.length,5);
   assert.deepEqual(verification.billing,board.billing);
   const other=board.candidates.find(x=>x.id===board.winners[1]);
   const selected=await api.request('decide',{revision:board.revision,idea:other.id,confirm:other.evidenceSha,decision:'go',note:'仅为合成 API 验收'});
   assert.equal(selected.winner,other.id);
   assert.equal(selected.decision.idea,other.id);
   console.log('R04/R05: only local fetch fixture, all '+stages.length+' API calls metered. Top 2 holdouts, explicit second candidate selection');
 } finally {
   globalThis.fetch=fetchOriginal;
   delete process.env.RD_FAKE_KEY;delete process.env.RD_FAKE_BASE;delete process.env.RD_FIXTURE_MAX_TOKENS;
 }
 const unavailable=fixture('acc',{failAll:true});
 const fallback=await authorizeTest(unavailable);
 assert.equal(fallback.stop?.code,'baselines');
 assert.equal(fallback.exclusions.length,2);
 console.log('A02: all baselines failed, no synthetic signoff or trial');
}finally{cleanup();}
