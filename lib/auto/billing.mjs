// Cost evidence is accepted only from the transport, never from model content.
// Keep currency totals separate. Missing usage is unknown even on failed work.
import {requireThat} from './store.mjs';
import {isValidModelName} from '../models.mjs';

const amount=n=>Number.isFinite(n)&&n>=0&&n<=1e12;
const number=n=>Number.isSafeInteger(n)&&n>=0&&n<1e12?n:null;
const currency=c=>typeof c==='string' && /^[A-Z]{3}$/.test(c);
const rounded=n=>Number(n.toFixed(10));
const modelName=name=>isValidModelName(name)?name:'unknown';

export function validatePricing(pricing) {
  if(pricing==null)return null;
  const {models={},gpuPerHour=null}=pricing;
  requireThat(currency(pricing.currency),'计价须指定三位大写币种，例如 CNY');
  requireThat(gpuPerHour===null||amount(gpuPerHour),'每卡每小时单价无效');
  requireThat(models && typeof models==='object'&&!Array.isArray(models) && Object.keys(models).length<=100,'模型价目表无效');
  const rates=Object.entries(models).map(([name,value])=>{
    requireThat(modelName(name)===name && name!=='unknown' && value &&
      amount(value.inputPerMillion)&&amount(value.outputPerMillion)&&
      (value.cachedPerMillion==null||amount(value.cachedPerMillion)),'请核对模型与每百万输入、输出、缓存 token 单价');
    return [name,{inputPerMillion:value.inputPerMillion,outputPerMillion:value.outputPerMillion,cachedPerMillion:value.cachedPerMillion??null}];
  });
  return {currency:pricing.currency,gpuPerHour,models:Object.fromEntries(rates)};
}

export function usageRecord(payload,requestedModel) {
  const u=payload?.usage||{};
  const input=number(u.prompt_tokens??u.input_tokens),output=number(u.completion_tokens??u.output_tokens);
  const cached=number(u.prompt_tokens_details?.cached_tokens??u.input_tokens_details?.cached_tokens??u.prompt_cache_hit_tokens);
  const total=number(u.total_tokens)??(input===null||output===null?null:input+output);
  const splitOk=input!==null&&output!==null && (cached===null||cached<=input) && total===input+output;
  const cost=u.cost??payload?.cost;
  const charge=typeof cost==='object'&&cost!==null?cost:{amount:cost,currency:u.currency??payload?.currency};
  const reported=amount(charge.amount)&&currency(charge.currency)?{amount:charge.amount,currency:charge.currency}:null;
  return {model:modelName(requestedModel),input:splitOk?input:null,output:splitOk?output:null,cached:splitOk?cached:null,
    total:splitOk||input===null||output===null?total:null,reported};
}

function estimateModel(r,pricing) {
  if(!pricing||r.reported||!Object.hasOwn(pricing.models,r.model)||r.input===null||r.output===null)return null;
  const rate=pricing.models[r.model];
  const cached=r.cached??0;
  const input=(r.input-cached)*rate.inputPerMillion+cached*(rate.cachedPerMillion??rate.inputPerMillion);
  return {currency:pricing.currency,amount:rounded((input+r.output*rate.outputPerMillion)/1e6)};
}
export function settleBilling(records,calls,gpuMs,pricing) {
  const api=Array.isArray(records)?records.slice(0,calls):[];
  // CLI transports can perform unobservable internal requests. Do not assign
  // token counts or a price based on character count or authorized call count.
  const entries=api.map(item=>{
    const row=usageRecord({usage:{input_tokens:item.input,output_tokens:item.output,total_tokens:item.total,
      prompt_cache_hit_tokens:item.cached,cost:item.reported}},item.model);
    return {...row,estimated:estimateModel(row,pricing)};
  });
  const gpuEstimate=gpuMs && pricing?.gpuPerHour!=null?
    {currency:pricing.currency,amount:rounded(gpuMs/3600000*pricing.gpuPerHour)}:null;
  return {entries,unreportedCalls:calls-entries.length,gpuEstimate,unpricedGpu:gpuMs>0&&!gpuEstimate};
}
export function summarizeBilling(receipts=[]) {
  const out={calls:0,trackedCalls:0,tokenCalls:0,knownTokens:0,knownInput:0,knownOutput:0,knownCached:0,
    reported:{},estimated:{},unknownCalls:0,unknownGpuJobs:0,gpuMs:0,byModel:[]};
  const groups=new Map();
  const add=(to,c)=>{if(c)to[c.currency]=rounded((to[c.currency]||0)+c.amount);};
  for(const receipt of receipts){
    const {calls,gpuMs}=receipt;
    const b=receipt.billing||settleBilling([],calls,gpuMs);
    out.calls+=calls;
    out.gpuMs+=gpuMs;
    out.unknownCalls+=b.unreportedCalls;
    for(const entry of b.entries){
      out.trackedCalls++;
      if(entry.total!==null){out.knownTokens+=entry.total;out.tokenCalls++;}
      out.knownInput+=entry.input??0;out.knownOutput+=entry.output??0;out.knownCached+=entry.cached??0;
      if(!groups.has(entry.model))groups.set(entry.model,{model:entry.model,calls:0,knownTokens:0,tokenCalls:0,reported:{},estimated:{}});
      const group=groups.get(entry.model);
      group.calls++;
      if(entry.total!==null){group.knownTokens+=entry.total;group.tokenCalls++;}
      if(!entry.reported&&!entry.estimated)out.unknownCalls++;
      for(const field of ['reported','estimated']){add(out[field],entry[field]);add(group[field],entry[field]);}
    }
    add(out.estimated,b.gpuEstimate);
    if(b.unpricedGpu)out.unknownGpuJobs++;
  }
  out.byModel=[...groups.values()];
  out.tokens=out.tokenCalls?out.knownTokens:null;
  out.missingTokenCalls=out.calls-out.tokenCalls;
  out.partial=out.unknownCalls>0||out.unknownGpuJobs>0;
  return out;
}

export function formatBilling(b) {
  const format=items=>Object.entries(items).map(([name,value])=>value+' '+name).join('，')||'无数据';
  const usage=b.tokens==null?'token 用量未回报':'已回报 '+b.tokens+' token';
  return usage+'（'+b.tokenCalls+'/'+b.calls+' 次有记录） · 接口回报金额 '+format(b.reported)+
    ' · 按单价估算 '+format(b.estimated)+' · 费用未知 '+b.unknownCalls+' 次派工、'+b.unknownGpuJobs+' 个 GPU 作业';
}
