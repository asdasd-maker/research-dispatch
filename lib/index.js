// DSH 兼容插件层（v2.3.0）：暴露宿主设置命名空间 Config、统一探测本机五类 CLI 执行者与模型、
// 智能发现 DSH 工作区（过滤 .dsh/profiles/* 内部目录）、通过原生 connection.fetch / RPC 暴露 /swarm 实时拓扑与人类拍板桥、
// 写穿同步面板阵容至 dispatch/seats.json（lineup），并注册 research_dispatch 向导工具。
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as registry from './registry.mjs';
import { createProjectScope } from './project-scope.mjs';
import { createLegacyPanelSync } from './legacy-settings.mjs';
import { probeAgentModelsFromConfigs, refreshAgyModelsCache, homeDir } from './models.mjs';
import { registerFlowTools, bashInfo } from './flow-tools.mjs';
import {
  isDshProfileDir,
  discoverDshWorkspaces,
  readProjectLineupSummary,
  buildSwarmSnapshot,
  writeHumanVerdict,
  triggerDispatchAction,
} from './telemetry.mjs';

export const STAGE_EXEC_IDS = ['codex', 'claude', 'dsh', 'agy', 'kimi'];
export const PLUGIN_VERSION = '2.4.1-rc.2';
export const BRIDGE_EXEC_PATH = '/api/research-dispatch/executors';
export const BRIDGE_SWARM_PATH = '/api/research-dispatch/swarm-state';
export const BRIDGE_PROJECTS_PATH = '/api/research-dispatch/projects';
export const RPC_PROJECTS_METHOD = 'research-dispatch/projects';
export const BRIDGE_ACTION_PATH = '/api/research-dispatch/action';
export const RPC_EXEC_METHOD = 'research-dispatch/executors';
export const RPC_SWARM_METHOD = 'research-dispatch/swarm-state';
export const RPC_ACTION_METHOD = 'research-dispatch/action';

export function plainValue(v) {
  if (v && typeof v === 'object' && typeof v.get === 'function') {
    try { return v.get(); } catch { return v; }
  }
  return v;
}

function schemaShim() {
  const field = () => {
    let hasDefault = false;
    let defaultVal;
    const patterns = [];
    const meta = {};
    const self = {
      meta,
      description: (d) => { meta.description = d; return self; },
      default: (v) => { hasDefault = true; defaultVal = v; meta.default = v; return self; },
      extra: (k, v) => { meta[k] = v; return self; },
      required: () => { meta.required = true; return self; },
      hidden: () => { meta.hidden = true; return self; },
      note: (n) => { meta.note = n; return self; },
      pattern: (re, message) => {
        const compiled = re instanceof RegExp ? re : new RegExp(String(re));
        patterns.push({ re: compiled, message: message || ('格式不匹配 ' + compiled) });
        return self;
      },
      _eval: (raw, key) => {
        const val = raw === undefined ? (hasDefault ? defaultVal : undefined) : raw;
        if (val !== undefined && val !== null) {
          const str = String(plainValue(val));
          for (const p of patterns) {
            if (!p.re.test(str)) {
              throw new TypeError((key ? key + '：' : '') + p.message);
            }
          }
        }
        return val;
      },
    };
    return self;
  };
  const object = (shape) => {
    let defaultObj = {};
    const schema = (value) => {
      if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
        throw new TypeError('Config 期望接收对象');
      }
      const src = value || defaultObj || {};
      const out = { ...src };
      for (const [k, sub] of Object.entries(shape || {})) {
        if (sub && typeof sub._eval === 'function') {
          const evaluated = sub._eval(src[k], k);
          if (evaluated !== undefined || Object.prototype.hasOwnProperty.call(src, k)) {
            out[k] = evaluated;
          }
        }
      }
      return out;
    };
    schema.dict = shape;
    schema.type = 'object';
    schema.meta = { default: defaultObj };
    schema.description = (d) => { schema.meta.description = d; return schema; };
    schema.extra = (k, v) => { schema.meta[k] = v; return schema; };
    schema.default = (d) => { defaultObj = d || {}; schema.meta.default = defaultObj; return schema; };
    schema.toJSON = () => {
      const refs = {};
      const dict = {};
      let uid = 1;
      for (const [k, sub] of Object.entries(shape || {})) {
        const id = uid++;
        dict[k] = id;
        refs[String(id)] = { type: 'string', meta: { ...((sub && sub.meta) || {}) } };
      }
      const rootId = uid;
      refs[String(rootId)] = { type: 'object', meta: { ...schema.meta, default: defaultObj }, dict };
      return { uid: rootId, refs };
    };
    return schema;
  };
  return { object, string: field, number: field, boolean: field, union: field, const: field };
}

export const __schemaShimForTest = schemaShim;

function dshRoot() {
  return String(process.env.DSH_HOME || '').trim() || path.join(homeDir(), '.dsh');
}

