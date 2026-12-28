import {checkAnchor} from '../validators.mjs';
import {readText,writeArtifact,jobDir,sha,requireThat,evidenceValid,note,verifyRefs} from './store.mjs';
import {remaining,beginRound,stop} from './ledger.mjs';
import {measure} from '../outcomes.mjs';
import {canonicalHash} from '../replication.mjs';
import {prepareChecks,measureExperiment,observedFields,compactReadout} from '../experiment-checks.mjs';
import {buildSpec,verifyExecution,compareRuns,auditCandidate,validationVersion,baselineRecovery} from './proof.mjs';
import {asProtocol,compileCandidates,rankQueue,selectBaselines,feedback} from './research.mjs';
import {variant} from './executor.mjs';
import {nextCondition} from './conditions.mjs';
import {generationCount,assessNovelty} from './policy.mjs';

export const WAITING=new Set(['preview','awaiting_baseline','awaiting_verdict','stopped','decided']);
const clip = (s,n=700)=>String(s||'').replace(/[\r\n\t]+/g,' ').slice(0,n).trim();
const readJSON = (root,ref)=>{
  requireThat(verifyRefs(root,[ref]),'资料指纹改变 · '+ref?.file,'EVIDENCE_CHANGED');
  return JSON.parse(readText(root,ref.file));
};
const locate = s=>s.candidates.find(c=>c.id===s.focus);
const request=(kind,data={},calls=1)=>({channel:'model',kind,calls,data});
const experiment=(spec,seconds)=>({channel:'job',kind:spec.type,spec,seconds});

