import fs from 'node:fs';
import path from 'node:path';
import {acquireExclusiveLock,releaseExclusiveLock} from '../file-lock.mjs';
import {maskSecrets,checkAnchor} from '../validators.mjs';
import {writeHumanVerdict} from '../telemetry.mjs';
import {readTask,transact,readText,writeArtifact,jobDir,checkedPath,reference,sha,slug,requireThat,evidenceValid,evidenceId,note,verifyRefs} from './store.mjs';
import {remaining,validateLimits,authorize,reserve,settle,stop,reconcileToken,unsubmittedProof,closePending} from './ledger.mjs';
import {validateTarget,validateSpec,createExecutor} from './executor.mjs';
import {validateMetric} from '../outcomes.mjs';
import {workerPlan,seatCall} from './research.mjs';
import {WAITING,nextStep,acceptBaseline,failure,success} from './cycle.mjs';
import {saveReport,saveHandoff,phases} from './report.mjs';

import {validationPolicy} from './policy.mjs';
import {validatePricing} from './billing.mjs';
import {planDigest,validationVersion,checkGo,verifyBaseline,verifyLedger,baselineRecovery} from './proof.mjs';
import {canonicalHash} from '../replication.mjs';

const SEATS='dispatch/seats.json';
const roleFiles=['scout','diverger','reviewer','novelty'].map(x=>'roles/'+x+'.md');
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
const textError=e=>maskSecrets(String(e?.message||e)).slice(0,1200);
export function createPlan(root,{topic,direction,config}){
  slug(topic);
  requireThat(typeof direction==='string' && direction.trim() && direction.length<=2000,'请给出研究方向');
  requireThat(config && typeof config==='object','缺少自动研究配置');
  const limits=validateLimits(config.limits);
  const target=validateTarget(config.target);
  if(target.kind==='local'){
    requireThat(fs.existsSync(target.workDir)&&fs.statSync(target.workDir).isDirectory(),'本地执行目录不存在，请先准备专用目录');
    requireThat(!path.relative(path.resolve(target.workDir),fs.realpathSync.native(target.workDir)),'请指定本地目录真实路径');
  }
  requireThat(target.allowGithub || target.repositories.length,'未配置代码来源。请指定已准备的 repositories，或明确允许获取公开 GitHub 实现。');
  requireThat(target.devices.length===0 || limits.gpuHours>0,'GPU 作业需要明确授权正卡时');
  const metric=config.metric?validateMetric(config.metric):null;
  const configRefs=[SEATS,...roleFiles].map(file=>reference(root,file));
  const workers=workerPlan(root,config.workers);
  const paperCount=config.paperCount??5,maxRepairs=config.maxRepairs??1;
  requireThat(Number.isSafeInteger(paperCount)&&paperCount>=1&&paperCount<=30,'文献数量须为 1–30');
  requireThat(Number.isSafeInteger(maxRepairs)&&maxRepairs>=0&&maxRepairs<=3,'技术修复次数须为 0–3');
  const policy=validationPolicy(config.policy),pricing=validatePricing(config.pricing);
  const plan={direction:direction.trim(),limits,target,workers,metric,paperCount,maxRepairs,configRefs,policy,pricing,validationVersion};
  // Legacy manual rounds must remain independent. Auto owns a new namespace.
  for(const name of ['briefs','cards']){
    const dir=checkedPath(root,'ideas/'+topic+'/'+name);
    if(fs.existsSync(dir))requireThat(!fs.readdirSync(dir).some(x=>!x.startsWith('.')),
      '课题含已有科研工单，请使用新课题名或继续原任务');
  }
  return transact(root,topic,undefined,s=>{
    Object.assign(s,plan,{phase:'preview',candidates:[],winners:[],holdouts:[],round:0,rounds:[],sequence:0,exclusions:[]});
    s.planSha=planDigest(s);
    note(s,'已生成预览。未使用模型、算力或远端连接');
  },{create:true});
}

