// Deterministic verification independent of generator, reviewers and queue scores.
import {sha,readText,verifyRefs,evidenceValid,evidenceId,reference,requireThat} from './store.mjs';
import {canonicalHash} from '../replication.mjs';
import {assessNovelty} from './policy.mjs';
import {settleBilling,summarizeBilling} from './billing.mjs';
import {measure,compareReplications} from '../outcomes.mjs';
import {compactReadout,measureExperiment,observedFields,prepareChecks} from '../experiment-checks.mjs';
import {variant,validateSpec} from './executor.mjs';
import {nextCondition} from './conditions.mjs';
import {reconcileToken,unsubmittedProof} from './ledger.mjs';

export const validationVersion=2;
export const planDigest=s=>sha({topic:s.topic,direction:s.direction,target:s.target,limits:s.limits,workers:s.workers,
  metric:s.metric,paperCount:s.paperCount,maxRepairs:s.maxRepairs,configRefs:s.configRefs,
  policy:s.policy,pricing:s.pricing,validationVersion:s.validationVersion});
const check=(condition,message)=>requireThat(condition,message,'EVIDENCE_CHANGED');
const equal=(a,b)=>canonicalHash(a)===canonicalHash(b);
const json=(root,ref)=>{
  check(ref && verifyRefs(root,[ref]),'资料指纹改变 · '+ref?.file);
  return JSON.parse(readText(root,ref.file));
};
const hashPattern=/^[0-9a-f]{64}$/;

export function verifyExecution(state,receipt,spec,output) {
  const x=output?.execution;
  const target=state.target;
  const expected=sha({spec,t:target,deadline:receipt.deadline});
  check(x?.version===2&&x.jobId===receipt.id&&x.requestSha===expected&&receipt.hash===expected,
    '作业与执行请求不一致或缺少绑定回执');
  check(x.inputSha===sha(spec.inputs)&&x.scorerSha===sha(spec.scorer)&&x.sourceSha===state.source.treeSha
    && equal(x.devices,target.devices) && equal(output.source,spec.source),'执行的工况、源码、设备或评分器发生变化');
  check(equal(output.assets,target.assets.map(({name,sha256})=>({name,sha256}))), '执行数据清单发生变化');
  check(/^sha256:[0-9a-f]{64}$/.test(output.image) && (!target.image.startsWith('sha256:')||output.image===target.image)
    && (!state.baseline || state.baseline.image===output.image),'运行镜像变化，结果不可比');
  const arms=spec.type==='baseline'?['base']:['base','candidate','ablation'];
  check(x.executions?.length===arms.length && Object.keys(output.arms).length===arms.length,'缺少对照、实验或消融回执');
  for(const name of arms){
    const row=x.executions.find(e=>e.arm===name);
    const files=spec[name+'Repo']||[];
    check(row && row.programSha===sha(spec[name]) && row.methodSha===sha({program:spec[name],repoFiles:files})
      && hashPattern.test(row.predictionsSha) && row.rowsSha===sha(output.arms[name])
      && Number.isFinite(row.programMs) && row.programMs>=0 && hashPattern.test(row.treeSha)
      && ((row.treeSha===x.sourceSha)===(files.length===0)), '实际执行的代码、来源或测量不匹配 · '+name);
  }
  return x;
}

export function buildSpec(p,source,type,method=null,plan=null) {
  const inputs=type==='replica'?plan.replica:p.trial;
  const spec={type,inputs,source:{id:source.id,treeSha:source.treeSha},base:p.base,scorer:p.scorer};
  if(method) for(const name of ['candidate','ablation']) {
    spec[name]=method[name].program;
    if(method[name].repoFiles.length)spec[name+'Repo']=method[name].repoFiles;
  }
  return spec;
}
function readReceipt(root,s,ref,id,spec) {
  const r=s.receipts.find(v=>v.id===id);
  check(r && r.status==='succeeded' && equal(r.output,ref),'作业或结果未结算');
  const request=json(root,r.request),response=json(root,ref);
  check(request.kind===spec.type && equal(spec,request.spec) && response.task===s.id && response.id===id
    && response.status==='succeeded' && r.hash===response.hash,'实验回执、输入或任务不匹配');
  verifyExecution(s,r,request.spec,response.output);
  return response.output;
}