function switchBase(s,why) {
  const prior=s.alternatives[s.baseIndex];
  s.exclusions.push({paperId:prior.paperId,reason:clip(why)});
  note(s,'换选 · '+prior.paperId+' · '+clip(why));
  s.baseIndex++;
  s.baseRepairs=0;
  s.source=null;
  s.protocol=null;
  s.baseline=null;
  s.lastFailure=null;
  if(s.baseIndex>=s.alternatives.length)return stop(s,'baselines','全部可比基线不可用，请核对排除原因');
  s.phase='inspecting';
}
function nextIdea(s,idea,why,status='technical') {
  idea.status=status;
  idea.reason=clip(why);
  note(s,idea.id+' · '+status+' · '+idea.reason);
  s.phase='queue';
}
function retrySearch(root,s,idea,reply) {
  const count=idea.searchAttempts?.length||0;
  if(count>=s.maxRepairs || !s.limits || !s.workers || remaining(s).modelCalls<2)return false;
  const r=idea.novelty;
  if(r.risk!=='unknown')return false;
  const diagnostic=clip(r.issues?.join('，')||r.reason||'检索未完成',350);
  let snapshot;
  if(r.ref){
    requireThat(verifyRefs(root,[r.ref]),'查新证据在重试前已改变','EVIDENCE_CHANGED');
    snapshot=writeArtifact(root,jobDir(s.topic)+'/'+idea.id+'/search-'+(count+1)+'.md',readText(root,r.ref.file));
    idea.refs.push(snapshot);
  }
  if(reply)idea.refs.push(reply);
  (idea.searchAttempts||=[]).push({diagnostic,snapshot,receipt:reply});
  note(s,idea.id+' · 查新待补证，限额内重查 '+(count+1)+'/'+s.maxRepairs+' · '+diagnostic);
  s.phase='checking';
  return true;
}
function nextScreen(s,idea) {
  const nc=assessNovelty(idea.novelty,s.policy);
  idea.screening=nc;
  idea.status=nc.eligible?'screened':nc.risk==='high'?'overlap':'unverified';
  if(!nc.eligible)idea.queueReason=idea.reason=nc.issues.join('，');
  s.screenIndex++;
  s.phase='screening';
}
function stepProtocol(root,s) {
  return readJSON(root,s.baseline?.protocolRef||s.protocol);
}
function jobSpec(root,s,type,idea) {
  const protocol=stepProtocol(root,s);
  return buildSpec(protocol,s.source,type,idea?readJSON(root,idea.method):null,idea?readJSON(root,idea.plan):null);
}
function planData(s) {
  return {baseline:s.alternatives[s.baseIndex],source:s.source,metric:s.metric,
    requestedReplicas:Math.min(64,s.policy.topK+Math.min(s.limits.rounds,8)-1),
    ...(s.lastFailure?{diagnostic:s.lastFailure}:{} )};
}
export function nextStep(root,s) {
  if(s.accepted && !evidenceValid(root,s))return stop(s,'baseline_drift','已验收基线证据发生变化，需要重新验收');
  if(s.literature && !verifyRefs(root,[s.literature.ref]))return stop(s,'literature_drift','文献池版本已改变，请核对资料');
  const current=locate(s);
  switch(s.phase) {
    case 'scouting':return request('scout');
    case 'selecting':return request('select',{papers:s.literature.cards});
    case 'inspecting':{
      const url=s.alternatives[s.baseIndex].url;
      if(!s.target.allowGithub && !s.target.repositories.some(x=>x.url===url))
        return switchBase(s,'没有相应的本地代码且未授权下载') || null;
      return experiment({type:'inspect',url},s.target.seconds);
    }
    case 'preparing':return request('prepare',planData(s));
    case 'reproducing':return experiment(jobSpec(root,s,'baseline'),s.target.seconds);
    case 'round':{
      if(!beginRound(s))return null;
      s.roundCount=generationCount(s);
      s.feedbackFile=feedback(root,s);
      s.proposals=[];
      s.generatorIndex=0;
      s.phase='generating';
      return null;
    }
    case 'generating':{
      if(s.generatorIndex>=s.workers.generators.length) {
        if(new Set(s.proposals.map(p=>p.model)).size<2)
          return stop(s,'generation','本轮未获得至少两个不同模型的有效原稿，已保留原始输出和错误');
        s.phase='merging';return null;
      }
      // Send only a short diagnostic for another direction, never other
      // candidates' briefs or private reviewer votes. Keep the parent in metadata.
      const prior=s.workers.history?s.candidates.filter(c=>c.round===s.round-1 &&
        (['unsupported','inconclusive'].includes(c.status) && c.diagnosis?.revision || c.status==='overlap')):[];
      const route=prior.length?prior[s.generatorIndex%prior.length]:null;
      const guidance=route?(route.status==='overlap'?
        '已有相近机制，请改换干预或明确新边界。'+clip(route.novelty?.reason||route.title):
        '上一轮诊断与待检验方向。'+clip(route.diagnosis.scope)+' · '+clip(route.diagnosis.revision)):null;
      return {...request('diverge'),index:s.generatorIndex,agent:s.workers.generators[s.generatorIndex],
        ...(route?{parent:route.id,guidance:guidance.replace(/\bidea_\d+\b/gi,'先前候选')}:{})};
    }
    case 'merging':return request('merge',{proposals:s.proposals.map(({key,title,body})=>({key,title,body}))});
    case 'screening':{
      const round=s.candidates.filter(c=>c.round===s.round);
      if(s.screenIndex>=round.length){
        s.queue=rankQueue(round,s);
        if(round.length && round.every(i=>i.status==='unverified'))return stop(s,'novelty_unknown','查新证据不足，未派发候选实验，请核对检索渠道。');
        s.queueIndex=0;
        s.focus=null;
        s.phase='queue';
        return null;
      }
      const idea=round[s.screenIndex];
      requireThat(evidenceValid(root,s,idea),'评审前工单版本已变化','EVIDENCE_CHANGED');
      s.focus=idea.id;
      return {...request('review',{},s.workers.reviewCalls),idea:{id:idea.id,brief:idea.brief}};
    }
    case 'checking':
      requireThat(evidenceValid(root,s,current),'查新前工单版本已变化','EVIDENCE_CHANGED');
      return {...request('novelty'),idea:{id:current.id,brief:current.brief},
        searchRetry:current.searchAttempts?.length||0};
    case 'queue':{
      if(s.queueIndex>=s.queue.length) {
        s.focus=null;s.phase='round';
        return null;
      }
      if(s.policy?.adaptive && s.queue.length-s.queueIndex>1){
        const ids=new Set(s.queue.slice(s.queueIndex));
        const active=rankQueue(s.candidates.filter(c=>ids.has(c.id)),s);
        s.queue.splice(s.queueIndex,s.queue.length,...active);
        if(!active.length){s.focus=null;s.phase='round';return null;}
      }
      const selected=s.queue[s.queueIndex++];
      const idea=s.candidates.find(c=>c.id===selected);
      requireThat(idea,'队列中缺少候选 '+selected);
      if(!assessNovelty(idea.novelty,s.policy).eligible){
        nextIdea(s,idea,'缺少完整的查新证据','unverified');return null;
      }
      const left=remaining(s);
      // Do not admit an unaffordable trial when a cheaper one is still queued.
      const duration=idea.estimatedSeconds*1000;
      if(duration>left.wallMs||duration*s.target.devices.length>left.gpuMs) {
        nextIdea(s,idea,'当前余额不足以启动初验','unaffordable');return null;
      }
      s.focus=idea.id;
      idea.repairs=0;
      s.phase='implementing';
      return null;
    }
    case 'implementing':{
      requireThat(evidenceValid(root,s,current),'实现前证据变化','EVIDENCE_CHANGED');
      const p=stepProtocol(root,s);
      if(!nextCondition(p,s.holdouts))return stop(s,'holdouts','已登记的独立复验工况用尽。请在新任务验收前准备额外工况。');
      return request('implement',{brief:readText(root,current.brief),base:p.base,metric:p.metric,
        protocol:p.protocol,files:s.source.files,fields:s.baseline.fields,diagnostics:s.baseline.diagnostics,
        editable:s.source.editable||[],frozenChecks:current.plan?readJSON(root,current.plan).checks:undefined,diagnostic:current.diagnostic});
    }
    case 'trial':
    case 'replica':{
      requireThat(evidenceValid(root,s,current),'实验前证据变化','EVIDENCE_CHANGED');
      return experiment(jobSpec(root,s,s.phase,current),current.estimatedSeconds);
    }
    case 'diagnosing':
      return request('diagnose',{title:current.title,brief:readText(root,current.brief),reason:current.reason,
        initial:current.trial?.measurement,verification:current.replica?.measurement});
    default:throw new Error('未知任务阶段 '+s.phase);
  }
}