function verifyConfig(root,s){
  requireThat(s.validationVersion===validationVersion,'旧版任务可查阅，继续验证需建立新版计划','PLAN_CHANGED');
  requireThat(planDigest(s)===s.planSha && verifyRefs(root,s.configRefs),'计划、阵容或角色材料已变更，请核对后使用新计划','PLAN_CHANGED');
  requireThat(!process.env.SHOW_PAYLOAD_TO && process.env.CALIBRATION!=='1' && process.env.DRY!=='1'
    && process.env.ALLOW_NO_PROVENANCE!=='1' && process.env.ALLOW_REANCHOR!=='1','自动任务不可混用校准、预演、重锚或载荷重定向环境变量');
  const current=workerPlan(root,s.workers);
  requireThat(sha(current)===sha(s.workers),'模型阵容或实际调用数量已变更，拒绝使用旧的授权','PLAN_CHANGED');
}
function driverFile(root,topic){return checkedPath(root,jobDir(topic)+'/driver.lock');}
const taskOutput=(s,id)=>jobDir(s.topic)+'/operations/'+id+'.result.json';
const scopeActive=async options=>!options.authorized || Boolean(await options.authorized());

export function controlTask(root,topic,op,args={}) {
  const state=readTask(root,topic);
  requireThat(Number.isSafeInteger(args.revision),'操作须确认当前任务版本','STALE_TASK');
  if(op==='start'||op==='accept'||op==='resume')verifyConfig(root,state);
  let rollback=null;
  if(op==='accept'&&state.phase==='awaiting_baseline'&&state.baseline?.dir){
    try {
      const file=state.baseline.dir+'/REPRO.md';
      const raw=readText(root,file);
      if(raw.endsWith('SIGNOFF: PENDING\n')){
        rollback={file,raw,signedText:raw.slice(0,-'PENDING\n'.length)+'PASS\n',
          baselineId:state.baseline.id,refsSha:sha(state.baseline.refs)};
      }
    } catch {}
  }
  let next;
  try {
    next=transact(root,topic,args.revision,s=>{
    if(op==='start')authorize(s,args.confirm);
    else if(op==='pause'){
      requireThat(s.authorization && !WAITING.has(s.phase),'当前不在自动运行阶段');
      s.paused=true;note(s,'已暂停新派工，现有作业仍受原额度约束');
    }else if(op==='resume'){
      requireThat(s.authorization && !s.stop && !WAITING.has(s.phase),'当前任务不可自动继续');
      s.paused=false;
      delete s.error;
      note(s,'恢复任务，先核对未结算作业');
    }else if(op==='accept'||op==='reject'){
      requireThat(s.baseline?.id && args.confirm===sha(s.baseline.refs),'须核对当前基线证据后明确操作','EVIDENCE_CHANGED');
      const recover=args.recover===true || args.recover==='confirm-signed-repro';
      if(args.recover!==undefined && args.recover!==false && !recover)throw new Error('恢复确认参数无效');
      if(op==='accept'){
        verifyBaseline(root,s,{recover});
        acceptBaseline(root,s,true,{recover});
      } else acceptBaseline(root,s,false,{recover});
    }else if(op==='decide'){
      requireThat(['awaiting_verdict','stopped'].includes(s.phase)&&!s.pending,'仍有待处理的执行或结果');
      const idea=s.candidates.find(i=>i.id===args.idea);
      requireThat(idea && evidenceValid(root,s,idea) && evidenceId(s,idea)===args.confirm,'证据有更新，请重新审阅','EVIDENCE_CHANGED');
      requireThat(['go','revise','kill'].includes(args.decision),'必须显式选择 go / revise / kill');
      requireThat(!s.decisions?.[idea.id],'此候选的人工裁决已记录，请刷新当前结果','STALE_TASK');
      if(args.decision==='go'){
        verifyLedger(root,s);
        const review=checkGo(root,s,idea);
        requireThat(review.canGo,'GO 需要完成本方案的独立复验 · '+review.reason,'EVIDENCE_CHANGED');
      }
      const verdict=writeHumanVerdict(root,{topic,ideaId:idea.id,decision:args.decision,
        note:args.note,expectedBriefSha:reference(root,idea.brief).sha.slice(0,12),requireBriefSha:true,
        expectedVerdictSha:args.verdictSha??'',expectedEvidenceSha:args.confirm,taskRevision:s.revision,
        appendDeadEnd:args.decision==='kill'&&args.appendDeadEnd===true,deadEndSummary:args.deadEndSummary||''});
      requireThat(verdict.ok,verdict.error,verdict.code);
      const decision={at:Date.now(),idea:idea.id,verdict:args.decision,reason:args.note||'',file:verdict.verdictRel,
        evidence:args.confirm,verdictSha:verdict.verdictSha};
      s.decisions ||= {};
      s.decisions[idea.id]=decision;
      if(args.decision==='go' || (s.winners?.length && s.winners.every(id=>s.decisions[id])) || s.candidates.every(x=>s.decisions[x.id])){
        s.decision=decision;
        s.phase='decided';
      }
      note(s,'用户裁决 '+args.decision+' · '+idea.id+'。不会自动冻结或启动正式实验。');
    }else throw new Error('未知任务操作 '+op);
  });
  } catch(e){
    if(rollback){
      try {
        const now=readTask(root,topic);
        const rawNow=readText(root,rollback.file);
        const unchanged=now.phase==='awaiting_baseline'&&now.baseline?.id===rollback.baselineId
          &&sha(now.baseline.refs)===rollback.refsSha&&rawNow===rollback.signedText;
        if(unchanged){
          writeArtifact(root,rollback.file,rollback.raw,{replace:true});
          const check=checkAnchor(root,rollback.file.slice(0,-'/REPRO.md'.length));
          requireThat(!check.ok,'基线拒绝恢复校验异常：REPRO 仍被识别为已签字');
        }
      } catch {}
    }
    throw e;
  }
  return deliver(root,next);
}

