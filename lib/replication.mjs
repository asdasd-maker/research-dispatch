// Fingerprints are produced from the locked scorer's observations, not the model's
// description of the split. Canonicalization removes row order and incidental labels.
import crypto from 'node:crypto';

const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digestPattern = /^[0-9a-f]{64}$/;
const incidental = /^(?:id|uid|item_?id|sample_?id|label|seed(?:used)?|split|fold|scenario|run_?id|job_?id|timestamp|elapsed_?ms|tag|role|phase)$/i;
function normalized(value,drop,depth=0) {
  if(depth>32)throw new Error('输入嵌套过深');
  if(Array.isArray(value))return value.map(v=>normalized(v,drop,depth+1));
  if(value!==null && typeof value==='object')return Object.fromEntries(
    Object.keys(value).sort().filter(k=>!drop||!incidental.test(k)).map(k=>[k,normalized(value[k],drop,depth+1)]));
  if(typeof value==='number'&&!Number.isFinite(value))throw new Error('样本含无效数值');
  return value;
}
export function canonicalHash(value) { return sha(normalized(value,false)); }
function hasSignal(value) {
  if(Array.isArray(value))return value.some(hasSignal);
  if(value && typeof value==='object')return Object.values(value).some(hasSignal);
  return value!=null && (typeof value!=='string' || value.trim()!=='');
}
function sampleKey(row) {
  if(Object.hasOwn(row,'sampleSha')) {
    if(typeof row.sampleSha!=='string' || !digestPattern.test(row.sampleSha))throw new Error('sampleSha 必须是样本内容的 SHA-256');
    if(Object.hasOwn(row,'sample'))throw new Error('sampleSha 和 sample 必须二选一');
    return row.sampleSha;
  }
  if(!Object.hasOwn(row,'sample') || !row.sample || typeof row.sample!=='object')return null;
  const data=normalized(row.sample,true);
  return hasSignal(data)?sha(data):null;
}
export function observationEvidence(cells,metric) {
  const groups=new Map(), samples=new Set(), seeds=new Set(), draws=new Set(), outcomes=[];
  let complete=true,drawComplete=true;
  for(const {recA,recB,a,b,key,itemKey} of cells) {
    const sample=sampleKey(recA);
    if(sample!==sampleKey(recB))throw new Error('同一配对单元的两臂实际样本不一致 · '+key);
    if(!sample)complete=false;
    else {
      if(groups.has(itemKey)&&groups.get(itemKey)!==sample)throw new Error('同一题簇对应多个实际样本 · '+itemKey);
      groups.set(itemKey,sample);
      samples.add(sample);
    }
    const fields=metric.constraints.map(c=>[c.field,recA[c.field],recB[c.field]]);
    if(metric.compliantField)fields.push([metric.compliantField,recA[metric.compliantField],recB[metric.compliantField]]);
    outcomes.push(sha([sample || itemKey,key,a,b,fields]));
    for(const row of [recA,recB]){
      if(!Number.isSafeInteger(row.seedUsed) || typeof row.drawSha!=='string' || !digestPattern.test(row.drawSha)){
        drawComplete=false;
      } else {
        seeds.add(row.seedUsed);
        draws.add(row.drawSha);
      }
    }
  }
  const units=[...samples].sort();
  const validDraws=drawComplete && seeds.size===1;
  return {version:1,complete:complete && groups.size===samples.size && samples.size>0,
    samples:units,sampleSha:sha(units),observationsSha:sha(outcomes.sort()),
    seedUsed:validDraws?[...seeds][0]:null,draws:validDraws?[...draws].sort():[]};
}

export function replicationIssue(first,second) {
  const a=first.measurement.evidence,b=second.measurement.evidence;
  const mode=first.mode || 'samples';
  if(mode!==(second.mode||'samples') || !['samples','scenario','seed'].includes(mode))return '独立性规则与预注册不符';
  for(const e of [a,b]) {
    if(!e?.complete || !Array.isArray(e.samples) || !e.samples.length || e.sampleSha!==sha(e.samples))
      return '评分器未提供可核对的独立样本或出现重复样本';
  }
  if(mode==='seed'){
    if(a.seedUsed!==first.seed || b.seedUsed!==second.seed || !Number.isSafeInteger(first.seed)
      || !Number.isSafeInteger(second.seed) || first.seed===second.seed)return '实际生效的随机种子无法核实';
    if(a.sampleSha!==b.sampleSha)return '换种子复验须固定原样本集合';
    if(!a.draws?.length || !b.draws?.length)return '缺少实际随机采样轨迹';
    const used=new Set(a.draws);
    if(b.draws.some(x=>used.has(x)))return '随机采样轨迹与初验重叠';
  } else {
    const used=new Set(a.samples);
    const overlap=b.samples.filter(x=>used.has(x)).length;
    if(overlap)return '实际'+(mode==='scenario'?'工况':'样本')+'与初验重叠 '+overlap+' 项';
    if(a.observationsSha===b.observationsSha)return '复验读取了相同的测量记录';
  }
  return '';
}