export function verifyLedger(root,s) {
  check(s.validationVersion===validationVersion && s.planSha===planDigest(s),'任务计费配置与批准的版本不符');
  if(!s.authorization) {
    check(!s.receipts?.length && !s.pending && !s.usage,'未授权任务含派工记录');
    return summarizeBilling([]);
  }
  check(s.authorization.sha===s.planSha,'授权范围已变化');
  const ids=new Set(),keys=new Set();
  for(const row of s.receipts){
    check(!ids.has(row.id) && !keys.has(row.key),'同一作业重复结算');
    ids.add(row.id);keys.add(row.key);
    const op=json(root,row.request),reply=json(root,row.output);
    check(reply.task===s.id && reply.id===row.id && row.key.endsWith('-'+op.kind) && row.status===reply.status
      && row.elapsedMs===Math.ceil(reply.elapsedMs) && row.deadline<=s.authorization.deadline,'派工与结算回执不一致 · '+row.key);
    const model=op.channel==='model';
    const calls=model?op.calls:0;
    const gpuMs=model || op.kind==='inspect'?0:row.elapsedMs*s.target.devices.length;
    const b=settleBilling(model?reply.usage:undefined,calls,gpuMs,s.pricing);
    check(row.calls===calls && gpuMs===row.gpuMs && equal(row.billing,b),'费用复算与回执不符 · '+row.key);
  }
  const closures=s.reconciliations||[],holds=s.holds||[];
  const closedIds=new Set(),closedKeys=new Set(),holdByClosure=new Map();
  for(const h of holds){
    check(h?.id && typeof h.id==='string' && !holdByClosure.has(h.jobId),'人工预留占用重复或编号缺失');
    holdByClosure.set(h.jobId,h);
  }
  let expectedHeldCalls=0,expectedHeldGpuMs=0;
  for(const rec of closures){
    check(rec && rec.jobId && rec.key && rec.request && ['zero','unknown'].includes(rec.mode),
      '人工结案记录不完整');
    check(!closedIds.has(rec.jobId) && !closedKeys.has(rec.key) && !ids.has(rec.jobId) && !keys.has(rec.key),
      '同一作业既有人工结案又有回执或重复结案');
    closedIds.add(rec.jobId);closedKeys.add(rec.key);
    const op=json(root,rec.request);
    check(op && op.channel==='job' && rec.key.endsWith('-'+op.kind),'人工结案绑定请求不一致');
    check(rec.confirm===reconcileToken({id:s.id,topic:s.topic,revision:rec.revision},
      {id:rec.jobId,key:rec.key,request:rec.request,deadline:rec.deadline},rec.mode),
      '人工结案确认指纹无法复核');
    check(Number.isSafeInteger(rec.reservation?.calls)&&rec.reservation.calls>=0
      &&Number.isSafeInteger(rec.reservation?.gpuMs)&&rec.reservation.gpuMs>=0,'人工结案预留不完整');
    if(rec.mode==='zero'){
      const proof=unsubmittedProof(rec.pendingSnapshot||{});
      check(rec.evidence?.query?.status==='missing'&&rec.evidence?.proof?.safe===true&&proof.safe
        &&!rec.hold,'零用量人工结案缺少严格的未提交证据或仍占用预留');
    }else{
      check(rec.evidence?.query?.status!=='running',
        '作业查询明确返回运行中，禁止人工结案');
      const total=rec.reservation.calls+rec.reservation.gpuMs;
      const h=holdByClosure.get(rec.jobId);
      if(total>0){
        check(h&&rec.hold===h.id&&h.key===rec.key&&h.closureConfirm===rec.confirm
          &&h.calls===rec.reservation.calls&&h.gpuMs===rec.reservation.gpuMs,'未知用量人工结案缺少等额永久预留占用');
        expectedHeldCalls+=h.calls;expectedHeldGpuMs+=h.gpuMs;
      }else check(!rec.hold&&!h,'零预留人工结案不应生成占用');
    }
  }
  check(holdByClosure.size===(holds||[]).length && holds.every(h=>closedIds.has(h.jobId)),
    '存在无对应人工结案的永久预留占用');
  const held=holds.reduce((a,h)=>({calls:a.calls+(h.calls||0),gpuMs:a.gpuMs+(h.gpuMs||0)}),{calls:0,gpuMs:0});
  check(held.calls===expectedHeldCalls&&held.gpuMs===expectedHeldGpuMs,'人工预留占用合计与结案记录不符');
  check(!closedIds.has(s.pending?.id)&&!closedKeys.has(s.pending?.key),'已人工结案的作业仍处于待结算状态');
  const totals=summarizeBilling(s.receipts);
  check(!ids.has(s.pending?.id) && totals.calls===s.usage.modelCalls && totals.gpuMs===s.usage.gpuMs,'派工次数、预留和 GPU 卡时无法对账');
  return totals;
}