function reconcileRequestMatches(ref,arg){
  return typeof arg==='string' && (arg===ref.sha || arg===ref.file || (arg.length>=12 && ref.sha.startsWith(arg)));
}

export async function reconcileTask(root,topic,args={},options={}) {
  const file=driverFile(root,topic);
  const lock=acquireExclusiveLock(file);
  if(!lock.ok){
    if(lock.code==='BUSY')throw Object.assign(new Error('任务驱动正在运行，不能同时人工对账；请等待驱动停止后重试'),{code:'DRIVER_BUSY'});
    throw lock.error||new Error('无法锁定任务');
  }
  try {
    const initial=readTask(root,topic);
    const job=typeof args.job==='string'&&args.job.trim()?args.job.trim():'';
    const usage=args.usage;
    requireThat(job,'人工对账须指定作业号 --job');
    requireThat(['zero','unknown'].includes(usage),'人工对账须明确 usage=zero 或 usage=unknown');
    requireThat(typeof args.confirm==='string'&&args.confirm.length>0,'人工对账须明确确认当前 fingerprint','EVIDENCE_CHANGED');
    const prior=(initial.reconciliations||[]).find(x=>x.jobId===job);
    if(prior){
      requireThat(reconcileRequestMatches(prior.request,args.request),'作业请求编号与已结案记录不符','JOB_MISMATCH');
      requireThat(prior.mode===usage,'该作业已按另一种方式人工结案，禁止二次结算','ALREADY_SETTLED');
      requireThat(prior.confirm===args.confirm,'人工确认指纹不匹配已结案记录','EVIDENCE_CHANGED');
      if(args.revision!==undefined)requireThat(args.revision===initial.revision||args.revision===prior.revision,'任务版本已更新，请刷新核对','STALE_TASK');
      return initial;
    }
    requireThat(Number.isSafeInteger(args.revision)&&args.revision===initial.revision,'任务版本已更新，请刷新核对','STALE_TASK');
    const p=initial.pending;
    if(!p){
      requireThat(!(initial.receipts||[]).some(x=>x.id===job),'该作业已按真实回执结算，禁止人工二次结账','ALREADY_SETTLED');
      throw Object.assign(new Error('当前没有待核对的作业'),{code:'JOB_MISMATCH'});
    }
    requireThat(p.id===job,'作业编号与未结算记录不符','JOB_MISMATCH');
    requireThat(reconcileRequestMatches(p.request,args.request),'作业请求编号不符','JOB_MISMATCH');
    requireThat(verifyRefs(root,[p.request]),'未结算请求已发生变化，请核对原件','EVIDENCE_CHANGED');
    const expected=reconcileToken(initial,p,usage);
    requireThat(args.confirm===expected,'人工确认指纹不匹配当前任务版本、作业、请求或期限，请刷新核对','EVIDENCE_CHANGED');
    const op=JSON.parse(readText(root,p.request.file));
    requireThat(op.channel==='job','仅远端作业支持人工查询对账；模型调用不可按未提交或未知用量人工清零');
    const execute=options.executor||createExecutor(initial.target);
    const query={action:'query',task:initial.id,id:p.id,spec:op.spec,deadline:p.deadline,target:initial.target};
    let reply=null,queryError=null;
    try {reply=await execute(query);}
    catch(e){
      if(e?.code==='JOB_MISMATCH')throw e;
      queryError=e;
    }
    const terminal=new Set(['succeeded','failed','timeout','cancelled']);
    if(reply&&typeof reply==='object'){
      if(reply.id!==undefined&&reply.id!==p.id)requireThat(false,'执行器返回的作业编号与待核对作业不符','JOB_MISMATCH');
      if(reply.task!==undefined&&reply.task!==initial.id)requireThat(false,'执行器返回的课题编号与当前任务不符','JOB_MISMATCH');
      if(reply.key!==undefined&&reply.key!==p.key)requireThat(false,'执行器返回的步骤编号与当前预留不符','JOB_MISMATCH');
    }
    // Only a terminal reply may settle. An explicit "running" answer proves the
    // remote job may still finish and write a real receipt; closing it here (as
    // zero or unknown) would detach local tracking, create a permanent hold and
    // make a later real terminal receipt unrecoverable. The local driver lock
    // says nothing about the remote job's state.
    if(!queryError && reply && reply.status==='running'){
      requireThat(false,
        '执行端明确答复该作业仍在运行中，拒绝人工结案（zero/unknown 均不可）。请等待作业结束或由驱动重新查询取得真实终态后再对账；当前保留待结算作业、原始请求证据与预算预留',
        'RECONCILE_UNSAFE');
    }
    if(!queryError && reply && terminal.has(reply.status)){
      requireThat(reply.id===p.id&&reply.task===initial.id&&Number.isFinite(reply.elapsedMs)&&reply.elapsedMs>=0,
        '作业终止回执与当前作业不匹配或消耗不明，拒绝结案','JOB_MISMATCH');
      const outfile=taskOutput(initial,p.id);
      let responseRef;
      if(fs.existsSync(checkedPath(root,outfile))){
        responseRef=reference(root,outfile);
        const existing=JSON.parse(readText(root,responseRef.file));
        requireThat(existing.id===p.id&&existing.task===initial.id&&existing.status===reply.status,
          '已有作业回执与查询结果不符，请核对原件','EVIDENCE_CONFLICT');
      } else {
        responseRef=writeArtifact(root,outfile,reply);
      }
      const done=consume(root,initial,op,responseRef);
      return deliver(root,done);
    }
    if(usage==='zero'){
      const proof=unsubmittedProof(p);
      requireThat(!queryError&&reply?.status==='missing'&&reply.id===p.id&&reply.task===initial.id&&proof.safe,
        '无法确证作业未提交或曾运行；拒绝零用量结案。人工核对后仅可显式使用 usage=unknown 保守关闭并保留未知用量',
        'RECONCILE_UNSAFE');
    }
    const next=transact(root,topic,args.revision,current=>{
      requireThat(current.pending?.id===p.id&&current.pending?.key===p.key,'作业已在另一窗口处理，请重新读取','STALE_TASK');
      requireThat(reconcileRequestMatches(current.pending.request,args.request)&&verifyRefs(root,[current.pending.request]),
        '未结算请求已变化，请重新核对','EVIDENCE_CHANGED');
      const confirm=reconcileToken(current,current.pending,usage);
      requireThat(args.confirm===confirm,'人工确认指纹不匹配，请刷新核对','EVIDENCE_CHANGED');
      const proof=unsubmittedProof(current.pending);
      requireThat(!(!queryError&&reply?.status==='running'),
        '执行端明确答复该作业仍在运行中，拒绝人工结案；请等待真实终态后再对账，当前保留待结算作业、原始请求证据与预算预留',
        'RECONCILE_UNSAFE');
      if(usage==='zero'){
        requireThat(!queryError&&reply?.status==='missing'&&reply.id===p.id&&reply.task===initial.id&&proof.safe,
          '无法确证作业未提交或曾运行，拒绝零用量结案','RECONCILE_UNSAFE');
      }
      const evidence={query:{status:reply?.status||'error',reason:queryError?textError(queryError):(reply?.reason?maskSecrets(String(reply.reason)):''),
        at:Date.now()},queryError:Boolean(queryError),proof:{safe:proof.safe,never:proof.never,directMissing:proof.directMissing,attempts:proof.attempts}};
      closePending(current,{mode:usage,confirm,evidence,now:Date.now()});
      note(current,'人工结案 '+p.id+' · '+(usage==='zero'?'确认未提交零用量，不扣预留':'用量未知，转为永久预留占用，不写作零或成功回执'));
      failure(root,current,op,usage==='zero'
        ?'人工核对确认作业未提交，按零用量结案；不重派原作业'
        :'人工核对确认无法取得可靠回执，按未知用量保守结案并保留永久预留；不重派原作业');
      return current;
    });
    return deliver(root,next);
  } finally {releaseExclusiveLock(file,lock.nonce);}
}

