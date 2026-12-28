import { useThemePreference } from './theme-runtime.js';

const running = task => task && !task.paused && !['preview','awaiting_baseline','stopped','awaiting_verdict','decided'].includes(task.phase);
const num = x => Number.isFinite(x) ? String(Number(x.toFixed(5))) : '—';
const union = (a,b) => [a,b].filter(Boolean).join(' · ');
const seconds = ms => Math.ceil((ms||0)/1000);
const strategies={auto:'按任务选择',balanced:'均衡',discovery:'优先创新',economy:'优先节省算力',simulation:'优先验证条件'};
const factorNames={novelty:'创新性',review:'评审',cost:'成本',testability:'可验证性'};
const confidence={low:'低',mid:'中',high:'高',unknown:'未知'};
const costText=v=>Object.entries(v||{}).map(([currency,value])=>value+' '+currency).join('，')||'未提供';
const weightsText=w=>Object.entries(w||{}).map(([key,v])=>factorNames[key]+' '+num(100*v)+'%').join(' · ');
const initial = {
  topK:1,ranking:'auto',adaptive:true,minConfidence:.5,editableFiles:'',
  direction:'',topic:'',kind:'ssh',host:'',workDir:'',devices:'',image:'',interpreter:'python3',seconds:600,
  modelCalls:60,gpuHours:0,rounds:3,wallMinutes:240,allowGithub:false,allowImagePull:false,profile:false,
};

const profileTargetFields = [
  ['kind','执行方式'],['host','主机'],['workDir','工作目录'],['devices','设备'],
  ['image','镜像'],['interpreter','解释器'],['seconds','单次作业秒数'],
];
function profileTargetValue(defaults, key, fallback) {
  const value = defaults?.[key];
  if (Array.isArray(value)) return value.join(',');
  return value ?? fallback;
}
export function profileToggleResult(prev, defaults, checked, initialized) {
  if (checked) return { form: { ...prev, profile: true }, initialized, notice: '' };
  if (!prev.profile) return { form: prev, initialized, notice: '' };
  const d = defaults || {};
  if (!initialized) {
    const copied = { ...prev };
    for (const [key] of profileTargetFields) copied[key] = profileTargetValue(d, key, prev[key]);
    return {
      form: { ...copied, profile: false, allowGithub: false, allowImagePull: false },
      initialized: true,
      notice: '',
    };
  }
  const skipped = [];
  for (const [key, label] of profileTargetFields) {
    const projectValue = profileTargetValue(d, key, prev[key]);
    if (String(projectValue) !== String(prev[key])) skipped.push(label + '（项目配置 ' + projectValue + '，保留 ' + prev[key] + '）');
  }
  const tail = '网络访问与镜像拉取权限已关闭，仍需明确勾选授权。';
  return {
    form: { ...prev, profile: false, allowGithub: false, allowImagePull: false },
    initialized: true,
    notice: skipped.length
      ? '已保留当前草稿，未复制以下项目设置：' + skipped.join('、') + '；' + tail
      : '已保留当前草稿，未复制项目设置；' + tail,
  };
}