export function baselineRecovery(root,s) {
  const b=s?.baseline;
  if(!b||!Array.isArray(b.refs)) return null;
  const file=b.dir+'/REPRO.md';
  const recorded=b.refs.find(r=>r.file===file);
  const others=b.refs.filter(r=>r!==recorded);
  if(!recorded||!verifyRefs(root,others)) return null;
  let signed;
  try { signed=readText(root,file); } catch { return null; }
  if(!signed.endsWith('SIGNOFF: PASS\n')) return null;
  let signedRef;
  try { signedRef=reference(root,file); } catch { return null; }
  if(recorded.sha===signedRef.sha) return {recoverable:true,alreadyRecorded:true,signedRef,pendingText:null};
  const pendingText=signed.replace(/SIGNOFF: PASS\n$/,'SIGNOFF: PENDING\n');
  if(sha(pendingText)!==recorded.sha) return null;
  return {recoverable:true,alreadyRecorded:false,signedRef,pendingText,recorded};
}

export function verifyBaseline(root,s,{recover=false}={}) {
  const b=s.baseline;
  check(s.validationVersion===validationVersion && s.planSha===planDigest(s)
    && s.authorization?.sha===s.planSha,'历史任务缺少当前验证协议或授权已变化，请在新课题复验');
  const recovered=recover ? baselineRecovery(root,s) : null;
  check(b && (verifyRefs(root,b.refs) || Boolean(recovered?.recoverable)),'基线证据漂移');

  const p=json(root,b.protocolRef);
  const source=json(root,s.source.ref);
  check(source.id===s.source.id && source.task===s.id && source.status==='succeeded' &&
    equal(source.output.treeSha,s.source.treeSha)&&equal(source.output.editable||[],s.source.editable||[]),'来源文件或可改动范围变化');
  const spec=validateSpec(buildSpec(p,s.source,'baseline'),s.target);
  const output=readReceipt(root,s,b.result,b.id,spec);
  const m=measure(output.arms.base,output.arms.base,p.metric);
  check(m.evidence.complete && m.evidence.sampleSha===b.sampleSha && m.a===b.value && Number.isFinite(b.value)
    && m.items===b.items && m.items>=p.metric.minItems && Math.abs(b.value-b.reference)<=b.tolerance
    && equal(observedFields(output.arms.base,p.metric),b.fields),'基线复算不一致');
  return p;
}

export function compareRuns(root,state,idea) {
  const load=run=>run?{...run,measurement:json(root,run.summary)}:null;
  const first=load(idea.trial),second=load(idea.replica);
  const result=compareReplications(first,second);
  if(result.status!=='reliable')return result;
  const key=second.mode==='seed'?'draws':'samples';
  const some=new Set(second.measurement.evidence[key]);
  for(const prior of state.holdouts||[]) {
    if(prior.id===second.jobId)break;
    if(!prior.summary)continue;
    const evidence=json(root,prior.summary).evidence;
    if(evidence?.[key]?.some(x=>some.has(x)))return {status:'inconclusive',reason:'复验与此前候选已暴露的观测单元重叠'};
  }
  return result;
}

