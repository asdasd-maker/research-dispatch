// Comparison on predeclared units. Keep native units throughout, reserving pp for fractions.
// All thresholds are applied before display rounding. Each item contributes one paired mean.
import { alignPairedRecords, isCompliantValue, computePairedStats } from './pilot-stats.mjs';
import { observationEvidence, replicationIssue } from './replication.mjs';

function ensure(ok, text) { if (!ok) throw new Error(text); }
function fieldName(s) {
  return typeof s === 'string' && /^[\p{L}_][\p{L}\p{N}_.-]{0,79}$/u.test(s)
    && !['__proto__','constructor','prototype'].includes(s);
}
const isUnit = s => typeof s === 'string' && s.trim() && s.length <= 32 && !/[\r\n|<>]/.test(s);
export function validateMetric(input) {
  ensure(input && typeof input === 'object' && !Array.isArray(input),'必须提供验证判据');
  const { field, unit, goal, threshold, change = 'absolute', uncertainty, minItems = uncertainty === 'paired' ? 2 : 1,
    constraints = [], compliantField = null, minCoverage = 0, itemField = null, checkPrompt = false } = input;
  ensure(fieldName(field) && isUnit(unit),'缺少读数名称或单位');
  ensure(['min','max'].includes(goal),'goal 必须为 min 或 max');
  ensure(Number.isFinite(threshold) && threshold>=0,'最小改善幅度必须是非负有限数');
  ensure(['relative','absolute','pp'].includes(change),'变化量须为 relative、absolute 或 pp');
  ensure(change !== 'pp' || unit === '%','百分点判据必须使用 % 单位和 0–1 原始比例');
  ensure(['paired','deterministic'].includes(uncertainty),'请指定 paired 或 deterministic 误差规则');
  ensure(Number.isSafeInteger(minItems) && minItems >= (uncertainty==='paired' ? 2 : 1),'独立单位数不足');
  ensure(Number.isFinite(minCoverage) && minCoverage>=0 && minCoverage<=1,'合规率门槛必须在 0 到 1 范围内');
  ensure(compliantField === null ? minCoverage === 0 : fieldName(compliantField),'请提供合规字段');
  ensure(itemField===null || fieldName(itemField),'无效的独立统计单位字段');
  ensure(typeof checkPrompt==='boolean','checkPrompt 必须是布尔值');
  ensure(Array.isArray(constraints) && constraints.length<=20,'验证约束必须是数组，最多 20 项');
  const guards=constraints.map(c=>{
    ensure(c && fieldName(c.field) && isUnit(c.unit) && Number.isFinite(c.limit),'约束缺少字段、单位或数值阈值');
    ensure(['<=','>='].includes(c.op) && ['max','min','mean'].includes(c.reduce),'约束需要 op 和 reduce');
    return {field:c.field,unit:c.unit,limit:c.limit,op:c.op,reduce:c.reduce};
  });
  return {field,unit,goal,threshold,change,uncertainty,minItems,constraints:guards,compliantField,minCoverage,itemField,checkPrompt};
}

