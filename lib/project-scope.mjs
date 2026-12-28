// DSH profile opt-in. The host supplies session identities. A saved path or a workspace
// discovery hint on its own does not authorize project access.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDshProfileDir, readProjectLineupSummary } from './telemetry.mjs';
import { computeSeatsSha, syncPanelLineupToSeats } from './registry.mjs';
import { withExclusiveFileLock } from './file-lock.mjs';
import { assertDestRegularOrAbsent, writeFileLfAtomic } from './atomic-fs.mjs';
import { isInsideRoot, maskSecrets } from './validators.mjs';
import { taskForTopic } from './auto/store.mjs';

const SEATS = 'dispatch/seats.json';
const nonce = () => crypto.randomBytes(18).toString('hex');
const key = (s) => process.platform === 'win32' ? s.toLowerCase() : s;
const fail = (error, code = 'UNAUTHORIZED_REPO_ROOT', statusCode = 403) =>
  ({ ok: false, error, code, statusCode, bridge: 'research-dispatch' });
const denied = () => fail('当前会话未启用科研，或项目范围已改变。请在科研派工设置中确认。');
const success = (value) => ({ ok: true, bridge: 'research-dispatch', value });

function realDir(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || isDshProfileDir(input)) return '';
  try {
    const real = fs.realpathSync.native(input);
    return !isDshProfileDir(real) && fs.statSync(real).isDirectory() ? real : '';
  } catch { return ''; }
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function marker(root) {
  const p = path.join(root, SEATS);
  try { return isInsideRoot(root, p) && fs.lstatSync(p).isFile(); }
  catch { return false; }
}

function service(ctx, name) {
  try {
    const found = ctx.get?.(name);
    if (found) return found;
  } catch { /* Optional host service. */ }
  try { return ctx[name]; } catch { return undefined; }
}

function workspaceRows(home, registry, extras, details = false, within = '') {
  let records = registry?.list?.();
  if (!Array.isArray(records)) {
    const f = path.join(home, 'storages', 'workspace.json');
    records = fs.existsSync(f) ? Object.values(JSON.parse(fs.readFileSync(f, 'utf8')).tables?.workspaces || {}) : [];
  }
  const map = new Map();
  for (const w of [...records, ...extras]) {
    if (within && (!w?.path || !inside(w.path,within))) continue;
    const dir = realDir(w?.path);
    if (!dir || map.has(key(dir)) || inside(path.join(home,'profiles'), dir)) continue;
    const info = fs.statSync(dir, { bigint:true });
    const row = { dir, id:String(w.id || key(dir)), identity:info.dev + '-' + info.ino };
    if (details) Object.assign(row, { name:String(w.title || w.name || path.basename(dir)), configured:marker(dir) });
    map.set(key(dir),row);
  }
  return map;
}

function readScope(file) {
  if (!assertDestRegularOrAbsent(file)) return { version:1, revision:'0', projects:[] };
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (doc?.version !== 1 || typeof doc.revision !== 'string' || !Array.isArray(doc.projects)
    || doc.projects.some(p => !p || typeof p.dir !== 'string' || !p.grant || typeof p.grant !== 'string' || !p.identity)) {
    throw new Error('项目启用名单格式损坏，已停止读取科研数据。原文件保持不变。');
  }
  return doc;
}

function match(doc, row) {
  return row && doc.projects.find(p => key(p.dir) === key(row.dir) && p.identity === row.identity && p.id === row.id);
}

function owner(cwd, rows) {
  // Stop at the nearest independent workspace or Git checkout, including a worktree .git file.
  for (let dir = cwd; dir; dir = path.dirname(dir)) {
    const row = rows.get(key(dir));
    if (row) return row;
    try { fs.lstatSync(path.join(dir, '.git')); return null; }
    catch (e) { if (e.code !== 'ENOENT') return null; }
    if (path.dirname(dir) === dir) break;
  }
  return null;
}

