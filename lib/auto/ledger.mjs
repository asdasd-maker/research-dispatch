import { requireThat, newId, note, sha } from './store.mjs';
import {settleBilling} from './billing.mjs';

export function validateLimits(limits={}) {
  const {modelCalls,wallMinutes,gpuHours,rounds}=limits;
  requireThat(Number.isSafeInteger(modelCalls)&&modelCalls>0&&modelCalls<=100000,'请指定模型调用次数上限（正整数）');
  requireThat(Number.isFinite(wallMinutes)&&wallMinutes>0&&wallMinutes<=525600,'请指定总时长上限，单位为分钟');
  requireThat(Number.isFinite(gpuHours)&&gpuHours>=0&&gpuHours<=1000000,'GPU 卡时须为非负数，纯 CPU 任务可填 0');
  requireThat(Number.isSafeInteger(rounds)&&rounds>0&&rounds<=1000,'轮次须为 1–1000 的整数');
  return {modelCalls,wallMinutes,gpuHours,rounds};
}
export function authorize(state,confirmation,now=Date.now()) {
  requireThat(state.phase==='preview'&&!state.authorization&&!!confirmation&&confirmation===state.planSha,'请先核对完整计划，再明确确认当前版本','NEEDS_APPROVAL');
  state.authorization={sha:confirmation,at:now,deadline:now+Math.floor(state.limits.wallMinutes*60000)};
  state.usage={modelCalls:0,gpuMs:0};
  state.pending=null;
  state.history ||= [];
  state.receipts=[];
  state.round=0;
  state.phase='scouting';
  note(state,'用户确认任务总授权，开始计时');
}

export function remaining(state,now=Date.now()) {
  const {limits:l,usage:u,pending:p}=state;
  const held=(state.holds||[]).reduce((a,h)=>({calls:a.calls+(h.calls||0),gpuMs:a.gpuMs+(h.gpuMs||0)}),{calls:0,gpuMs:0});
  return {modelCalls:l.modelCalls-(u?.modelCalls||0)-(p?.calls||0)-held.calls,
    gpuMs:Math.floor(l.gpuHours*3600000)-(u?.gpuMs||0)-(p?.gpuMs||0)-held.gpuMs,
    wallMs:state.authorization?Math.max(0,state.authorization.deadline-now):Math.floor(l.wallMinutes*60000),
    rounds:l.rounds-(state.round||0)};
}

export function stop(state,code,message) {
  state.stop={code,message,at:Date.now()};
  state.phase='stopped';
  note(state,message);
  return null;
}
function ensureActive(state) {
  requireThat(state.authorization?.sha && state.authorization.sha===state.planSha,'此计划尚未授权或已更改','NEEDS_APPROVAL');
  requireThat(!state.stop&&!state.paused,'已停止或暂停，禁止新增消耗','PAUSED');
  requireThat(!state.pending,'存在未结算操作，请先核对其结果','IN_FLIGHT');
}
export function beginRound(state,now=Date.now()) {
  ensureActive(state);
  if (state.round>=state.limits.rounds) {
    stop(state,'rounds','已完成授权轮次，不再发散');
    return false;
  }
  if (remaining(state,now).wallMs<=0) {
    stop(state,'wallMinutes','总时长到限');
    return false;
  }
  state.round++;
  note(state,'开始第 '+state.round+' 轮');
  return true;
}

