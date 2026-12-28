import path from 'node:path';
import { spawn } from 'node:child_process';
import { requireThat, sha } from './store.mjs';
import { jobService } from './job-service.mjs';

const LIMIT=14*1024*1024;
const filePattern=/^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,155}$/;
const dataName=/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$/;
const digest=/^[a-f0-9]{64}$/;
export function validateTarget(t) {
  requireThat(t && ['local','ssh'].includes(t.kind),'请选择本机或 SSH 执行目标');
  const remote=t.kind==='ssh';
  requireThat(!remote || /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,120}$/.test(t.host),'SSH 目标只接受已配置的主机别名');
  const workDir=String(t.workDir||'').trim();
  const api=remote?path.posix:path;
  requireThat(api.isAbsolute(workDir) && api.parse(workDir).root!==workDir && !/[\x00-\x1f,"']/.test(workDir)
    && !workDir.split(/[\\/]/).includes('..') && !(remote && workDir.includes('\\')),'请指定独立的绝对工作目录');
  requireThat(typeof t.image==='string' && /^(?:[a-z0-9][a-z0-9_.:/-]*@)?sha256:[a-f0-9]{64}$/.test(t.image),
    '必须明确指定已批准镜像的 sha256 摘要');
  const {devices=[],cpus=2,memoryMB=2048,seconds=300,assets=[],repositories=[],interpreter='python3',sourceMB=180,editableFiles=[]}=t;
  requireThat(Array.isArray(editableFiles)&&editableFiles.length<=24,'最多授权 24 个待改动的仓库文件');
  const editable=editableFiles.map(editableFile);
  requireThat(new Set(editable.map(p=>p.toLowerCase())).size===editable.length,'仓库改动路径重复');
  requireThat(Array.isArray(devices) && devices.length<=32 && new Set(devices).size===devices.length
    && devices.every(x=>Number.isSafeInteger(x)&&x>=0&&x<=255),'GPU 列表必须是独立的非负设备编号');
  requireThat(Number.isFinite(cpus)&&cpus>=.1&&cpus<=256 && Number.isSafeInteger(memoryMB)&&memoryMB>=64&&memoryMB<=1048576,'CPU 或内存限额无效');
  requireThat(Number.isSafeInteger(seconds) && seconds>0 && seconds<=7200,'实验单次最长 7200 秒');
  requireThat(Number.isSafeInteger(sourceMB)&&sourceMB>=1&&sourceMB<=2048,'代码体积上限须为 1–2048 MB');
  requireThat(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(interpreter),'解释器须为镜像内的命令名');
  requireThat(Array.isArray(assets)&&assets.length<=64,'数据授权列表无效');
  const registered=new Set();
  const inputs=assets.map(asset=>{
    requireThat(typeof asset.name==='string'&&dataName.test(asset.name)&&!registered.has(asset.name)
      && digest.test(asset.sha256),'数据项缺文件名或 sha256 指纹，或存在同名文件');
    registered.add(asset.name);
    const sizeMB=asset.sizeMB||1024;
    requireThat(Number.isInteger(sizeMB)&&sizeMB>0&&sizeMB<=1048576,'下载大小上限无效');
    if(asset.url){
      const u=new URL(asset.url);
      requireThat(u.protocol==='https:' && !u.username && !u.password && !u.search && !u.hash,'仅允许明确批准的公开 HTTPS 数据地址，不可包含凭据或参数');
      return {name:asset.name,sha256:asset.sha256,sizeMB,url:u.href};
    }
    return {name:asset.name,sha256:asset.sha256,sizeMB};
  });
  requireThat(Array.isArray(repositories)&&repositories.length<=50,'本地来源列表格式无效');
  const sources=repositories.map(repo=>{
    requireThat(typeof repo.folder==='string' && dataName.test(repo.folder) && !repo.folder.endsWith('.'),
      '来源文件夹必须是 repositories 下直接子目录');
    requireThat(!repo.treeSha || digest.test(repo.treeSha),'本地代码快照指纹无效');
    return {url:githubSource(repo.url),folder:repo.folder,...(repo.treeSha?{treeSha:repo.treeSha}:{})};
  });
  requireThat(new Set(sources.map(x=>x.url)).size===sources.length,'本地代码来源重复');
  return {kind:t.kind,...(remote?{host:t.host}:{}),workDir:api.normalize(workDir),image:t.image,interpreter,devices,cpus,
    memoryMB,seconds,sourceMB,assets:inputs,repositories:sources,editableFiles:editable,
    allowImagePull:t.allowImagePull===true,allowGithub:t.allowGithub===true};
}

