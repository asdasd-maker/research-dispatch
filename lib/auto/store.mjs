// A single persistent task owns a topic. Optimistic revision + an exclusive, short
// filesystem transaction serialize UI, CLI, interrupted drivers and process restarts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeFileLfAtomic, assertDestRegularOrAbsent } from '../atomic-fs.mjs';
import { withExclusiveFileLock } from '../file-lock.mjs';

export const sha = value => crypto.createHash('sha256')
  .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const newId = () => crypto.randomBytes(12).toString('hex');
export function requireThat(condition,message,code='INVALID') {
  if (!condition) throw Object.assign(new Error(message), {code});
}
export function slug(value,what='课题') {
  requireThat(typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(value)
    && !/^(?:archive|briefs|cards|stale|rejected|con|aux|nul|prn|com\d|lpt\d)$/i.test(value),what+' 名称无效');
  return value;
}
export function checkedPath(root,relative) {
  requireThat(typeof relative==='string' && relative.length>0 && !path.isAbsolute(relative)
    && !/[\x00-\x1f:\\]/.test(relative) && !relative.split('/').some(x=>!x||x==='.'||x==='..'), '无效的项目文件路径');
  const abs=path.resolve(root,relative);
  const rel=path.relative(path.resolve(root),abs);
  requireThat(rel && !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep),'项目路径越界');
  let current=path.resolve(root);
  for(const entry of relative.split('/')){
    current=path.join(current,entry);
    try { requireThat(!fs.lstatSync(current).isSymbolicLink(),'拒绝通过链接访问项目文件'); }
    catch(e){ if(e.code!=='ENOENT')throw e; break; }
  }
  // Root may itself be a user-selected alias. No links are permitted below it.
  return abs;
}
export const jobDir = topic => 'runs/auto/'+slug(topic);
export const taskPath = topic => jobDir(topic)+'/state.json';
// Scope to one synchronous read-only view. No process-wide or cross-request
// storage. Independent commands and writes always revalidate on disk.
const reader=Symbol('read-only evidence view');
export function evidenceView(root) {
  requireThat(typeof root==='string','证据视图缺少项目目录');
  const files=new Map();
  let bytes=0;
  return {[reader](file,limit){
    const value=files.get(file);
    if(value!==undefined){
      requireThat(Buffer.byteLength(value)<=limit,'文件过大 · '+file,'MISSING_EVIDENCE');
      return value;
    }
    const text=readText(root,file,limit);
    const size=Buffer.byteLength(text);
    if(bytes+size<=24*1024*1024 && files.size<8000){files.set(file,text);bytes+=size;}
    return text;
  }};
}
export function readText(root,file,limit=16*1024*1024) {
  if(root?.[reader])return root[reader](file,limit);
  const filename=checkedPath(root,file);
  const real=fs.realpathSync.native(filename);
  const rel=path.relative(fs.realpathSync.native(root),real);
  requireThat(rel && !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep),'证据路径越界');
  const stat=fs.lstatSync(real);
  requireThat(stat.isFile() && stat.size<=limit,'文件缺失、越界或过大 · '+file,'MISSING_EVIDENCE');
  const fd=fs.openSync(real,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0));
  try{
    const now=fs.fstatSync(fd);
    requireThat(now.isFile() && now.ino===stat.ino && now.dev===stat.dev && now.size<=limit,'证据文件已变化','EVIDENCE_CHANGED');
    return fs.readFileSync(fd,'utf8');
  }finally{fs.closeSync(fd);}
}
export function reference(root,file) {
  return {file,sha:sha(readText(root,file).replace(/\r\n/g,'\n'))};
}
export function verifyRefs(root,refs) {
  if (!Array.isArray(refs) || !refs.length) return false;
  try {return refs.every(ref=>ref?.sha && reference(root,ref.file).sha===ref.sha);}
  catch{return false;}
}
export function writeArtifact(root,file,value,{replace=false}={}) {
  const target=checkedPath(root,file);
  let text=(typeof value==='string'?value:JSON.stringify(value,null,2)+'\n').replace(/\r\n/g,'\n');
  // Pretty-printed rows can exceed the storage limit even when the bounded
  // transport receipt fits. Retain the same fields without indentation.
  if(typeof value!=='string' && Buffer.byteLength(text)>12*1024*1024)text=JSON.stringify(value)+'\n';
  requireThat(Buffer.byteLength(text)<=16*1024*1024,'证据体积过大，请保存远端并提供摘要');
  if (assertDestRegularOrAbsent(target) && !replace) {
    requireThat(readText(root,file)===text,'拒绝覆盖已有证据 · '+file,'EVIDENCE_CONFLICT');
  } else writeFileLfAtomic(target,text);
  return reference(root,file);
}