function deliver(root,state) {
  saveReport(root,state);
  if(state.phase==='decided' && state.decision.verdict==='go')saveHandoff(root,state);
  return state;
}

function reserveNext(root,s){
  return transact(root,s.topic,s.revision,current=>{
    const op=nextStep(root,current);
    if(!op || current.stop)return;
    const isJob=op.channel==='job';
    if(isJob){
      try {op.spec=validateSpec(op.spec,current.target);}
      catch(e){failure(root,current,op,textError(e));return;}
    }
    const calls=isJob?0:op.calls;
    const gpus=isJob && op.kind!=='inspect'?s.target.devices.length:0;
    const seconds=isJob?op.seconds:0;
    const key=(++current.sequence)+'-'+op.kind;
    const pending=reserve(current,key,{calls,gpus,seconds});
    if(!pending)return;
    pending.channel=op.channel;
    pending.kind=op.kind;
    if(op.kind==='replica'){
      const inputSha=canonicalHash(op.spec.inputs);
      requireThat(!current.holdouts.some(x=>x.inputSha===inputSha),'复验工况已使用');
      current.holdouts.push({id:pending.id,inputSha,idea:current.focus});
    }
    pending.request=writeArtifact(root,jobDir(s.topic)+'/operations/'+pending.id+'.request.json',op);
    note(current,'预留 '+key+' · '+pending.id);
  });
}