async function loadSchema() {
  try {
    return (await import('@deepseek-ai/schemastery')).default;
  } catch { /* 继续查找当前 profile 与共享目录 */ }
  const root = dshRoot();
  const profilesDir = path.join(root, 'profiles');
  const activeProfile = String(process.env.DSH_PROFILE || '').trim() || 'desktop';
  const cands = [
    path.join(profilesDir, activeProfile, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
    path.join(profilesDir, 'desktop', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
    path.join(profilesDir, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
  ];
  try {
    for (const d of fs.readdirSync(profilesDir)) {
      cands.push(path.join(profilesDir, d, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'));
    }
  } catch { /* profiles 目录不存在时跳过 */ }
  for (const c of [...new Set(cands)]) {
    try {
      if (fs.existsSync(c)) return (await import(pathToFileURL(c).href)).default;
    } catch { /* 单个候选不可读时继续 */ }
  }
  return schemaShim();
}

const z = await loadSchema();

export const name = 'research-dispatch';
export const inject = [];

const here = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(here, '..');

export function resolveDefaultRepoRoot(cwdOverride) {
  const envRoot = String(process.env.DSH_DISPATCH_ROOT || '').trim();
  if (envRoot) return path.resolve(envRoot);
  const hasExplicitCwd = cwdOverride !== undefined && cwdOverride !== null && String(cwdOverride).trim() !== '';
  const cwd = hasExplicitCwd ? path.resolve(String(cwdOverride).trim()) : process.cwd();
  if (!isDshProfileDir(cwd) && fs.existsSync(path.join(cwd, 'dispatch', 'seats.json'))) return cwd;
  const parentTwo = path.resolve(PACKAGE_ROOT, '..', '..');
  if (!hasExplicitCwd && !isDshProfileDir(parentTwo) && fs.existsSync(path.join(parentTwo, 'dispatch', 'seats.json'))) {
    return parentTwo;
  }
  const wsList = discoverDshWorkspaces(dshRoot());
  if (wsList.length > 0) {
    const researchHit = wsList.find((w) => w.hasSeats || w.isResearch);
    if (researchHit) return researchHit.dir;
    if (isDshProfileDir(cwd)) return wsList[0].dir;
  }
  const inNodeModules = path.basename(path.dirname(PACKAGE_ROOT)) === 'node_modules';
  if (inNodeModules && !isDshProfileDir(parentTwo)) {
    return parentTwo;
  }
  if (!isDshProfileDir(cwd)) return cwd;
  return homeDir() || cwd;
}
// No project discovery on import. The exported resolver is an explicit CLI utility only.
export const DEFAULT_REPO_ROOT = '';

function cleanDetectedModel(tag) {
  const s = String(tag || '').replace(/-from-.*$|-explicit$|-manual-attested$/, '').trim();
  return s && s !== 'unknown-check-config' ? s : '';
}

// 统一复用 discoverAgents() / probeAgentModelsFromConfigs() 探测本机五类真实 CLI 执行者与候选模型。
// 覆盖 codex / claude / dsh / agy / kimi（不含 api 与无对应座位的 subagent）。
export function buildExecutorSnapshot(repoRoot = resolveDefaultRepoRoot(), seatsFile = 'dispatch/seats.json', scoped = false) {
  const defaultRepoRoot = scoped ? repoRoot : resolveDefaultRepoRoot(isDshProfileDir(repoRoot) ? repoRoot : undefined);
  const effectiveRoot = repoRoot && !isDshProfileDir(repoRoot) ? path.resolve(repoRoot) : defaultRepoRoot;
  let byId = null;
  try {
    const targetRoot = effectiveRoot && fs.existsSync(path.join(effectiveRoot, seatsFile || 'dispatch/seats.json'))
      ? effectiveRoot
      : null;
    const disc = registry.discoverAgents(targetRoot, { seatsFile: seatsFile || 'dispatch/seats.json', useDshPatch: false, dshProfile: 'headless' });
    if (disc && Array.isArray(disc.agents)) {
      byId = new Map(disc.agents.map((a) => [a.id, a]));
    }
  } catch { byId = null; }

  let probed = null;
  if (!byId) {
    try { probed = probeAgentModelsFromConfigs({ dshProfile: 'headless' }) || {}; } catch { probed = {}; }
  }

  const catalog = STAGE_EXEC_IDS.map((id) => {
    const list = [];
    const add = (m) => {
      const s = cleanDetectedModel(m);
      if (s && !list.includes(s)) list.push(s);
    };
    const ag = byId && byId.get(id);
    if (ag) {
      add(ag.default_model);
      for (const m of ag.models || []) add(m);
    } else if (probed && probed[id]) {
      add(probed[id].defaultModel);
      for (const m of probed[id].models || []) add(m);
    }
    return id + ':' + list.join('|');
  }).join(';');

  const status = STAGE_EXEC_IDS.map((id) => {
    const ag = byId && byId.get(id);
    return id + ':' + (ag && ag.installed ? '1' : '0');
  }).join(';');

  let projectCfg = null;
  try {
    if (effectiveRoot && typeof registry.loadConfig === 'function') {
      projectCfg = registry.loadConfig(effectiveRoot, seatsFile || 'dispatch/seats.json', { useDshPatch: false });
    }
  } catch { projectCfg = null; }

  const effortCapabilities = {};
  const effortLevels = {};
  for (const id of STAGE_EXEC_IDS) {
    const projectSeat = projectCfg && typeof registry.findSeat === 'function' ? registry.findSeat(projectCfg, id) : null;
    const cap = typeof registry.seatEffortCapability === 'function'
      ? registry.seatEffortCapability(projectSeat || id)
      : { supported: false, levels: [] };
    effortCapabilities[id] = Boolean(cap && cap.supported);
    effortLevels[id] = Array.isArray(cap && cap.levels) ? cap.levels : [];
  }

  const resolvedSeatsFile = String(seatsFile || '').trim() || 'dispatch/seats.json';
  const seatsSha = typeof registry.computeSeatsSha === 'function'
    ? registry.computeSeatsSha(effectiveRoot, resolvedSeatsFile)
    : '';

  return {
    catalog,
    status,
    effortCapabilities,
    effortLevels,
    version: PLUGIN_VERSION,
    defaultRepoRoot,
    repoRoot: effectiveRoot,
    seatsFile: resolvedSeatsFile,
    seatsSha,
    workspaces: scoped ? [] : discoverDshWorkspaces(dshRoot()),
    projectLineup: readProjectLineupSummary(effectiveRoot, resolvedSeatsFile),
    lastSyncStatus: null,
  };
}

export function executorCatalog(repoRoot, seatsFile) {
  return buildExecutorSnapshot(repoRoot, seatsFile).catalog;
}

// 编码本机五类 CLI 执行者的 PATH 安装状态（1=已安装，0=未检测到命令）。
export function executorStatus(repoRoot, seatsFile) {
  return buildExecutorSnapshot(repoRoot, seatsFile).status;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function isLoopbackAddr(addr) {
  const a = String(addr || '').trim().toLowerCase();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function isLocalBridgeRequestAllowed(req) {
  if (!req || typeof req !== 'object') return false;
  const headers = req.headers || {};
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  const host = String(headers.host || '').trim();
  if (!host) return false;
  let hostUrl;
  try {
    hostUrl = new URL('http://' + host);
  } catch {
    return false;
  }
  const sock = req.socket || {};
  // 严格 fail-closed：缺失对端 socket.remoteAddress 时默认拒绝，仅允许明确来自回环对端的请求
  const hasLoopbackPeer = Boolean(sock.remoteAddress && isLoopbackAddr(sock.remoteAddress));
  const isLoopbackConn = isLoopbackHost(hostUrl.hostname) && hasLoopbackPeer;
  const origin = headers.origin;
  if (origin !== undefined) {
    const rawOrigin = String(origin).trim();
    if (rawOrigin === 'null' || /^(file|app):/i.test(rawOrigin)) {
      if (!isLoopbackConn) return false;
    } else {
      try {
        if (new URL(rawOrigin).host !== hostUrl.host) return false;
      } catch {
        return false;
      }
    }
  }
  return isLoopbackConn;
}

const INITIAL_EXEC_SNAPSHOT = { catalog:'', status:'' };

export const Config = z.object({
  repoRoot: z.string()
    .description('科研项目文件夹路径（保存后阵容会自动同步至该项目的配置中）。留空默认自动探测')
    .default(DEFAULT_REPO_ROOT)
    .extra('volatile', true),
  seatsFile: z.string()
    .description('座位表相对路径（相对于项目根）；默认 dispatch/seats.json')
    .default('dispatch/seats.json')
    .pattern(
      /^(?!.*(?:^|[\\/])\.\.(?:$|[\\/]))(?![/\\]|[A-Za-z]:)(?!.*[\\/]$).+\.json$/,
      '必须是仓库内的相对路径、不含 ..、以 .json 结尾',
    )
    .extra('volatile', true),
  scoutCommand: z.string()
    .description('文献调研环节（S0）执行工具（codex / claude / dsh / agy / kimi）。留空按项目默认阵容运行')
    .default('')
    .extra('volatile', true),
  scoutModel: z.string()
    .description('文献调研环节模型名。留空使用所选工具自身默认模型')
    .default('')
    .extra('volatile', true),
  scoutEffort: z.string()
    .description('文献调研思考强度（默认 / low / medium / high / xhigh；若模型名内置则随模型）')
    .default('')
    .extra('volatile', true),
  divergeCommand: z.string()
    .description('想法发散环节（S2）执行工具（codex / claude / dsh / agy / kimi）。留空按项目默认阵容运行')
    .default('')
    .extra('volatile', true),
  divergeModel: z.string()
    .description('想法发散环节模型名。留空使用所选工具自身默认模型')
    .default('')
    .extra('volatile', true),
  divergeEffort: z.string()
    .description('想法发散思考强度（默认 / low / medium / high / xhigh；若模型名内置则随模型）')
    .default('')
    .extra('volatile', true),
  divergeCount: z.string()
    .description('想法发散单轮默认产出条数（1–50，默认 10；留空跟随项目配置）')
    .default('')
    .extra('volatile', true),
  divergeUseDeadEnds: z.string()
    .description('想法发散历史死胡同过滤（true 常规挂载已证伪方向 / false 纯空白零历史锚定；留空跟随项目配置）')
    .default('')
    .extra('volatile', true),
  reviewVotes: z.string()
    .description('评审票（逗号分隔）：工具:模型。支持同工具多票与自由模型组合；留空按项目默认阵容运行')
    .default('')
    .extra('volatile', true),
  noveltyCommand: z.string()
    .description('前置查重环节（S4.5）执行工具（codex / claude / dsh / agy / kimi）。留空按项目默认阵容运行')
    .default('')
    .extra('volatile', true),
  noveltyModel: z.string()
    .description('前置查重环节模型名。留空使用所选工具自身默认模型')
    .default('')
    .extra('volatile', true),
  noveltyEffort: z.string()
    .description('前置查重思考强度（默认 / low / medium / high / xhigh；若模型名内置则随模型）')
    .default('')
    .extra('volatile', true),
  executorCatalog: z.string()
    .description('只读：宿主探测的五类工具与候选模型目录（格式 exec:model1|model2;…）')
    .default(INITIAL_EXEC_SNAPSHOT.catalog)
    .extra('volatile', true),
  executorStatus: z.string()
    .description('只读：宿主探测的五类工具命令安装状态（格式 codex:1;claude:1;dsh:1;agy:1;kimi:1）')
    .default(INITIAL_EXEC_SNAPSHOT.status)
    .extra('volatile', true),
  otherStages: z.string()
    .description('历史兼容字段（面板不展示）')
    .default('')
    .extra('volatile', true),
  stageOpinions: z.string()
    .description('历史兼容字段（面板不展示）')
    .default('')
    .extra('volatile', true),
});

// DSH 0.1.6 settings provider 直接调用 schema() 并用 structuredClone/deepFreeze 保存解析值。
// 仓内 Schemastery 3.20.x 的 volatile 字段返回带 get() 的包装器；Config 继续保留该行为供 loader 使用，
// 宿主设置注册改用字段/默认值/校验完全相同的无包装 schema，避免 describe 克隆失败。
export const SETTINGS_NAMESPACE = 'research-dispatch';
export const SETTINGS_CONFIG_SCHEMA = z.object(Object.fromEntries(Object.entries(Config.dict || {}).map(([key, field]) => [
  key, field && typeof field.extra === 'function' ? field.extra('volatile', false) : field,
])));

function diag(msg) {
  const raw = String(process.env.RESEARCH_DISPATCH_DIAG || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return;
  const target = (raw === '1' || raw.toLowerCase() === 'true')
    ? path.join(dshRoot(), 'research-dispatch-diag.log')
    : raw;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, '[' + new Date().toISOString() + '] ' + msg + '\n');
  } catch { /* 诊断写盘失败不影响主流程 */ }
}

function makeLoggers(ctx) {
  const TAG = '[research-dispatch] ';
  let sink = null;
  try {
    if (ctx && typeof ctx.logger === 'function') sink = ctx.logger('research-dispatch');
  } catch { /* 取具名 Logger 失败则退下一档 */ }
  if (!sink || typeof sink.info !== 'function') {
    sink = ctx && ctx.logger && typeof ctx.logger.info === 'function' ? ctx.logger : null;
  }
  const emit = (level, msg) => {
    const line = TAG + msg;
    const fn = sink && typeof sink[level] === 'function' ? sink[level] : null;
    if (fn) {
      try { fn.call(sink, line); return; } catch { /* 落回 console */ }
    }
    if (level === 'error') console.error(line); else console.log(line);
  };
  return { info: (m) => emit('info', m), error: (m) => emit('error', m) };
}

function envLockedRepoRoot() {
  const envRoot = String(process.env.DSH_DISPATCH_ROOT || '').trim();
  return envRoot ? path.resolve(envRoot) : '';
}

export function repoRootOf(src = {}) {
  const envLocked = envLockedRepoRoot();
  if (envLocked) return envLocked;
  const configured = String(plainValue(src && src.repoRoot) || '').trim();
  if (configured && !isDshProfileDir(configured)) return path.resolve(configured);
  return resolveDefaultRepoRoot(configured || undefined);
}

export function apply(ctx, config = {}) {
  const scope = createProjectScope(ctx, dshRoot(), process.env.DSH_PROFILE);
  return bindProjectServices(ctx, config, scope);
}

// Lower layer owns protocol, CAS and settings compatibility. Every host entry goes
// through the profile/session authority supplied above, irrespective of transport.
export function bindProjectServices(ctx, config, scope) {
  const cfgObj = config && typeof config === 'object' ? config : {};
  let cfgSource = () => cfgObj;
  const cfgNow = () => {
    const cur = cfgSource();
    return cur && typeof cur === 'object' ? cur : cfgObj;
  };
  const _lg = makeLoggers(ctx);
  const log = (m) => _lg.info(m);
  const say = (m) => _lg.error(m);

  const seatsFileOf = (src = cfgNow()) => {
    const sf = String(plainValue(src.seatsFile) || '').trim();
    return sf || 'dispatch/seats.json';
  };
  const repoRootNow = () => repoRootOf(cfgNow());
  const seatsFileNow = () => seatsFileOf(cfgNow());

  const canonicalPathKey = (p) => {
    const abs = path.resolve(String(p || '.'));
    let real = abs;
    try {
      if (fs.existsSync(abs)) real = fs.realpathSync(abs);
    } catch { /* 保持 path.resolve */ }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };

  const isRepoRootMismatchedWithEnv = (rawCand) => {
    const envLocked = envLockedRepoRoot();
    if (!envLocked) return false;
    const cand = String(plainValue(rawCand) || '').trim();
    if (!cand || isDshProfileDir(cand)) return false;
    return canonicalPathKey(cand) !== canonicalPathKey(envLocked);
  };

  const readSnapshot = async (body, targetRoot, seatsFile) => {
    if (body.refresh !== false) await refreshAgyModelsCache({ timeoutMs: 6000 });
    return { ...buildExecutorSnapshot(targetRoot, seatsFile, true), workspaces:scope.workspaces() };
  };
  // Only the adapter decides the settings protocol. Never select it from a request.
  const legacy = scope.settingsMode === 'project' ? null : createLegacyPanelSync({
    cfgObj, cfgNow, seatsFileOf, repoRootOf, canonicalPathKey, isRepoRootMismatchedWithEnv,
    envLockedRepoRoot, plainValue, readSnapshot, diag, say, log
  });

  // The host may register the descriptor even when all writes require project authorization.
  const plainRuntimeConfig = (src) => {
    const out = {};
    for (const k of Object.keys(src || {})) {
      const val = plainValue(src[k]);
      if (val !== undefined) out[k] = val;
    }
    return out;
  };
  let offSettingsUpdated = null;
  const attachSettings = (settingsCtx) => {
    const svc = (settingsCtx && settingsCtx.settings)
      || (settingsCtx && typeof settingsCtx.get === 'function' ? settingsCtx.get('settings') : null);
    if (!svc || typeof svc.installSection !== 'function') {
      diag('settings-install-unavailable');
      return;
    }
    let offUpdate = null;
    try {
      if (typeof offSettingsUpdated === 'function') {
        try { offSettingsUpdated(); } catch { /* 上一次子作用域已解除 */ }
        offSettingsUpdated = null;
      }
      const eventCtx = settingsCtx && typeof settingsCtx.on === 'function' ? settingsCtx : ctx;
      if (legacy && eventCtx && typeof eventCtx.on === 'function') {
        offUpdate = eventCtx.on('settings/updated', (ns) => {
          if (ns !== SETTINGS_NAMESPACE) return;
          scope.onGlobalChange?.(legacy.syncPanelNow);
        });
      }
      svc.installSection(ctx, SETTINGS_NAMESPACE, SETTINGS_CONFIG_SCHEMA, plainRuntimeConfig(cfgObj), {
        setSource: (current) => { cfgSource = typeof current === 'function' ? current : (() => current); },
        onChange: () => {},
      });
      if (typeof offUpdate === 'function') offSettingsUpdated = offUpdate;
      diag('settings-registered ' + SETTINGS_NAMESPACE);
    } catch (eS) {
      if (typeof offUpdate === 'function') { try { offUpdate(); } catch { /* 已解除 */ } }
      cfgSource = () => cfgObj;
      say('DSH 设置命名空间注册失败：' + ((eS && eS.message) || eS));
      diag('settings-register-error ' + ((eS && eS.message) || eS));
    }
  };
  if (ctx && typeof ctx.inject === 'function') {
    try { ctx.inject(['settings'], attachSettings); } catch (eSI) { diag('settings-inject-error ' + ((eSI && eSI.message) || eSI)); }
  }

  let offVolatile = null;
  if (legacy && ctx && typeof ctx.on === 'function') {
    try {
      const sub = ctx.on('loader/volatile-update', (value) => scope.onGlobalChange?.(legacy.syncPanelNow,value));
      if (typeof sub === 'function') offVolatile = sub;
    } catch (e) {
      diag('volatile-hook-error ' + ((e && e.message) || e));
    }
  }

  let activeOff = null;
  const disposeActive = () => {
    const fn = activeOff;
    activeOff = null;
    if (typeof fn === 'function') {
      try { fn(); } catch { /* 已卸载 */ }
    }
  };

  const disposeAll = () => {
    disposeActive();
    legacy?.dispose();
    const fnV = offVolatile;
    offVolatile = null;
    if (typeof fnV === 'function') {
      try { fnV(); } catch { /* 已解绑 */ }
    }
    const fnS = offSettingsUpdated;
    offSettingsUpdated = null;
    if (typeof fnS === 'function') {
      try { fnS(); } catch { /* 已解绑 */ }
    }
  };

  const flowRegister = (tools, via) => {
    if (!tools || typeof tools.register !== 'function') return null;
    try {
      disposeActive();
      const off = registerFlowTools(
        { tools },
        {
          useDshPatch: false,
          getSessionRoot: scope.toolRoot,
          getRepoRoot: () => repoRootNow(),
          get repoRoot() { return repoRootNow(); },
          getSeatsFile: () => seatsFileNow(),
          get seatsFile() { return seatsFileNow(); },
        },
      );
      activeOff = typeof off === 'function' ? off : null;
      let seen = null;
      try {
        if (typeof tools.schemas === 'function') {
          const arr = tools.schemas();
          if (Array.isArray(arr)) seen = arr.some((d) => d && d.name === 'research_dispatch');
        }
      } catch { /* 读回失败不阻断注册 */ }
      if (seen === false) {
        say('research_dispatch 注册后未出现在工具表读回里——注册可能未生效');
        diag('flow-tool-readback-miss via=' + via);
      }
      log('research_dispatch 向导工具已注册（via ' + via + '；useDshPatch=false）');
      diag('flow-tool-registered via=' + via);
      try {
        const bi = bashInfo();
        if (!bi.ok) log('Git Bash 未就绪（v2.3.0 全链路纯 Node 内核照常可用；仅自定义外部 .sh 脚本需 Git Bash，reason=' + bi.reason + '）');
        for (const w of bi.warnings || []) { log('Git Bash 解析留痕：' + w); diag('bash-warn ' + w); }
      } catch { /* 留痕失败不影响注册 */ }
      return activeOff || (() => {});
    } catch (e2) {
      say('research_dispatch 工具注册失败：' + ((e2 && e2.message) || e2));
      diag('flow-tool-register-error ' + ((e2 && e2.message) || e2));
      return null;
    }
  };

  let directToolsRef = null;
  try {
    const tools = ctx && typeof ctx.get === 'function' ? ctx.get('tools') : null;
    if (tools && typeof tools.register === 'function') {
      if (flowRegister(tools, 'direct')) directToolsRef = tools;
    }
  } catch (e3) {
    diag('flow-tool-get-error ' + ((e3 && e3.message) || e3));
  }

  async function readJsonBody(req, maxBytes = 65536) {
    if (!req || typeof req !== 'object') return {};
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) return req.body;
    if (typeof req.body === 'string') {
      try {
        const parsed = JSON.parse(req.body || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    if (typeof req.on === 'function') {
      return new Promise((resolve, reject) => {
        let total = 0;
        const chunks = [];
        req.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8');
          total += buf.length;
          if (total > maxBytes) {
            const err = new Error('request body too large');
            err.statusCode = 413;
            reject(err);
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (chunks.length === 0) {
            resolve({});
            return;
          }
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          if (!raw) {
            resolve({});
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
          } catch {
            resolve({});
          }
        });
        req.on('error', () => resolve({}));
      });
    }
    if (typeof req[Symbol.asyncIterator] === 'function') {
      let total = 0;
      const chunks = [];
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8');
        total += buf.length;
        if (total > maxBytes) {
          const err = new Error('request body too large');
          err.statusCode = 413;
          throw err;
        }
        chunks.push(buf);
      }
      if (chunks.length === 0) return {};
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  const isAuthorizedHttpRepoRoot = targetRoot => scope.canTarget(targetRoot,repoRootNow);

  const resolveRequestTarget = (body = {}) => {
    const envLocked = envLockedRepoRoot();
    const cand = String((body && body.repoRoot) || '').trim();
    const targetRoot = envLocked || (cand && !isDshProfileDir(cand) ? path.resolve(cand) : repoRootNow());
    const rawSf = String((body && body.seatsFile) || '').trim();
    const safeSf = rawSf && !rawSf.includes('..') && !path.isAbsolute(rawSf) && !/^[A-Za-z]:/.test(rawSf)
      ? rawSf
      : seatsFileNow();
    return { targetRoot, seatsFile: safeSf };
  };

  const enrichSwarmSnapshot = (snap) => ({
    ...snap,
    version: PLUGIN_VERSION,
    defaultRepoRoot: snap.repoRoot,
    workspaces: scope.workspaces(),
  });

  const readSwarmState = async (body = {}) => {
    const { targetRoot, seatsFile } = resolveRequestTarget(body);
    if (!isAuthorizedHttpRepoRoot(targetRoot)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'UNAUTHORIZED_REPO_ROOT',
        bridge: 'research-dispatch',
        error: '拒绝读取未授权的工作区目录，请先在设置或 DSH 工作区列表中绑定该项目',
      };
    }
    const snap = buildSwarmSnapshot(targetRoot, {
      seatsFile,
      topic: body.topic || '',
      focusStage: body.focusStage || '',
      focusIdeaId: body.focusIdeaId || '',
    });
    return { ok: true, value: enrichSwarmSnapshot(snap) };
  };

  const dispatchAction = async (body = {}) => {
    const envLocked = envLockedRepoRoot();
    if (isRepoRootMismatchedWithEnv(body && body.repoRoot)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'ENV_REPO_ROOT_LOCKED',
        bridge: 'research-dispatch',
        error: '当前宿主已通过 DSH_DISPATCH_ROOT 锁定为 ' + envLocked + '，拒绝向不一致的项目路径执行操作',
      };
    }
    const { targetRoot, seatsFile } = resolveRequestTarget(body);
    if (!isAuthorizedHttpRepoRoot(targetRoot)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'UNAUTHORIZED_REPO_ROOT',
        bridge: 'research-dispatch',
        error: '拒绝操作未授权的工作区目录，请先在设置或 DSH 工作区列表中绑定该项目',
      };
    }
    const kind = String(body.kind || body.action || '').trim();
    const rawDeadSummary = String(body.deadEndSummary || body.deadEndLine || '').trim();
    const actRes = kind === 'verdict'
      ? writeHumanVerdict(targetRoot, {
          topic: body.topic || 'default',
          ideaId: body.ideaId || '',
          decision: body.decision || '',
          note: body.note || body.reason || '',
          appendDeadEnd: body.appendDeadEnd !== undefined ? Boolean(body.appendDeadEnd) : Boolean(rawDeadSummary),
          deadEndSummary: rawDeadSummary,
          expectedBriefSha: body.expectedBriefSha || body.briefSha || '',
          requireBriefSha: true,
          expectedEvidenceSha: body.expectedEvidenceSha,
          ...(body.expectedVerdictSha !== undefined ? { expectedVerdictSha: body.expectedVerdictSha } : {}),
        })
      : triggerDispatchAction(targetRoot, {
          kind,
          topic: body.topic || 'default',
          ideaId: body.ideaId || '',
          seatsFile,
        });
    const snapshot = enrichSwarmSnapshot(buildSwarmSnapshot(targetRoot, {
      seatsFile,
      topic: body.topic || '',
      focusStage: body.focusStage || '',
      focusIdeaId: body.ideaId || body.focusIdeaId || '',
    }));
    if (!actRes || !actRes.ok) {
      return {
        ok: false,
        statusCode: (actRes && actRes.statusCode) || 400,
        code: (actRes && actRes.code) || '',
        bridge: 'research-dispatch',
        error: (actRes && actRes.error) || '动作执行失败',
        snapshot,
      };
    }
    return {
      ok: true,
      bridge: 'research-dispatch',
      value: { ...actRes, snapshot },
      snapshot,
    };
  };

  const executors = async (body = {}) => {
    const envLocked = envLockedRepoRoot();
    const isWriteOrCasControl = Boolean(body && (body.armCas === true || body.resync === true || body.disarmCas === true));
    if (isWriteOrCasControl && isRepoRootMismatchedWithEnv(body.repoRoot)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'ENV_REPO_ROOT_LOCKED',
        casArmed: false,
        bridge: 'research-dispatch',
        error: '当前宿主已通过 DSH_DISPATCH_ROOT 锁定为 ' + envLocked + '，拒绝向不一致的项目路径执行写穿同步',
      };
    }
    const { targetRoot, seatsFile } = resolveRequestTarget(body);
    if (!isAuthorizedHttpRepoRoot(targetRoot)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'UNAUTHORIZED_REPO_ROOT',
        bridge: 'research-dispatch',
        error: '拒绝读取未授权工作区的执行者与项目配置，请先在设置或 DSH 工作区列表中绑定该项目',
      };
    }
    if (legacy) return legacy.executors(body, targetRoot, seatsFile);
    if (isWriteOrCasControl) {
      return {ok:false, statusCode:403, code:'UNAUTHORIZED_REPO_ROOT', error:'请使用项目内的设置保存入口'};
    }
    const snap = await readSnapshot(body,targetRoot,seatsFile);
    return {ok:true, bridge:'research-dispatch', value:{...snap,lastSyncStatus:null}};
  };

  const handleSwarmState = body => scope.authorized(body,'state',readSwarmState);
  const handleDispatchAction = body => scope.authorized(body,'action',dispatchAction);
  const handleExecutors = body => scope.authorized(body,'executors',executors);

  if (ctx && typeof ctx.inject === 'function') {
    let connMounted = false;
    let unmountWebFallback = null;
    let remountWebFallback = null;

    // 1) 首选 DSH 官方跨端通道（connection.fetch.register）：同时承载 Electron 桌面端 IPC 与 Web 端 /api 鉴权桥
    try {
      ctx.inject(['connection'], (cctx) => {
        const conn = (cctx && cctx.connection)
          || (cctx && typeof cctx.get === 'function' ? cctx.get('connection') : null);
        if (!conn || !conn.fetch || typeof conn.fetch.register !== 'function') return;

        const jsonResp = (payloadObj, status = 200) => new Response(JSON.stringify(payloadObj), {
          status,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-research-dispatch-bridge': '1',
          },
        });

        const makeConnRoute = (routePath, expectedMethod, runFn) => ({
          path: routePath,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let rawBody = null;
            try {
              rawBody = await request.json();
            } catch {
              return new Response('body is not JSON', { status: 400 });
            }
            if (rawBody && rawBody.type === 'client-request' && typeof rawBody.rpcId === 'string') {
              const rpcId = rawBody.rpcId;
              const respondRpc = (result) => jsonResp({ type: 'server-response', rpcId, result }, 200);
              if (rawBody.method !== expectedMethod) {
                return respondRpc({
                  ok: false,
                  error: {
                    code: 'gateway/bad-request',
                    message: 'unknown endpoint: ' + String(rawBody.method),
                    details: {},
                  },
                });
              }
              try {
                const payload = rawBody.payload && typeof rawBody.payload === 'object' && !Array.isArray(rawBody.payload)
                  ? rawBody.payload
                  : {};
                const out = await runFn(payload);
                if (out && out.ok) {
                  return respondRpc({ ok: true, value: out.value });
                }
                return respondRpc({
                  ok: false,
                  error: {
                    code: 'research-dispatch/action-failed',
                    message: String((out && out.error) || '请求处理失败'),
                    details: {
                      ...(out && out.snapshot ? { snapshot: out.snapshot } : {}),
                      ...(out && out.code ? { code: out.code } : {}),
                    },
                  },
                });
              } catch (err) {
                return respondRpc({
                  ok: false,
                  error: {
                    code: 'gateway/internal',
                    message: String((err && err.message) || err),
                    details: {},
                  },
                });
              }
            }
            try {
              const payload = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};
              const out = await runFn(payload);
              return jsonResp(out, out && out.ok ? 200 : ((out && out.statusCode) || 400));
            } catch (err) {
              return jsonResp({ ok: false, error: String((err && err.message) || err) }, 500);
            }
          },
        });

        const connRoutes = [
          makeConnRoute(BRIDGE_PROJECTS_PATH, RPC_PROJECTS_METHOD, scope.manage),
          makeConnRoute(BRIDGE_SWARM_PATH, RPC_SWARM_METHOD, handleSwarmState),
          makeConnRoute(BRIDGE_ACTION_PATH, RPC_ACTION_METHOD, handleDispatchAction),
          makeConnRoute(BRIDGE_EXEC_PATH, RPC_EXEC_METHOD, handleExecutors),
        ];

        const offs = [];
        let regFailed = false;
        for (const r of connRoutes) {
          try {
            const off = conn.fetch.register(r);
            if (off) offs.push(off);
            diag('conn-route-registered ' + r.path);
          } catch (err) {
            regFailed = true;
            diag('conn-route-error ' + r.path + ' ' + ((err && err.message) || err));
            break;
          }
        }

        const disposeOffs = () => {
          while (offs.length > 0) {
            const offRoute = offs.pop();
            if (typeof offRoute === 'function') {
              try { offRoute(); } catch { /* 已注销 */ }
            } else if (offRoute && typeof offRoute.dispose === 'function') {
              try { offRoute.dispose(); } catch { /* 已注销 */ }
            }
          }
        };

        if (regFailed) {
          disposeOffs();
          return;
        }

        if (typeof unmountWebFallback === 'function') {
          try { unmountWebFallback(); } catch { /* 释放备用路由 */ }
          unmountWebFallback = null;
        }
        connMounted = true;

        const cleanupConn = () => {
          connMounted = false;
          disposeOffs();
          if (typeof remountWebFallback === 'function') {
            try { remountWebFallback(); } catch { /* 重挂失败忽略 */ }
          }
        };
        if (cctx && typeof cctx.on === 'function') cctx.on('dispose', cleanupConn);
        else if (cctx && typeof cctx.effect === 'function') cctx.effect(() => cleanupConn, 'research-dispatch: connection rpc');
      });
    } catch (eConn) {
      diag('conn-inject-error ' + ((eConn && eConn.message) || eConn));
    }

    // 2) 独立 HTTP 备用桥（webServer）：在未挂载 connection 服务的纯 HTTP 宿主或单测环境下提供回环路由
    try {
      ctx.inject(['webServer'], (sctx) => {
        const ws = (sctx && sctx.webServer)
          || (sctx && typeof sctx.get === 'function' ? sctx.get('webServer') : null);
        if (!ws || typeof ws.register !== 'function') return;
        const writeJson = (res, status, body) => {
          const payload = JSON.stringify(body);
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-research-dispatch-bridge': '1',
          });
          res.end(payload);
        };

        const projectRoute = {
          kind: 'exact',
          path: BRIDGE_PROJECTS_PATH,
          handler: async (req, res) => {
            if (!isLocalBridgeRequestAllowed(req)) return writeJson(res,403,{ok:false,error:'forbidden'});
            if (req.method !== 'POST') return writeJson(res,405,{ok:false,error:'method not allowed'});
            try {
              const out = await scope.manage(await readJsonBody(req));
              writeJson(res,out.ok ? 200 : (out.statusCode || 400),out);
            } catch (e) { writeJson(res,e.statusCode || 400,{ok:false,error:e.message}); }
          },
        };
        const swarmRoute = {
          kind: 'exact',
          path: BRIDGE_SWARM_PATH,
          handler: async (req, res) => {
            if (!isLocalBridgeRequestAllowed(req)) {
              writeJson(res, 403, { ok: false, bridge: 'research-dispatch', error: 'forbidden' });
              return;
            }
            if (req.method !== 'POST') {
              writeJson(res, 405, { ok: false, bridge: 'research-dispatch', error: 'method not allowed' });
              return;
            }
            try {
              const body = await readJsonBody(req);
              const out = await handleSwarmState(body);
              writeJson(res, out && out.ok ? 200 : ((out && out.statusCode) || 400), out);
            } catch (err) {
              writeJson(res, err && err.statusCode === 413 ? 413 : 500, {
                ok: false,
                bridge: 'research-dispatch',
                error: String((err && err.message) || err),
              });
            }
          },
        };

        const actionRoute = {
          kind: 'exact',
          path: BRIDGE_ACTION_PATH,
          handler: async (req, res) => {
            if (!isLocalBridgeRequestAllowed(req)) {
              writeJson(res, 403, { ok: false, bridge: 'research-dispatch', error: 'forbidden' });
              return;
            }
            if (req.method !== 'POST') {
              writeJson(res, 405, { ok: false, bridge: 'research-dispatch', error: 'method not allowed' });
              return;
            }
            try {
              const body = await readJsonBody(req);
              const out = await handleDispatchAction(body);
              if (!out || !out.ok) {
                writeJson(res, (out && out.statusCode) || 400, {
                  ok: false,
                  bridge: 'research-dispatch',
                  ...(out && out.code ? { code: out.code } : {}),
                  error: (out && out.error) || '动作执行失败',
                  snapshot: out ? out.snapshot : null,
                });
                return;
              }
              writeJson(res, 200, { ok: true, bridge: 'research-dispatch', value: out.value, snapshot: out.snapshot });
            } catch (err) {
              writeJson(res, err && err.statusCode === 413 ? 413 : 500, {
                ok: false,
                error: String((err && err.message) || err),
              });
            }
          },
        };

        // 注意：BRIDGE_EXEC_PATH 保持最后一个注册，兼容单变量 mock 捕获最后一个注册路由的单测契约
        const execRoute = {
          kind: 'exact',
          path: BRIDGE_EXEC_PATH,
          handler: async (req, res) => {
            if (!isLocalBridgeRequestAllowed(req)) {
              writeJson(res, 403, { ok: false, error: 'forbidden' });
              return;
            }
            if (req.method !== 'POST') {
              writeJson(res, 405, { ok: false, error: 'method not allowed' });
              return;
            }
            try {
              const body = await readJsonBody(req);
              const out = await handleExecutors(body);
              writeJson(res, out && out.ok ? 200 : ((out && out.statusCode) || 400), out);
            } catch (err) {
              writeJson(res, err && err.statusCode === 413 ? 413 : 500, {
                ok: false,
                error: String((err && err.message) || err),
              });
            }
          },
        };

        let webDisposed = false;
        const mountRoutes = () => {
          if (webDisposed || connMounted) return () => {};
          if (typeof unmountWebFallback === 'function') return unmountWebFallback;
          const offs = [];
          let regFailed = false;
          for (const r of [projectRoute, swarmRoute, actionRoute, execRoute]) {
            try {
              const off = ws.register(r);
              if (off) offs.push(off);
              diag('bridge-route-registered ' + r.path);
            } catch (err) {
              regFailed = true;
              diag('bridge-route-error ' + r.path + ' ' + ((err && err.message) || err));
              break;
            }
          }
          const disposeLocal = () => {
            while (offs.length > 0) {
              const offRoute = offs.pop();
              if (typeof offRoute === 'function') {
                try { offRoute(); } catch { /* 已注销 */ }
              } else if (offRoute && typeof offRoute.dispose === 'function') {
                try { offRoute.dispose(); } catch { /* 已注销 */ }
              }
            }
          };
          if (regFailed) {
            disposeLocal();
            return () => {};
          }
          const clean = () => {
            if (unmountWebFallback === clean) unmountWebFallback = null;
            disposeLocal();
          };
          unmountWebFallback = clean;
          return clean;
        };
        const remountFn = () => {
          if (!webDisposed && !connMounted && !unmountWebFallback) mountRoutes();
        };
        remountWebFallback = remountFn;
        const onWebDispose = () => {
          webDisposed = true;
          if (remountWebFallback === remountFn) remountWebFallback = null;
          if (typeof unmountWebFallback === 'function') {
            try { unmountWebFallback(); } catch { /* 已注销 */ }
            unmountWebFallback = null;
          }
        };
        if (sctx && typeof sctx.effect === 'function') {
          sctx.effect(() => {
            mountRoutes();
            return onWebDispose;
          }, 'research-dispatch: web bridges');
        } else {
          mountRoutes();
          if (sctx && typeof sctx.on === 'function') sctx.on('dispose', onWebDispose);
        }
      });
    } catch (e4) {
      diag('bridge-inject-error ' + ((e4 && e4.message) || e4));
    }

    ctx.inject(['tools'], (scope) => {
      const injectedTools = scope && scope.tools;
      if (!injectedTools || typeof injectedTools.register !== 'function') return;
      if (directToolsRef && directToolsRef === injectedTools && activeOff) {
        const onDirectScopeDispose = () => {
          directToolsRef = null;
          disposeActive();
        };
        if (scope && typeof scope.on === 'function') scope.on('dispose', onDirectScopeDispose);
        else if (scope && typeof scope.effect === 'function') scope.effect(() => onDirectScopeDispose);
        return;
      }
      directToolsRef = null;
      const off = flowRegister(injectedTools, 'inject');
      if (!off) return;
      const onInjectScopeDispose = () => {
        if (activeOff === off) activeOff = null;
        try { if (typeof off === 'function') off(); } catch { /* 已卸载 */ }
      };
      if (scope && typeof scope.on === 'function') scope.on('dispose', onInjectScopeDispose);
      else if (scope && typeof scope.effect === 'function') scope.effect(() => onInjectScopeDispose);
    });
  } else if (!directToolsRef) {
    say('宿主无 tools 通道：research_dispatch 向导工具不可用（技能会显式提示）');
    diag('flow-tool-no-tools-channel');
  }

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('dispose', disposeAll);
  } else if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll);
  }
}

export default { name, inject, Config, apply };