export function auditCandidate(root,s,c,baseline=null) {
  check(evidenceValid(root,s,c),'证据漂移 · '+c.id);
  const p=baseline||verifyBaseline(root,s);
  const checks=[];
  if(!c.trial && !c.replica) {
    check(c.status!=='reliable','缺失初验与复验');
    return {checks,status:c.status,canGo:false};
  }
  const novelty=assessNovelty(c.novelty,s.policy);
  check(novelty.eligible && verifyRefs(root,[c.novelty.ref]),'未通过完整查新 · '+novelty.issues.join('，'));
  const recorded=c.refs.find(ref=>ref.file===c.novelty.receipt?.file);
  const n=json(root,recorded);
  check(n.task===s.id && n.status==='succeeded' && equal({...n.output,receipt:recorded},c.novelty),'查新与原回执不同');
  const plan=json(root,c.plan),method=json(root,c.method),patch=json(root,c.patch);
  if(c.replica) {
    const index=s.holdouts?.findIndex(x=>x.id===c.replica.jobId);
    check(index>=0 && equal(plan.replica,nextCondition(p,s.holdouts.slice(0,index))),'复验工况不在预先登记的分配顺序中');
  }
  check(plan.version===validationVersion && plan.baselineId===s.baseline.id && plan.base===sha(p.base) &&
    plan.scorer===sha(p.scorer) && plan.mode===p.mode && equal(plan.trial,p.trial) && equal(p.metric,plan.metric)
    && equal(plan.fields,s.baseline.fields) && plan.policySha===sha(s.policy),'验证条件或门槛发生变化');
  for(const arm of ['candidate','ablation']){
    const built=variant(p.base,s.source,s.target,patch[arm]);
    check(equal(built,method[arm]) && built.methodSha===plan[arm==='candidate'?'methodSha':'ablationSha'],'补丁不能复现实际实现 · '+arm);
  }
  check(plan.methodSha!==plan.ablationSha,'消融和完整方法相同');
  const code=json(root,plan.codeFirst||plan.code);
  const applied=json(root,plan.code);
  check(applied.task===s.id && applied.status==='succeeded' && equal(applied.output.edits,patch.candidate) &&
    equal(applied.output.ablationEdits,patch.ablation),'改动与原始实现回执不符');
  check(code.task===s.id && code.status==='succeeded' && equal(prepareChecks(code.output.checks,plan.fields,plan.metric),plan.checks),'机制判据与事前记录不符');
  for(const r of [c.trial,c.replica].filter(Boolean)){
    const stage=r===c.trial?'trial':'replica';
    const spec=validateSpec(buildSpec(p,s.source,stage,method,plan),s.target);
    const output=readReceipt(root,s,r.ref,r.jobId,spec);
    check(r.condition===stage && r.mode===plan.mode && r.seed===plan[stage].seed && r.planSha===c.plan.sha
      && r.methodSha===plan.methodSha && r.inputSha===sha(spec.inputs) && r.resultSha===canonicalHash(output.arms)
      && r.readouts.length===3,'实验与已登记版本不一致');
    const arms={};
    for(const name of ['base','candidate','ablation']){
      const ref=r.readouts.find(f=>f.file.endsWith('/'+name+'.jsonl'));
      check(ref && verifyRefs(root,[ref]),'缺少原始实验读数');
      arms[name]=readText(root,ref.file).trim().split(/\r?\n/).map(x=>JSON.parse(x));
      check(equal(arms[name],output.arms[name]),'统计数据与执行回执不一致 · '+name);
    }
    const m=measureExperiment(arms,plan,stage);
    check(equal(m,json(root,r.summary))&&equal(compactReadout(m),r.measurement),'统计复算不一致 · '+c.id);
    if(stage==='trial')check(Math.abs(m.a-s.baseline.value)<=s.baseline.tolerance &&
      m.evidence.sampleSha===s.baseline.sampleSha,'初验未复用已验收条件');
    if(stage==='replica')check(s.holdouts?.some(h=>h.id===r.jobId && h.idea===c.id && h.inputSha===canonicalHash(plan.replica)
      && equal(h.summary,r.summary)),'复验没有独立预留');
    checks.push({idea:c.id,condition:stage,status:m.status,effect:m.effectStatus,mechanism:m.mechanism.status,ablation:m.ablation.status});
  }
  const result=compareRuns(root,s,c);
  const canGo=result.status==='reliable'&&c.status==='reliable'&&s.winners?.includes(c.id);
  if(c.status==='reliable'||s.winners?.includes(c.id))check(canGo,'独立复验未通过 · '+result.reason);
  return {...result,checks,canGo:Boolean(canGo)};
}

export function decisionMatches(root,s,c,decision) {
  if(!decision)return true;
  try {
    const file='ideas/'+s.topic+'/verdict-'+c.id+'.md';
    return decision.file===file && decision.idea===c.id && decision.evidence===evidenceId(s,c)
      && decision.verdictSha===reference(root,file).sha.slice(0,12)
      && (!s.decisions?.[c.id]||equal(s.decisions[c.id],decision));
  }catch{return false;}
}

export function checkGo(root,s,c) {
  try {
    if(c?.status!=='reliable' || !s.winners?.includes(c.id))return {canGo:false,reason:'未满足独立复验要求'};
    return auditCandidate(root,s,c);
  }catch(e){return {canGo:false,reason:e.message};}
}