function consume(root,s,op,responseRef) {
  return transact(root,s.topic,undefined,current=>{
    const p=current.pending;
    requireThat(p?.id===s.pending.id,'作业已在另一窗口处理，请重新读取','STALE_TASK');
    requireThat(verifyRefs(root,[responseRef,p.request]),'执行请求或回执已更改','EVIDENCE_CHANGED');
    const reply=JSON.parse(readText(root,responseRef.file));
    requireThat(reply.id===p.id && reply.task===current.id,'回执与课题或作业编号不符');
    const receipt=settle(current,p.id,{status:reply.status,elapsedMs:reply.elapsedMs,hash:reply.hash,usage:op.channel==='model'?reply.usage:undefined,output:responseRef});
    if(current.stop)return;
    if(reply.status==='succeeded') {
      try {success(root,current,op,reply.output,receipt,responseRef);}
      catch(e){
        if(['EVIDENCE_CHANGED','EVIDENCE_CONFLICT','TASK_CORRUPT'].includes(e.code))stop(current,'evidence',textError(e));
        else failure(root,current,op,textError(e),responseRef);
      }
    }else failure(root,current,op,reply.error || reply.status,responseRef);
    note(current,op.kind+' · '+reply.status+' · '+p.id);
  });
}

export async function resumeOperation(root,s,options,execute,first) {
  const p=s.pending;
  requireThat(verifyRefs(root,[p.request]),'未结算请求被修改，保留预留额度','EVIDENCE_CHANGED');
  const op=JSON.parse(readText(root,p.request.file));
  const file=taskOutput(s,p.id);
  if(fs.existsSync(checkedPath(root,file)))return consume(root,s,op,reference(root,file));
  if(!await scopeActive(options))return null;
  let reply;
  if(op.channel==='model'){
    if(!first){
      // A message may already have reached the provider. Never send it twice.
      // Charge the entire pre-authorized upper bound and clearly record the lost reply.
      reply={task:s.id,id:p.id,status:'failed',error:'上次派工回执丢失，按已预留用量结算，跳过原请求',elapsedMs:Math.max(0,Date.now()-p.at)};
    }else{
      const before=Date.now(),usage=[];
      try{
        const timeout=Math.min(p.deadline-before,900000);
        requireThat(timeout>=500,'已到总期限');
        const output=await seatCall(root,s,op,timeout,async()=>{
          if(!await scopeActive(options) || Date.now()>=p.deadline)return false;
          const current=readTask(root,s.topic);
          return !current.paused && current.pending?.id===p.id;
        },row=>usage.push(row));
        reply={task:s.id,id:p.id,status:'succeeded',output,elapsedMs:Date.now()-before};
      }catch(e){reply={task:s.id,id:p.id,status:'failed',elapsedMs:Math.max(0,Date.now()-before),error:textError(e)};}
      reply.usage=usage;
    }
  }else{
    const query={action:'query',task:s.id,id:p.id,spec:op.spec,deadline:p.deadline,target:s.target};
    const submit={...query,action:'submit'};
    const persistEvidence=async patch=>{
      try {
        transact(root,s.topic,undefined,current=>{
          if(current.pending?.id!==p.id)return;
          for(const [key,value] of Object.entries(patch)){
            if(value===null)delete current.pending[key];
            else current.pending[key]=value;
          }
        });
      } catch { /* evidence is also retained in task diagnostics; do not hide the original reply */ }
    };
    const liveStatuses=new Set(['running','unknown','succeeded','failed','cancelled','timeout']);
    const hasPersistedLive=Boolean(p.submittedEvidence||p.observedRunning||p.observedLive||p.lastStatus&&liveStatuses.has(p.lastStatus));
    // Submission evidence (submissionAttempted/submissionAttempts/submitReply) and
    // query observations (queryObservation) live in separate fields. A query
    // returning "missing" never proves that an earlier submit request, whose
    // reply may have been lost, did not reach the execution host.
    const priorAttempts=Number.isSafeInteger(p.submissionAttempts)?p.submissionAttempts:(p.submissionAttempted?1:0);
    // Only a direct reply to the submit request itself can verify non-creation.
    const submitProvenUnsubmitted=Boolean(p.submitReply&&p.submitReply.status==='missing');
    const neverSubmitted=priorAttempts===0&&!hasPersistedLive&&!p.submitReply;
    const confirmedUnsubmitted=()=>!sawLive&&(neverSubmitted||submitProvenUnsubmitted);
    let attempts=priorAttempts;
    let sawLive=hasPersistedLive;
    let persistedStatus=p.lastStatus||'';
    let persistedQuery=p.queryObservation?.status||'';
    try {
      const observeReply=async reply=>{
        if(!reply||!liveStatuses.has(reply.status))return;
        sawLive=true;
        const patch={lastStatus:reply.status,lastSeenAt:Date.now(),submittedEvidence:true};
        if(reply.status==='running')patch.observedRunning=true;
        if(persistedStatus===reply.status && reply.status!=='running')return;
        persistedStatus=reply.status;
        await persistEvidence(patch);
      };
      const recordQuery=async reply=>{
        if(!reply||typeof reply.status!=='string'||persistedQuery===reply.status)return;
        persistedQuery=reply.status;
        await persistEvidence({queryObservation:{status:reply.status,at:Date.now()}});
      };
      const submitOnce=async()=>{
        attempts+=1;
        // A new attempt replaces any stale reply from an earlier submit.
        await persistEvidence({submissionAttempted:true,submissionAttempts:attempts,
          submissionAttemptedAt:Date.now(),submitReply:null,submitResult:null});
        reply=await execute(submit);
        if(reply&&reply.status==='missing')await persistEvidence({submitReply:{status:'missing',at:Date.now()}});
        await observeReply(reply);
      };
      if(first){
        await submitOnce();
      } else {
        reply=await execute(query);
        await recordQuery(reply);
        await observeReply(reply);
      }
      if(reply.status==='missing' && !first && Date.now()<p.deadline && confirmedUnsubmitted()){
        await submitOnce();
      }
      if(reply.status==='missing'){
        if(Date.now()>=p.deadline && confirmedUnsubmitted()){
          reply={task:s.id,id:p.id,status:'failed',elapsedMs:0,
            error:'作业已过期且服务端确认未提交，按失败幂等结算，不重派也不扣费'};
        } else {
          const err=Object.assign(new Error(reply.reason || (sawLive||hasPersistedLive?'服务端暂时查不到已提交作业，无法证明尚未执行，保留预留待人工核对':'作业提交结果未知，查询缺失不能证明尚未执行，保留预留待人工核对')),{code:'JOB_UNCONFIRMED'});
          throw err;
        }
      }
      for(let polls=0;['running','unknown','missing'].includes(reply.status);polls++){
        if(options.returnOnSubmit)return null;
        await observeReply(reply);
        if(Date.now()>p.deadline+15000 || reply.status!=='running'){
          if(reply.status==='missing' && Date.now()>=p.deadline && confirmedUnsubmitted()){
            reply={task:s.id,id:p.id,status:'failed',elapsedMs:0,
              error:'作业已过期且服务端确认未提交，按失败幂等结算，不重派也不扣费'};
            break;
          }
          throw Object.assign(new Error(reply.reason || '未取得终止回执，保留原作业和预算预留'),{code:reply.status==='missing'?'JOB_UNCONFIRMED':'JOB_PENDING'});
        }
        const live=readTask(root,s.topic);
        if(live.paused||!await scopeActive(options))return null;
        await delay(Math.min(5000,350+polls*300));
        if(!await scopeActive(options))return null;
        reply=await execute(query);
        await recordQuery(reply);
        await observeReply(reply);
      }
      requireThat(reply.id===p.id && reply.task===s.id && Number.isFinite(reply.elapsedMs)
        && reply.elapsedMs>=0 && ['succeeded','failed','cancelled','timeout'].includes(reply.status),
        '作业终止状态或消耗无法核对，请检查执行机回执');
    } catch(e) {
      // Uncertain transport cannot authorize another job or release the reservation.
      if(await scopeActive(options))transact(root,s.topic,undefined,current=>{
        if(current.pending?.id===p.id){
          current.pending.diagnostic=textError(e);
          if(e?.code==='JOB_UNCONFIRMED'){
            current.pending.needsReconcile=true;
            note(current,'作业提交或运行证据与当前查询不一致，保留原作业与预算预留待人工核对 · '+current.pending.diagnostic);
          }
          if(remaining(current).wallMs<=0){
            current.pending.needsReconcile=true;
            current.paused=true;
            note(current,'总时限届满且作业回执未确认，保留预留并暂停，请人工核对后继续 · '+current.pending.diagnostic);
          } else if(e?.code!=='JOB_UNCONFIRMED') {
            note(current,'需要对账 · '+current.pending.diagnostic);
          }
        }
      });
      return null;
    }
  }
  if(!await scopeActive(options))return null;
  const ref=writeArtifact(root,file,reply);
  return consume(root,s,op,ref);
}

