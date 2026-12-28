import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { jobDir,reference,readText,writeArtifact,checkedPath,evidenceValid,evidenceId,sha,requireThat,verifyRefs,evidenceView } from './store.mjs';
import { describeChecks } from '../experiment-checks.mjs';
import { auditCandidate,checkGo,decisionMatches,verifyBaseline,verifyLedger,validationVersion,baselineRecovery } from './proof.mjs';
import { remaining,reconcileToken } from './ledger.mjs';
import {formatBilling,summarizeBilling} from './billing.mjs';
import { maskSecrets } from '../validators.mjs';

export const phases={
  preview:'等待总预算授权',scouting:'检索论文',selecting:'精读与选择基线',inspecting:'检查公开实现',
  preparing:'编写复现程序',reproducing:'运行基线',awaiting_baseline:'等待人工验收基线',round:'准备下一轮',
  generating:'多模型独立发散',merging:'合并机制与拆单',screening:'独立盲审',checking:'定向查新',queue:'安排试验',
  implementing:'生成候选补丁',trial:'运行初验',replica:'独立复验',diagnosing:'分析失败条件',
  awaiting_verdict:'等待人工终裁',stopped:'已停止',decided:'裁决已记录'
};
export const labels={
  reliable:'可靠候选',unsupported:'未支持假设',inconclusive:'证据不足',awaiting_replication:'初验达标，尚未复验',
  unverified:'查新证据不足',overlap:'重合风险高',historical:'旧版记录，需重新验证',technical:'技术失败',screened:'待试验',unreviewed:'待评审',implemented:'待初验',unaffordable:'剩余资源不足',stale:'证据失效'
};
const round = value=>value==null?'未知':Number(value.toFixed(5));
const esc = s=>maskSecrets(String(s??'—')).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  .replace(/[\r\n\t]+/g,' ').replace(/\|/g,'&#124;').replace(/([\[\]!`*])/g,'\\$1');
const compactMeasurement=m=>m&&({...m,paired:undefined});

export function summary(root,state) {
  const b=state.baseline,view=evidenceView(root);
  const left=remaining(state,state.finishedAt || state.stop?.at || Date.now());
  const candidates=state.candidates.map(c=>{
    const verdict='ideas/'+state.topic+'/verdict-'+c.id+'.md';
    const audit=c.status==='reliable'?checkGo(view,state,c):null;
    const decision=state.decisions?.[c.id] || (state.decision?.idea===c.id?state.decision:null);
    const valid=(audit?audit.canGo:evidenceValid(view,state,c)) && decisionMatches(view,state,c,decision)
      && (state.decision?.idea!==c.id || decisionMatches(view,state,c,state.decision));
    const status=state.validationVersion!==validationVersion && c.status==='reliable'?'historical':valid?c.status:'stale';
    return {id:c.id,title:c.title,round:c.round,status,label:labels[status]||status,priority:c.priority,
      score:c.review?.score,risk:c.novelty?.risk||'unknown',queueReason:c.queueReason,ranking:c.ranking,
      novelty:c.novelty,screening:c.screening,canGo:Boolean(valid&&audit?.canGo&&(!decision||decision.verdict==='go')),
      decision:valid?decision:null,
      reason:valid?c.reason:(audit&&!audit.canGo?audit.reason:'证据或裁决缺失、版本变化，请暂停核对'),brief:c.brief,diagnosis:c.diagnosis,
      evidenceSha:evidenceId(state,c),valid,verdictSha:fs.existsSync(checkedPath(root,verdict))?reference(root,verdict).sha.slice(0,12):'',
      trial:compactMeasurement(c.trial?.measurement),replica:compactMeasurement(c.replica?.measurement),
      sources:c.sources,parents:c.parents||[],searchAttempts:c.searchAttempts||[],mergeReason:c.mergeReason,references:c.refs,closest:c.novelty?.closest};
  });
  const decision=state.decision&&candidates.some(c=>c.id===state.decision.idea&&c.decision)?state.decision:null;
  const drift=Boolean((state.decision&&!decision)||(b&&!verifyRefs(view,b.refs))||candidates.some(c=>!c.valid));
  const winners=(state.winners||[]).filter(id=>candidates.some(c=>c.id===id&&c.canGo));
  const winner=winners.includes(state.decision?.idea)?state.decision.idea:winners[0];
  const rationale=state.paused?'已暂停新派工。继续前将核对未结算操作。':drift?'证据发生变化，须重新核对。':
    state.decision?'已记录人工决定 '+state.decision.verdict.toUpperCase()+'，未启动正式实验。':
    winner?winners.join('、')+' 初验及独立复验均达标。'+(state.stop?state.stop.message+'，等待人工裁决。':
      state.phase==='awaiting_verdict'?'等待人工裁决。':'继续寻找候选，目标 '+state.policy.topK+' 个。'):
    state.stop?'本轮没有可靠候选。'+state.stop.message:
    state.pending?.diagnostic?'执行结果待核对 · '+state.pending.diagnostic:phases[state.phase];
  return {topic:state.topic,id:state.id,direction:state.direction,phase:state.phase,phaseLabel:phases[state.phase],
    revision:state.revision,paused:Boolean(state.paused),pending:state.pending||null,planSha:state.planSha,
    rationale,winner,winners,drift,limits:state.limits,policy:state.policy,validationVersion:state.validationVersion,usage:state.usage,remaining:left,round:state.round,workers:state.workers,
    createdAt:state.createdAt,updatedAt:state.updatedAt,authorization:state.authorization,
    target:state.target,metric:state.metric,exclusions:state.exclusions,
    pricing:state.pricing,billing:summarizeBilling(state.receipts),
    baseline:b?{...b,confirm:sha(b.refs),signed:Boolean(state.accepted),valid:verifyRefs(view,b.refs),recoverable:Boolean(!verifyRefs(view,b.refs)&&baselineRecovery(view,state)?.recoverable)}:null,
    candidates,stop:state.stop,decision,events:state.history.slice(-12),
    reconciliations:state.reconciliations||[],holds:state.holds||[],
    reconcile:state.pending?.request?.sha&&state.pending?.id?{
      job:state.pending.id,key:state.pending.key,request:state.pending.request.sha,requestFile:state.pending.request.file,
      revision:state.revision,deadline:state.pending.deadline,
      zeroConfirm:reconcileToken(state,state.pending,'zero'),unknownConfirm:reconcileToken(state,state.pending,'unknown'),
      note:'仅在人工重新查询并核对未提交证据后使用 zero；本次查询明确返回 running 时禁止人工结案（zero/unknown 均拒绝）并保留待结算与预留；其余确实查不到结果、查询失败或曾运行但当前失联的情况只能显式 unknown 保守关闭并永久占用原预留。'
    }:null,
    report:jobDir(state.topic)+'/report.md',handoff:decision?.verdict==='go' && winners.includes(decision.idea) && fs.existsSync(checkedPath(root,jobDir(state.topic)+'/handoff/manifest.json'))?jobDir(state.topic)+'/handoff':null};
}

export function renderReport(root,state) {
  const s=summary(root,state), {limits:l,usage:u,baseline:b,remaining:r}=s;
  const lines=[
    '# '+esc(s.direction),'','**'+esc(s.rationale)+'**','',
    '课题 '+s.topic+' · 版本 '+s.revision+' · '+s.phaseLabel+' · 第 '+s.round+'/'+l.rounds+' 轮',
    s.policy?'目标 '+s.policy.topK+' 个 · 达标 '+s.winners.length+' 个 · 查新最低置信度 '+s.policy.minConfidence+' · 三臂实测后独立复验':'历史计划，缺少新版验证条款',
    '',
    '模型派工 '+(u?.modelCalls||0)+' / '+l.modelCalls+' 次 · GPU '+round((u?.gpuMs||0)/3600000)+' / '+l.gpuHours+' 卡时 · 剩余总时间 '+round(r.wallMs/60000)+' 分钟',
    '未结算预留 '+(s.pending?.calls||0)+' 次模型调用、'+round((s.pending?.gpuMs||0)/3600000)+' 卡时。',
    ...((s.reconciliations||[]).length?['人工结案 '+(s.reconciliations||[]).length+' 项：'+
      (s.reconciliations||[]).map(r=>r.jobId+' · '+(r.mode==='zero'?'确认未提交零用量':'用量未知·永久占用 '+round((r.reservation?.gpuMs||0)/3600000)+' 卡时')).join('；')]:[]),
    formatBilling(s.billing)+'。不同币种分别列示，未合并为账单。',
    '',
    '## 对照与复验','',
  ];
  if(b)lines.push(esc(b.paperId)+' · '+esc(b.metric.field)+' · 论文 '+b.reference+' '+esc(b.metric.unit)+' · 实测 '+b.value+' '+esc(b.metric.unit)+
    ' · 偏差 '+round(b.diff)+' · 容差 ±'+b.tolerance+' · '+(!b.valid?'证据变化':b.signed?'已验收':'待验收'),'',
    '比较范围 '+esc(b.protocol)+'。独立复验依据 '+esc(b.independence),'');
  else lines.push('尚无已复现基线。','');
  lines.push('| 候选 | 阶段 | 对照 | 实验 | 消融 | 差异 | 独立单位 | 约束 | 结论 |','| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for(const c of s.candidates){
    if(!c.trial)lines.push('| '+c.id+' | 尚无可用初验 | — | — | — | — | — | — | '+c.label+' |');
    for(const [stage,m] of [['初验',c.trial],['复验',c.replica]]){
      if(!m)continue;
      const unit=esc(m.metric.unit);
      const guard=m.constraints.map(g=>esc(g.field)+' '+g.b+' '+esc(g.unit)+(g.satisfied?' 达标':' 超限')).join('，')||'无附加约束';
      lines.push('| '+c.id+' | '+stage+' | '+m.a+' '+unit+' | '+m.b+' '+unit+' | '+(m.ablation?.control!=null?m.ablation.control+' '+unit:'—')+' | '+(m.change===null?'不可计算':round(m.change)+' '+esc(m.changeUnit))+
        ' | '+m.items+' | '+guard+' | '+esc(!c.valid?'已失效':m.reason)+' |');
    }
  }
  if(!s.candidates.length)lines.push('| — | 未生成候选 | — | — | — | — | — | — | — |');
  if(s.candidates.some(c=>c.parents.length)){
    lines.push('','### 方案演进','','| 轮次 | 候选 | 发散参考 | 当前状态 |','| --- | --- | --- | --- |');
    for(const c of s.candidates)lines.push('| '+c.round+' | '+c.id+' · '+esc(c.title)+' | '+(c.parents.join('、')||'基线与文献')+' | '+esc(c.label)+' |');
  }
  lines.push('','## 证据与失败分支','');
  if (b) lines.push('- '+esc(b.source)+' · '+esc(b.url)+' · 版本 '+esc(b.commit)+' · '+esc(b.dir)+'/REPRO.md');
  for(const x of s.exclusions||[])lines.push('- 换选 '+esc(x.paperId)+' · '+esc(x.reason));
  for (const c of s.candidates) {
    lines.push('','<details><summary>'+c.id+' · '+esc(c.title)+' · '+c.label+'</summary>','',
      esc(c.reason || c.queueReason || '尚未获得结论'),'',...(c.queueReason&&c.reason!==c.queueReason?[esc(c.queueReason),'']:[]),
      '原稿 '+c.sources.map(x=>esc(x.model)+' / '+esc(x.id)+' / '+esc(x.source)).join('，')+'。'+esc(c.mergeReason),'');
    if(c.parents.length)lines.push('本次发散参考了 '+esc(c.parents.join('、'))+' 的诊断。','');
    for(const entry of c.searchAttempts)lines.push('- 查新补证 · '+esc(entry.diagnostic));
    if(c.novelty)lines.push('查新 '+esc(c.risk)+' · 置信度 '+esc(c.novelty.confidence)+' · 来源 '+esc(c.novelty.sources?.join('、'))+
      ' · 检索式 '+esc(c.novelty.queries?.join(' / '))+'。'+esc(c.novelty.reason||c.novelty.note),'');
    for(const work of c.closest||[])lines.push('- '+esc(work.title)+' · '+esc(work.url_or_arxiv||work.url||work.doi)+' · '+esc(work.overlap)+' · '+esc(work.difference),'');
    if(c.ranking)lines.push('排序方案 '+esc(c.ranking.preset)+' · 权重 '+esc(JSON.stringify(c.ranking.weights))+' · 分项 '+esc(JSON.stringify(c.ranking.factors)),'');
    for(const [stage,m] of [['初验',c.trial],['复验',c.replica]])if(m?.mechanism)lines.push(stage+' · '+esc(describeChecks(m))+
      ' · 消融组 '+esc(m.ablation.control)+' '+esc(m.metric.unit)+' · 样本指纹 '+esc(m.evidence?.sampleSha?.slice(0,12)),'');
    if(c.decision)lines.push('人工决定 '+c.decision.verdict.toUpperCase()+' · '+esc(c.decision.reason||'未填写备注'),'');
    if(c.diagnosis)lines.push('失效范围 '+esc(c.diagnosis.scope)+'。后续方向 '+esc(c.diagnosis.revision),'');
    if(c.trial?.subset)lines.push('合规覆盖 '+round(c.trial.subset.coverage*100)+'% · 同题对照 '+c.trial.subset.a+' → '+c.trial.subset.b,'');
    for(const ref of c.references)lines.push('- '+esc(ref.file)+' · '+ref.sha.slice(0,12));
    lines.push('','</details>','');
  }
  lines.push('','<details><summary>作业、费用与复算入口</summary>','',
    '单次派工按执行位调用数计量。日志、请求与结果可按作业号在 '+jobDir(s.topic)+'/operations 查阅，权重与大文件保留在远端。',
    '可核对 token 拆分（仅含回传该字段的请求） · 输入 '+s.billing.knownInput+' · 输出 '+s.billing.knownOutput+' · 输入中缓存 '+s.billing.knownCached,
    '费用表见 '+jobDir(s.topic)+'/costs.json。按卡时估价包含分配时段内的非计算开销。','');
  for(const g of s.billing.byModel)lines.push('- '+esc(g.model)+' · '+g.tokenCalls+'/'+g.calls+' 次有用量 · '+(g.tokenCalls?g.knownTokens:'未知')+' token · 回报 '+esc(JSON.stringify(g.reported))+' · 估算 '+esc(JSON.stringify(g.estimated)));
  lines.push('');
  for(const row of state.receipts||[]) lines.push('- '+row.key+' · '+row.id+' · '+row.status+' · '+row.calls+' 次 · '+round(row.gpuMs/3600000)+' 卡时 · '+row.elapsedMs+' ms');
  lines.push('','复算已有结果 · `research-dispatch auto verify --topic '+s.topic+'`','','</details>','');
  return lines.join('\n');
}
function costReport(state){
  return {version:state.revision,pricing:state.pricing,summary:summarizeBilling(state.receipts),
    operations:(state.receipts||[]).map(({key,id,status,calls,gpuMs,billing})=>({key,id,status,calls,gpuMs,billing})),
    reconciliations:state.reconciliations||[],holds:state.holds||[]};
}
export function saveReport(root,state) {
  writeArtifact(root,jobDir(state.topic)+'/report.md',renderReport(root,state),{replace:true});
  if(state.validationVersion===validationVersion)writeArtifact(root,jobDir(state.topic)+'/costs.json',costReport(state),{replace:true});
}
export function verifyTask(root,s) {
  const checks=[];
  const view=evidenceView(root);
  const billing=verifyLedger(view,s);
  const baseline=s.baseline?verifyBaseline(view,s):null;
  for (const c of s.candidates) {
    const audited=auditCandidate(view,s,c,baseline);
    requireThat(decisionMatches(root,s,c,s.decisions?.[c.id]),'裁决文件缺失或已改变 · '+c.id,'EVIDENCE_CHANGED');
    checks.push(...audited.checks);
  }
  if(s.decision)requireThat(decisionMatches(root,s,s.candidates.find(c=>c.id===s.decision.idea),s.decision),'终裁已变化','EVIDENCE_CHANGED');
  for(const id of s.winners||[])requireThat(s.candidates.some(c=>c.id===id&&c.status==='reliable'),'候选清单有误');
  return {ok:true,topic:s.topic,checks,billing};
}

export function candidateDetails(root,state,ideaId,expected) {
  const c=state.candidates.find(x=>x.id===ideaId);
  requireThat(c && evidenceId(state,c)===expected && evidenceValid(root,state,c),
    '该版本实验材料已经改变，请重新核对','EVIDENCE_CHANGED');
  const patch=c.patch?JSON.parse(readText(root,c.patch.file)):[];
  const entries=Array.isArray(patch)?patch:['candidate','ablation'].flatMap(arm=>patch[arm].map(x=>({...x,arm})));
  const diff=entries.map(x=>[(x.arm==='ablation'?'消融':'候选')+' · '+(x.scope==='repo'?'来源仓库':'方法程序'),'--- '+x.file,'+++ '+x.file,
    ...x.before.split('\n').map(l=>'- '+l), ...x.after.split('\n').map(l=>'+ '+l)].join('\n')).join('\n');
  const jobs=[c.trial,c.replica].filter(Boolean).map(r=>{
    const data=JSON.parse(readText(root,r.ref.file));
    const record=state.receipts.find(row=>row.id===r.jobId);
    return {phase:r.condition,id:r.jobId,elapsedMs:record?.elapsedMs,gpuMs:record?.gpuMs,
      logs:(data.logs||[]).map(x=>maskSecrets([x.program,x.code,x.stderr].join(' '))).join('\n').slice(-6500),
      files:r.readouts,formula:r.measurement.metric};
  });
  return {evidenceSha:expected,brief:maskSecrets(readText(root,c.brief)).slice(0,12000),
    patch:maskSecrets(diff).slice(0,16000),truncated:diff.length>16000,
    verify:'research-dispatch auto verify --topic '+state.topic,
    plan:c.plan?.file,patchFile:c.patch?.file,jobs,ranking:c.ranking,novelty:c.novelty,
    conditions:c.plan?(({
      checks,mechanism,fixed,falsifier,ablation,mode,independence
    })=>({checks,mechanism,fixed,falsifier,ablation,mode,independence}))(JSON.parse(readText(root,c.plan.file))):null};
}

export function saveHandoff(root,s) {
  const idea=s.candidates.find(x=>x.id===s.decision.idea);
  requireThat(s.decision?.verdict==='go' && checkGo(root,s,idea).canGo && decisionMatches(root,s,idea,s.decision),
    '不能导出未裁决或已失效的证据');
  verifyLedger(root,s);
  const dir=jobDir(s.topic)+'/handoff';
  const base=s.baseline;
  const plan=JSON.parse(readText(root,idea.plan.file));
  const write=(name,body)=>writeArtifact(root,dir+'/'+name,body);
  const refs=[];
  for(const [name,ref] of Object.entries({protocol:base.protocolRef,method:idea.method,patch:idea.patch,plan:idea.plan})){
    refs.push(write(name+'.json',readText(root,ref.file)));
  }
  for(const r of [idea.trial,idea.replica]) {
    refs.push(write(r.condition+'/execution.json',JSON.parse(readText(root,r.ref.file)).output.execution));
    for(const x of r.readouts)refs.push(write(r.condition+'/'+x.file.split('/').pop(),readText(root,x.file)));
  }
  for(const file of ['outcomes.mjs','pilot-stats.mjs','replication.mjs','experiment-checks.mjs','replay.mjs']){
    refs.push(write(file,fs.readFileSync(fileURLToPath(new URL('../'+file,import.meta.url)),'utf8')));
  }
  refs.push(write('costs.json',costReport(s)));
  refs.push(write('novelty.md',readText(root,idea.novelty.ref.file)));
  refs.push(write('verdict.md',readText(root,s.decision.file)));
  refs.push(write('README.md',[
    '# 小实验复现包 · '+idea.id,'','在此目录执行 `node replay.mjs` 核对清单指纹，逐项复算初验和复验的基线、方法与消融读数。此命令只读取本地结果。',
    '程序与评分器在 protocol.json，修改后程序在 method.json。patch.json 记录逐文件替换，plan.json 保留先验规则与独立工况。',
    '代码来源 '+base.url+' · '+base.commit+' · 环境 '+s.target.image,
    '解释器 '+s.target.interpreter+'。完整运行使用同一镜像、源码、已核实输入与两组独立工况，需另行授权算力。',''
  ].join('\n')));
  const draft=[
    '# 正式实验契约草稿 · '+idea.id,'','未冻结。新预算、失败信号数值与消融预期仍需人工核对。','',
    '## §0 元信息','','| 项 | 值 |','| --- | --- |','| exp_id | 待分配 |','| baseline | '+base.dir+' |',
    '| 关联工单与裁决 | '+idea.brief+' · '+s.decision.file+' |','| 数据集与 split | '+esc(plan.independence)+' |','',
    '## §1 Hypothesis',esc(plan.mechanism)+'。主读数 '+esc(plan.metric.field)+'，改善至少 '+plan.metric.threshold+' '+esc(idea.trial.measurement.changeUnit)+'。',
    '## §2 实现锚点','1. 论文实现 '+base.commit,'2. 数据与评分器 '+plan.scorer,'3. 候选补丁 '+idea.patch.sha,'4. 固定条件 '+esc(plan.fixed),
    '## §3 成功信号','S1 主读数改善达到上述阈值，同时满足 '+esc(JSON.stringify(plan.metric.constraints))+'。',
    ...plan.checks.signals.map((r,i)=>'S'+(i+2)+' '+esc(r.field+' · '+r.reduce+' · '+r.stat+' '+r.op+' '+r.limit+' '+r.unit)),
    '## §4 独立失败信号',esc(plan.falsifier)+'。正式投入前需核对量化口径。',
    ...plan.checks.failures.map((r,i)=>'F'+(i+1)+' '+esc(r.field+' · '+r.reduce+' · '+r.stat+' '+r.op+' '+r.limit+' '+r.unit)),
    '## §5 消融预期','','| 操作 | 预期 | 相反结果 |','| --- | --- | --- |',
    '| '+esc(plan.ablation)+' | 主读数接近基线 | 复查实现是否真正生效 |',
    '| 固定成本只改变干预 | 核心差异应保留 | 检查额外算力造成的混杂 |','',
    '## §6 变更与审批','本文件是待审草稿。正式实验需另行确认、登记版本和提交。',''
  ].join('\n');
  refs.push(write('contract-draft.md',draft));
  write('manifest.json',{topic:s.topic,decision:s.decision,baseline:base.id,idea:idea.id,refs:refs.map(r=>({...r,file:r.file.slice(dir.length+1)}))});
}