function takeMerge(root,s,response) {
  const result=compileCandidates(root,s,response);
  note(s,'发散 '+s.proposals.length+' 条，生成 '+result.ids.length+' 张工单，未采用 '+result.rejected.length+' 条');
  s.rounds.push({round:s.round,rejected:result.rejected,ids:result.ids});
  s.proposals=[];
  s.screenIndex=0;
  s.phase='screening';
}

export function failure(root,s,req,reason,reply) {
  const why=clip(reason);
  note(s,'步骤 '+req.kind+' 未完成 · '+why);
  const idea=locate(s);
  if(req.kind==='inspect')return switchBase(s,why);
  if(req.kind==='prepare'||req.kind==='baseline'){
    if(s.baseRepairs<s.maxRepairs){
      s.baseRepairs++;s.lastFailure=why;s.phase='preparing';
      return;
    }
    return switchBase(s,why);
  }
  if(req.kind==='diverge'){s.generatorIndex++;return;}
  if(req.kind==='merge')return takeMerge(root,s,{groups:[]});
  if(req.kind==='review'){
    idea.review={score:null,error:why};
    s.phase='checking';return;
  }
  if(req.kind==='novelty'){
    idea.novelty={risk:'unknown',reason:why};
    if(retrySearch(root,s,idea,reply))return;
    if(reply)idea.refs.push(reply);
    return nextScreen(s,idea);
  }
  if(req.kind==='diagnose'){s.phase='queue';return;}
  if(idea&&['implement','trial','replica'].includes(req.kind)){
    // A changed program may never inherit a prior verification. After a replica
    // has been exposed, new implementation work requires new holdout conditions.
    if(req.kind!=='replica'&&idea.repairs<s.maxRepairs){
      idea.repairs++;idea.diagnostic=why;s.phase='implementing';
      return;
    }
    return nextIdea(s,idea,why);
  }
  stop(s,'technical',why);
}