export function createWorkflow({React,project,Topology,themeRuntime}) {
  const h=React.createElement;
  const call=request=>project.request({op:'workflow',request},'projects');
  const btn=(name,action,disabled=false,primary=false)=>h('button',{type:'button',
    className:'rda-button'+(primary?' is-primary':''),disabled,onClick:action},name);
  const mini=(label,value)=>h('div',{className:'rda-mini'},h('small',null,label),h('strong',null,value));
  const group=(title,body)=>h('section',{className:'rda-section'},h('h3',null,title),body);

  function Form({busy,submit,defaults}){
    const [f,set]=React.useState(()=>({...initial,...defaults?.limits,topK:defaults?.policy?.topK??1,ranking:defaults?.policy?.ranking??'auto',
      adaptive:defaults?.policy?.adaptive??true,minConfidence:defaults?.policy?.minConfidence??.5,profile:Boolean(defaults)}));
    const setField=(name,value)=>set(prev=>({...prev,[name]:value}));
    function field(label,name,type='text',placeholder='',extra={}){
      return h('label',{className:'rda-field'},h('span',null,label),h('input',{type,value:f[name],required:true,
        disabled:busy,placeholder,onChange:e=>setField(name,e.target.value),...extra}));
    }
    const check=(name,label)=>h('label',{className:'rda-check'},h('input',{type:'checkbox',disabled:busy,
      checked:f[name],onChange:e=>setField(name,e.target.checked)}),label);
    const [profileNotice,setProfileNotice]=React.useState('');
    const profileInitialized=React.useRef(false);
    const toggleProfile=checked=>{
      const result=profileToggleResult(f,defaults,checked,profileInitialized.current);
      profileInitialized.current=result.initialized;
      setProfileNotice(result.notice);
      set(result.form);
    };
    function plan(e){
      e.preventDefault();
      if(busy)return;
      const limits={modelCalls:Number(f.modelCalls),gpuHours:Number(f.gpuHours),rounds:Number(f.rounds),wallMinutes:Number(f.wallMinutes)};
      const target={kind:f.kind,workDir:f.workDir.trim(),image:f.image.trim(),interpreter:f.interpreter.trim(),
        devices:f.devices.trim()?f.devices.split(',').map(d=>/^\d+$/.test(d.trim())?Number(d.trim()):-1):[],
        editableFiles:f.editableFiles.split(/[\r\n,]+/).map(x=>x.trim()).filter(Boolean),
        host:f.host.trim(),seconds:Number(f.seconds),allowGithub:f.allowGithub,allowImagePull:f.allowImagePull};
      const policy={topK:Number(f.topK),minConfidence:Number(f.minConfidence),ranking:f.ranking,adaptive:f.adaptive};
      submit({op:'plan',topic:f.topic.trim(),direction:f.direction,limits,policy,...(f.profile?{}:{config:{target,limits}})});
    }
    return h('form',{onSubmit:plan,className:'rda-form'},
      h('p',{className:'rda-kicker'},'新课题'),
      h('h2',null,'从研究方向开始'),
      h('p',{className:'rda-hint'},'先预览目标、预算和执行模型。确认授权前不会派工或连接服务器。'),
      h('div',{className:'rda-section'},
        field('课题标识（可选）','topic','text','留空自动分配，例如 adaptive-step',{required:false,pattern:'[a-zA-Z0-9][a-zA-Z0-9_\\-]{0,62}'}),
        h('label',{className:'rda-field'},h('span',null,'研究方向'),
          h('textarea',{value:f.direction,required:true,rows:3,maxLength:2000,disabled:busy,
            placeholder:'例如，在积分误差低于 0.02 m 的条件下，降低仿真求解耗时。',onChange:e=>setField('direction',e.target.value)}))),
      group('资源上限',h('div',{className:'rda-grid'},
        field('模型派工次数','modelCalls','number','',{min:1,step:1}),
        field('GPU 卡时','gpuHours','number','',{min:0,step:'any'}),
        field('总时长（分钟）','wallMinutes','number','',{min:1,step:1}),
        field('最多轮次','rounds','number','',{min:1,step:1}))),
      h('details',{className:'rda-section rda-advanced'},
        h('summary',null,'验证策略 · '+(f.profile&&defaults?.policy?.weights?'项目自定义权重':strategies[f.ranking])+' · 目标 '+f.topK+' 个可靠候选'),
        h('div',{className:'rda-grid two'},
          field('达标候选数','topK','number','',{min:1,max:10,step:1}),
          field('查新最低置信度','minConfidence','number','',{min:.5,max:1,step:.01}),
          f.profile&&defaults?.policy?.weights?h('p',null,weightsText(defaults.policy.weights)):
            h('label',{className:'rda-field'},'实验排序',h('select',{value:f.ranking,disabled:busy,
              onChange:e=>setField('ranking',e.target.value)},
              ...Object.entries(strategies).map(([key,value])=>h('option',{key,value:key},value)))),
          check('adaptive','按剩余模型额度调节发散数量')),
        h('p',{className:'rda-hint'},'每个候选都要经过查新、机制检验、消融对照和独立复验。达标或触及预算上限即停。')),
      group('执行环境',h('div',null,
        defaults?h('label',{className:'rda-check'},h('input',{type:'checkbox',disabled:busy,
          checked:f.profile,onChange:e=>toggleProfile(e.target.checked)}),'使用本项目的 dispatch/automation.json'):null,
        defaults&&f.profile?h('p',{className:'rda-hint'},'项目配置权限：允许获取公开 GitHub 实现 '+(defaults.allowGithub?'是':'否')+' · 允许拉取指定摘要镜像 '+(defaults.allowImagePull?'是':'否')+'。如需更改请取消勾选后在本表单明确授权。'):null,
        defaults&&!f.profile?h('p',{className:'rda-hint',role:'status'},profileNotice||'已复制可展示的目标字段。网络访问与镜像拉取权限不会自动继承，请在本表单明确勾选授权；原项目的指标、受控资产、计价与来源仓库设置不会自动带入。'):null,
        f.profile ? h('p',{className:'rda-hint'},union(defaults?.host||'本机',defaults?.workDir)) :
        h('div',null,
          h('div',{className:'rda-actions'},...['ssh','local'].map(k=>h('button',{type:'button',key:k,'aria-pressed':k===f.kind,
            className:'rda-button',disabled:busy,onClick:()=>setField('kind',k)},k==='ssh'?'SSH 服务器':'本机容器'))),
          h('div',{className:'rda-grid two'},
            f.kind==='ssh'?field('SSH 主机别名','host','text','已验证主机指纹的别名'):null,
            field('专用工作目录','workDir','text','已存在的绝对路径'),
            field('GPU 编号，逗号分隔','devices','text','留空仅用 CPU',{required:false}),
            field('单次作业秒数','seconds','number','',{min:1,max:7200,step:1}),
            field('镜像内解释器','interpreter')),
          field('容器镜像与固定摘要','image','text','registry/name@sha256:…'),
          check('allowGithub','允许获取候选论文的公开 GitHub 实现'),
          check('allowImagePull','允许拉取指定摘要的镜像'),
          h('details',null,h('summary',null,'授权修改仓库副本（可选）'),
            h('label',{className:'rda-field'},'可修改的相对文件路径，每行一个',
              h('textarea',{rows:3,maxLength:4000,disabled:busy,value:f.editableFiles,placeholder:'例如 src/method.py',
                onChange:e=>setField('editableFiles',e.target.value)})),
            h('p',{className:'rda-hint'},'留空时只允许修改实验程序。所列文件的完整内容会发送给策划与实现模型。请勿选择含有凭据或私有数据的文件。')),
          h('p',{className:'rda-hint'},'执行环境需有 Node、Git、Docker 和可用镜像。受控数据源与自定义指标可在项目配置中设置。')))),
      h('div',{className:'rda-actions'},h('button',{type:'submit',className:'rda-button is-primary',disabled:busy},'生成授权预览')));
  }
  function Costs({billing:b,topic}){
    return h('details',{className:'rda-costs'},
      h('summary',null,'用量与费用 · '+(b.tokens==null?'token 未回报':b.tokens.toLocaleString()+' token')+
        (b.partial?' · 部分费用未知':' · 展开核对')),
      h('div',{className:'rda-grid two'},
        mini('接口回报金额',costText(b.reported)),mini('按单价估算',costText(b.estimated))),
      h('p',null,b.tokenCalls+'/'+b.calls+' 次有 token 用量。'+(b.tokenCalls?'已知输入 '+b.knownInput+'，输出 '+b.knownOutput+'，含已知缓存 '+b.knownCached+'。':'')+
        b.unknownCalls+' 次派工、'+b.unknownGpuJobs+' 个 GPU 作业未能确定费用。'),
      ...b.byModel.map(g=>h('p',{key:g.model},g.model+' · '+g.calls+' 次 · '+(g.tokenCalls?g.knownTokens+' token':'用量未知')+
        ' · 回报 '+costText(g.reported)+' · 估算 '+costText(g.estimated))),
      h('p',{className:'rda-hint'},'不同币种分别列示。GPU 估价按占用设备数与作业总时长计算。最终费用以服务商账单为准。'),
      h('code',null,'runs/auto/'+topic+'/costs.json'));
  }
  function Mechanism({m,i}){
    const statistic={candidate:'实验值',relative:'相对变化',delta:'实验减对照'};
    const reduce={mean:'均值',max:'最大值',min:'最小值'};
    const rule=(r,j,fail)=>h('p',{key:(fail?'F':'S')+j},
      (fail?'反例':'支持')+' '+(j+1)+' · '+r.field+' '+statistic[r.stat]+reduce[r.reduce]+' · '+
      num(r.observed)+' '+r.unit+'（'+r.op+' '+num(r.limit)+'） · '+(r.hit==null?'缺读数':r.hit?'命中':'未命中'));
    return h('div',{className:'rda-rules'},h('strong',null,(i?'独立复验':'初验')+' · '+m.mechanism.reason),
      ...m.mechanism.signals.map((r,j)=>rule(r,j,false)),...m.mechanism.failures.map((r,j)=>rule(r,j,true)),
      h('p',null,'消融至完整方法 · '+num(m.ablation.control)+' → '+num(m.ablation.full)+' '+m.metric.unit+' · '+m.ablation.reason),
      h('code',null,'样本指纹 '+m.evidence?.sampleSha?.slice(0,16)));
  }
  function Measurements({ideas}){
    const rows=[];
    for(const c of ideas)for(const [phase,m] of [['初验',c.trial],['复验',c.replica]]){
      if(!m)continue;
      const u=' '+m.metric.unit;
      rows.push(h('tr',{key:c.id+phase},
        h('th',{scope:'row'},c.id,' / ',phase),
        h('td',null,num(m.a)+u),h('td',null,num(m.b)+u),h('td',null,m.ablation?.control!=null?num(m.ablation.control)+u:'—'),
        h('td',null,num(m.change)+' '+m.changeUnit),
        h('td',null,m.items),h('td',null,c.valid?m.reason:'证据已失效')));
    }
    if(!rows.length)return null;
    return group('实测对照',h('div',{className:'rda-scroll'},h('table',null,
      h('thead',null,h('tr',null,...['候选 / 阶段','对照','实验','消融','变化','独立单位','判据'].map(x=>h('th',{key:x},x)))),
      h('tbody',null,rows))));
  }
  function Candidate({c,task,busy,submit}) {
    const [choice,choose]=React.useState('');
    const [note,setNote]=React.useState('');
    const [anchor,bind]=React.useState(null);
    const [expanded,show]=React.useState(null);
    const extra=expanded?.evidenceSha===c.evidenceSha?expanded:null;
    const load=async e=>{
      if(!e.currentTarget.open || extra || !c.valid)return;
      try {show(await call({op:'details',topic:task.topic,idea:c.id,confirm:c.evidenceSha}));}
      catch(err){show({error:err.message,evidenceSha:c.evidenceSha});}
    };
    const editable=['awaiting_verdict','stopped'].includes(task.phase) && !task.pending && c.valid && !c.decision;
    const revision=task.revision+'|'+c.evidenceSha+'|'+c.verdictSha;
    const touch=()=>{if(!anchor)bind(revision);};
    const stale=anchor && anchor!==revision;
    const decide=()=>{
      if(!choice || stale || !editable || busy || (choice==='go'&&!c.canGo))return;
      submit({op:'decide',topic:task.topic,idea:c.id,confirm:c.evidenceSha,revision:task.revision,
        verdictSha:c.verdictSha,decision:choice,note});
    };
    return h('article',{className:'rda-section'},
      h('div',{className:'rda-line'},h('small',null,c.id+' · 第 '+c.round+' 轮'),h('strong',null,c.label)),
      h('h3',null,c.title),h('p',null,c.reason || c.queueReason || '等待筛选'),
      c.decision?h('p',null,'人工决定 · '+c.decision.verdict.toUpperCase()+' · '+(c.decision.reason||'未填写备注')):null,
      h('details',{onToggle:load},h('summary',null,'来源、排序与实验证据'),
        c.parents?.length?h('p',null,'本次发散参考了 '+c.parents.join('、')+' 的诊断。'):null,
        ...(c.searchAttempts||[]).map((r,i)=>h('p',{key:'search'+i},'第 '+(i+1)+' 次查新 · '+r.diagnostic)),
        c.ranking?h('p',null,'排序权重 · '+weightsText(c.ranking.weights)):null,
        h('p',null,c.queueReason),h('p',null,c.mergeReason),
        c.novelty?h('p',null,'查新重合风险'+(confidence[c.risk]||'未知')+' · 置信度 '+num(c.novelty.confidence)+
          ' · '+(c.novelty.sources?.join('、')||'缺少来源')):null,
        c.novelty?.queries?.length?h('p',null,'检索词 · '+c.novelty.queries.join(' / ')):null,
        c.novelty?.reason?h('p',null,c.novelty.reason):null,
        ...c.sources.map(x=>h('p',{key:x.key},x.seat+' / '+x.model+' · '+x.source+' · '+x.id)),
        ...(c.closest||[]).map((w,i)=>h('p',{key:i},union(union(w.title,w.url_or_arxiv||w.url||w.venue),union(w.overlap,w.difference)))),
        c.diagnosis?h('p',null,union(c.diagnosis.cause,union(c.diagnosis.scope,c.diagnosis.revision))):null,
        ...[c.trial,c.replica].filter(Boolean).map((m,i)=>h('p',{key:'m'+i},
          (i?'独立复验':'初验')+' · '+m.metric.field+' · '+(m.metric.goal==='max'?'越高越好':'越低越好')+
          ' · 最低改善 '+m.metric.threshold+' '+m.changeUnit+' · '+m.reason,
          m.subset?' · 合规 '+num(m.subset.coverage*100)+'% · 同题 '+num(m.subset.a)+' → '+num(m.subset.b):'',
          ...m.constraints.map(g=>h('span',{key:g.field},' · '+g.field+' '+g.b+' '+g.unit+'（'+g.op+' '+g.limit+'）')))),
        extra?.conditions?h('div',{className:'rda-evidence'},
          h('strong',null,'事前登记的机制与反例'),
          h('p',null,extra.conditions.mechanism),
          h('p',null,'保持不变 · '+extra.conditions.fixed),
          h('p',null,'反例 · '+extra.conditions.falsifier),
          h('p',null,'消融 · '+extra.conditions.ablation),
          h('p',null,'独立性 · '+extra.conditions.independence),
          ...[c.trial,c.replica].filter(m=>m?.mechanism).map((m,i)=>h(Mechanism,{m,i,key:i}))):null,
        h('p',null,'证据版本 '+c.evidenceSha),
        extra?.error?h('p',{role:'alert'},extra.error):null,
        extra?.brief?h('details',null,h('summary',null,'查看原始工单'),h('pre',null,extra.brief)):null,
        extra?.patch?h('details',null,h('summary',null,'查看代码差异'),h('pre',null,extra.patch),
          extra.truncated?h('p',null,'完整补丁在 '+extra.patchFile):null):null,
        ...(extra?.jobs||[]).map(j=>h('details',{key:j.id},
          h('summary',null,(j.phase==='trial'?'初验':'复验')+' · '+num(j.elapsedMs/1000)+' 秒 · '+num(j.gpuMs/3600000)+' 卡时'),
          h('code',null,j.id),h('pre',null,j.logs || '执行器未返回额外诊断'))),
        extra?.verify?h('code',null,extra.verify):null,
        ...c.references.map(r=>h('code',{key:r.file},r.file+' · '+r.sha.slice(0,12)))),
      editable?h('div',{className:'rda-decision'},
        h('div',{className:'rda-actions'},...['go','revise','kill'].map(k=>h('button',{key:k,type:'button',
          className:'rda-button','aria-pressed':choice===k,disabled:busy||(k==='go' && !c.canGo),
          onClick:()=>{touch();choose(k);}},k.toUpperCase()))),
        h('label',{className:'rda-field'},'裁决意见',h('textarea',{rows:2,value:note,disabled:busy,onChange:e=>{touch();setNote(e.target.value)}})),
        stale?h('p',{role:'alert'},'证据已更新。请核对后重新绑定草稿。',btn('绑定新版',()=>bind(revision))):null,
        btn(choice?'确认 '+choice.toUpperCase():'请先选择裁决',decide,busy||stale||!choice||(choice==='go'&&!c.canGo),true),
        h('p',{className:'rda-hint'},'GO 只生成复现包与契约草稿，不冻结契约或启动长训。')):null);
  }
  function Task({task:s,busy,submit,refresh,verify}){
    const target=s.target,b=s.baseline;
    const commit=(op,confirm,extra)=>submit({op,topic:s.topic,revision:s.revision,confirm,...extra});
    const p=s.phase, u=s.usage;
    const status=s.paused?'已暂停':s.phaseLabel;
    return h('div',{className:'rda-body'},
      h('div',{className:'rda-line'},h('p',{className:'rda-kicker'},s.topic+' / 版本 '+s.revision),h('strong',null,status)),
      h('h2',null,s.direction),
      h('p',{className:'rda-summary',role:'status'},s.rationale),
      s.error?h('p',{role:'alert'},s.error):null,
      h('div',{className:'rda-grid rda-metrics'},
        mini('模型派工',(u?.modelCalls||0)+' / '+s.limits.modelCalls),
        mini('GPU 卡时',num((u?.gpuMs||0)/3600000)+' / '+s.limits.gpuHours),
        mini('剩余分钟',Math.ceil(seconds(s.remaining.wallMs)/6)/10),
        mini('探索轮次',s.round+' / '+s.limits.rounds)),
      p!=='preview'&&s.billing?h(Costs,{billing:s.billing,topic:s.topic}):null,
      s.pending?h('p',{className:'rda-hint'},'待结算 · '+s.pending.kind+' · '+s.pending.id+' · '+s.pending.calls+' 次调用 · '+num(s.pending.gpuMs/3600000)+' 卡时'):null,
      p==='preview'?group('确认本次任务的授权范围',h('div',null,
        s.policy?h('p',null,'目标候选 '+s.policy.topK+' 个 · '+(s.policy.weights?weightsText(s.policy.weights):strategies[s.policy.ranking])+
          ' · 查新最低置信度 '+num(s.policy.minConfidence)):null,
        h('p',null,'目标 · '+union(target.host||'本机容器',target.workDir)),
        h('p',null,'设备 · '+(target.devices.length?'GPU '+target.devices.join(', '):'仅 CPU')+' · '+target.cpus+' CPU · '+target.memoryMB+' MB · 每项最多 '+target.seconds+' 秒'),
        h('p',null,'总时长 '+s.limits.wallMinutes+' 分钟，含等待验收。派工按每个模型执行位计次，失败与重试计入总额。'),
        h('p',null,'调研 · '+s.workers.scout+'　策划 · '+s.workers.planner+'　实现 · '+s.workers.coder),
        h('p',null,'发散 · '+s.workers.generators.join('、')+'，各 '+s.workers.perModel+' 个候选'),
        h('p',null,'盲审 · '+s.workers.review.join('、')+'　查新 · '+s.workers.novelty),
        h('p',null,'公开代码 · '+(target.allowGithub?'允许获取 GitHub 实现':'不允许获取')+' · '+(target.allowImagePull?'允许拉取指定镜像':'只用已有镜像')),
        h('code',null,target.image),
        h('p',null,target.editableFiles?.length?'将以下文件内容提供给模型，允许修改隔离副本 · '+target.editableFiles.join('、'):'来源仓库只读，只允许修改实验程序'),
        h('p',null,s.pricing?'按项目单价估算未回报的费用 · '+s.pricing.currency:'未设置单价。接口未返回的金额会标为未知。'),
        h('p',null,'本地来源 · '+(target.repositories?.map(x=>x.folder).join(' / ')||'未指定')),
        h('p',null,'数据 · '+(target.assets.map(a=>a.url||a.name).join(' / ')||'未授权额外数据')),
        h('details',null,h('summary',null,'核对完整配置与预览指纹'),
          h('pre',null,JSON.stringify({target,limits:s.limits,policy:s.policy,pricing:s.pricing,workers:s.workers,metric:s.metric,planSha:s.planSha},null,2))),
        h('p',{className:'rda-hint'},'确认后会调用真实模型和执行环境。超出任一上限即停止。'),
        btn('授权并开始',()=>commit('start',s.planSha),busy,true))):null,
      h(Measurements,{ideas:s.candidates}),
      b?group(b.signed?'已验收基线':'复现结果',h('div',null,
        h('strong',null,b.title),
        h('p',null,'参考 '+b.reference+' '+b.metric.unit+' · 实测 '+b.value+' '+b.metric.unit+' · 偏差 '+num(b.diff)+' · 容差 ±'+b.tolerance),
        h('p',null,b.protocol),h('p',null,b.independence),
        b.registeredConditions?h('p',null,'已登记 '+b.registeredConditions+' 组复验条件，具体方案见 '+b.protocolRef.file):null,
        b.diagnostics?h('details',null,h('summary',null,'基线辅助读数与误差分组'),
          h('p',null,Object.entries(b.diagnostics.means).map(([k,v])=>k+' '+num(v)).join(' · ')),
          ...b.diagnostics.poorest.map(row=>h('p',{key:row.group},row.group+' · '+row.n+' 项 · 原始均值 '+num(row.mean)))):null,
        h('details',null,h('summary',null,'对照来源与复现版本'),h('p',null,b.method),h('p',null,b.reason),
          h('p',null,b.source),h('code',null,b.url+' · '+b.commit),h('code',null,b.dir+'/REPRO.md'),h('code',null,b.confirm)),
        p==='awaiting_baseline'?(()=>{
          const recovery=!b.valid&&Boolean(b.recoverable);
          const recover=recovery?{recover:true}:undefined;
          return h('div',null,
            recovery?h('p',{role:'alert'},'REPRO 已签字但任务仍待验收。请先人工核对证据；确认可恢复后才可恢复验收或恢复拒绝（篡改证据不允许）。'):null,
            !b.valid&&!recovery?h('p',{role:'alert'},'基线证据已变化，无法在面板确认；请核对 REPRO 与证据指纹。'):null,
            h('div',{className:'rda-actions'},
              btn(recovery?'恢复拒绝并换选下一项':'不采用，尝试下一项',()=>commit('reject',b.confirm,recover),busy||(!b.valid&&!recovery)),
              btn(recovery?'恢复验收基线并继续':'验收基线并继续',()=>commit('accept',b.confirm,recover),busy||(!b.valid&&!recovery),true)));
        })():null)):null,
      s.exclusions?.length?h('details',null,h('summary',null,'基线换选 · '+s.exclusions.length+' 项'),
        ...s.exclusions.map((x,i)=>h('p',{key:i},union(x.paperId,x.reason)))):null,
      h('div',{className:'rda-actions'},
        btn('刷新记录',refresh,busy),
        running(s)&&s.driverActive?btn('暂停新派工',()=>commit('pause'),busy):null,
        s.paused||(running(s)&&!s.driverActive)?btn('核对并继续',()=>commit('resume'),busy||s.drift,true):null,
        s.candidates.some(c=>c.trial)?btn('复算已有结果',verify,busy):null),
      ...[...s.candidates].sort((a,b)=>Number(b.id===s.winner)-Number(a.id===s.winner)).map(c=>h(Candidate,{c,key:c.id,task:s,busy,submit})),
      group('进展与文件',h('div',null,...s.events.slice().reverse().map((item,i)=>h('p',{className:'rda-event',key:i},
        h('time',null,new Date(item.at).toLocaleTimeString()),item.message)),
        h('p',{className:'rda-hint'},'调用次数和卡时按授权额度结算，费用回执保留在课题目录。'),
        h('code',null,s.report),s.handoff?h('code',null,s.handoff+'/README.md'):null)));
  }

  function Tasks(){
    const [list,setList]=React.useState([]);
    const [selected,select]=React.useState(null);
    const [form,setForm]=React.useState(true);
    const [defaults,setDefaults]=React.useState(undefined);
    const [ready,setReady]=React.useState(false);
    const [configError,setConfigError]=React.useState('');
    const [busy,setBusy]=React.useState(false);
    const [error,setError]=React.useState('');
    const [notice,setNotice]=React.useState('');
    const [view]=React.useState(()=>({seq:0,current:'',active:false,inFlight:false,userActed:false}));
    const update=async (req,quiet=false)=>{
      if(!view.active || (quiet&&view.inFlight))return;
      const seq=++view.seq;
      if(!quiet){setBusy(true);setError('');setNotice('');}
      view.inFlight=true;
      try{
        const result=await call(req);
        if(!view.active||view.seq!==seq)return;
        if(req.op==='verify'){
          setNotice('已复算 '+result.checks.length+' 组对照，结果与存档一致。');
          return;
        }
        view.current=result.topic;
        setError('');
        setForm(false);
        select(result);
        setList(old=>[{topic:result.topic,id:result.id,phase:result.phase},...old.filter(x=>x.topic!==result.topic)]);
      }catch(e){if(view.active&&seq===view.seq)setError(e.message||'操作尚未确认，请核对当前状态。');}
      finally {if(view.active&&seq===view.seq){view.inFlight=false;setBusy(false);}}
    };
    React.useEffect(()=>{
      view.active=true;
      const init=async()=>{
        let rows=[];
        let listErr='';
        try{ rows=await call({op:'list'}); if(!Array.isArray(rows))rows=[]; }
        catch(e){ listErr=e.message||'读取任务列表失败'; }
        let profile=null;
        let cfgErr='';
        try{ profile=await call({op:'profile'}); profile=profile??null; }
        catch(e){ cfgErr='项目配置读取失败：'+(e.message||'配置无效'); }
        if(!view.active)return;
        setList(rows);setDefaults(profile);setConfigError(cfgErr);setError(listErr);setReady(true);
        if(rows.length && !view.userActed && !view.current)update({op:'status',topic:rows[0].topic});
      };
      init();
      return ()=>{view.active=false;view.seq++;};
    },[]);
    React.useEffect(()=>{
      if(form||!running(selected)||!selected.driverActive)return;
      const timer=setInterval(()=>{
        if(view.current===selected.topic && !document.hidden)update({op:'status',topic:selected.topic},true);
      },2400);
      return ()=>clearInterval(timer);
    },[form,selected?.topic,selected?.driverActive,selected?.paused,selected?.phase]);
    const reset=()=>{view.userActed=true;view.seq++;view.inFlight=false;view.current='';select(null);setForm(true);setError('');setNotice('');};
    const chooseTopic=topic=>{view.userActed=true;if(topic!==selected?.topic){select(null);setForm(false);}update({op:'status',topic});};
    return h('div',{className:'rda-frame'},
      h('nav',{'aria-label':'自动任务',className:'rda-nav'},
        h('p',{className:'rda-kicker'},'项目内任务'),btn('＋  新建研究',reset,busy,true),
        ...list.map(item=>h('button',{key:item.topic,type:'button',disabled:busy,
          className:'rda-task-link','aria-current':selected?.topic===item.topic?'page':undefined,
          onClick:()=>chooseTopic(item.topic)},item.topic))),
      h('main',{key:selected?.id||'plan',className:'rda-main','aria-busy':busy?'true':'false'},
        h('div',{className:'rda-page'},
          error?h('p',{className:'rda-error',role:'alert'},error):null,
          configError?h('p',{className:'rda-error',role:'alert'},configError):null,
          notice?h('p',{className:'rda-summary',role:'status'},notice):null,
          !ready?h('p',null,'正在读取本项目设置…'):form?h(Form,{defaults,key:defaults?1:0,busy,submit:update}):selected?h(Task,{
            key:selected.id,task:selected,busy,submit:update,refresh:()=>update({op:'status',topic:selected.topic}),
            verify:()=>update({op:'verify',topic:selected.topic})}):h('p',null,'请从任务列表选择课题。'))));
  }
  function ProjectStudio({repoRoot}){
    const [tab,setTab]=React.useState('auto');
    const [theme]=useThemePreference(React,themeRuntime);
    return h('div',{className:'rdp rda-studio','data-rdp-theme':theme.effectiveScheme},
      h('div',{className:'rda-tabs'},
        ...[['auto','自动研究'],['manual','科研拓扑']].map(([key,title])=>
          h('button',{className:'rda-tab',key,type:'button','aria-pressed':tab===key,onClick:()=>setTab(key)},title)),
        h('small',{title:repoRoot},repoRoot)),
      h('div',{className:'rda-content'},tab==='auto'?h(Tasks):h(Topology,{repoRoot,embedded:false})));
  }
  return ProjectStudio;
}