export function codeFile(name) {
  requireThat(typeof name==='string' && filePattern.test(name)
    && !name.split('/').some(s=>!s || s.startsWith('.') || /[. ]$/.test(s) || /^(con|nul|prn|aux|com\d|lpt\d)(\.|$)/i.test(s)),
  '程序文件名称或路径无效 · '+String(name).slice(0,100));
  return name;
}
export function normalizeProgram(program) {
  requireThat(program && program.files && typeof program.files==='object' && !Array.isArray(program.files),'缺少程序文件');
  const entries=Object.entries(program.files);
  requireThat(entries.length>0&&entries.length<=32 && Buffer.byteLength(JSON.stringify(entries))<=512*1024,'程序为空、文件过多或超过 512 KiB');
  const names=new Set();
  const files=Object.fromEntries(entries.map(([name,content])=>{
    codeFile(name);
    requireThat(!names.has(name.toLowerCase())&&typeof content==='string'&&content.trim()&&!content.includes('\0'),'重复或无效的程序文件');
    names.add(name.toLowerCase());
    return [name,content];
  }));
  const entry=codeFile(program.entry);
  requireThat(Object.hasOwn(files,entry),'找不到入口程序');
  return {entry,files};
}

export function editableFile(name) {
  codeFile(name);
  requireThat(/\.(py|mjs|js|ts|jsx|tsx|cpp|cc|c|cu|h|hpp|rs|go|java|jl|r|f90|m|toml|yaml|yml|json)$/i.test(name)
    && !/(^|[\/._-])(tests?|scores?|scoring|scorer|eval(?:uator|uation)?|metrics?|datasets?|labels?|secrets?|tokens?|creds?|credentials?|keys?|auth|passwords?|ssh|dispatch|node_modules|venv)([\/._-]|$)/i.test(name),
  '只允许显式选择方法源文件或配置，不得改动评分、数据和凭据路径');
  return name;
}

function checkedChanges(changes,target) {
  const result=[];
  requireThat(Array.isArray(changes)&&changes.length<=24 && Buffer.byteLength(JSON.stringify(changes))<=512*1024,'仓库补丁过大或无效');
  for(const entry of changes) {
    const file=editableFile(entry?.file);
    requireThat(target.editableFiles?.includes(file)&& !result.some(r=>r.file===file),'仓库补丁越权或路径重复');
    requireThat(digest.test(entry.originalSha)&&typeof entry.content==='string' && entry.content.trim()
      && !entry.content.includes('\0') && entry.editedSha===sha(entry.content) && entry.originalSha!==entry.editedSha,
    '仓库补丁指纹或文件内容无效');
    result.push({file,originalSha:entry.originalSha,editedSha:entry.editedSha,content:entry.content});
  }
  return result;
}

export function variant(base,source,target,edits) {
  requireThat(Array.isArray(edits)&&edits.length>0&&edits.length<=40,'缺少可应用的候选补丁');
  const local=[],repo=[];
  for(const e of edits) {
    requireThat(e && [undefined,'program','repo'].includes(e.scope),'无效的改动范围');
    if(e.scope==='repo')repo.push(e);else local.push(e);
  }
  const program=local.length?applyEdits(base,local):normalizeProgram(base);
  const files=[];
  for(const name of new Set(repo.map(e=>e.file))) {
    const file=editableFile(name);
    const original=source?.editable?.find(x=>x.file===file);
    requireThat(target.editableFiles?.includes(file)&&original && sha(original.content)===original.sha,
      '来源文件缺失、越权或已改变 · '+file);
    const changed=applyEdits({entry:file,files:{[file]:original.content}},repo.filter(x=>x.file===file));
    const content=changed.files[file];
    files.push({file,originalSha:original.sha,editedSha:sha(content),content});
  }
  files.sort((a,b)=>a.file<b.file?-1:1);
  const repoFiles=checkedChanges(files,target);
  const methodSha=sha({program,repoFiles});
  requireThat(methodSha!==sha({program:normalizeProgram(base),repoFiles:[]}),'改动未生效');
  return {program,repoFiles,methodSha};
}

// Apply an exact, contextual change instead of a shell command. The implementation
// worker cannot replace the scorer, inputs or command when proposing a candidate.
export function applyEdits(original,edits) {
  const {entry,files}=normalizeProgram(original);
  requireThat(Array.isArray(edits)&&edits.length>0&&edits.length<=40,'缺少可应用的改动');
  for(const edit of edits) {
    const file=codeFile(edit.file);
    requireThat(Object.hasOwn(files,file)&&typeof edit.before==='string'&&edit.before
      && typeof edit.after==='string'&&edit.before!==edit.after,'改动须给出原文件中的唯一片段及新片段');
    const parts=files[file].split(edit.before);
    requireThat(parts.length===2,'补丁定位不唯一或原文已变化 · '+file);
    files[file]=parts[0]+edit.after+parts[1];
  }
  const changed=normalizeProgram({entry,files});
  requireThat(sha(changed)!==sha(original),'候选没有实际改动');
  return changed;
}