function summarizeBaseline(rows,m,fields) {
  const aggregate=(list,field)=>Number((list.reduce((sum,r)=>sum+Number(r[field]),0)/list.length).toPrecision(6));
  const groups=new Map();
  for(const row of rows) {
    const label=row.group;
    if(typeof label!=='string' || !/^[\p{L}\p{N} _.-]{1,36}$/u.test(label))continue;
    if(!groups.has(label) && groups.size<64)groups.set(label,[]);
    groups.get(label)?.push(row);
  }
  const poorest=[...groups].filter(([,rs])=>rs.length>=5)
    .map(([group,rs])=>({group,n:rs.length,mean:aggregate(rs,m.field)}))
    .sort((a,b)=>m.goal==='max'?a.mean-b.mean:b.mean-a.mean).slice(0,5);
  return {rows:rows.length,means:Object.fromEntries(fields.slice(0,24).map(f=>[f,aggregate(rows,f)])),poorest};
}

function baselineReport(root,s,result,receipt,ref,req) {
  verifyExecution(s,receipt,req.spec,result);
  const b=s.alternatives[s.baseIndex], p=stepProtocol(root,s);
  const rows=result.arms.base;
  const measured=measure(rows,rows,p.metric);
  requireThat(measured.evidence.complete,'基线评分器缺少真实样本特征或样本有重复');
  if(p.mode==='seed')requireThat(measured.evidence.seedUsed===p.trial.seed&&measured.evidence.draws.length,'缺少实际生效的种子和采样轨迹');
  const fields=observedFields(rows,p.metric);
  requireThat(fields.length,'缺少可检验机制的辅助读数，须在验收前固定评分程序');
  const diagnostics=summarizeBaseline(rows,p.metric,fields);
  const value=measured.a;
  requireThat(measured.items>=p.metric.minItems,'基线复现独立样本不足');
  requireThat(Number.isFinite(value),'没有可用的基线读数');
  const diff=value-b.reference;
  requireThat(Math.abs(diff)<=b.tolerance,'基线超出容差，实测 '+value+'，参考 '+b.reference+' ± '+b.tolerance);
  const dir='baselines/auto-'+s.id.slice(0,12)+'-'+(s.baseIndex+1);
  const bb=[
    '# 已复现对照 · '+b.paperId,
    '主指标 '+p.metric.field+' = '+value+' '+p.metric.unit+'，所用解释器 '+s.target.interpreter+'。独立样本数 '+measured.items+'。',
    '对照方法 '+b.method,'测量规则 '+JSON.stringify(p.metric),'数据和协议 '+p.protocol,
    '基线辅助读数均值与表现最弱的分组（原始单位，分组至少 5 项） '+JSON.stringify(diagnostics),
    '仅允许改变研究假设中的单个因素，所有评测条件、比较单位和约束必须与复现实验相同。复验采用独立工况。'
  ].join('\n')+'\n';
  const repro=[
    '# 自动复现记录 · '+b.paperId,'','## 0. 来源',b.source,b.url+' · '+s.source.commit,
    '## 1. 环境',s.target.image+' · '+s.target.interpreter,'## 2. 数据与证据',ref.file+' · '+ref.sha,
    '作业 '+receipt.id+' · '+measured.items+' 项','## 3. 关键指标',
    '| metric | 论文声称 | 我复现 | 容差 | 偏差 |','| --- | --- | --- | --- | --- |',
    '| '+p.metric.field+' | '+b.reference+' | '+value+' | '+b.tolerance+' | '+diff+' |',
    '## 4. 人工验收','SIGNOFF: PENDING',''
  ].join('\n');
  const refs=[receipt.request,ref,s.protocol,s.source.ref,s.literature.ref,writeArtifact(root,dir+'/BRIEF_BLOCK.md',bb),writeArtifact(root,dir+'/REPRO.md',repro)];
  s.baseline={...b,dir,id:receipt.id,metric:p.metric,value,diff,items:measured.items,protocolRef:s.protocol,
    mode:p.mode,registeredConditions:1+p.extraReplicas.length,diagnostics,fields,sampleSha:measured.evidence.sampleSha,result:ref,
    independence:p.independence,protocol:p.protocol,refs,image:result.image,commit:s.source.commit};
  s.phase='awaiting_baseline';
  note(s,'基线已复现，请人工核对并决定是否采用');
}

