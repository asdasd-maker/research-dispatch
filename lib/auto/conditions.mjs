import {canonicalHash} from '../replication.mjs';
import {requireThat} from './store.mjs';

const asObject=v=>v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).length>0;
const ignored=/^(?:seed|id|uid|label|name|tag|phase|split|scenario|fold|sample_?id|job_?id|timestamp)$/i;
function numericCondition(value) {
  if(Number.isFinite(value))return value;
  if(Array.isArray(value)){
    const parts=value.map(numericCondition).filter(v=>v!==null);
    return parts.length?parts:null;
  }
  if(asObject(value)){
    const parts=Object.keys(value).sort().filter(k=>!ignored.test(k) || (k==='scenario' && asObject(value[k]))).map(k=>[k,numericCondition(value[k])]).filter(([,n])=>n!==null);
    return parts.length?Object.fromEntries(parts):null;
  }
  return null;
}

export function registerConditions(data) {
  const {trial,replica,mode='samples',extraReplicas=[]}=data;
  requireThat(['samples','scenario','seed'].includes(mode),'独立复验类型无效');
  requireThat(Array.isArray(extraReplicas) && extraReplicas.length<=63,'最多可额外登记 63 组复验工况');
  const conditions=[trial,replica,...extraReplicas];
  const ids=new Set();
  for(const item of conditions){
    requireThat(asObject(item) && Buffer.byteLength(JSON.stringify(item))<=128*1024,'实验工况须为 128 KiB 内的非空对象');
    let key=canonicalHash(item);
    if(mode==='seed'){
      const {seed,...fixed}=item,{seed:initial,...control}=trial;
      requireThat(Number.isSafeInteger(seed) && Number.isSafeInteger(initial) && canonicalHash(fixed)===canonicalHash(control),
        '种子复验须仅改变有效种子');
    }else if(mode==='scenario') {
      const values=numericCondition(item);
      requireThat(values!==null,'独立工况须包含可比较的数值参数');
      key=canonicalHash(values);
    }
    requireThat(!ids.has(key),'独立复验条件有重复，请预先指定不同的样本、种子或工况');
    ids.add(key);
  }
  requireThat(Buffer.byteLength(JSON.stringify(conditions))<=512*1024,'工况清单过大');
  return {trial,replica,mode,extraReplicas};
}

// Allocate from a frozen list. Numerical settings never change automatically.
// A seed stream is deterministic and still requires independent observed data.
export function nextCondition(protocol,reservations=[]) {
  const used=new Set(reservations.map(h=>h.inputSha));
  const options=[protocol.replica,...(protocol.extraReplicas||[])];
  for(const option of options)if(!used.has(canonicalHash(option)))return option;
  const seed=protocol.replica.seed;
  if(protocol.mode==='scenario' || !Number.isSafeInteger(seed))return null;
  let next=seed;
  for(let n=0;n<used.size+2;n++){
    next=(next%2147483647+1)%2147483647;
    const candidate={...protocol.replica,seed:next};
    if(next!==protocol.trial.seed && !used.has(canonicalHash(candidate)))return candidate;
  }
  return null;
}
