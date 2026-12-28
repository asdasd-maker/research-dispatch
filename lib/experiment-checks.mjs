// A portable evaluator shared by the experiment, verifier and exported replay.
import {measure} from './outcomes.mjs';
import {alignPairedRecords} from './pilot-stats.mjs';
import {canonicalHash} from './replication.mjs';

const compare={'>=':(v,l)=>v>=l,'<=':(v,l)=>v<=l,'>':(v,l)=>v>l,'<':(v,l)=>v<l};
const inverse={'>=':'<','<=':'>','>':'<=','<':'>='};
const assert=(ok,text)=>{if(!ok)throw new Error(text);};
const metadata=/^(?:id|uid|item_?id|sample(?:_?id|sha)?|seed(?:used)?|drawsha|rollout|condition|phase|split|job_?id|timestamp)$/i;
const numeric=v=>typeof v==='boolean'||Number.isFinite(v);
export function observedFields(rows,metric) {
  if(!Array.isArray(rows)||!rows.length)return [];
  return Object.keys(rows[0]).filter(k=>!metadata.test(k)&&k!==metric.field&&k!==metric.itemField
    && k!==metric.compliantField && rows.every(row=>Object.hasOwn(row,k)&&numeric(row[k]))).sort();
}

export function prepareChecks(input,fields,metric) {
  const tests={};
  for(const name of ['signals','failures']) {
    const rules=input?.[name];
    assert(Array.isArray(rules)&&rules.length>=1&&rules.length<=8,'必须在实验前明确 1–8 个可执行的'+(name==='signals'?'机制信号':'独立失败条件'));
    tests[name]=rules.map(r=>{
      assert(r && typeof r.field==='string' && fields.includes(r.field) && !metadata.test(r.field)
        && r.field!==metric.field,'机制判据必须使用已验收评分器的辅助字段');
      assert(['candidate','delta','relative'].includes(r.stat) && Object.hasOwn(compare,r.op)
        && ['mean','min','max'].includes(r.reduce) && Number.isFinite(r.limit),'机制判据需包括可执行的统计量、方向、阈值和聚合方式');
      assert(typeof r.unit==='string' && r.unit.trim() && r.unit.length<=32 && !/[\r\n|<>]/.test(r.unit),'机制判据缺少有效单位');
      if(r.stat==='relative')assert(r.unit==='%','相对变化以百分数表示');
      if(r.stat!=='candidate')assert(!((r.op.includes('>') && r.limit<0)||(r.op.includes('<') && r.limit>0)),
        '变化判据不可接受与预期相反的方向');
      return {field:r.field,stat:r.stat,reduce:r.reduce,op:r.op,limit:r.limit,unit:r.unit};
    });
  }
  for(const f of tests.failures)for(const s of tests.signals) {
    if(f.field===s.field&&f.stat===s.stat&&f.reduce===s.reduce) {
      assert(f.op!==s.op || f.limit!==s.limit,'失败信号不能与支持信号相同');
      assert(inverse[s.op]!==f.op || s.limit!==f.limit,'失败信号不能仅为支持信号的反面');
      assert(f.op.includes('>')!==s.op.includes('>') &&
        (s.op.includes('>') ? f.limit<s.limit : f.limit>s.limit),'同一读数须有独立的止损线和不确定区间');
    }
  }
  return tests;
}