export function acceptBaseline(root,s,approved,{recover=false}={}) {
  requireThat(s.phase==='awaiting_baseline'&&s.baseline,'当前没有待验收基线');
  const b=s.baseline;
  const recovery=baselineRecovery(root,s);
  const refsValid=verifyRefs(root,b.refs);
  requireThat(refsValid || (recover && recovery?.recoverable),'复现证据在审阅后发生变化，须重新核对','EVIDENCE_CHANGED');
  if(!approved){
    if(!refsValid){
      requireThat(recover===true && recovery?.recoverable,'复现证据在审阅后发生变化，须人工核对恢复拒绝','EVIDENCE_CHANGED');
      const file=b.dir+'/REPRO.md';
      const raw=readText(root,file);
      requireThat(raw.endsWith('SIGNOFF: PASS\n'),'基线复现记录签字状态异常','EVIDENCE_CHANGED');
      const pendingText=recovery.pendingText || raw.replace(/SIGNOFF: PASS\n$/,'SIGNOFF: PENDING\n');
      const restored=writeArtifact(root,file,pendingText,{replace:true});
      const audit={at:Date.now(),action:'reject-recover',baselineId:b.id,dir:b.dir,paperId:b.paperId,
        priorRevision:s.revision,confirm:sha(b.refs),rejectedSignedRef:recovery.signedRef,restoredRef:restored,
        reason:'人工核对后拒绝不一致的已签字基线，恢复为未签字状态'};
      s.baselineRejections ||= [];
      s.baselineRejections.push(audit);
      switchBase(s,'人工拒绝恢复已签字基线');
      return;
    }
    switchBase(s,'人工未采用该基线');return;
  }
  const file=b.dir+'/REPRO.md';
  const raw=readText(root,file);
  let signedRef=null;
  if(raw.endsWith('SIGNOFF: PASS\n')){
    requireThat(recover===true,'基线复现记录已签字但任务仍待验收，属于不一致状态；须人工确认后使用恢复验收','EVIDENCE_CHANGED');
    requireThat(recovery?.recoverable,'基线签字漂移无法自动核对，须人工检查证据','EVIDENCE_CHANGED');
    signedRef=recovery.signedRef;
    b.refs=b.refs.map(x=>x.file===file?signedRef:x);
    const check=checkAnchor(root,b.dir);
    requireThat(check.ok,check.stderr);
  } else {
    requireThat(raw.endsWith('SIGNOFF: PENDING\n'),'基线验收状态异常');
    const signedText=raw.slice(0,-'PENDING\n'.length)+'PASS\n';
    const precheck=checkAnchor(root,b.dir,{reproTextOverride:signedText});
    requireThat(precheck.ok,precheck.stderr,'EVIDENCE_CHANGED');
    const oldRefs=b.refs.map(x=>({...x}));
    try {
      signedRef=writeArtifact(root,file,signedText,{replace:true});
      b.refs=b.refs.map(x=>x.file===file?signedRef:x);
      const post=checkAnchor(root,b.dir);
      requireThat(post.ok,post.stderr,'EVIDENCE_CHANGED');
    } catch(e) {
      try { writeArtifact(root,file,raw,{replace:true}); } catch {}
      b.refs=oldRefs;
      throw e;
    }
  }
  s.accepted={at:Date.now(),baselineId:b.id,sha:sha(b.refs)};
  s.phase='round';
  note(s,'用户已验收基线 '+b.paperId);
}