const mean = values => values.reduce((acc,v)=>acc+v,0)/values.length;
const rounded = x => x===null ? null : Number(x.toPrecision(12));
const num = (r,field) => {
  const val = r[field];
  ensure(Object.hasOwn(r,field) && (typeof val==='boolean' || Number.isFinite(val)), '缺少有效数值 '+field);
  return Number(val);
};
function summarize(cells,metric) {
  if (!cells.length) return {n:0,items:0,a:null,b:null,delta:null,change:null,se:null,noise:null,status:'inconclusive',reason:'无同题样本'};
  const groups=new Map();
  for (const c of cells) {
    if (!groups.has(c.itemKey)) groups.set(c.itemKey,{a:0,b:0,n:0});
    const row=groups.get(c.itemKey);
    row.a+=c.a; row.b+=c.b; row.n++;
  }
  const scale=metric.change==='pp' ? 100 : 1;
  const items=[...groups.values()].map(g=>({a:scale*g.a/g.n,b:scale*g.b/g.n}));
  const a=mean(items.map(g=>g.a)), b=mean(items.map(g=>g.b));
  const diffs=items.map(g=>g.b-g.a);
  const delta=mean(diffs);
  const n=items.length;
  // Floating point error in b-a scales with the original observation
  // magnitudes, not only with the (possibly tiny) difference estimate.
  const maxAbs=Math.max(1,...diffs.map(v=>Math.abs(v)),Math.abs(delta),Math.abs(a),Math.abs(b),
    ...items.flatMap(g=>[Math.abs(g.a),Math.abs(g.b)]),
    ...cells.flatMap(c=>[Math.abs(scale*c.a),Math.abs(scale*c.b)]));
  const tol=Number.EPSILON*64*maxAbs;
  const se=metric.uncertainty==='paired' && n>1
    ? Math.sqrt(diffs.reduce((s,d)=>{const c=Math.abs(d-delta)<=tol?0:d-delta;return s+c*c;},0)/(n*(n-1))) : null;
  const effect=metric.change==='relative' ? (a === 0 ? null : 100*delta/Math.abs(a)) : delta;
  const signed=effect===null ? null : (metric.goal==='min' ? -effect : effect);
  ensure([a,b,delta].every(Number.isFinite) && (effect===null || Number.isFinite(effect))
    && (se===null || Number.isFinite(se)),'数值溢出，无法可靠判定');
  let status='inconclusive', reason;
  if (n<metric.minItems) reason='独立样本数不足';
  else if (signed===null) reason='基线为零，无法计算相对变化';
  else if (metric.uncertainty==='paired' && (!se || Math.abs(delta)<2*se)) reason=se?'差异未越过配对噪声':'无法估计独立单位间的噪声';
  else if (signed<=0 || signed + 8*Number.EPSILON*Math.max(1,Math.abs(signed)) < metric.threshold) {
    status='unsupported';
    reason=signed<0?'效果方向与预期相反':'未达到预设改善幅度';
  } else { status='supported';reason='效果方向和幅度均符合判据'; }
  return {n:cells.length,items:n,a:rounded(a),b:rounded(b),delta:rounded(delta),change:rounded(effect),
    se:rounded(se),noise:se===null?null:rounded(2*se),status,reason};
}