function panel(root) {
  const s = readProjectLineupSummary(root, SEATS);
  if (!s.configured) throw new Error('当前项目的席位配置不可用，请检查 dispatch/seats.json。');
  const value = { repoRoot:root, seatsFile:SEATS };
  for (const k of ['scout','diverge','novelty']) {
    value[k+'Command'] = s[k].seat;
    value[k+'Model'] = s[k].model;
    value[k+'Effort'] = s[k].effort;
  }
  value.divergeCount = String(s.diverge.count);
  value.divergeUseDeadEnds = String(s.diverge.useDeadEnds);
  value.reviewVotes = s.review.map(v=>v.seat+(v.model?':'+v.model:'')+(v.effort?'@'+v.effort:'')).join(',');
  return { ns:'research-dispatch', revision:computeSeatsSha(root,SEATS), value, user:value };
}

function savePanel(root, body) {
  const desc = panel(root);
  if (body.expectedRevision !== desc.revision) return fail('项目配置已过期，请重新加载后再保存','SEATS_CHANGED',409);
  const patch = body.patch;
  if (!patch || Array.isArray(patch) || typeof patch !== 'object'
      || Object.keys(patch).some(k => k === 'repoRoot' || k === 'seatsFile' || !Object.hasOwn(desc.value,k)
        || typeof patch[k] !== 'string' || patch[k].length > 4096 || /[\r\n\0]/.test(patch[k]))) {
    return fail('项目阵容配置无效','INVALID_PATCH',400);
  }
  const res = syncPanelLineupToSeats(root, SEATS, {...desc.value,...patch},
    {expectedSeatsSha:desc.revision,onlyKeys:Object.keys(patch)});
  if (!res.ok) return fail(res.error || '项目阵容未保存',res.code || 'SEATS_CHANGED',409);
  const actual = panel(root);
  if (res.seatsSha && res.seatsSha !== actual.revision) return fail('项目配置再次变化，请刷新后核对','SEATS_CHANGED',409);
  return success(actual);
}