export async function drive(root,topic,options={}) {
  if(!await scopeActive(options))return null;
  const file=driverFile(root,topic);
  const lock=acquireExclusiveLock(file);
  if(!lock.ok){
    if(lock.code==='BUSY') return readTask(root,topic);
    throw lock.error||new Error('无法锁定任务');
  }
  try{
    let s=readTask(root,topic);
    const execute=options.executor || createExecutor(s.target);
    let steps=0;
    while(true) {
      if(!await scopeActive(options))return null;
      s=readTask(root,topic);
      if(s.paused||WAITING.has(s.phase))return deliver(root,s);
      if(options.maxSteps && steps++>=options.maxSteps)return s;
      const first=!s.pending;
      if(first) {
        verifyConfig(root,s);
        if(remaining(s).wallMs<=0){
          s=transact(root,topic,s.revision,c=>stop(c,'wallMinutes','总时间已用尽'));
          return deliver(root,s);
        }
        try{s=reserveNext(root,s);}
        catch(e){
          if(e.code==='STALE_TASK')continue;
          throw e;
        }
      }
      if(s.pending){
        const next=await resumeOperation(root,s,options,execute,first);
        if(!next)return await scopeActive(options)?deliver(root,readTask(root,topic)):null;
        s=next;
      }
      if(options.onUpdate && await scopeActive(options))options.onUpdate({
        topic,revision:s.revision,phase:s.phase,phaseLabel:phases[s.phase],events:s.history.slice(-4)
      });
    }
  }finally{releaseExclusiveLock(file,lock.nonce);}
}
