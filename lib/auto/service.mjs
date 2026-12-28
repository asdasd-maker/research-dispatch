import fs from 'node:fs';
import { checkedPath, listTasks, readTask, readText, requireThat, slug, transact, note, newId } from './store.mjs';
import { controlTask, createPlan, drive, reconcileTask } from './engine.mjs';
import { renderReport, summary, verifyTask, saveHandoff, candidateDetails } from './report.mjs';
import { maskSecrets } from '../validators.mjs';
import {formatBilling} from './billing.mjs';
import {validationPolicy} from './policy.mjs';

export const USAGE = [
  'research-dispatch auto · 按课题持久化的自动研究',
  '  auto plan "方向" [--topic <slug>] [--config dispatch/automation.json] [--json]',
  '  auto start --topic <slug> --revision <n> --confirm <planSha>',
  '  auto status|report|verify|pause|resume|export --topic <slug> [--json]',
  '  auto accept|reject --topic <slug> --revision <n> --confirm <baseline.confirm> [--recover]',
  '  auto reconcile --topic <slug> --revision <n> --job <作业号> --request <请求指纹> --usage <zero|unknown> --confirm <人工确认指纹>',
  '  auto decide <go|revise|kill> --idea <id> --topic <slug> --revision <n> --confirm <evidenceSha> [--note <意见>]',
  '  auto list [--json]',
  '预算覆盖启动后的等待时间与失败重试。start、accept、reject、resume 会持续运行到下一个等待点。',
  '只预览不调用模型。GO 只生成复现包与草稿。正式实验另行处理。\n若 REPRO 已签字但任务仍待验收，须人工核对证据并加 --recover 后恢复验收或拒绝；篡改证据不适用。\n人工对账只重新查询指定作业：查到终态按真实回执结算；本次查询明确返回 running 时禁止人工结案（zero/unknown 均拒绝），保留待结算与预留，等待真实终态；仅确证未提交可按 zero 零用量结案；其余确实查不到结果、查询失败或曾运行但当前失联的情况须显式 unknown 保守关闭并永久占用原预留。',
].join('\n');

export function loadProfile(root,file='dispatch/automation.json'){
  requireThat(typeof file==='string' && file.trim().length>0,'配置必须为项目内 JSON 路径');
  let rel=file.trim().replace(/\\/g,'/');
  while(rel.startsWith('./')) rel=rel.slice(2);
  requireThat(rel.endsWith('.json'),'配置必须为项目内 JSON');
  // Parent segments and absolute paths are left to checkedPath for a clear boundary error.
  const abs=checkedPath(root,rel);
  if(!fs.existsSync(abs))throw new Error('未找到 '+rel+'。请先配置目标环境和资源上限；已初始化项目可参考 dispatch/automation.example.json（或插件 examples/automation.example.json）');
  const raw=readText(root,rel,256*1024).replace(/^\uFEFF/,'');
  return JSON.parse(raw);
}

const active=new Map();
export function queueDriver(root,topic,options) {
  const key=JSON.stringify([root,topic]);
  if(active.has(key))return;
  const running=Promise.resolve().then(()=>drive(root,topic,options)).catch(async e=>{
    if(options.authorized && !await options.authorized())return;
    try {
      transact(root,topic,undefined,state=>{
        state.paused=true;
        state.error=maskSecrets(String(e.message)).slice(0,600);
        note(state,'自动任务暂停 · '+state.error);
      });
    } catch { /* Corrupt or inaccessible records are never overwritten. */ }
  }).finally(()=>active.delete(key));
  active.set(key,running);
}