function implement(root,s,idea,data,ref) {
  requireThat(!data.unavailable,clip(data.unavailable));
  const p=stepProtocol(root,s);
  const candidate=variant(p.base,s.source,s.target,data.edits);
  const ablation=variant(p.base,s.source,s.target,data.ablationEdits);
  requireThat(candidate.methodSha!==ablation.methodSha,'必须提供不同的干预与消融实现');
  requireThat([data.mechanism,data.fixed,data.falsifier,data.ablation].every(x=>typeof x==='string'&&clip(x)),'未明确实验条件、机制、消融和反例');
  const fields=s.baseline.fields;
  const checks=prepareChecks(data.checks,fields,p.metric);
  const prior=idea.plan?readJSON(root,idea.plan):null;
  if(prior)requireThat(canonicalHash(prior.checks)===canonicalHash(checks),
    '技术修复不可改变已预注册的机制判据，请另开候选');
  const folder=jobDir(s.topic)+'/'+idea.id+'/v'+(idea.repairs+1);
  const replica=prior?.replica||nextCondition(p,s.holdouts);
  if(!replica)return stop(s,'holdouts','已登记的独立复验工况用尽。请在新任务验收前准备额外工况。');
  const plan={version:validationVersion,metric:p.metric,trial:p.trial,replica,mode:p.mode,independence:p.independence,
    baselineId:s.baseline.id,base:sha(p.base),methodSha:candidate.methodSha,ablationSha:ablation.methodSha,scorer:sha(p.scorer),
    policySha:sha(s.policy),fields,checks,ablation:clip(data.ablation),mechanism:clip(data.mechanism),fixed:clip(data.fixed),
    falsifier:clip(data.falsifier),image:s.target.image,commit:s.source.commit,assets:s.target.assets,code:ref,codeFirst:prior?.codeFirst||ref};
  const patch=writeArtifact(root,folder+'/patch.json',{candidate:data.edits,ablation:data.ablationEdits});
  const method=writeArtifact(root,folder+'/method.json',{candidate,ablation});
  const protocol=writeArtifact(root,folder+'/plan.json',plan);
  idea.method=method;
  idea.plan=protocol;
  idea.patch=patch;
  idea.refs.push(ref,patch,method,protocol);
  idea.status='implemented';
  s.phase='trial';
}