export function readTask(root,topic,optional=false) {
  const filename=taskPath(topic);
  if (!assertDestRegularOrAbsent(checkedPath(root,filename)) && optional) return null;
  const doc=JSON.parse(readText(root,filename));
  const {digest,...state}=doc;
  requireThat(state.schema===1 && state.topic===topic && state.id && Number.isSafeInteger(state.revision)
    && digest===sha(state),'任务记录不完整或已改变，保留原件，请检查 '+filename,'TASK_CORRUPT');
  return state;
}
export function transact(root,topic,revision,mutate,{create=false}={}) {
  const file=checkedPath(root,taskPath(topic));
  fs.mkdirSync(path.dirname(file),{recursive:true});
  return withExclusiveFileLock(file+'.lock',()=>{
    const original=readTask(root,topic,true);
    requireThat(create ? original===null : Boolean(original),create?'课题已存在，请继续原任务或指定新课题':'目标任务不存在','TASK_EXISTS');
    if (!create && revision!==undefined) requireThat(original.revision===revision,'任务版本已更新，请刷新核对','STALE_TASK');
    const next = original || {schema:1,id:newId(),topic,revision:0,createdAt:Date.now(),history:[]};
    mutate(next);
    next.revision++;
    next.updatedAt=Date.now();
    const raw=JSON.stringify(next);
    requireThat(Buffer.byteLength(raw)<15*1024*1024,'任务记录超过限额，已停止追加');
    writeFileLfAtomic(file,JSON.stringify({...next,digest:sha(raw)})+'\n');
    return readTask(root,topic);
  },{purpose:'research-task'});
}

export function note(state,message) {
  state.history.push({at:Date.now(),phase:state.phase,round:state.round||0,message:String(message).slice(0,800)});
}
export function evidenceId(state,idea) {
  return sha({task:state.id,baseline:state.baseline,idea,approval:state.accepted,plan:state.planSha}).slice(0,20);
}
export function evidenceValid(root,state,idea) {
  return Boolean(state.accepted && state.baseline && state.accepted.baselineId===state.baseline.id
    && state.accepted.sha===sha(state.baseline.refs) && verifyRefs(root,state.baseline.refs)
    && (!idea || (verifyRefs(root,idea.refs) && idea.baselineId===state.baseline.id)));
}
export function taskForTopic(root,topic) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(topic) || /^(?:archive|briefs|cards)$/i.test(topic)) return null;
  try { return readTask(root,topic,true); }
  catch(e) { return {topic,phase:'corrupt',error:e.message,candidates:[]}; }
}
export function listTasks(root) {
  const dir=checkedPath(root,'runs/auto');
  if(!fs.existsSync(dir))return [];
  return fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isDirectory())
    .map(x=>taskForTopic(root,x.name)).filter(Boolean)
    .map(x=>({id:x.id,topic:x.topic,phase:x.phase,revision:x.revision,updatedAt:x.updatedAt,error:x.error}))
    .sort((a,b)=>b.updatedAt-a.updatedAt);
}