export function measure(armA,armB,input,cli={}) {
  const ensureSame=(name,current,explicit)=>{
    if (explicit === undefined || explicit === null || explicit === '') return current;
    if (current !== null && current !== undefined && current !== false && current !== explicit) {
      throw new Error('显式参数与已登记指标冲突: '+name+'（已登记 '+current+'，命令行 '+explicit+'）');
    }
    return explicit;
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('必须提供验证判据');
  const raw={...input};
  raw.field=ensureSame('读数/正确字段',input.field,cli.correctField);
  if (cli.compliantField !== undefined) {
    if (input.compliantField !== null && input.compliantField !== undefined && input.compliantField !== cli.compliantField) {
      throw new Error('显式参数与已登记指标冲突: compliantField（已登记 '+input.compliantField+'，命令行 '+cli.compliantField+'）');
    }
    raw.compliantField=cli.compliantField;
  }
  const itemExplicit=ensureSame('独立统计单位字段',input.itemField ?? null,cli.itemField);
  raw.itemField=itemExplicit ?? null;
  if (cli.checkPrompt === true) raw.checkPrompt=true;
  else if (cli.checkPrompt === false && input.checkPrompt === true) {
    throw new Error('显式参数与已登记指标冲突: checkPrompt 已登记为 true，不能关闭');
  }
  if (cli.promptField !== undefined && cli.promptField !== null && cli.promptField !== '') {
    if (typeof cli.promptField !== 'string' || !fieldName(cli.promptField)) throw new Error('无效的 prompt 字段名');
  }
  if (cli.bootstrapIters !== undefined && (!Number.isSafeInteger(cli.bootstrapIters) || cli.bootstrapIters<=0)) throw new Error('--bootstrap 必须为正整数');
  if (cli.seed !== undefined && !Number.isSafeInteger(cli.seed)) throw new Error('--seed 必须为整数');
  const metric=validateMetric(raw);
  const options={correctField:metric.field,compliantField:metric.compliantField,itemField:metric.itemField,
    idField:cli.idField || 'id',promptField:cli.promptField || 'prompt',
    bootstrapIters:cli.bootstrapIters ?? 1000,seed:cli.seed ?? 42,checkPromptMatch:metric.checkPrompt};

  const {cells}=alignPairedRecords(armA,armB,options);
  for (const {recA,recB} of cells) {
    for (const rec of [recA,recB]) {
      const v=num(rec,metric.field);
      if (metric.change==='pp') ensure(v>=0 && v<=1,'百分点输入必须为 0 到 1 的比例');
      if (metric.itemField) ensure(Object.hasOwn(rec,metric.itemField),'缺少题簇字段 '+metric.itemField);
    }
  }
  const full=summarize(cells,metric);
  const constraints=metric.constraints.map(c=>{
    const valueFor=arm=>{
      const values=cells.map(r=>num(r[arm],c.field));
      const v=c.reduce==='mean'?mean(values):values.reduce((a,b)=>Math[c.reduce](a,b));
      ensure(Number.isFinite(v),'约束值溢出');
      return v;
    };
    const a=valueFor('recA'),b=valueFor('recB');
    return {...c,a:rounded(a),b:rounded(b),satisfied:c.op==='<='?b<=c.limit:b>=c.limit};
  });
  let subset=null;
  const f=metric.compliantField;
  if (f) {
    const hasA=cells.some(c=>Object.hasOwn(c.recA,f));
    const valid=cells.filter(c=>{
      ensure(Object.hasOwn(c.recB,f) && (!hasA || Object.hasOwn(c.recA,f)), '缺少合规字段 '+f);
      const vb=isCompliantValue(c.recB[f],{armLabel:'armB',field:f,key:c.key});
      const va=!hasA || isCompliantValue(c.recA[f],{armLabel:'armA',field:f,key:c.key});
      return va && vb;
    });
    subset={...summarize(valid,metric),coverage:valid.length/cells.length};
  }
  let {status,reason}=full;
  const unsatisfied=constraints.filter(c=>!c.satisfied);
  if (unsatisfied.length) {
    status='unsupported';
    reason='约束未达标 · '+unsatisfied.map(c=>c.field+' '+c.b+' '+c.unit+'（要求 '+c.op+' '+c.limit+'）').join('，');
  } else if (subset && full.status==='supported') {
    if (subset.coverage<metric.minCoverage) {status='inconclusive';reason='合规覆盖率不足';}
    else if (subset.status!=='supported') {status=subset.status;reason='合规子集 · '+subset.reason;}
  }
  // Existing statistical report remains available for probability/accuracy tasks,
  // with its own generation-level and clustered evidence explicitly distinguished.
  const paired=metric.change==='pp' && metric.uncertainty==='paired'
    ? computePairedStats(armA,armB,options) : undefined;
  return {...full,status,reason,metric,subset,constraints,paired,evidence:observationEvidence(cells,metric),
    changeUnit:metric.change==='relative'?'%':metric.change==='pp'?'pp':metric.unit};
}

export function compareReplications(first, second) {
  if (!first?.measurement) return {status:'not_run',reason:'待初验'};
  if(first.measurement.status!=='supported') return {status:first.measurement.status,reason:first.measurement.reason};
  const awaiting=reason=>({status:'awaiting_replication',reason});
  if (!second?.measurement) return awaiting('初验达标，尚未复验');
  for(const key of ['planSha','methodSha']){
    if(!first[key] || first[key]!==second[key])return awaiting('验证计划或实现版本已变更');
  }
  if(first.condition!=='trial' || second.condition!=='replica')return awaiting('复验工况不符合预先声明');
  for(const key of ['jobId','inputSha','resultSha']){
    if(!first[key] || !second[key] || first[key]===second[key])return awaiting('复验证据不独立 · '+key);
  }
  const issue=replicationIssue(first,second);
  if(issue)return awaiting(issue);
  if(second.measurement.status!=='supported')return {status:second.measurement.status,reason:'复验 · '+second.measurement.reason};
  return {status:'reliable',reason:'初验和独立复验均达标，等待人工裁决'};
}

export function formatMeasurement(result) {
  const {metric:m,a,b,change,changeUnit,status,reason,items,subset,constraints}=result;
  const read=x=>x===null?'不可估计':x+' '+m.unit;
  const rows=['# 预设判据核对','',m.field+' · '+read(a)+' → '+read(b)+' · '+(change===null?'相对变化不可估计':change+' '+changeUnit),
    '',reason+'（'+status+'）','',items+' 个独立统计单位 · '+(m.goal==='min'?'越低越好':'越高越好')+' · 最低改善 '+m.threshold+' '+changeUnit];
  if (m.uncertainty==='paired')rows.push('两倍配对标准误 '+(result.noise===null?'不可估计':result.noise+' '+(m.change==='pp'?'pp':m.unit)));
  if (subset) rows.push('合规子集覆盖 '+(subset.coverage*100).toFixed(2)+'% · 同题 '+read(subset.a)+' → '+read(subset.b));
  for (const c of constraints)rows.push(c.field+' · '+c.b+' '+c.unit+' · '+c.op+' '+c.limit+' · '+(c.satisfied?'达标':'未达标'));
  return rows.join('\n')+'\n';
}