export function githubSource(url) {
  const m=String(url).match(/^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_][a-z0-9_.-]{0,99}?)\/?$/i);
  requireThat(m && !m[2].includes('..'),'候选没有受支持的公开 GitHub 仓库地址');
  return 'https://github.com/'+m[1]+'/'+m[2].replace(/\.git$/i,'');
}

export function validateSpec(spec,target) {
  requireThat(spec && typeof spec==='object','缺少实验请求');
  if (spec.type==='inspect') {
    const url=githubSource(spec.url);
    requireThat(target.allowGithub || target.repositories?.some(x=>x.url===url),'未授权下载该仓库且本机无对应来源');
    return {type:'inspect',url};
  }
  requireThat(['baseline','trial','replica'].includes(spec.type),'作业类型无效');
  const {inputs,source}=spec;
  requireThat(inputs && typeof inputs==='object' && !Array.isArray(inputs) && Buffer.byteLength(JSON.stringify(inputs))<=128*1024,'工况必须是 128 KiB 内的 JSON 对象');
  if (source) requireThat(/^[a-f0-9]{24}$/.test(source.id)&&digest.test(source.treeSha),'源代码版本无效');
  const result={type:spec.type,inputs,base:normalizeProgram(spec.base),scorer:normalizeProgram(spec.scorer)};
  if(source)result.source={id:source.id,treeSha:source.treeSha};
  if(spec.type!=='baseline'){
    result.candidate=normalizeProgram(spec.candidate);
    if(spec.ablation)result.ablation=normalizeProgram(spec.ablation);
    for (const arm of ['candidate','ablation']) {
      const key=arm+'Repo';
      if(spec[key]?.length) {
        requireThat(result[arm] && result.source,'缺少仓库补丁对应的程序或来源快照');
        result[key]=checkedChanges(spec[key],target);
      }
    }
  } else requireThat(!spec.candidateRepo && !spec.ablationRepo,'不能修改复现基线');
  return result;
}

export function sshArgs(host) {
  requireThat(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,120}$/.test(host),'无效 SSH 别名');
  return ['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ForwardAgent=no',
    '-o','ClearAllForwardings=yes','-o','ConnectTimeout=12','-o','ConnectionAttempts=1','--',host,'node --input-type=module'];
}

function transport(target, payload, spawnProcess) {
  // Static worker source on stdin. The remote shell sees only a fixed Node command.
  const source='await ('+jobService.toString()+')(JSON.parse(Buffer.from("'+
    Buffer.from(JSON.stringify(payload)).toString('base64')+'","base64").toString("utf8")))';
  const remote=target.kind==='ssh';
  const command=remote?'ssh':process.versions.electron?'node':process.execPath;
  const args=remote?sshArgs(target.host):['--input-type=module'];
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(command,args,{windowsHide:true,stdio:'pipe',shell:false});
    let stdout='',err='',size=0,ended=false;
    const finish=(e,v)=>{
      if(ended)return;
      ended=true;clearTimeout(timer);
      if(e)reject(Object.assign(new Error(e),{code:'TRANSPORT_UNKNOWN'}));else resolve(v);
    };
    const timer=setTimeout(()=>{child.kill();finish('执行通道超时，请核对原作业');},30000);
    child.on('error',e=>finish(e.message));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data',s=>{
      size+=Buffer.byteLength(s);
      if(size>LIMIT){child.kill();finish('结果超过大小限制');return;}
      stdout+=s;
    });
    child.stderr.on('data',s=>{if(err.length<1024)err+=s.slice(0,1024);});
    child.once('close',code=>{
      if(code!==0)return finish('作业通道退出 '+code+' · '+err.slice(0,300));
      try {
        const value=JSON.parse(stdout);
        if(value.id!==payload.id||value.task!==payload.task)throw new Error('receipt mismatch');
        finish(null,value);
      } catch { finish('作业回执缺失或不匹配'); }
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(source);
  });
}

export function createExecutor(target, spawnProcess=spawn) {
  const clean=validateTarget(target);
  return async request=>{
    const {action,id,task,deadline}=request;
    requireThat(['submit','query','cancel'].includes(action) && [id,task].every(x=>typeof x==='string' && /^[a-f0-9]{24}$/.test(x)),'作业编号或请求无效');
    const payload={action,id,task,target:clean};
    if(action==='submit') {
      requireThat(Number.isSafeInteger(deadline) && deadline>Date.now() && deadline-Date.now()<=clean.seconds*1000+1000,'无可用作业时长');
      payload.deadline=deadline;
      payload.spec=validateSpec(request.spec,clean);
    }
    const result=await transport(clean,payload,spawnProcess);
    if(result.hash && request.spec){
      const expected=sha({spec:validateSpec(request.spec,clean),t:clean,deadline});
      requireThat(result.hash===expected,'执行端任务与预留请求的指纹不一致','JOB_MISMATCH');
    }
    return result;
  };
}
