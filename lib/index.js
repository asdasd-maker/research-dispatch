// DSH 兼容插件层（v2.3.0）：暴露宿主设置命名空间 Config、统一探测本机五类 CLI 执行者与模型、
// 智能发现 DSH 工作区（过滤 .dsh/profiles/* 内部目录）、通过原生 connection.fetch / RPC 暴露 /swarm 实时拓扑与人类拍板桥、
// 写穿同步面板阵容至 dispatch/seats.json（lineup），并注册 research_dispatch 向导工具。
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as registry from './registry.mjs';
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
export const PLUGIN_VERSION = '2.3.1';
export const BRIDGE_EXEC_PATH = '/api/research-dispatch/executors';
export const BRIDGE_SWARM_PATH = '/api/research-dispatch/swarm-state';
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
export const DEFAULT_REPO_ROOT = resolveDefaultRepoRoot();

function cleanDetectedModel(tag) {
  const s = String(tag || '').replace(/-from-.*$|-explicit$|-manual-attested$/, '').trim();
  return s && s !== 'unknown-check-config' ? s : '';
}

// 统一复用 discoverAgents() / probeAgentModelsFromConfigs() 探测本机五类真实 CLI 执行者与候选模型。
// 覆盖 codex / claude / dsh / agy / kimi（不含 api 与无对应座位的 subagent）。
export function buildExecutorSnapshot(repoRoot = resolveDefaultRepoRoot(), seatsFile = 'dispatch/seats.json') {
  const defaultRepoRoot = resolveDefaultRepoRoot(isDshProfileDir(repoRoot) ? repoRoot : undefined);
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
    workspaces: discoverDshWorkspaces(dshRoot()),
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

const INITIAL_EXEC_SNAPSHOT = buildExecutorSnapshot();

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

const PANEL_SYNC_KEYS = [
  'scoutCommand',
  'scoutModel',
  'scoutEffort',
  'divergeCommand',
  'divergeModel',
  'divergeEffort',
  'divergeCount',
  'divergeUseDeadEnds',
  'reviewVotes',
  'noveltyCommand',
  'noveltyModel',
  'noveltyEffort',
];

const PANEL_STAGE_GROUPS = [
  ['scoutCommand', 'scoutModel', 'scoutEffort'],
  ['divergeCommand', 'divergeModel', 'divergeEffort'],
  ['divergeCount'],
  ['divergeUseDeadEnds'],
  ['reviewVotes'],
  ['noveltyCommand', 'noveltyModel', 'noveltyEffort'],
];

function expandPanelSyncKeys(onlyKeys) {
  if (typeof registry.expandPanelSyncKeys === 'function') {
    return registry.expandPanelSyncKeys(onlyKeys);
  }
  const rawSet = new Set();
  const iter = onlyKeys instanceof Set ? onlyKeys : (Array.isArray(onlyKeys) ? onlyKeys : []);
  for (const k of iter) {
    const s = String(k || '').trim();
    if (!s) continue;
    if (s === 'useDeadEnds') rawSet.add('divergeUseDeadEnds');
    else rawSet.add(s);
  }
  const expanded = new Set();
  for (const grp of PANEL_STAGE_GROUPS) {
    if (grp.some((k) => rawSet.has(k))) {
      for (const k of grp) expanded.add(k);
    }
  }
  return expanded;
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
  const cfgObj = config && typeof config === 'object' ? config : {};
  const _lg = makeLoggers(ctx);
  const log = (m) => _lg.info(m);
  const say = (m) => _lg.error(m);

  const seatsFileOf = (src = cfgObj) => {
    const sf = String(plainValue(src.seatsFile) || '').trim();
    return sf || 'dispatch/seats.json';
  };
  const repoRootNow = () => repoRootOf(cfgObj);
  const seatsFileNow = () => seatsFileOf(cfgObj);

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

  const syncTargetKey = (rootDir, seatsRel) => {
    const normSeats = String(seatsRel || 'dispatch/seats.json').trim().replace(/\\/g, '/').replace(/^\.\//, '') || 'dispatch/seats.json';
    const seatKey = process.platform === 'win32' ? normSeats.toLowerCase() : normSeats;
    return canonicalPathKey(rootDir) + '|' + seatKey;
  };

  let syncSeq = 0;
  const syncStatusByTarget = new Map();
  const lastAttemptedKeysByTarget = new Map();
  const PENDING_CAS_TTL_MS = 30000;
  const PENDING_CAS_GC_MS = 10 * 60 * 1000;
  const MAX_PENDING_CAS_PER_TARGET = 64;
  const PANEL_SYNC_KEY_SET = new Set(PANEL_SYNC_KEYS);
  const pendingCasByTarget = new Map();
  const syncKeysOf = (keys) => {
    if (!Array.isArray(keys)) return [];
    return [...new Set(keys.map((k) => String(k || '').trim()).filter((k) => PANEL_SYNC_KEY_SET.has(k)))].sort();
  };
  const sameKeyList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const isPendingCasExpired = (it, now = Date.now()) => (
    !it || !Number.isFinite(it.at) || (now - it.at) > PENDING_CAS_TTL_MS
  );
  const entryValuesMatch = (it, nextPanelKeys) => {
    if (!it || !it.expectedValues || typeof it.expectedValues !== 'object' || !nextPanelKeys || typeof nextPanelKeys !== 'object') {
      return true;
    }
    const keys = Object.keys(it.expectedValues);
    if (keys.length === 0) return true;
    return keys.every((k) => String(nextPanelKeys[k] ?? '') === String(it.expectedValues[k] ?? ''));
  };
  const armPendingCas = (targetKey, entry) => {
    const now = Date.now();
    const rawQueue = pendingCasByTarget.get(targetKey) || [];
    const entryIsWildcard = !Array.isArray(entry.changedKeys);
    const entrySyncSet = entryIsWildcard ? null : new Set(syncKeysOf(entry.changedKeys));
    const queue = [];
    for (const it of rawQueue) {
      if (!it) continue;
      if (Number.isFinite(it.at) && (now - it.at) > PENDING_CAS_GC_MS) {
        continue;
      }
      if (it.ambiguous === true && isPendingCasExpired(it, now)) {
        if (entryIsWildcard || !Array.isArray(it.changedKeys)) {
          continue;
        }
        const guardSync = syncKeysOf(it.changedKeys);
        if (guardSync.some((k) => entrySyncSet.has(k))) {
          const leftover = guardSync.filter((k) => !entrySyncSet.has(k));
          if (leftover.length > 0) {
            queue.push({ ...it, changedKeys: leftover });
          }
          continue;
        }
      }
      queue.push(it);
    }
    if (entry.token) {
      const idx = queue.findIndex((it) => it && it.ambiguous !== true && it.token === entry.token);
      if (idx >= 0) {
        queue[idx] = entry;
        pendingCasByTarget.set(targetKey, queue);
        return { ok: true };
      }
    }
    if (entry.clientId) {
      const hadSameClient = queue.some((it) => it && it.ambiguous !== true && it.clientId === entry.clientId);
      const nextQueue = queue.filter((it) => !(it && it.ambiguous !== true && it.clientId === entry.clientId));
      if (!hadSameClient && nextQueue.length >= MAX_PENDING_CAS_PER_TARGET) {
        return { ok: false, reason: 'cas-queue-full' };
      }
      nextQueue.push(entry);
      pendingCasByTarget.set(targetKey, nextQueue);
      return { ok: true };
    }
    if (queue.length >= MAX_PENDING_CAS_PER_TARGET) {
      return { ok: false, reason: 'cas-queue-full' };
    }
    queue.push(entry);
    pendingCasByTarget.set(targetKey, queue);
    return { ok: true };
  };
  const disarmPendingCas = (targetKey, reqToken, reqSha) => {
    const queue = pendingCasByTarget.get(targetKey);
    if (!Array.isArray(queue) || queue.length === 0) return false;
    if (!reqToken && reqSha === undefined) return false;
    const idx = queue.findIndex((it) => {
      if (!it || it.ambiguous === true) return false;
      const tokenMatch = it.token ? (reqToken === it.token) : !reqToken;
      const shaMatch = reqSha !== undefined ? (it.expectedSeatsSha === reqSha) : true;
      return tokenMatch && shaMatch;
    });
    if (idx < 0) return false;
    queue.splice(idx, 1);
    if (queue.length === 0) pendingCasByTarget.delete(targetKey);
    return true;
  };
  const removeMatchingPendingCas = (targetKey, expectedSha, onlyKeys, reqToken = '') => {
    const queue = pendingCasByTarget.get(targetKey);
    if (!Array.isArray(queue) || queue.length === 0) return;
    const cleanToken = typeof reqToken === 'string' ? reqToken.trim() : '';
    if (cleanToken) {
      const idx = queue.findIndex((it) => Boolean(
        it && it.ambiguous !== true && it.token === cleanToken && it.expectedSeatsSha === expectedSha
      ));
      if (idx < 0) return;
      queue.splice(idx, 1);
      if (queue.length === 0) pendingCasByTarget.delete(targetKey);
      return;
    }
    const wantSync = Array.isArray(onlyKeys) ? syncKeysOf(onlyKeys) : null;
    const idx = queue.findIndex((it) => {
      if (!it || it.ambiguous === true || it.token || it.expectedSeatsSha !== expectedSha) return false;
      if (wantSync === null) return !Array.isArray(it.changedKeys);
      return Array.isArray(it.changedKeys) && sameKeyList(syncKeysOf(it.changedKeys), wantSync);
    });
    if (idx < 0) return;
    queue.splice(idx, 1);
    if (queue.length === 0) pendingCasByTarget.delete(targetKey);
  };
  const snapshotPanelKeys = (src) => {
    const snap = {};
    for (const k of PANEL_SYNC_KEYS) {
      const raw = plainValue(src && src[k]);
      snap[k] = raw !== undefined && raw !== null ? String(raw) : '';
    }
    return snap;
  };
  let prevPanelCfg = snapshotPanelKeys(cfgObj);
  const consumePendingCas = (targetKey, diffKeys = [], nextPanelKeys = null) => {
    const queue = pendingCasByTarget.get(targetKey);
    if (!Array.isArray(queue) || queue.length === 0) return { status: 'none' };
    const wantSync = syncKeysOf(diffKeys);
    const now = Date.now();
    const isExpired = (it) => isPendingCasExpired(it, now);
    if (wantSync.length === 0) {
      const pickIdx = queue.findIndex((it) => it && it.ambiguous !== true && Array.isArray(it.changedKeys) && syncKeysOf(it.changedKeys).length === 0);
      if (pickIdx < 0) return { status: 'none' };
      const [entry] = queue.splice(pickIdx, 1);
      if (queue.length === 0) pendingCasByTarget.delete(targetKey);
      if (!entry) return { status: 'none' };
      if (isExpired(entry)) {
        return { status: 'expired', entry };
      }
      return {
        status: 'armed',
        expectedSeatsSha: typeof entry.expectedSeatsSha === 'string' ? entry.expectedSeatsSha : undefined,
        changedKeys: Array.isArray(entry.changedKeys) ? entry.changedKeys.slice() : undefined,
        token: typeof entry.token === 'string' ? entry.token : '',
      };
    }
    const wantSet = new Set(wantSync);
    const exactIdxs = [];
    const supersetIdxs = [];
    const overlapIdxs = [];
    const wildcardIdxs = [];
    for (let i = 0; i < queue.length; i += 1) {
      const it = queue[i];
      if (!it) continue;
      if (!Array.isArray(it.changedKeys)) {
        wildcardIdxs.push(i);
        continue;
      }
      const entrySync = syncKeysOf(it.changedKeys);
      if (entrySync.length === 0) continue;
      if (sameKeyList(entrySync, wantSync)) {
        exactIdxs.push(i);
      } else {
        const entrySyncSet = new Set(entrySync);
        if (wantSync.every((k) => entrySyncSet.has(k))) {
          supersetIdxs.push(i);
        } else if (entrySync.some((k) => wantSet.has(k))) {
          overlapIdxs.push(i);
        }
      }
    }
    const allMatchIdxs = [...new Set([...exactIdxs, ...supersetIdxs, ...overlapIdxs, ...wildcardIdxs])];
    if (allMatchIdxs.length === 0) return { status: 'none' };
    const rawMatchedEntries = allMatchIdxs.map((idx) => queue[idx]).filter(Boolean);
    const existingGuards = rawMatchedEntries.filter((it) => it.ambiguous === true);
    const hasAmbiguousGuard = existingGuards.length > 0;
    let effectiveMatchIdxs = allMatchIdxs;
    if (!hasAmbiguousGuard) {
      const valMatchIdxs = [];
      const valMismatchIdxs = [];
      for (const idx of allMatchIdxs) {
        const it = queue[idx];
        if (!it) continue;
        if (entryValuesMatch(it, nextPanelKeys)) valMatchIdxs.push(idx);
        else valMismatchIdxs.push(idx);
      }
      if (valMatchIdxs.length === 0 && valMismatchIdxs.length > 0) {
        return { status: 'value-mismatch' };
      }
      effectiveMatchIdxs = valMatchIdxs;
    }
    const effectiveSet = new Set(effectiveMatchIdxs);
    const effExact = exactIdxs.filter((i) => effectiveSet.has(i));
    const effSuperset = supersetIdxs.filter((i) => effectiveSet.has(i));
    const effOverlap = overlapIdxs.filter((i) => effectiveSet.has(i));
    const effWildcard = wildcardIdxs.filter((i) => effectiveSet.has(i));
    const matchedEntries = effectiveMatchIdxs.map((idx) => queue[idx]).filter(Boolean);
    const distinctShas = new Set(matchedEntries.map((it) => (typeof it.expectedSeatsSha === 'string' ? it.expectedSeatsSha : '')));
    const expiredStates = new Set(matchedEntries.map((it) => isExpired(it)));
    const pickIdx = effExact.length > 0
      ? effExact[0]
      : (effSuperset.length > 0
        ? effSuperset[0]
        : (effOverlap.length > 0 ? effOverlap[0] : effWildcard[0]));
    if (existingGuards.length === 0 && matchedEntries.every(isExpired)) {
      const [entry] = queue.splice(pickIdx, 1);
      if (queue.length === 0) pendingCasByTarget.delete(targetKey);
      return entry ? { status: 'expired', entry } : { status: 'none' };
    }
    if (hasAmbiguousGuard || (matchedEntries.length > 1 && (distinctShas.size > 1 || expiredStates.size > 1))) {
      const totalSlots = matchedEntries.reduce(
        (s, it) => s + (it.ambiguous ? Math.max(1, Number(it.remaining) || 1) : 1),
        0,
      );
      const nextRemaining = totalSlots - 1;
      const dropSet = new Set(effectiveMatchIdxs);
      const remainingQueue = queue.filter((_, idx) => !dropSet.has(idx));
      const onlyExpiredGuards = matchedEntries.every((it) => it.ambiguous === true && isExpired(it));
      if (nextRemaining > 0) {
        const hasWildcard = matchedEntries.some((it) => !Array.isArray(it.changedKeys));
        const unionSyncKeys = hasWildcard
          ? []
          : [...new Set(matchedEntries.flatMap((it) => syncKeysOf(it.changedKeys)))].sort();
        const unionTokens = [...new Set(matchedEntries.flatMap((it) => {
          if (it.ambiguous && Array.isArray(it.tokens)) {
            return it.tokens.map((t) => String(t || '').trim()).filter(Boolean);
          }
          return (typeof it.token === 'string' && it.token.trim()) ? [it.token.trim()] : [];
        }))];
        const existingGuardAts = existingGuards.filter((g) => Number.isFinite(g.at)).map((g) => g.at);
        const guardAt = existingGuardAts.length > 0 ? Math.min(...existingGuardAts) : now;
        remainingQueue.push({
          ambiguous: true,
          remaining: nextRemaining,
          ...(hasWildcard ? {} : { changedKeys: unionSyncKeys }),
          tokens: unionTokens,
          at: guardAt,
        });
      }
      if (remainingQueue.length === 0) pendingCasByTarget.delete(targetKey);
      else pendingCasByTarget.set(targetKey, remainingQueue);
      if (onlyExpiredGuards) {
        return { status: 'expired' };
      }
      return { status: 'ambiguous', entries: matchedEntries };
    }
    const [entry] = queue.splice(pickIdx, 1);
    if (queue.length === 0) pendingCasByTarget.delete(targetKey);
    if (!entry) return { status: 'none' };
    if (isExpired(entry)) {
      return { status: 'expired', entry };
    }
    return {
      status: 'armed',
      expectedSeatsSha: typeof entry.expectedSeatsSha === 'string' ? entry.expectedSeatsSha : undefined,
      changedKeys: Array.isArray(entry.changedKeys) ? entry.changedKeys.slice() : undefined,
      token: typeof entry.token === 'string' ? entry.token : '',
    };
  };
  const syncPanelNow = (maybeNext) => {
    const syncFn = registry.syncPanelLineupToSeats;
    if (typeof syncFn !== 'function') return null;
    const isMetaObj = Boolean(maybeNext && typeof maybeNext === 'object' && !Array.isArray(maybeNext));
    const isResync = Boolean(isMetaObj && maybeNext.__isResync === true);
    const hasOverrideObj = Boolean(
      isMetaObj
      && (PANEL_SYNC_KEYS.some((k) => k in maybeNext) || 'repoRoot' in maybeNext || 'seatsFile' in maybeNext)
    );
    const explicitExpectedSeatsSha = (isMetaObj && typeof maybeNext.expectedSeatsSha === 'string')
      ? maybeNext.expectedSeatsSha
      : undefined;
    const explicitCasToken = (isMetaObj && typeof maybeNext.casToken === 'string')
      ? maybeNext.casToken.trim()
      : '';
    const explicitOnlyKeys = (isMetaObj && Array.isArray(maybeNext.onlyKeys))
      ? maybeNext.onlyKeys.map((k) => String(k || '').trim()).filter(Boolean)
      : undefined;
    const src = hasOverrideObj ? { ...cfgObj, ...maybeNext } : cfgObj;
    const nextPanelKeys = snapshotPanelKeys(src);
    const diffKeys = PANEL_SYNC_KEYS.filter((k) => nextPanelKeys[k] !== prevPanelCfg[k]);
    const panelSnapshot = {};
    for (const k of PANEL_SYNC_KEYS) {
      const raw = plainValue(src[k]);
      if (raw !== undefined && raw !== null) {
        panelSnapshot[k] = String(raw);
      }
    }
    const targetRoot = repoRootOf(src);
    const targetSeatsFile = seatsFileOf(src);
    const targetKey = syncTargetKey(targetRoot, targetSeatsFile);
    let expectedSeatsSha = explicitExpectedSeatsSha;
    let armedChangedKeys = undefined;
    let armedCasToken = '';
    const recordSyncStatus = (entry) => {
      const activeCasToken = explicitCasToken || armedCasToken || '';
      syncStatusByTarget.set(targetKey, {
        seq: ++syncSeq,
        repoRoot: path.resolve(targetRoot),
        seatsFile: targetSeatsFile,
        ...(activeCasToken ? { casToken: activeCasToken } : {}),
        ...entry,
        at: Date.now(),
      });
    };
    const envLocked = envLockedRepoRoot();
    if (envLocked && isRepoRootMismatchedWithEnv(src.repoRoot)) {
      if (!isResync) prevPanelCfg = nextPanelKeys;
      const liveSha = typeof registry.computeSeatsSha === 'function'
        ? registry.computeSeatsSha(targetRoot, targetSeatsFile)
        : '';
      const errText = '当前宿主已通过 DSH_DISPATCH_ROOT 锁定为 ' + envLocked + '，拒绝向不一致的项目路径执行写穿同步';
      const envMismatchRes = {
        ok: false,
        synced: false,
        reason: 'env-root-mismatch',
        code: 'ENV_REPO_ROOT_LOCKED',
        seatsSha: liveSha,
        error: errText,
      };
      recordSyncStatus({
        ok: false,
        synced: false,
        reason: 'env-root-mismatch',
        code: 'ENV_REPO_ROOT_LOCKED',
        file: '',
        seatsSha: liveSha,
        error: errText,
      });
      say('面板阵容写穿同步失败：' + errText);
      diag('sync-lineup-failed env-root-mismatch ' + errText);
      return envMismatchRes;
    }
    if (expectedSeatsSha !== undefined) {
      if (!isResync) {
        removeMatchingPendingCas(targetKey, expectedSeatsSha, explicitOnlyKeys, explicitCasToken);
      }
    } else {
      const consumed = consumePendingCas(targetKey, diffKeys, nextPanelKeys);
      if (consumed.status === 'value-mismatch') {
        if (!isResync) prevPanelCfg = nextPanelKeys;
        const liveSha = typeof registry.computeSeatsSha === 'function'
          ? registry.computeSeatsSha(targetRoot, targetSeatsFile)
          : '';
        const errText = '检测到迟到或并发保存与当前待确认配置不匹配，未覆盖 dispatch/seats.json，请刷新后再试';
        const mismatchRes = {
          ok: false,
          synced: false,
          reason: 'seats-changed',
          seatsSha: liveSha,
          error: errText,
        };
        recordSyncStatus({
          ok: false,
          synced: false,
          reason: 'seats-changed',
          code: '',
          file: '',
          seatsSha: liveSha,
          casToken: 'unmatched-late-callback',
          error: errText,
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed cas-value-mismatch ' + errText);
        return mismatchRes;
      }
      if (consumed.status === 'ambiguous') {
        if (!isResync) prevPanelCfg = nextPanelKeys;
        const ambiguousKeys = diffKeys.length > 0 ? diffKeys.slice() : diffKeys;
        if (syncKeysOf(ambiguousKeys).length > 0) {
          lastAttemptedKeysByTarget.set(targetKey, ambiguousKeys);
        }
        const liveSha = typeof registry.computeSeatsSha === 'function'
          ? registry.computeSeatsSha(targetRoot, targetSeatsFile)
          : '';
        const errText = '检测到多标签页并发保存冲突，未覆盖 dispatch/seats.json，请刷新后再试';
        const ambiguousRes = {
          ok: false,
          synced: false,
          reason: 'seats-changed',
          seatsSha: liveSha,
          error: errText,
        };
        recordSyncStatus({
          ok: false,
          synced: false,
          reason: 'seats-changed',
          code: '',
          file: '',
          seatsSha: liveSha,
          error: errText,
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed cas-ambiguous ' + errText);
        return ambiguousRes;
      }
      if (consumed.status === 'expired') {
        if (!isResync) prevPanelCfg = nextPanelKeys;
        armedCasToken = (consumed.entry && typeof consumed.entry.token === 'string') ? consumed.entry.token.trim() : '';
        const expiredKeys = diffKeys.length > 0
          ? diffKeys.slice()
          : ((consumed.entry && Array.isArray(consumed.entry.changedKeys))
            ? consumed.entry.changedKeys.slice()
            : diffKeys);
        if (syncKeysOf(expiredKeys).length > 0) {
          lastAttemptedKeysByTarget.set(targetKey, expiredKeys);
        }
        const liveSha = typeof registry.computeSeatsSha === 'function'
          ? registry.computeSeatsSha(targetRoot, targetSeatsFile)
          : '';
        const errText = '保存超时，未覆盖 dispatch/seats.json，请刷新后再试';
        const expiredRes = {
          ok: false,
          synced: false,
          reason: 'cas-expired',
          seatsSha: liveSha,
          error: errText,
        };
        recordSyncStatus({
          ok: false,
          synced: false,
          reason: 'cas-expired',
          code: '',
          file: '',
          seatsSha: liveSha,
          error: errText,
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed cas-expired ' + errText);
        return expiredRes;
      }
      if (consumed.status === 'armed') {
        expectedSeatsSha = consumed.expectedSeatsSha;
        armedChangedKeys = consumed.changedKeys;
        armedCasToken = typeof consumed.token === 'string' ? consumed.token : '';
      }
    }
    if (!isResync) {
      prevPanelCfg = nextPanelKeys;
    }
    const effectiveOnlyKeys = explicitOnlyKeys !== undefined
      ? explicitOnlyKeys
      : (isResync
        ? lastAttemptedKeysByTarget.get(targetKey)
        : (diffKeys.length > 0
          ? ((Array.isArray(armedChangedKeys) && armedChangedKeys.length > 0 && diffKeys.every((k) => armedChangedKeys.includes(k)))
            ? [...new Set([...diffKeys, ...armedChangedKeys])]
            : diffKeys)
          : (armedChangedKeys !== undefined ? armedChangedKeys : diffKeys)));
    if (Array.isArray(effectiveOnlyKeys) && syncKeysOf(effectiveOnlyKeys).length > 0) {
      lastAttemptedKeysByTarget.set(targetKey, effectiveOnlyKeys.slice());
    }
    const shouldAlwaysClearResyncCas = Boolean(
      isResync && maybeNext.__clearArmedToken === true && expectedSeatsSha !== undefined
    );
    try {
      const syncOpts = {};
      if (expectedSeatsSha !== undefined) syncOpts.expectedSeatsSha = expectedSeatsSha;
      if (effectiveOnlyKeys !== undefined) syncOpts.onlyKeys = effectiveOnlyKeys;
      const res = Object.keys(syncOpts).length > 0
        ? syncFn(targetRoot, targetSeatsFile, panelSnapshot, syncOpts)
        : syncFn(targetRoot, targetSeatsFile, panelSnapshot);
      if (!res || res.ok === false) {
        const reason = (res && res.reason) || 'sync-failed';
        const errText = (res && res.error) || ('未能同步项目配置（原因：' + reason + '）');
        recordSyncStatus({
          ok: false,
          synced: false,
          reason,
          code: (res && res.code) || '',
          file: (res && res.file) || '',
          ...(res && typeof res.seatsSha === 'string' ? { seatsSha: res.seatsSha } : {}),
          error: errText,
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed ' + reason + ' ' + errText);
        return res;
      }
      if (res.reason === 'no-changes') {
        const prevStatus = syncStatusByTarget.get(targetKey);
        if (!(prevStatus && prevStatus.ok === false) && !lastAttemptedKeysByTarget.has(targetKey)) {
          recordSyncStatus({
            ok: true,
            synced: false,
            reason: 'no-changes',
            code: '',
            file: res.file || '',
            ...(typeof res.seatsSha === 'string' ? { seatsSha: res.seatsSha } : {}),
            error: '',
          });
        }
        return res;
      }
      if (isResync) {
        const sameCfgTarget = syncTargetKey(repoRootOf(cfgObj), seatsFileOf(cfgObj)) === targetKey;
        const curCfgKeys = sameCfgTarget ? snapshotPanelKeys(cfgObj) : null;
        const syncedKeys = effectiveOnlyKeys !== undefined
          ? expandPanelSyncKeys(effectiveOnlyKeys)
          : new Set(PANEL_SYNC_KEYS);
        let allSyncedKeysMatchCfg = Boolean(sameCfgTarget && curCfgKeys);
        if (sameCfgTarget && curCfgKeys) {
          for (const k of syncedKeys) {
            if (curCfgKeys[k] === nextPanelKeys[k]) {
              prevPanelCfg[k] = curCfgKeys[k];
            } else {
              allSyncedKeysMatchCfg = false;
            }
          }
        }
        if (expectedSeatsSha !== undefined && sameCfgTarget && allSyncedKeysMatchCfg) {
          removeMatchingPendingCas(targetKey, expectedSeatsSha, effectiveOnlyKeys, explicitCasToken);
        }
      }
      lastAttemptedKeysByTarget.delete(targetKey);
      recordSyncStatus({
        ok: true,
        synced: Boolean(res.synced),
        reason: res.reason || '',
        code: '',
        file: res.file || '',
        ...(typeof res.seatsSha === 'string' ? { seatsSha: res.seatsSha } : {}),
        error: '',
      });
      if (res.synced) {
        log('面板阵容已写穿同步至 ' + res.file);
        diag('synced-lineup ' + res.file);
      }
      return res;
    } catch (e) {
      const errText = String((e && e.message) || e);
      recordSyncStatus({
        ok: false,
        synced: false,
        reason: 'exception',
        code: (e && e.code) || '',
        file: '',
        error: errText,
      });
      say('面板阵容写穿同步失败：' + errText);
      diag('sync-lineup-error ' + errText);
      return null;
    } finally {
      if (shouldAlwaysClearResyncCas) {
        removeMatchingPendingCas(targetKey, expectedSeatsSha, effectiveOnlyKeys, explicitCasToken);
      }
    }
  };

  // 启动挂载时不回放旧面板配置覆写项目 seats.json（严守 seats.json 单一真源，防止重启覆盖 CLI lineup 改动）；
  // 仅在用户显式保存触发 loader/volatile-update 时写穿同步。
  try { refreshAgyModelsCache({ timeoutMs: 6000 }).catch(() => {}); } catch { /* 后台预热忽略 */ }

  let offVolatile = null;
  if (ctx && typeof ctx.on === 'function') {
    try {
      const sub = ctx.on('loader/volatile-update', syncPanelNow);
      if (typeof sub === 'function') offVolatile = sub;
    } catch (e) {
      diag('volatile-hook-error ' + ((e && e.message) || e));
    }
  }

  try {
    const cfg = registry.loadConfig(repoRootNow(), seatsFileNow(), { useDshPatch: false });
    log('座位表 ' + cfg.__file + ' 已加载（面板保存将自动同步 lineup）：'
      + cfg.seats.map((s) => s.id).join(' '));
    diag('loaded ' + cfg.__file);
  } catch (e) {
    const errText = String((e && e.message) || e);
    say('座位表加载失败（research_dispatch 仍会注册，待初始化或修复配置后自动恢复）：' + errText);
    diag('config-error ' + errText);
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
    pendingCasByTarget.clear();
    lastAttemptedKeysByTarget.clear();
    const fnV = offVolatile;
    offVolatile = null;
    if (typeof fnV === 'function') {
      try { fnV(); } catch { /* 已解绑 */ }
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

  const isAuthorizedHttpRepoRoot = (targetRoot) => {
    const key = canonicalPathKey(targetRoot);
    const allowed = new Set();
    const addRoot = (cand) => {
      if (!cand || isDshProfileDir(cand)) return;
      allowed.add(canonicalPathKey(cand));
    };
    addRoot(resolveDefaultRepoRoot());
    addRoot(repoRootNow());
    try {
      for (const w of discoverDshWorkspaces(dshRoot()) || []) {
        if (w && (w.dir || w.path)) addRoot(w.dir || w.path);
      }
    } catch { /* ignore */ }
    return allowed.has(key);
  };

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
    defaultRepoRoot: resolveDefaultRepoRoot(),
    workspaces: discoverDshWorkspaces(dshRoot()),
  });

  const handleSwarmState = async (body = {}) => {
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

  const handleDispatchAction = async (body = {}) => {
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

  const handleExecutors = async (body = {}) => {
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
    const targetKey = syncTargetKey(targetRoot, seatsFile);
    if (body.disarmCas === true) {
      const reqToken = typeof body.casToken === 'string' ? body.casToken.trim() : '';
      const reqSha = typeof body.expectedSeatsSha === 'string' ? body.expectedSeatsSha.trim() : undefined;
      const disarmed = disarmPendingCas(targetKey, reqToken, reqSha);
      return {
        ok: true,
        bridge: 'research-dispatch',
        disarmed,
        value: { disarmed },
      };
    }
    const wantArmCas = body.armCas === true && typeof body.expectedSeatsSha === 'string';
    const wantSha = wantArmCas ? body.expectedSeatsSha.trim() : '';
    const casToken = wantArmCas && typeof body.casToken === 'string' ? body.casToken.trim() : '';
    const casClientId = wantArmCas && typeof body.clientId === 'string' ? body.clientId.trim() : '';
    const armChangedKeys = wantArmCas && Array.isArray(body.changedKeys)
      ? body.changedKeys.map((k) => String(k || '').trim()).filter(Boolean)
      : undefined;
    let armExpectedValues = undefined;
    if (wantArmCas && body.expectedValues && typeof body.expectedValues === 'object' && !Array.isArray(body.expectedValues)) {
      const ev = {};
      for (const [k, v] of Object.entries(body.expectedValues)) {
        const cleanKey = String(k || '').trim();
        if (!PANEL_SYNC_KEY_SET.has(cleanKey)) continue;
        const pv = plainValue(v);
        ev[cleanKey] = pv !== undefined && pv !== null ? String(pv) : '';
      }
      if (Object.keys(ev).length > 0) {
        armExpectedValues = ev;
      }
    }
    const conflictErr = 'dispatch/seats.json 已被外部修改（如 CLI lineup），请刷新后再保存';
    if (wantArmCas) {
      const liveSha = typeof registry.computeSeatsSha === 'function'
        ? registry.computeSeatsSha(targetRoot, seatsFile)
        : '';
      if (liveSha !== wantSha) {
        if (body.refresh !== false) {
          await refreshAgyModelsCache({ timeoutMs: 6000 });
        }
        const snap = buildExecutorSnapshot(targetRoot, seatsFile);
        const matchedSyncStatus = syncStatusByTarget.get(targetKey) || null;
        return {
          ok: true,
          bridge: 'research-dispatch',
          casConflict: true,
          seatsSha: liveSha,
          error: conflictErr,
          value: {
            ...snap,
            seatsSha: liveSha,
            casConflict: true,
            error: conflictErr,
            lastSyncStatus: matchedSyncStatus,
          },
        };
      }
    } else if (body.resync === true) {
      const expectedSeatsSha = typeof body.expectedSeatsSha === 'string' ? body.expectedSeatsSha : undefined;
      const resyncCasToken = typeof body.casToken === 'string' ? body.casToken.trim() : '';
      const resyncKeys = Array.isArray(body.changedKeys)
        ? body.changedKeys.map((k) => String(k || '').trim()).filter(Boolean)
        : undefined;
      const cfgTargetKey = syncTargetKey(repoRootOf(cfgObj), seatsFileOf(cfgObj));
      const isSameCfgTarget = cfgTargetKey === targetKey;
      const hasRawPanelValues = Boolean(body.panelValues && typeof body.panelValues === 'object' && !Array.isArray(body.panelValues));
      let resyncPanelValues = null;
      if (hasRawPanelValues) {
        resyncPanelValues = {};
        for (const k of PANEL_SYNC_KEYS) {
          if (Object.prototype.hasOwnProperty.call(body.panelValues, k)) {
            const rawVal = plainValue(body.panelValues[k]);
            resyncPanelValues[k] = rawVal !== undefined && rawVal !== null ? String(rawVal) : '';
          }
        }
      }
      const recordStalePanelSnapshot = () => {
        if (body.clearArmedToken === true && expectedSeatsSha !== undefined) {
          removeMatchingPendingCas(targetKey, expectedSeatsSha, resyncKeys, resyncCasToken);
        }
        const liveSha = typeof registry.computeSeatsSha === 'function'
          ? registry.computeSeatsSha(targetRoot, seatsFile)
          : '';
        const errText = '全局面板已切换至其他项目且重试请求缺少原配置快照，未覆盖 dispatch/seats.json，请刷新后再试';
        syncStatusByTarget.set(targetKey, {
          seq: ++syncSeq,
          repoRoot: path.resolve(targetRoot),
          seatsFile,
          ...(resyncCasToken ? { casToken: resyncCasToken } : {}),
          ok: false,
          synced: false,
          reason: 'stale-panel-snapshot',
          code: '',
          file: '',
          seatsSha: liveSha,
          error: errText,
          at: Date.now(),
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed stale-panel-snapshot ' + errText);
      };
      if (!hasRawPanelValues && !isSameCfgTarget) {
        recordStalePanelSnapshot();
      } else if (hasRawPanelValues && !isSameCfgTarget) {
        const requiredKeys = resyncKeys !== undefined
          ? expandPanelSyncKeys(resyncKeys)
          : new Set(PANEL_SYNC_KEYS);
        const missingRequired = [...requiredKeys].some((k) => !Object.prototype.hasOwnProperty.call(resyncPanelValues, k));
        if (missingRequired) {
          recordStalePanelSnapshot();
        } else {
          syncPanelNow({
            ...resyncPanelValues,
            repoRoot: targetRoot,
            seatsFile,
            __isResync: true,
            __clearArmedToken: body.clearArmedToken === true,
            ...(expectedSeatsSha !== undefined ? { expectedSeatsSha } : {}),
            ...(resyncCasToken ? { casToken: resyncCasToken } : {}),
            ...(resyncKeys !== undefined ? { onlyKeys: resyncKeys } : {}),
          });
        }
      } else {
        syncPanelNow({
          ...(resyncPanelValues || {}),
          repoRoot: targetRoot,
          seatsFile,
          __isResync: true,
          __clearArmedToken: body.clearArmedToken === true,
          ...(expectedSeatsSha !== undefined ? { expectedSeatsSha } : {}),
          ...(resyncCasToken ? { casToken: resyncCasToken } : {}),
          ...(resyncKeys !== undefined ? { onlyKeys: resyncKeys } : {}),
        });
      }
    }
    if (body.refresh !== false) {
      await refreshAgyModelsCache({ timeoutMs: 6000 });
    }
    const snap = buildExecutorSnapshot(targetRoot, seatsFile);
    const matchedSyncStatus = syncStatusByTarget.get(targetKey) || null;
    if (wantArmCas) {
      const postSha = typeof snap.seatsSha === 'string'
        ? snap.seatsSha
        : (typeof registry.computeSeatsSha === 'function' ? registry.computeSeatsSha(targetRoot, seatsFile) : '');
      if (postSha !== wantSha) {
        return {
          ok: true,
          bridge: 'research-dispatch',
          casConflict: true,
          seatsSha: postSha,
          error: conflictErr,
          value: {
            ...snap,
            seatsSha: postSha,
            casConflict: true,
            error: conflictErr,
            lastSyncStatus: matchedSyncStatus,
          },
        };
      }
      const armRes = armPendingCas(targetKey, {
        expectedSeatsSha: wantSha,
        token: casToken,
        ...(casClientId ? { clientId: casClientId } : {}),
        ...(armChangedKeys !== undefined ? { changedKeys: armChangedKeys } : {}),
        ...(armExpectedValues ? { expectedValues: armExpectedValues } : {}),
        at: Date.now(),
      });
      if (!armRes || !armRes.ok) {
        return {
          ok: false,
          statusCode: 429,
          code: 'CAS_QUEUE_FULL',
          casArmed: false,
          bridge: 'research-dispatch',
          error: '当前项目待确认保存队列已满，请稍后刷新再试',
        };
      }
    }
    const armReceipt = wantArmCas
      ? {
        casArmed: true,
        casConflict: false,
        casToken,
        casExpectedSeatsSha: wantSha,
      }
      : {};
    return {
      ok: true,
      bridge: 'research-dispatch',
      ...armReceipt,
      value: {
        ...snap,
        ...armReceipt,
        lastSyncStatus: matchedSyncStatus,
      },
    };
  };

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
          for (const r of [swarmRoute, actionRoute, execRoute]) {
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