export function reserve(state,key,{calls=0,seconds=0,gpus=0}={},now=Date.now()) {
  ensureActive(state);
  requireThat(typeof key==='string' && key.length>0 && key.length<200,'任务步骤名称无效');
  requireThat([calls,seconds,gpus].every(x=>Number.isSafeInteger(x)&&x>=0)
    && (calls>0||seconds>0) && (!gpus||seconds>0),'预算预留无效');
  requireThat(!state.receipts.some(r=>r.key===key),'该操作已结算，禁止重复派工','ALREADY_SETTLED');
  const left=remaining(state,now);
  // A 0 card-hour ceiling means CPU-only, not an exhausted GPU job.
  if(left.wallMs<=0||left.wallMs<seconds*1000)return stop(state,'wallMinutes','总时长已到限或不足以运行下一步');
  if(left.modelCalls<=0||calls>left.modelCalls)return stop(state,'modelCalls','模型用量已达上限或不足以下一次调用');
  const gpuMs=seconds*gpus*1000;
  if(gpuMs>left.gpuMs || (state.limits.gpuHours>0 && left.gpuMs<=0))return stop(state,'gpuHours','GPU 卡时已到限或不足以运行下一步');
  state.pending={id:newId(),key,calls,gpuMs,gpus,seconds,at:now,
    deadline:seconds ? Math.min(now+seconds*1000,state.authorization.deadline) : state.authorization.deadline};
  return state.pending;
}
export function reconcileToken(state,pending,mode,now){
  requireThat(['zero','unknown'].includes(mode),'人工对账须明确 usage=zero 或 usage=unknown');
  requireThat(pending?.id && pending?.request?.sha,'当前没有可核对的作业请求');
  return sha({kind:'manual-reconcile',task:state.id,topic:state.topic,revision:state.revision,
    job:pending.id,key:pending.key,request:pending.request.sha,deadline:pending.deadline,mode,now:now??null});
}
export function unsubmittedProof(pending){
  const attempts=Number.isSafeInteger(pending?.submissionAttempts)?pending.submissionAttempts:(pending?.submissionAttempted?1:0);
  const live=Boolean(pending?.submittedEvidence||pending?.observedRunning||pending?.observedLive||pending?.submissionAttempted
    ||pending?.lastStatus||pending?.submitResult||attempts>0&&!pending?.submitReply);
  const never=pending?.submissionAttempted!==true&&attempts===0&&!pending?.submitReply&&!pending?.submittedEvidence
    &&!pending?.observedRunning&&!pending?.observedLive&&!pending?.lastStatus;
  const directMissing=attempts===1&&pending?.submitReply?.status==='missing'&&!pending?.submittedEvidence
    &&!pending?.observedRunning&&!pending?.observedLive&&!pending?.lastStatus&&!pending?.submitResult;
  return {safe:Boolean(never||directMissing),never,directMissing,live,attempts};
}
export function closePending(state,{mode,confirm,evidence,now=Date.now()}){
  const p=state.pending;
  requireThat(p?.id && p.request?.sha,'当前没有待人工结案的作业');
  requireThat(confirm===reconcileToken({...state,pending:p},p,mode),'人工确认指纹不匹配，请重新读取当前状态','EVIDENCE_CHANGED');
  requireThat(!(state.reconciliations||[]).some(x=>x.jobId===p.id),'该作业已人工结案，禁止二次结算','ALREADY_SETTLED');
  const reservation={calls:p.calls||0,gpuMs:p.gpuMs||0};
  const record={jobId:p.id,key:p.key,request:p.request,revision:state.revision,deadline:p.deadline,mode,confirm,at:now,
    status:mode==='zero'?'abandoned_unsubmitted':'usage_unknown',reservation,evidence,
    pendingSnapshot:{submissionAttempted:Boolean(p.submissionAttempted),submissionAttempts:p.submissionAttempts||0,
      submitReply:p.submitReply||null,submittedEvidence:Boolean(p.submittedEvidence),observedRunning:Boolean(p.observedRunning),
      observedLive:Boolean(p.observedLive),lastStatus:p.lastStatus||null,queryObservation:p.queryObservation||null}};
  state.reconciliations ||= [];
  state.reconciliations.push(record);
  if(mode==='unknown'&&reservation.calls+reservation.gpuMs>0){
    state.holds ||= [];
    const hold={id:newId(),jobId:p.id,key:p.key,closureConfirm:confirm,calls:reservation.calls,gpuMs:reservation.gpuMs,at:now};
    state.holds.push(hold);record.hold=hold.id;
  }else record.hold=null;
  state.pending=null;
  return record;
}

export function settle(state,id,receipt,now=Date.now()) {
  const old=state.receipts.find(x=>x.id===id);
  if(old)return old;
  const p=state.pending;
  requireThat(p && p.id===id,'作业编号与未结算记录不符','JOB_MISMATCH');
  const {status,elapsedMs}=receipt;
  requireThat(['failed','succeeded','timeout','cancelled'].includes(status)
    && Number.isFinite(elapsedMs) && elapsedMs>=0,'远端结果或资源消耗未知，保留预留额度','UNKNOWN_COST');
  const calls=receipt.calls===undefined ? p.calls : receipt.calls;
  requireThat(Number.isSafeInteger(calls)&&calls>=0&&calls<=p.calls,'模型消耗不明，须先核对','UNKNOWN_COST');
  const gpuMs=Math.ceil(elapsedMs)*p.gpus;
  const row={key:p.key,id,status,startedAt:p.at,settledAt:now,elapsedMs:Math.ceil(elapsedMs),calls,gpuMs,
    billing:settleBilling(receipt.usage,calls,gpuMs,state.pricing),
    deadline:p.deadline,request:p.request||null,hash:receipt.hash||null,output:receipt.output||null};
  state.usage.modelCalls+=calls;
  state.usage.gpuMs+=gpuMs;
  state.receipts.push(row);
  state.pending=null;
  if(gpuMs>p.gpuMs)stop(state,'gpuHours','远端用量超过预留额度，已停止后续派工并保留实际消耗');
  return row;
}