// Keep the user preference outside the project. Per-grant nonce prevents stale clients
// from regaining access when a previously removed root is enabled again.
export function createProjectScope(ctx, home, profile, options = {}) {
  let live=true;
  ctx.on?.('dispose',()=>{live=false;});
  const label = String(profile || 'desktop');
  const validProfile = /^[\p{L}\p{N}_.-]+$/u.test(label) && !['.','..'].includes(label);
  const file = path.join(home,'research-dispatch',encodeURIComponent(label)+'.projects.json');
  const sessionNonces = new Map();
  const approvals = new Map();
  const refs = new Map();
  for (const name of ['sessions','sessionQuery','workspaceRegistry','remoteAccess']) {
    ctx.inject?.([name], scope => {
      const found = service(scope,name);
      if (!found) return;
      refs.set(name,found);
      scope.on?.('dispose',()=>{ if (refs.get(name)===found) refs.delete(name); });
    });
  }
  const get = name => refs.get(name) || service(ctx,name);
  const read = () => {
    if (!validProfile || !isInsideRoot(home,file)) throw new Error('DSH 用户配置路径无效');
    return readScope(file);
  };
  const rows = (details,within) => workspaceRows(home, get('workspaceRegistry'), options.workspaces || [], details,within);
  const list = () => {
    const doc = read(), entries = [...rows(true).values()];
    return {revision:doc.revision,items:entries.map(({name,dir,configured})=>({name,dir,configured})),
      enabled:entries.filter(e=>match(doc,e)).map(e=>e.dir)};
  };
  function save(body) {
    if (typeof body.expectedRevision !== 'string' || !Array.isArray(body.enabled)
      || body.enabled.some(x=>typeof x !== 'string' || !path.isAbsolute(x))) return fail('名单参数不完整','BAD_SCOPE',400);
    read();
    fs.mkdirSync(path.dirname(file),{recursive:true});
    return withExclusiveFileLock(file+'.lock',()=>{
      const doc = read();
      if (doc.revision !== body.expectedRevision) return fail('另一窗口已更新项目名单，请重新加载后确认。','SCOPE_CHANGED',409);
      const known = rows(false), projects = [];
      for (const dir of new Set(body.enabled)) {
        const row = known.get(key(dir));
        if (!row) return fail('所选项目已不在 DSH 工作区中，请刷新。','UNKNOWN_PROJECT',409);
        projects.push({...row,grant:match(doc,row)?.grant || nonce()});
      }
      const revision=nonce();
      writeFileLfAtomic(file,JSON.stringify({ version:1,revision,projects },null,2)+'\n');
      const current=list();
      if (current.revision !== revision) return fail('保存后名单已变化，请刷新。','SCOPE_CHANGED',409);
      return success(current);
    },{purpose:'project-scope'});
  }

  async function sessionDir(id, agent) {
    if (typeof id !== 'string' || !id || id.length>512) return '';
    if (agent?.session && (agent.session.id || agent.session.header?.id) !== id) return '';
    const live=get('sessions')?.get?.(id);
    const session=live || agent?.session;
    if (session?.header?.cwd) {
      if (session.header.id && session.header.id!==id) return '';
      return realDir(session.header.cwd);
    }
    const query=get('sessionQuery');
    if (!query?.observeSession) return '';
    let observation;
    try {
      observation=await query.observeSession(id);
      if (observation?.header?.id!==id) return '';
      return realDir(observation.projections?.values?.workingDirectory || observation.header.cwd);
    } catch { return ''; }
    finally { observation?.[Symbol.dispose]?.(); }
  }
  async function resolve(sessionId,agent) {
    if (!live || !sessionId || !read().projects.length) return null;
    const cwd=await sessionDir(sessionId,agent);
    if (!cwd || inside(path.join(home,'profiles'),cwd)) return null;
    const doc=read();
    if (!doc.projects.some(p=>inside(p.dir,cwd))) return null;
    const project=match(doc,owner(cwd,rows(false,cwd)));
    if (!project) return null;
    const locked=String(process.env.DSH_DISPATCH_ROOT || '').trim();
    if (locked && key(realDir(locked))!==key(project.dir)) return null;
    const existing = sessionNonces.get(sessionId);
    if (!existing || existing.grant!==project.grant) {
      if (sessionNonces.size>2048) sessionNonces.clear();
      sessionNonces.set(sessionId,{grant:project.grant,token:nonce()});
    }
    return {sessionId,repoRoot:project.dir,scopeToken:sessionNonces.get(sessionId).token};
  }
  async function authorized(body,op,fn) {
    try {
      const access=await resolve(body?.sessionId);
      if (!access || access.scopeToken !== body.scopeToken || access.repoRoot!==body.repoRoot
        || (body.seatsFile && body.seatsFile!==SEATS)) return denied();
      const root=access.repoRoot;
      if(op==='action' && ['run-brief','run-novelty'].includes(body.kind||body.action)){
        const approval=approvals.get(body.approval);
        approvals.delete(body.approval);
        if(!approval || approval.expires<Date.now() || approval.fingerprint!==manualFingerprint(root,body))
          return fail('必须先预演并确认当前版本的单次派工。','NEEDS_APPROVAL');
      }
      if (op==='action' && (body.kind || body.action)==='verdict'
          && (!body.expectedEvidenceSha || typeof body.expectedVerdictSha!=='string')) {
        return fail('缺少证据或裁决版本，须刷新页面。','EVIDENCE_CHANGED',409);
      }
      if (!marker(root) && !(op==='action' && body.kind==='init')) return denied();
      if (op==='executors' && (body.armCas || body.disarmCas || body.resync)) return denied();
      const out=await fn({...body,repoRoot:root,seatsFile:SEATS});
      if ((await resolve(access.sessionId))?.scopeToken!==access.scopeToken) return denied();
      return out;
    } catch (e) { return fail(e.message,'PROJECT_SCOPE_FAILED',400); }
  }
  function manualFingerprint(root,p) {
    if(!['run-brief','run-novelty'].includes(p.kind)||!/^[a-zA-Z0-9_-]+$/.test(p.ideaId||'')
      ||!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p.topic||'')||p.topic==='archive')throw new Error('派工目标不完整');
    if(taskForTopic(root,p.topic))throw new Error('自动课题请从任务恢复，避免重复派工。');
    const meta=manualBrief(root,p);
    if(!isInsideRoot(root,meta)||!fs.statSync(meta).isFile())throw new Error('工单无效');
    return crypto.createHash('sha256').update(JSON.stringify([p.scopeToken,p.topic,p.ideaId,p.kind,computeSeatsSha(root,SEATS)]))
      .update(fs.readFileSync(meta)).digest('hex');
  }
  function manualBrief(root,p) {
    const flat=p.topic==='_flat'||(p.topic==='default'&&!fs.existsSync(path.join(root,'ideas','default')));
    return path.join(root,'ideas',flat?'':p.topic,'briefs',p.ideaId+'.md');
  }
  async function preflight(p) {
    const root=p.repoRoot;
    const fingerprint=manualFingerprint(root,p);
    const {run,runNovelty}=await import('./run.mjs');
    const lines=[];
    const opts={root,briefArg:manualBrief(root,p),seatsFile:SEATS,noExitCode:true,allowWorkspaceScripts:false,
      dry:true,captureOnly:true,onOutput:line=>lines.push(maskSecrets(line))};
    const rc=p.kind==='run-brief'?await run(opts):await runNovelty(opts);
    if(rc!==0)return fail(lines.slice(-3).join(' ')||'未能完成派工预演','PREVIEW_FAILED',400);
    if(fingerprint!==manualFingerprint(root,p))return fail('项目配置或工单已更新，请重新预演','STALE_PREVIEW',409);
    const approval=nonce();
    for (const [k,v] of approvals)if(v.expires<Date.now())approvals.delete(k);
    if(approvals.size>=128)return fail('待确认派工过多，请稍后重试','TOO_MANY_PREVIEWS',429);
    approvals.set(approval,{expires:Date.now()+120000,fingerprint});
    const lineup=readProjectLineupSummary(root);
    const slots=p.kind==='run-brief'?lineup.review:[lineup.novelty];
    return success({approval,agents:slots.map(s=>s.seat+' · '+(s.resolvedModel||'默认模型')),count:slots.length});
  }
  async function manage(body={}) {
    try {
      if (body.op==='list') return success(list());
      if (body.op==='preflight')return authorized(body,'preview',preflight);
      if (body.op==='save') return save(body);
      if (body.op==='resolve') {
        const access=await resolve(body.sessionId);
        return success(access ? {enabled:true,access,initialized:marker(access.repoRoot)} : {enabled:false});
      }
      if (body.op==='panel' || body.op==='save-panel') return authorized(body,'panel',p=>
        p.op==='panel' ? success(panel(p.repoRoot)) : savePanel(p.repoRoot,p));
      if (body.op==='workflow') return authorized(body,'workflow',async p=>{
        const args=p.request;
        if(!args || typeof args!=='object' || Object.hasOwn(args,'configFile'))return fail('无效的任务请求');
        const {workflowRequest}=await import('./auto/service.mjs');
        const stillEnabled=async()=>live && (await resolve(p.sessionId))?.scopeToken===p.scopeToken;
        if(!await stillEnabled())return denied();
        return success(await workflowRequest(p.repoRoot,args,{authorized:stillEnabled,background:true,allowInline:true}));
      });
      return fail('未知项目操作','BAD_SCOPE',400);
    } catch(e) { return fail(e.message,'PROJECT_SCOPE_FAILED',400); }
  }
  return {
    settingsMode:'project', manage, authorized,
    async toolRoot(exec) {
      const agent=exec?.agent;
      try {
        const access=await resolve(agent?.session?.id || agent?.session?.header?.id,agent);
        return access && marker(access.repoRoot) ? access.repoRoot : '';
      } catch { return ''; }
    },
    // The global settings stream carries no trustworthy session id. All project writes go
    // through save-panel with the originating session, project grant and on-disk revision.
    workspaces:()=>[],
    canTarget:root=>Boolean(match(read(),rows(false,root).get(key(root)))),
  };
}