export async function workflowRequest(root,args,options={}) {
  const {op}=args;
  const topic=op==='plan'&&!args.topic ? 'study-'+new Date().toISOString().slice(0,10).replace(/-/g,'')+'-'+newId().slice(0,6) : args.topic;
  if(op==='list')return listTasks(root);
  if(op==='profile') {
    const file=checkedPath(root,'dispatch/automation.json');
    if(!fs.existsSync(file))return null;
    const cfg=loadProfile(root);
    // Only expose UI fields. Never send a complete config or seat payload.
    return {limits:cfg.limits,policy:validationPolicy(cfg.policy),kind:cfg.target?.kind,host:cfg.target?.host,workDir:cfg.target?.workDir,
      devices:cfg.target?.devices,image:cfg.target?.image,seconds:cfg.target?.seconds,interpreter:cfg.target?.interpreter,
      allowGithub:cfg.target?.allowGithub,allowImagePull:cfg.target?.allowImagePull,
      hasMetric:Boolean(cfg.metric||cfg.target?.metric||cfg.baseline?.metric),hasAssets:Boolean(cfg.target?.assets?.length),
      hasPricing:cfg.pricing!=null,hasRepositories:Boolean(cfg.target?.repositories?.length)};
  }
  slug(topic);
  if(op==='plan'){
    const config=options.allowInline && args.config ? args.config : loadProfile(root,args.configFile);
    if(args.limits)config.limits={...config.limits,...args.limits};
    if(args.policy)config.policy={...config.policy,...args.policy};
    const state=createPlan(root,{topic,direction:args.direction,config});
    return summary(root,state);
  }
  let s=readTask(root,topic);
  if(op==='status')return {...summary(root,s),driverActive:active.has(JSON.stringify([root,topic])),error:s.error};
  if(op==='report')return renderReport(root,s);
  if(op==='details')return candidateDetails(root,s,args.idea,args.confirm);
  if(op==='verify')return verifyTask(root,s);
  if(op==='reconcile'){
    const next=await reconcileTask(root,topic,args,options);
    return {...summary(root,next),driverActive:active.has(JSON.stringify([root,topic]))};
  }
  if(op==='export'){
    requireThat(s.phase==='decided'&&s.decision.verdict==='go','只有人工 GO 后才能导出正式实验草稿');
    saveHandoff(root,s);
    return summary(root,s);
  }
  if(op==='pause'||op==='resume'||op==='continue'){
    if(op==='pause'||s.paused) s=controlTask(root,topic,op==='continue'?'resume':op,args.revision===undefined?{...args,revision:s.revision}:args);
    else requireThat(s.authorization,'任务尚未授权');
  } else s=controlTask(root,topic,op,args);
  if(['start','accept','reject','resume','continue'].includes(op)){
    if(options.background)queueDriver(root,topic,options);
    else s=await drive(root,topic,options);
  }
  return {...summary(root,s),driverActive:active.has(JSON.stringify([root,topic]))};
}

export function printSummary(s) {
  if(typeof s==='string')return s;
  if(Array.isArray(s))return s.map(x=>[x.topic,x.phase,'v'+x.revision].join(' · ')).join('\n')||'暂无自动任务';
  if(!s.phase)return JSON.stringify(s,null,2);
  const ready=s.candidates.filter(x=>x.canGo && ['awaiting_verdict','stopped'].includes(s.phase));
  const command='research-dispatch auto ';
  const tail=' --topic '+s.topic+' --revision '+s.revision+' --confirm ';
  const lines=['# '+s.topic+' · '+s.phaseLabel+' · v'+s.revision,s.direction,s.rationale];
  if(s.phase==='preview')lines.push(
    '执行目标 '+JSON.stringify(s.target),
    '模型与席位 '+JSON.stringify(s.workers),
    '总预算 '+JSON.stringify(s.limits),
    '验证策略 '+JSON.stringify(s.policy),
    '估价设置 '+(s.pricing?JSON.stringify(s.pricing):'未配置，费用按回执显示，缺失标为未知'),
    '从授权开始连续计时。每次启动一个模型执行位计一次，含失败与重试。单次实验按指定设备数 × 时长预留。轮次按一次多模型发散及后续验证计。',
    '请确认工作区、数据地址、公开代码和镜像权限。仅明确授权后执行',
    command+'start'+tail+s.planSha);
  if(s.phase==='awaiting_baseline')lines.push(
    '基线 '+JSON.stringify(s.baseline,null,2),'请人工验收，选择一条命令',
    command+'accept'+tail+s.baseline.confirm+(!s.accepted&&s.baseline?.recoverable?' --recover':''),
    command+'reject'+tail+s.baseline.confirm+(!s.accepted&&s.baseline?.recoverable?' --recover':''),
    ...(!s.accepted&&s.baseline?.recoverable?['REPRO 已签字但任务仍待验收。请人工核对证据；确认记录无误后加 --recover 恢复验收或拒绝（篡改证据不允许）。']:[]));
  if(s.billing&&s.phase!=='preview')lines.push(formatBilling(s.billing));
  for(const c of ready)lines.push('独立复验达标 · '+c.id+' '+c.title,'人工决定后，将 <决定> 替换为 go、revise 或 kill',
    command+'decide <决定> --idea '+c.id+tail+c.evidenceSha);
  if(s.pending){
    lines.push('待对账 '+s.pending.id+' · '+(s.pending.diagnostic||'执行中'));
    if(s.reconcile)lines.push(
      '人工核对后，可显式使用以下命令（不会自动派工或恢复暂停）：',
      command+'reconcile --topic '+s.topic+' --revision '+s.reconcile.revision+' --job '+s.reconcile.job+' --request '+s.reconcile.request+' --usage zero --confirm '+s.reconcile.zeroConfirm,
      command+'reconcile --topic '+s.topic+' --revision '+s.reconcile.revision+' --job '+s.reconcile.job+' --request '+s.reconcile.request+' --usage unknown --confirm '+s.reconcile.unknownConfirm);
  }
  if(s.phase!=='preview')lines.push('报告 '+s.report);
  if(s.handoff)lines.push('复现包 '+s.handoff);
  if(s.error)lines.push('异常 '+s.error);
  return lines.join('\n');
}
