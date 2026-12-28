import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {initProject,makeBriefs,serializeIdeaPool} from '../lib/workflow.mjs';
import {buildSwarmSnapshot,writeHumanVerdict,readTelemetryLedger,TELEMETRY_REL} from '../lib/telemetry.mjs';
import {note,sha,readTask,readText,transact,reference,evidenceId,writeArtifact} from '../lib/auto/store.mjs';
import {rankQueue,feedback,asProtocol} from '../lib/auto/research.mjs';
import {nextStep,failure} from '../lib/auto/cycle.mjs';
import {controlTask} from '../lib/auto/engine.mjs';
import {workflowRequest} from '../lib/auto/service.mjs';
import {protocol} from './fixtures/offline-programs.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'rd-guards-'));
try{
  const topic='alpha',dir='ideas/alpha';
  initProject(root,{topic});
  const data=writeArtifact(root,'baselines/ref/data.json',{revision:'dataset-1'});
  const repro=writeArtifact(root,'baselines/ref/REPRO.md',
    '## 3. 关键指标\n| metric | 我复现 | 容差 |\n| --- | --- | --- |\n| error | 0.02 | 0.001 |\n## 4. 用户验收测试夹具\nSIGNOFF: PASS\n');
  const bb=writeArtifact(root,'baselines/ref/BRIEF_BLOCK.md','error = 0.02 m\n'+
    '仅供仓外临时夹具，按同一组初值、积分长度和固定条件比较两臂的均方根误差，评分程序保持完全一致。'.repeat(4));
  const baseline={id:'fixture',dir:'baselines/ref',refs:[repro,bb,data],metric:{field:'error',unit:'m'},
    reference:.02,value:.02,diff:0,tolerance:.001,paperId:'offline-test'};
  const snap=()=>buildSwarmSnapshot(root,{topic,focusStage:'S1'});
  assert.notEqual(snap().stages.find(x=>x.id==='S1').status,'done','unrelated signed baseline');
  const briefBody=[
    '### idea_01 修改求积点位置',
    '- 假设：改变求积点的分布可以降低高曲率边界条件下的数值积分偏差。',
    '- 做法：按曲率比例分配求积点而保持总求积点数量不变，对照使用等距求积点。',
    '- 最小证伪实验：固定输入工况数据、数值积分器和解析真值评分器，比较两种方法。',
    '- 预测：在三类未见的高曲率多项式上均方根误差降低 0.02 m。',
    '- 主读数：rmse -0.02 m','- 判据：误差降低至少 0.01 m，单次耗时不得超过 20 ms。',
    '- 若失败说明什么：如果均方根误差改善不够，曲率无法解释边界误差。'].join('\n');
  const bad=briefBody.replace('idea_01','idea_02').replace(/^- 最小证伪实验：.*$/m,'').replace('改变求积点','筛选样本');
  const raw=dir+'/raw-test.md';
  const distinct=briefBody.replace('idea_01','idea_03').replace('按曲率比例分配求积点','按一阶导数残差分配求积点');
  writeArtifact(root,raw,serializeIdeaPool({baseline:bb.file,bsha:bb.sha.slice(0,12),body:[briefBody,bad,distinct].join('\n\n'),topic}));
  const split=makeBriefs(root,raw,{baselineDir:'baselines/ref',topic,requirePilot:true});
  assert.equal(split.created.length,2,split.stderr);
  assert.match(split.rejected[0].reason,/最小证伪实验/);
  assert.equal(snap().stages.find(x=>x.id==='S1').status,'done');
  const selected=snap().ideas[0];
  const manifest=writeArtifact(root,dir+'/cards/idea_01.manifest','new evidence');
  const stale=writeHumanVerdict(root,{topic,ideaId:'idea_01',decision:'revise',expectedEvidenceSha:selected.evidenceSha});
  assert.equal(stale.code,'EVIDENCE_CHANGED');
  assert.ok(!fs.existsSync(path.join(root,dir,'verdict-idea_01.md')));
  console.log('A03/A06 manual topic binding, dimensioned brief, missing falsifier rejected. A15 stale review rejected');

  const c={id:'idea_01',status:'unsupported',baselineId:baseline.id,refs:[reference(root,split.created[0]),manifest],
    title:'曲率',brief:split.created[0],round:1,sources:[],reason:'新工况约束超限'};
  const committed=transact(root,topic,undefined,s=>{
    Object.assign(s,{phase:'stopped',baseline,accepted:{baselineId:'fixture',sha:sha(baseline.refs)},candidates:[c],
      direction:'自动研究验收夹具',limits:{wallMinutes:2,gpuHours:0,rounds:1,modelCalls:5},
      target:{devices:[]},stop:{message:'未通过复验',at:Date.now()},exclusions:[]});
    note(s,'test');
  },{create:true});
  assert.equal(snap().stages.find(x=>x.id==='S1').status,'done');
  assert.equal(writeHumanVerdict(root,{topic,ideaId:c.id,decision:'go'}).ok,false);
  const proof=evidenceId(committed,c);
  await assert.rejects(workflowRequest(root,{op:'decide',topic,idea:c.id,decision:'go',revision:1,confirm:proof}));
  writeArtifact(root,data.file,{revision:'dataset-2'},{replace:true});
  assert.notEqual(snap().stages.find(x=>x.id==='S1').status,'done');
  await assert.rejects(workflowRequest(root,{op:'decide',topic,idea:c.id,decision:'kill',revision:1,confirm:proof}),
    {code:'EVIDENCE_CHANGED'});
  writeArtifact(root,data.file,{revision:'dataset-1'},{replace:true});
  const decision=controlTask(root,topic,'decide',{revision:1,idea:c.id,confirm:proof,decision:'revise',note:'重测边界'});
  assert.equal(decision.phase,'decided');
  assert.equal(decision.decision.verdict,'revise');
  assert.ok(readText(root,decision.decision.file).includes('重测边界'));
  assert.ok(readTask(root,topic).baseline.refs.length);
  assert.ok(!fs.existsSync(path.join(root,'runs/auto/alpha/handoff')));
  const other='negative';
  initProject(root,{topic:other});
  const copy=writeArtifact(root,'ideas/negative/briefs/idea_01.md',readText(root,c.brief));
  const outcome=writeHumanVerdict(root,{topic:other,ideaId:c.id,decision:'kill',expectedBriefSha:copy.sha.slice(0,12)});
  assert.equal(outcome.ok,true);
  const text=readText(root,outcome.verdictRel);
  assert.ok(text.includes('未填写备注')&&!text.includes('核验通过'));
  const manualSnap=()=>buildSwarmSnapshot(root,{topic:other}).ideas.find(x=>x.ideaId===c.id);
  assert.equal(manualSnap().verdict,'kill');
  writeArtifact(root,'ideas/negative/cards/idea_01.manifest','updated');
  assert.equal(manualSnap().verdict,'pending','new review must not inherit stale decision');
  console.log('A03/A15 changed dataset, automatic GO rejection, manual revision and negative fixture with no invented note');

  const state={phase:'queue',usage:{modelCalls:0,gpuMs:0},authorization:{deadline:Date.now()+1000000},
    limits:{modelCalls:20,rounds:2,gpuHours:.01},round:1,target:{seconds:200,devices:[0]},queueIndex:0,history:[],
    candidates:[{id:'large',status:'screened',review:{score:25,votes:{go:3}},novelty:{risk:'low'},estimatedSeconds:190},
     {id:'small',status:'screened',review:{score:9,votes:{kill:2}},novelty:{risk:'unknown'},estimatedSeconds:5}]};
  state.candidates[1].novelty.risk='low';
  for(const item of state.candidates)Object.assign(item.novelty,{searchStatus:'complete',sources:['arXiv','OpenAlex'],
    confidence:.8,queries:['error control','step adaptation'],closest:[],note:'未发现同构机制'});
  state.queue=rankQueue(state.candidates,state);
  assert.deepEqual(state.queue,['small']);
  assert.equal(state.candidates[0].status,'unaffordable');
  assert.equal(nextStep(root,state),null);
  assert.equal(state.focus,'small');
  state.maxRepairs=1;
  failure(root,state,{kind:'trial'},'dependency failed');
  assert.equal(state.phase,'implementing');
  failure(root,state,{kind:'trial'},'GPU out of memory');
  assert.equal(state.candidates[1].status,'technical');
  assert.equal(state.candidates[1].novelty.risk,'low');
  assert.equal(state.decision,undefined);
  state.topic='negative';state.workers={history:true};
  state.candidates.push(c);
  writeArtifact(root,'ideas/dead-ends.md','- global previous experiment\n');
  const context=readText(root,feedback(root,state));
  assert.match(context,/global previous experiment/);assert.match(context,/新工况约束超限/);
  assert.ok(!/dependency|out of memory|放大长度/.test(context));
  state.workers.history=false;assert.equal(feedback(root,state),null);
  state.focus='small';state.screenIndex=0;failure(root,state,{kind:'novelty'},'timeout');
  assert.equal(state.candidates[1].novelty.risk,'unknown');
  const p=protocol('acc');
  assert.throws(()=>asProtocol({...p,replica:p.trial},p.metric),/独立/);
  assert.throws(()=>asProtocol({...p,metric:{...p.metric,threshold:0}},p.metric),/主判据/);
  console.log('A05/A09/A10 high-cost deferral, review is not a verdict, technical retries bounded, no false negative learning');
  const t=Date.now()-3*3600000;
  writeArtifact(root,TELEMETRY_REL,{version:1,runs:[{pid:process.pid,startedAt:t,status:'working',workers:[{pid:process.pid,startedAt:t,status:'working'}]}]},{replace:true});
  const telemetry=readTelemetryLedger(root);
  assert.equal(telemetry.runs[0].status,'working');
  assert.equal(telemetry.runs[0].workers[0].status,'working');
  console.log('A11 three-hour live PID not interrupted by telemetry age alone');
}finally{fs.rmSync(root,{recursive:true,force:true})}