function aggregate(values,how) {
  if(how==='mean')return values.reduce((x,y)=>x+y,0)/values.length;
  return values.reduce((x,y)=>Math[how](x,y));
}
function checkRules(cells,checks) {
  const evaluate=r=>{
    const groups=new Map();
    for(const c of cells) {
      if(!groups.has(c.itemKey))groups.set(c.itemKey,[]);
      const a=c.recA[r.field], b=c.recB[r.field];
      if(!numeric(a)||!numeric(b))return {...r,observed:null,hit:null};
      groups.get(c.itemKey).push([Number(a),Number(b)]);
    }
    const items=[...groups.values()].map(g=>g.map(v=>v[0]).reduce((x,y)=>x+y,0)/g.length);
    const changed=[...groups.values()].map(g=>g.map(v=>v[1]).reduce((x,y)=>x+y,0)/g.length);
    const base=aggregate(items,r.reduce),candidate=aggregate(changed,r.reduce);
    const observed=r.stat==='candidate'?candidate:r.stat==='delta'?candidate-base:
      base===0?NaN:100*(candidate-base)/Math.abs(base);
    if(!Number.isFinite(observed))return {...r,observed:null,hit:null};
    return {...r,observed:Number(observed.toPrecision(10)),hit:compare[r.op](observed,r.limit)};
  };
  const signals=checks.signals.map(evaluate);
  const failures=checks.failures.map(evaluate);
  const fired=failures.filter(r=>r.hit);
  const missing=[...signals,...failures].some(r=>r.hit===null);
  const status=fired.length?'refuted':missing||signals.some(r=>!r.hit)?'inconclusive':'supported';
  const reason=fired.length?'触发证伪条件 · '+fired.map(r=>r.field+' '+r.observed+' '+r.unit).join('，'):
    missing?'缺少机制读数或相对变化分母为零':status==='supported'?'预注册辅助读数达标':'机制信号未达标';
  return {signals,failures,status,reason};
}

export function measureExperiment(arms,plan,condition='trial') {
  const m=plan.metric;
  const effect=measure(arms.base,arms.candidate,m);
  const {cells}=alignPairedRecords(arms.base,arms.candidate,{correctField:m.field,itemField:m.itemField});
  const checks=prepareChecks(plan.checks,plan.fields,m);
  const mechanism=checkRules(cells,checks);
  const requiresSeed=plan.mode==='seed';
  const expectedSeed=plan[condition]?.seed;
  let seedVerified=!requiresSeed || (Number.isSafeInteger(expectedSeed) && effect.evidence.seedUsed===expectedSeed);
  let ablation={status:'missing',reason:'缺少可比消融'};
  if(arms.ablation) {
    const removal=measure(arms.ablation,arms.candidate,m);
    // Compare full vs. intervention-disabled on exactly the original units.
    assert(removal.evidence.sampleSha===effect.evidence.sampleSha,'消融条件与实验臂不一致');
    if(requiresSeed)seedVerified=seedVerified && removal.evidence.seedUsed===expectedSeed;
    ablation={status:removal.status,reason:removal.reason,control:removal.a,full:removal.b,seedUsed:removal.evidence.seedUsed,
      change:removal.change,unit:removal.changeUnit,noise:removal.noise};
  }
  const decision={...effect,effectStatus:effect.status,effectReason:effect.reason,mechanism,ablation};
  if(!seedVerified){
    decision.status='inconclusive';decision.reason='基线、方法和消融的有效种子或采样轨迹与预登记工况不符';
    decision.ablation={...ablation,status:'inconclusive',reason:'三臂种子或采样证据不一致'};
  } else if(!effect.evidence.complete){
    decision.status='inconclusive';decision.reason='未能核实评分器的样本身份';
  } else if(mechanism.status==='refuted') {
    decision.status='unsupported';decision.reason=mechanism.reason;
  } else if(effect.status==='supported') {
    if(mechanism.status!=='supported') {
      decision.status='inconclusive';decision.reason=mechanism.reason;
    }else if(ablation.status!=='supported') {
      decision.status='inconclusive';decision.reason='消融未能支持方法贡献 · '+ablation.reason;
    }else decision.reason='主指标、机制及消融均达标';
  }
  return decision;
}

// Keep large membership lists in the readout file, outside the mutable task.
export function compactReadout(m) {
  if(!m?.evidence)return m;
  const {samples,draws,...proof}=m.evidence;
  return {...m,evidence:{...proof,membershipSha:canonicalHash({samples,draws})}};
}

export function describeChecks(m) {
  if(!m?.mechanism)return '无结构化机制核验';
  const changes=[...m.mechanism.signals,...m.mechanism.failures].map(r=>
    [r.field,r.stat,r.reduce,r.observed??'缺失',r.unit,'（',r.op,r.limit,'）'].join(' '));
  return m.mechanism.reason+' · '+changes.join('，')+' · 消融 '+m.ablation.reason;
}