function evaluate(root,s,idea,req,output,receipt,ref) {
  const plan=readJSON(root,idea.plan);
  verifyExecution(s,receipt,req.spec,output);
  const measurement=measureExperiment(output.arms,plan,req.kind);
  if(req.kind==='trial') {
    requireThat(Math.abs(measurement.a-s.baseline.value)<=s.baseline.tolerance,'初验对照偏离已验收基线，须核对样本与评测器');
    requireThat(measurement.evidence.sampleSha===s.baseline.sampleSha,'初验与已验收基线样本不同');
  }
  const dir=jobDir(s.topic)+'/'+idea.id+'/v'+(idea.repairs+1)+'/'+req.kind;
  const readouts=Object.entries(output.arms).map(([key,rows])=>writeArtifact(root,dir+'/'+key+'.jsonl',
    rows.map(row=>JSON.stringify(row)).join('\n')+'\n'));
  const summary=writeArtifact(root,dir+'/measurement.json',measurement);
  idea.refs.push(receipt.request,ref,...readouts,summary);
  const run={condition:req.kind,jobId:receipt.id,methodSha:plan.methodSha,planSha:idea.plan.sha,mode:plan.mode,
    seed:plan[req.kind].seed,inputSha:sha(plan[req.kind]),resultSha:canonicalHash(output.arms),
    measurement:compactReadout(measurement),ref,readouts,summary};
  idea[req.kind]=run;
  if(req.kind==='replica'){
    const reservation=s.holdouts.find(h=>h.id===receipt.id);
    requireThat(reservation && reservation.idea===idea.id,'复验未预留','EVIDENCE_CHANGED');
    reservation.summary=summary;
  }
  const conclusion=compareRuns(root,s,idea);
  idea.status=conclusion.status;
  idea.reason=conclusion.reason;
  note(s,idea.id+' · '+req.kind+' · '+conclusion.reason);
  if(req.kind==='trial' && conclusion.status==='awaiting_replication'){
    if(s.holdouts.some(x=>x.inputSha===canonicalHash(plan.replica))) {
      nextIdea(s,idea,'复验条件已用于其他候选，未签发可靠结论','inconclusive');
      return;
    }
    s.phase='replica';
  } else if(conclusion.status==='reliable'){
    // Rebuild every arm from the original method, frozen conditions and receipts.
    try {
      s.winners.push(idea.id);
      requireThat(auditCandidate(root,s,idea).canGo,'独立审计未通过','EVIDENCE_CHANGED');
    }catch(error){
      s.winners=s.winners.filter(id=>id!==idea.id);
      idea.status='stale';idea.reason=clip(error.message);
      return stop(s,'evidence',idea.reason);
    }
    s.winner=s.winners[0];
    if(s.winners.length>=s.policy.topK){
      s.phase='awaiting_verdict';
      s.finishedAt=Date.now();
      note(s,'已停止新派工，等待人工终裁');
    }else{
      note(s,'已验证 '+s.winners.length+'/'+s.policy.topK+' 个候选，按剩余预算继续');
      s.phase='queue';
    }
  } else {
    if(conclusion.status==='awaiting_replication')idea.status='inconclusive';
    s.phase='diagnosing';
  }
}

export function success(root,s,req,data,receipt,ref) {
  const idea=locate(s);
  switch(req.kind){
    case 'scout':
      s.literature=data;
      s.phase='selecting';
      break;
    case 'select':{
      const shortlist=selectBaselines(data,s.literature.cards,s.target.seconds);
      s.alternatives=shortlist.alternatives;
      s.exclusions=shortlist.rejected;
      s.selectionRef=ref;
      if(!s.alternatives.length) return stop(s,'baselines','未找到满足权限、资料与预算要求的可比基线');
      s.baseIndex=0;
      s.baseRepairs=0;
      s.phase='inspecting';
      break;
    }
    case 'inspect':
      requireThat(data.commit && data.treeSha && data.url===s.alternatives[s.baseIndex].url,'缺少源码版本或来源不一致');
      s.source={id:receipt.id,...data,ref};
      s.phase='preparing';
      break;
    case 'prepare':{
      const protocol=asProtocol(data,s.metric);
      s.protocol=writeArtifact(root,jobDir(s.topic)+'/protocol-'+receipt.id+'.json',protocol);
      s.phase='reproducing';
      break;
    }
    case 'baseline':
      baselineReport(root,s,data,receipt,ref,req);
      break;
    case 'diverge':
      s.proposals.push(...data.proposals);
      s.generatorIndex++;
      break;
    case 'merge':
      takeMerge(root,s,data);
      break;
    case 'review':
      idea.review=data;
      idea.refs.push(...data.refs);
      s.phase='checking';
      break;
    case 'novelty':
      idea.novelty={...data,receipt:ref};
      if(retrySearch(root,s,idea,ref))break;
      idea.refs.push(data.ref,ref);
      nextScreen(s,idea);
      break;
    case 'implement':implement(root,s,idea,data,ref);break;
    case 'trial':
    case 'replica':evaluate(root,s,idea,req,data,receipt,ref);break;
    case 'diagnose':
      idea.diagnosis={cause:clip(data.cause),scope:clip(data.scope),revision:clip(data.revision)};
      idea.refs.push(ref);
      s.phase='queue';
      break;
    default:throw new Error('未知执行结果类型');
  }
}
