import {requireThat} from './store.mjs';
import {remaining} from './ledger.mjs';

const presets={
  balanced:{novelty:.35,review:.25,cost:.25,testability:.15},
  discovery:{novelty:.50,review:.20,cost:.10,testability:.20},
  economy:{novelty:.20,review:.15,cost:.45,testability:.20},
  simulation:{novelty:.25,review:.15,cost:.25,testability:.35},
};
const fields=Object.keys(presets.balanced);
export function validationPolicy(cfg={}) {
  const {ranking='auto',topK=1,weights=null,ablation='required',minConfidence=.5,adaptive=true}=cfg;
  requireThat(ranking==='auto'||Object.hasOwn(presets,ranking),'排序方案必须是 auto、balanced、discovery、economy 或 simulation');
  requireThat(Number.isSafeInteger(topK)&&topK>=1&&topK<=10,'目标候选数须为 1–10 的整数');
  requireThat(ablation==='required','自动验证须保留独立消融对照');
  requireThat(typeof adaptive==='boolean','adaptive 须为布尔值');
  requireThat(Number.isFinite(minConfidence)&&minConfidence>=.5&&minConfidence<=1,'查新置信度下限须为 0.5 到 1');
  if(weights!==null) {
    requireThat(typeof weights==='object'&&Object.keys(weights).length===fields.length&&
      fields.every(k=>Number.isFinite(weights[k])&&weights[k]>=0&&weights[k]<=1)
      && Math.abs(1-fields.reduce((sum,k)=>sum+weights[k],0))<1e-8,'请指定 novelty、review、cost、testability 四个非负权重且总和为 1');
  }
  return {ranking,weights,topK,ablation,minConfidence,adaptive};
}
const distinct=value=>[...new Set((Array.isArray(value)?value:[]).filter(x=>typeof x==='string')
  .map(x=>x.trim().toLowerCase().replace(/\s+/g,' ')).filter(x=>x.length>1&&!/^(none|unknown|null|n\/a|todo|未检索|未知|<.*>)$/.test(x)))];
// Count indexes, not alternate spellings or multiple result pages on one host.
function sourceKey(source) {
  const name=source.normalize('NFKC').toLowerCase().trim();
  const host=name.replace(/^(?:https?:\/\/)?(?:www\.)?/,'').split(/[/?#\s]/)[0];
  const slug=name.replace(/[^a-z0-9]/g,'');
  for(const [key,domains] of Object.entries({
    arxiv:['arxiv.org'],openalex:['openalex.org'],semanticscholar:['semanticscholar.org'],
    crossref:['crossref.org'],dblp:['dblp.org','dblp.uni-trier.de'],openreview:['openreview.net'],
    pubmed:['pubmed.ncbi.nlm.nih.gov'],googlescholar:['scholar.google.com','scholar.google.com.hk'],
    ieee:['ieee.org'],acm:['acm.org'],biorxiv:['biorxiv.org'],core:['core.ac.uk']
  })){
    if(domains.some(domain=>host===domain || host.endsWith('.'+domain)) ||
      [key,key+'api',key+'search',key+'index'].includes(slug))return key;
  }
  if(/谷歌学术/.test(name))return 'googlescholar';
  if(host.includes('.'))return host;
  return name.replace(/[\s._-]/g,'');
}
const meaningful=x=>typeof x==='string' && x.trim().length>=2 &&
  !/^(?:unknown|none|todo|n\/a|无|未知|不详|略|<.*>)$/i.test(x.trim());
const validSource=work=>{
  if(!meaningful(work?.title)||!meaningful(work.overlap||work.why_close)||!meaningful(work.difference))return false;
  const source=String(work.url_or_arxiv || work.url || work.doi || work.arxiv || '').trim();
  if(/[<>]|xxxx/i.test(source))return false;
  if(/^(?:(?:arxiv:)?\d{4}\.\d{4,5}(?:v\d+)?|10\.\d{4,9}\/\S+)$/i.test(source))return true;
  try {
    const url=new URL(source);
    return ['http:','https:'].includes(url.protocol)&&url.hostname.includes('.') && !url.username&&!url.password
      && (url.pathname.length>1 || url.search.length>1);
  }catch{return false;}
};
// Completeness of reported evidence is not external verification of the cited works.
export function assessNovelty(n,policy={}) {
  const issues=[];
  const sources=distinct(n?.sources),queries=distinct(n?.queries);
  const claimed=String(n?.reportedRisk??n?.risk??'unknown').trim().toLowerCase();
  const given=String(n?.risk??'unknown').trim().toLowerCase();
  const reported=given==='high'?'high':claimed;
  if(given!==claimed)issues.push('查新风险字段冲突');
  if(!['low','mid','high'].includes(reported))issues.push('缺少可判定的查新结果');
  if(n?.searchStatus!=='complete'||n?.error || /超时|未联网|无法检索|检索受限|未执行|未实际检索|检索失败|timeout|not searched|unavailable/i.test(n?.note||''))issues.push('检索不完整');
  if(new Set(sources.map(sourceKey).filter(Boolean)).size<2)issues.push('少于两个独立检索来源');
  if(new Set(queries.map(q=>q.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(' ').sort().join(' ')).filter(Boolean)).size<2)
    issues.push('缺少两组独立检索词');
  if(!Number.isFinite(n?.confidence)||n.confidence<(policy.minConfidence??.5)||n.confidence>1)issues.push('置信度不足');
  if(!Array.isArray(n?.closest) || (n.closest.length===0
    ? reported!=='low'||!/(?:未见(?:到)?|未发现|未检出|没有找到)(?:任何)?(?:直接|同类|相近|相关|近邻|相同|类似|同构|重叠)(?:相关|相同|类似|前人|已有|现有)?(?:的)?(?:工作|方法|研究|文献|机制设计|设计|机制|方案|技术|思路|贡献|结论)|无(?:直接|同类|相近)相关|零结果|no\s+(?:direct|similar|prior|related|close)(?:\s+\w+){0,3}\s+(?:found|work|method)/i.test(n.note||'')
    : !n.closest.every(validSource)))issues.push('缺少可回查的近邻出处、机制差异或明确的未命中记录');
  if(reported==='mid'&&!meaningful(n?.reason))issues.push('中等重合度缺少具体差异');
  if(reported==='high')issues.push('核心机制重合风险高，需修订后重新查新');
  return {risk:reported==='high'?'high':issues.length?'unknown':reported,reportedRisk:reported,
    sources,queries,issues,eligible:!issues.length};
}

export function assignPriority(ideas,state) {
  const policy=validationPolicy(state.policy);
  const preset=policy.ranking==='auto'?(state.baseline?.metric?.uncertainty==='deterministic'?'simulation':'balanced'):policy.ranking;
  const weights=policy.weights||presets[preset];
  const budget=state.limits?remaining(state):null;
  const eligible=[];
  for(const item of ideas.filter(x=>x.status==='screened')) {
    const nc=assessNovelty(item.novelty,policy);
    item.screening=nc;
    if(!nc.eligible){
      item.status=nc.risk==='high'?'overlap':'unverified';
      item.reason=nc.issues.join('，');
      item.queueReason=item.reason;
      continue;
    }
    const duration=item.estimatedSeconds*1000;
    const gpu=duration*(state.target.devices?.length||0);
    const fits=n=>!budget || (n*duration<=budget.wallMs && n*gpu<=budget.gpuMs);
    if(!fits(1) || item.estimatedSeconds>state.target.seconds) {
      item.status='unaffordable';item.reason='单次上限或剩余额度不足以启动初验';continue;
    }
    const review=item.review||{};
    const novelty=nc.risk==='low'?1:.6;
    const score=Number.isFinite(review.score)?Math.max(0,Math.min(review.score/25,1)):0;
    const cost=Math.max(0,1-item.estimatedSeconds/state.target.seconds);
    const testability=Math.min(1,(item.probe?0.45:0)+(item.counterexample?0.25:0)+(item.hasEstimate ? .2 : 0)
      +(Number.isFinite(review.score)&&!review.votes?.revise ? .1 : 0));
    const factors={novelty,review:score,cost,testability};
    item.priority=Number(fields.reduce((total,k)=>total+weights[k]*factors[k],0).toFixed(5));
    item.ranking={preset:policy.weights?'custom':preset,weights,factors,canReplicate:fits(2)};
    item.queueReason='查新 '+nc.risk+' · 评审 '+(review.score??'缺失')+'/25 · 可验证性 '+Math.round(100*testability)+
      '% · 初验与复验估计共 '+2*item.estimatedSeconds+' 秒'+(fits(2)?'':' · 余额仅够初验');
    eligible.push(item);
  }
  return eligible.sort((a,b)=>Number(b.ranking.canReplicate)-Number(a.ranking.canReplicate)
    ||b.priority-a.priority||a.estimatedSeconds-b.estimatedSeconds||a.id.localeCompare(b.id)).map(c=>c.id);
}

export function generationCount(state) {
  const count=state.workers.perModel;
  if(!state.policy?.adaptive)return count;
  const calls=remaining(state).modelCalls;
  const perCandidate=state.workers.reviewCalls+2;
  const perSource=Math.floor((calls-state.workers.generators.length-1)/(perCandidate*state.workers.generators.length));
  const history=state.rounds.at(-1);
  const max=history?.ids?.length===0?Math.ceil(count/2):count;
  return Math.max(1,Math.min(max,perSource));
}
