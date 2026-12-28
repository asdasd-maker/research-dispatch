// 设置页与 /swarm 科研拓扑静态预览生成器（v2.3.0）：把真实组件树序列化成静态 HTML，复用同一份 CSS 渲染。
//
//   node plugin/research-dispatch/test/preview.mjs   → plugin/research-dispatch/test/preview.html
//
// DOM 来自 lib/client.js 的真实渲染输出，样式取自 __test.CSS()，避免手写预览与真实界面漂移。
import { bindSettingsView } from './tools/bound-host.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const hookState = [];
let hookCursor = 0;
let pendingEffects = [];
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props || {}), children: children.length ? children : (props || {}).children } };
  },
  useState(init) {
    const i = hookCursor++;
    if (!(i in hookState)) hookState[i] = typeof init === 'function' ? init() : init;
    return [hookState[i], (v) => { hookState[i] = typeof v === 'function' ? v(hookState[i]) : v; }];
  },
  useEffect(fn) { pendingEffects.push(fn); },
  useSyncExternalStore(_s, get) { return get(); },
};
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms) => (ms >= 3000 ? 0 : realSetTimeout(fn, ms));
globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};

let reg = null;
globalThis.window = { __ModuleLoader__: { load: (r) => { reg = r; } } };
await import(new URL('../lib/client.js', import.meta.url).href);
const mod = reg.factory((id) => (id === 'react' ? fakeReact : (() => { throw new Error('不许 require ' + id); })()));

mod.__test.setLiveGroups([
  { id: 'cline-pass', name: 'Cline Pass', models: [{ id: 'qwen3.8-max', name: 'Qwen 3.8 Max' }, { id: 'qwen3.7-plus', name: 'Qwen 3.7 Plus' }] },
  { id: 'qoder', name: 'Qoder (订阅)', models: [{ id: 'auto', name: 'Auto' }, { id: 'deepseek-v4-pro', name: 'deepseek V4-Pro' }] },
  { id: 'magpie', name: 'Magpie', models: [{ id: 'auto/deepseek-v4.1-flash', name: 'deepseek V4.1-Flash · routing group' }] },
  { id: 'magpie-anthropic', name: 'Magpie · Anthropic', models: [{ id: 'zcode/GLM-5.3-Flash', name: 'GLM 5.3-Flash · ZCode' }] },
]);

mod.__test.setBridgeSnapshot({
  version: '2.3.1',
  catalog: 'codex:gpt-5|o3;claude:claude-sonnet-4-5|claude-opus-4-1;dsh:qoder/deepseek-v4-pro;agy:gemini-4-carbon-medium|gemini-4-carbon-high|claude-opus-5-5-high;kimi:kimi-k2-thinking',
  status: 'codex:1;claude:1;dsh:1;agy:1;kimi:1',
  defaultRepoRoot: '/workspace/my-research',
  repoRoot: '/workspace/my-research',
  workspaces: [
    { dir: '/workspace/my-research', path: '/workspace/my-research', name: 'my-research', isResearch: true, hasSeats: true, paperCount: 8 },
    { dir: '/workspace/vlm-rl-exp', path: '/workspace/vlm-rl-exp', name: 'vlm-rl-exp', isResearch: true, hasSeats: true, paperCount: 5 },
  ],
  projectLineup: {
    configured: true,
    scout: { seat: 'agy', model: 'gemini-4-carbon-high', resolvedModel: 'gemini-4-carbon-high', effort: '', embeddedEffort: 'high', supportsEffort: true },
    diverge: { seat: 'kimi', model: 'kimi-k2-thinking', resolvedModel: 'kimi-k2-thinking', effort: '', embeddedEffort: 'thinking', supportsEffort: false, count: 10, useDeadEnds: true },
    review: [
      { tag: 'codex1', seat: 'codex', model: 'gpt-5', resolvedModel: 'gpt-5', effort: 'high', embeddedEffort: '', supportsEffort: true },
      { tag: 'claude', seat: 'claude', model: 'claude-sonnet-4-5', resolvedModel: 'claude-sonnet-4-5', effort: 'xhigh', embeddedEffort: '', supportsEffort: true },
      { tag: 'dsh', seat: 'dsh', model: 'qoder/deepseek-v4-pro', resolvedModel: 'qoder/deepseek-v4-pro', effort: '', embeddedEffort: '', supportsEffort: true },
    ],
    novelty: { seat: 'claude', model: 'claude-sonnet-4-5', resolvedModel: 'claude-sonnet-4-5', effort: 'high', embeddedEffort: '', supportsEffort: true },
  },
});

const VALUE = {
  repoRoot: '/workspace/my-research',
  seatsFile: 'dispatch/seats.json',
  scoutCommand: 'agy',
  scoutModel: 'gemini-4-carbon-high',
  scoutEffort: '',
  divergeCommand: 'kimi',
  divergeModel: 'kimi-k2-thinking',
  divergeEffort: '',
  divergeCount: '10',
  divergeUseDeadEnds: 'true',
  reviewVotes: 'codex:gpt-5@high,codex:o3@medium,claude:claude-sonnet-4-5@xhigh,dsh:qoder/deepseek-v4-pro',
  noveltyCommand: 'claude',
  noveltyModel: 'claude-sonnet-4-5',
  noveltyEffort: 'high',
  executorCatalog: 'codex:gpt-5|o3;claude:claude-sonnet-4-5|claude-opus-4-1;dsh:qoder/deepseek-v4-pro;agy:gemini-4-carbon-medium|gemini-4-carbon-high|claude-opus-5-5-high;kimi:kimi-k2-thinking',
  executorStatus: 'codex:1;claude:1;dsh:1;agy:1;kimi:1',
  otherStages: '',
  stageOpinions: '',
};
const SCHEMA = {
  uid: 90,
  refs: {
    3: { type: 'string', meta: { description: '科研项目文件夹路径', default: '/workspace/my-research' } },
    7: { type: 'string', meta: { description: '座位表相对路径；默认 dispatch/seats.json', default: 'dispatch/seats.json' } },
    11: { type: 'string', meta: { description: '文献调研环节执行工具', default: '' } },
    13: { type: 'string', meta: { description: '文献调研环节模型名', default: '' } },
    14: { type: 'string', meta: { description: '文献调研思考强度', default: '' } },
    17: { type: 'string', meta: { description: '想法发散环节执行工具', default: '' } },
    21: { type: 'string', meta: { description: '想法发散环节模型名', default: '' } },
    22: { type: 'string', meta: { description: '想法发散思考强度', default: '' } },
    25: { type: 'string', meta: { description: '想法发散单轮默认产出条数', default: '10' } },
    29: { type: 'string', meta: { description: '想法发散历史死胡同过滤', default: 'true' } },
    33: { type: 'string', meta: { description: '评审票（可自由增删，支持同工具多票）', default: '' } },
    37: { type: 'string', meta: { description: '前置查重环节执行工具', default: '' } },
    41: { type: 'string', meta: { description: '前置查重环节模型名', default: '' } },
    42: { type: 'string', meta: { description: '前置查重思考强度', default: '' } },
    45: { type: 'string', meta: { description: '只读：本机探测到的工具与模型目录', default: '' } },
    49: { type: 'string', meta: { description: '只读：本机探测到的工具安装状态', default: '' } },
    53: { type: 'string', meta: { description: '历史兼容字段', default: '' } },
    57: { type: 'string', meta: { description: '历史兼容字段', default: '' } },
    90: {
      type: 'object',
      meta: { default: {} },
      dict: {
        repoRoot: 3,
        seatsFile: 7,
        scoutCommand: 11,
        scoutModel: 13,
        scoutEffort: 14,
        divergeCommand: 17,
        divergeModel: 21,
        divergeEffort: 22,
        divergeCount: 25,
        divergeUseDeadEnds: 29,
        reviewVotes: 33,
        noveltyCommand: 37,
        noveltyModel: 41,
        noveltyEffort: 42,
        executorCatalog: 45,
        executorStatus: 49,
        otherStages: 53,
        stageOpinions: 57,
      },
    },
  },
};

let registered = null;
const previewHost = { opened: null };
function mount(mode, opts = {}) {
  hookState.length = 0;
  hookCursor = 0;
  pendingEffects = [];
  bindSettingsView(mod,{
    slots: { inject: (n, fn) => { registered = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
    get: (name) => (opts.openCapability && name === 'conversationView'
      ? { openView: (id, sub) => { previewHost.opened = { id, sub }; } }
      : undefined),
    uiWorkspace: { pickDirectory: async () => null },
    remote: {
      settings: {
        describe: mode === 'nogw'
          ? async () => { throw new Error('RPC 断开'); }
          : async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', revision: 7, user: {}, value: VALUE, schema: SCHEMA }] } }),
        update: async () => ({ ok: true }),
      },
    },
  });
  if (opts.keepSwarm) mod.__test.setSwarmSnapshot(opts.swarmSnapshot || baseSwarmSnapshot);
  return registered.comp({});
}
const tick = () => new Promise((r) => setImmediate(r));

function resolve(n) {
  if (n === null || n === undefined || n === false || n === true) return n;
  if (Array.isArray(n)) return n.map(resolve);
  if (typeof n === 'string' || typeof n === 'number') return n;
  if (!n || typeof n !== 'object') return n;
  if (typeof n.type === 'function') return resolve(n.type(n.props || {}));
  if (!n.props) return n;
  return { ...n, props: { ...n.props, children: resolve(n.props.children) } };
}
function render() {
  hookCursor = 0;
  pendingEffects = [];
  const tree = resolve(registered.comp({}));
  return { tree, effects: pendingEffects.slice() };
}

async function settled(mode, opts = {}) {
  mount(mode, opts);
  let page = render();
  for (const fn of page.effects) { try { fn(); } catch { /* 忽略预览副作用异常 */ } }
  await tick();
  await tick();
  page = render();
  return page.tree;
}
const tree = await settled('ready');
// 通过真实展示回调制造“有未保存改动 + 多一票”预览态，避免手写第二份 DOM。
function findTreeNode(n, pred) {
  if (!n || typeof n !== 'object') return null;
  if (Array.isArray(n)) { for (const x of n) { const hit = findTreeNode(x, pred); if (hit) return hit; } return null; }
  if (pred(n)) return n;
  return n.props ? findTreeNode(n.props.children, pred) : null;
}
const dirtyPathInput = findTreeNode(tree, (n) => n.type === 'input' && String((n.props || {}).className || '').includes('rdp-in-path'));
const dirtyAddBtn = findTreeNode(tree, (n) => n.type === 'button' && String((n.props || {}).className || '').includes('rdp-add'));
if (!dirtyPathInput || !dirtyAddBtn) throw new Error('dirty preview controls missing');
dirtyPathInput.props.onChange({ target: { value: '/workspace/my-research-unsaved' } });
dirtyAddBtn.props.onClick();
const treeDirty = render().tree;
const treeNoGw = await settled('nogw');

// 构造旗舰 /swarm 科研拓扑星图预览快照（含运行中沙箱脉冲、五维拆解条与人类唯一裁决台）
const baseSwarmSnapshot = {
  ok: true,
  repoRoot: '/workspace/my-research',
  repoName: 'my-research',
  initialized: true,
  hasSeats: true,
  activeTopic: 'sparse-routing',
  activeWorkerCount: 1,
  pendingVerdictCount: 1,
  topics: [
    { id: 'sparse-routing', label: 'sparse-routing', archived: false, briefCount: 10, rawCount: 1 },
    { id: 'archive/papo-3b', label: 'archive/papo-3b', archived: true, briefCount: 20, rawCount: 2 },
  ],
  stages: [
    { id: 'S0', code: 'S0', title: '文献调研', badge: '8 篇卡', status: 'done' },
    { id: 'S1', code: 'S1', title: '基线复现', badge: '1 已签字', status: 'done' },
    { id: 'S2', code: 'S2', title: '候选发散', badge: '1 份池', status: 'done' },
    { id: 'S3', code: 'S3', title: '隔离拆单', badge: '10 张工单', status: 'done' },
    { id: 'S4', code: 'S4', title: '多票盲审', badge: '#1 21.3/25', status: 'working' },
    { id: 'S4.5', code: 'S4.5', title: '查重与探针', badge: '1 份查重', status: 'done' },
    { id: 'S5', code: 'S5', title: '人类拍板', badge: '2 待拍板', status: 'pending' },
    { id: 'S6', code: 'S6', title: '契约冻结', badge: '待立项', status: 'ready' },
  ],
  ideas: [
    { ideaId: 'idea_04', rank: 1, title: '配对熵门控剪枝（Paired Entropy-Gated Pruning）', meanScore25: 21.3, voteCount: 3, verdict: 'pending' },
    { ideaId: 'idea_07', rank: 2, title: '分层 Token 预算校准', meanScore25: 19.5, voteCount: 3, verdict: 'go' },
    { ideaId: 'idea_02', rank: 3, title: '双锚点 KL 预热策略', meanScore25: 15.0, voteCount: 3, verdict: 'kill' },
  ],
  graph: {
    focusStage: 'S4',
    focusIdeaId: 'idea_04',
    nodes: [
      { id: 'in-brief', col: 0, x: 118, y: 165, kind: 'input', title: '方案 4', subtitle: '配对熵门控剪枝', badge: '候选方案', status: 'done' },
      { id: 'in-base', col: 0, x: 118, y: 345, kind: 'input', title: '基线对照', subtitle: '基准准确率 78.4% (±0.3%)', badge: '已验基线', status: 'done' },
      { id: 'hub-s4', col: 1, x: 342, y: 255, kind: 'hub', title: '多票盲审', subtitle: '3 票并行 · 互不串写', badge: '3 票', status: 'working' },
      { id: 'w-codex', col: 2, x: 590, y: 120, kind: 'worker', seat: 'codex', title: 'codex · 评审 1', subtitle: 'gpt-5', badge: '22/25 · GO', durationMs: 19000, status: 'done' },
      { id: 'w-claude', col: 2, x: 590, y: 255, kind: 'worker', seat: 'claude', title: 'claude · 评审 2', subtitle: 'claude-sonnet-4-5', badge: '21/25 · GO', durationMs: 24000, status: 'done' },
      { id: 'w-agy', col: 2, x: 590, y: 390, kind: 'worker', seat: 'agy', title: 'agy · 评审 3', subtitle: 'gemini-4-carbon-high', badge: '运行中', startedAt: Date.now() - 12000, status: 'working' },
      {
        id: 'gate-s5',
        col: 3,
        x: 848,
        y: 255,
        kind: 'gate',
        title: '综合排名 #1',
        subtitle: '均分 21.3/25 · 2 通过',
        badge: '待裁决',
        status: 'pending',
        inspect: {
          title: '方案 4 · 配对熵门控剪枝',
          kindLabel: '盲审汇总',
          fileRel: 'ideas/sparse-routing/verdict-idea_04.md',
          sha: '9f81c204ab11',
          canVerdict: true,
          ideaId: 'idea_04',
          topic: 'sparse-routing',
          metaRows: [
            ['综合排名', '第 1 / 10 名 (21.3 / 25)'],
            ['票型分布', '2 通过 · 0 修订 · 0 淘汰'],
            ['沙箱校验', '独立临时目录'],
          ],
          pushedInputs: [
            { label: '唯一目标工单', rel: 'ideas/sparse-routing/briefs/idea_04.md', sha: '9f81c204ab11' },
            { label: '已签字基线锚点', rel: 'baselines/qwen-math/BRIEF_BLOCK.md', sha: '4a10e88cc302' },
            { label: '五维盲审角色规约', rel: 'roles/reviewer.md', sha: '71bc09ef3321' },
          ],
          dims: { novelty: 4.5, feasibility: 4.0, baseline_fit: 4.5, impl_cost: 4.0, expected_gain: 4.3 },
          dimReasons: {
            novelty: '将熵门控绑定在同题 rollout 配对裁剪上，避开了全局固定阈值退化',
            expected_gain: '主读数预期提升 +1.4pp，显著越过 2σ = 0.60pp 门槛',
          },
          actions: ['summary', 'run-novelty'],
          preview: '# 评审汇总摘录（idea_04）\n- codex (gpt-5): 22/25 [GO] 门控开销极低，两小时探针可直接证伪。\n- claude (claude-sonnet-4-5): 21/25 [GO] 与基线损失解耦干净，建议补查 2026 同类熵裁剪文献。',
        },
      },
    ],
    edges: [
      { id: 'e1', from: 'in-brief', to: 'hub-s4', status: 'done' },
      { id: 'e2', from: 'in-base', to: 'hub-s4', status: 'done' },
      { id: 'e3', from: 'hub-s4', to: 'w-codex', status: 'done' },
      { id: 'e4', from: 'hub-s4', to: 'w-claude', status: 'done' },
      { id: 'e5', from: 'hub-s4', to: 'w-agy', status: 'working' },
      { id: 'e6', from: 'w-codex', to: 'gate-s5', status: 'done' },
      { id: 'e7', from: 'w-claude', to: 'gate-s5', status: 'done' },
      { id: 'e8', from: 'w-agy', to: 'gate-s5', status: 'working' },
    ],
  },
};
mod.__test.setSwarmSnapshot(baseSwarmSnapshot);

hookState.length = 0;
hookCursor = 0;
const swarmTree = resolve(mod.__test.SwarmStudio({ repoRoot: '/workspace/my-research', embedded: false }));

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SVG_ATTR_MAP = {
  viewBox: 'viewBox',
  fill: 'fill',
  stroke: 'stroke',
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  d: 'd',
  cx: 'cx',
  cy: 'cy',
  r: 'r',
  x: 'x',
  y: 'y',
  width: 'width',
  height: 'height',
  rx: 'rx',
  ry: 'ry',
  transform: 'transform',
  textAnchor: 'text-anchor',
  fontSize: 'font-size',
  fontWeight: 'font-weight',
  filter: 'filter',
  id: 'id',
  dx: 'dx',
  dy: 'dy',
  stdDeviation: 'stdDeviation',
  floodColor: 'flood-color',
  floodOpacity: 'flood-opacity',
  fillOpacity: 'fill-opacity',
  clipPath: 'clip-path',
  dur: 'dur',
  repeatCount: 'repeatCount',
  path: 'path',
  tabIndex: 'tabindex',
};
function serStyle(st) {
  if (!st || typeof st !== 'object') return '';
  return Object.entries(st)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => {
      const cssKey = k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
      const cssVal = typeof v === 'number' && !/^(?:opacity|zIndex|fontWeight|lineHeight|flex)/.test(k) ? (v + 'px') : String(v);
      return cssKey + ':' + cssVal;
    })
    .join(';');
}
function attr(k, v, tag) {
  if (v === undefined || v === null || v === false || k === 'children') return '';
  if (tag === 'select' && k === 'value') return '';
  if (k === 'className') return ' class="' + esc(v) + '"';
  if (k === 'disabled') return v ? ' disabled' : '';
  if (k === 'checked') return v ? ' checked' : '';
  if (k === 'style') {
    const s = serStyle(v);
    return s ? ' style="' + esc(s) + '"' : '';
  }
  if (SVG_ATTR_MAP[k]) return ' ' + SVG_ATTR_MAP[k] + '="' + esc(v) + '"';
  if (k.startsWith('data-') || ['value', 'placeholder', 'type', 'min', 'max', 'title', 'role', 'aria-label', 'aria-describedby', 'aria-hidden', 'aria-disabled', 'aria-selected', 'aria-checked', 'aria-pressed', 'aria-busy', 'aria-current', 'aria-live', 'aria-haspopup', 'aria-expanded'].includes(k)) {
    return ' ' + k + '="' + esc(v) + '"';
  }
  return '';
}
function ser(n) {
  if (n === null || n === undefined || n === false || n === true) return '';
  if (typeof n === 'string' || typeof n === 'number') return esc(n);
  if (Array.isArray(n)) return n.map(ser).join('');
  if (!n || typeof n !== 'object') return '';
  if (typeof n.type === 'function') return ser(n.type(n.props || {}));
  const tag = n.type;
  const p = n.props || {};
  if (tag === 'input') {
    const inputProps = { ...p, value: p.value === undefined ? '' : p.value };
    const inputAttrs = Object.keys(inputProps).map((k) => attr(k, inputProps[k], 'input')).join('');
    return '<input' + inputAttrs + '>';
  }
  const attrs = Object.keys(p).map((k) => attr(k, p[k], tag)).join('');
  let inner = ser(p.children);
  // 静态 HTML 的 textarea 需把 value 写入正文，才能像 React 受控输入一样显示忙碌/冲突时保留的草稿。
  if (tag === 'textarea' && p.value !== undefined && p.value !== null) inner = esc(String(p.value));
  if (tag === 'select' && Array.isArray(p.children)) {
    const optOf = (o) => {
      const op = (o && o.props) || {};
      const valStr = String(op.value === undefined ? '' : op.value);
      const selected = valStr === String(p.value === undefined ? '' : p.value);
      const text = [].concat(op.children === undefined ? '' : op.children).flat(Infinity).join('');
      return '<option value="' + esc(valStr) + '"' + (selected ? ' selected' : '') + '>' + esc(text) + '</option>';
    };
    inner = p.children.flat(Infinity).filter((o) => o && typeof o === 'object').map((o) => {
      if (o.type === 'optgroup') {
        const gp = o.props || {};
        const opts = [].concat(gp.children || []).flat(Infinity)
          .filter((x) => x && typeof x === 'object').map(optOf).join('');
        return '<optgroup label="' + esc(gp.label === undefined ? '' : gp.label) + '">' + opts + '</optgroup>';
      }
      return optOf(o);
    }).join('');
  }
  return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
}
const bodyHtml = ser(tree);
const bodyHtmlNoGw = ser(treeNoGw);
const bodyHtmlDirty = ser(treeDirty);
const swarmHtml = ser(swarmTree);

const demoGroups = mod.__test.groupedModels('dsh', [{ exec: 'dsh', models: [] }]);
function demoPicker(q, groups = demoGroups) {
  const st = { menu: { key: 'demo', hi: q ? 0 : 3, q }, setMenu() {} };
  return mod.__test.ModelPicker(Object.assign(
    { value: 'qoder/auto', groups, disabled: false, placeholder: '默认' },
    mod.__test.menuProps(st, 'demo', groups, 'qoder/auto', () => {}),
  ));
}
const demoHtml = ser(demoPicker(''));
const demoHtmlFiltered = ser(demoPicker('qwen-custom-preview'));

const LIGHT = [
  '--dsw-alias-bg-base:#faf9f5;--dsw-alias-bg-layer-1:#f5f4ed;--dsw-alias-bg-layer-2:#ecebe3;--dsw-alias-bg-layer-3:#e3e1d6',
  '--dsw-alias-border-l1:#e5e3d8;--dsw-alias-border-l2:#dad8cc;--dsw-alias-border-l3:#c7c4b6',
  '--dsw-alias-label-primary:#141413;--dsw-alias-label-secondary:#5e5d59;--dsw-alias-label-tertiary:#87867f',
  '--dsw-alias-brand-primary:#c96442;--dsw-alias-button-primary-fill:#c96442;--dsw-alias-button-primary-hover:#b55737;--dsw-alias-label-primary-foreground:#ffffff',
  '--dsw-alias-state-error-primary:#dc2626;--dsw-alias-state-success-primary:#059669;--dsw-alias-state-warn-primary:#d97706;--dsw-alias-state-warn-label:#b45309',
  '--dsw-font-family:ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif',
].join(';');
const DARK = [
  '--dsw-alias-bg-base:#1f1e1b;--dsw-alias-bg-layer-1:#262624;--dsw-alias-bg-layer-2:#30302e;--dsw-alias-bg-layer-3:#3a3936',
  '--dsw-alias-border-l1:rgba(255,255,255,.08);--dsw-alias-border-l2:rgba(255,255,255,.13);--dsw-alias-border-l3:rgba(255,255,255,.24)',
  '--dsw-alias-label-primary:#faf9f5;--dsw-alias-label-secondary:#c2c0b6;--dsw-alias-label-tertiary:#8e8d85',
  '--dsw-alias-brand-primary:#d97757;--dsw-alias-button-primary-fill:#d97757;--dsw-alias-button-primary-hover:#e2886b;--dsw-alias-label-primary-foreground:#ffffff',
  '--dsw-alias-state-error-primary:#f87171;--dsw-alias-state-success-primary:#34d399;--dsw-alias-state-warn-primary:#fbbf24;--dsw-alias-state-warn-label:#fbbf24',
  '--dsw-font-family:ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif',
].join(';');

const css = mod.__test.CSS();
const html = '<!doctype html><html lang="zh"><head><meta charset="utf-8">'
  + '<title>科研派工 v2.3.1 · dsh-claude-style 极简编排工作台 &amp; 可平移缩放 /swarm 拓扑星图预览</title><style>'
  + '*{box-sizing:border-box}body{margin:0;padding:28px;background:#e9e7df;font-family:ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif}'
  + '.wrap{display:grid;grid-template-columns:1fr 1fr;gap:24px;max-width:1820px;margin:0 auto}'
  + '.wrap-single{max-width:1820px;margin:0 auto 24px}'
  + '.pane{border-radius:16px;padding:24px 26px 28px;min-height:520px;box-shadow:0 8px 28px rgba(15,23,42,.08)}'
  + '.pane.light{background:var(--dsw-alias-bg-base);' + LIGHT + '}'
  + '.pane.dark{background:var(--dsw-alias-bg-base);' + DARK + '}'
  + '.cap{font:600 11px/1.4 inherit;letter-spacing:.08em;text-transform:uppercase;color:#64748b;margin:0 0 16px}'
  + css
  + '</style></head><body>'
  + '<div class="wrap-single"><div class="pane dark"><p class="cap">科研拓扑 /swarm 实时星图 · Dark Mode（S0→S6 全链路轨 + 三次贝塞尔扇出 + 人类唯一裁决台）</p>' + swarmHtml + '</div></div>'
  + '<div class="wrap-single"><div class="pane light"><p class="cap">科研拓扑 /swarm 实时星图 · Light Mode</p>' + swarmHtml + '</div></div>'
  + '<div class="wrap">'
  + '<div class="pane light"><p class="cap">阵容编排 · 纵向阶段路径 · Light</p>' + bodyHtml + '</div>'
  + '<div class="pane dark"><p class="cap">阵容编排 · 纵向阶段路径 · Dark</p>' + bodyHtml + '</div>'
  + '</div><div class="wrap-single" style="margin-top:24px"><div class="pane light"><p class="cap">状态：有未保存改动（改路径并加一票后的真实渲染）</p>' + bodyHtmlDirty + '</div></div>'
  + '<div class="wrap-single" style="max-width:660px;margin-top:24px"><div class="pane light"><p class="cap">窄容器 · 560px · Light</p><div style="width:560px;max-width:100%">' + bodyHtml + '</div></div></div>'
  + '<div class="wrap" style="margin-top:24px">'
  + '<div class="pane light" style="grid-column:1 / span 2"><p class="cap">状态：连不上设置服务（纵向阶段骨架保留 + 控件禁用）</p>' + bodyHtmlNoGw + '</div>'
  + '</div>'
  + '<div class="wrap" style="margin-top:24px">'
  + '<div class="pane light"><p class="cap">模型弹层 · 打开态（含常驻默认项 + 搜索框）</p>'
  + '<div style="position:relative;width:300px;height:420px">' + demoHtml + '</div>'
  + '<p class="cap" style="margin-top:24px">同一弹层 · 输入自定义模型名后</p>'
  + '<div style="position:relative;width:300px;height:260px">' + demoHtmlFiltered + '</div></div>'
  + '<div class="pane dark"><p class="cap">模型弹层 · 打开态（Dark）</p>'
  + '<div style="position:relative;width:300px;height:420px">' + demoHtml + '</div>'
  + '<p class="cap" style="margin-top:24px">同一弹层 · 输入自定义模型名后</p>'
  + '<div style="position:relative;width:300px;height:260px">' + demoHtmlFiltered + '</div></div>'
  + '</div>'
  + '<script>(function(){var aw=null;function pos(w){var p=w&&w.querySelector(".rdp-help-pop");if(!p)return;var r=w.getBoundingClientRect(),vw=window.innerWidth||1280,vh=window.innerHeight||800,mw=Math.min(260,Math.max(180,vw-24));p.style.maxWidth=mw+"px";var pw=p.offsetWidth||mw,ph=p.offsetHeight||56,side=w.getAttribute("data-tip-side"),rt=r.top-12,rb=vh-r.bottom-12;var pl=side==="bottom"?(rb>=ph||rb>=rt?"bottom":"top"):(rt<ph&&rb>rt?"bottom":"top");p.style.left=Math.round(Math.max(12,Math.min(vw-pw-12,r.left+r.width/2-pw/2)))+"px";p.style.top=Math.round(pl==="bottom"?Math.min(vh-ph-12,r.bottom+7):Math.max(ph+12,r.top-7))+"px";p.style.transform=pl==="bottom"?"translateY(0)":"translateY(-100%)";}function sync(){if(aw&&document.contains(aw))pos(aw);else aw=null;}document.addEventListener("mouseover",function(e){var w=e.target&&e.target.closest&&e.target.closest(".rdp-help-wrap");if(w){aw=w;pos(w);}});document.addEventListener("focusin",function(e){var w=e.target&&e.target.closest&&e.target.closest(".rdp-help-wrap");if(w){aw=w;pos(w);}});document.addEventListener("mouseout",function(e){if(aw&&e.target&&e.target.closest&&e.target.closest(".rdp-help-wrap")===aw&&(!e.relatedTarget||!aw.contains(e.relatedTarget)))aw=null;});document.addEventListener("focusout",function(){if(aw&&(!document.activeElement||!aw.contains(document.activeElement)))aw=null;});window.addEventListener("scroll",sync,true);window.addEventListener("resize",sync,{passive:true});document.addEventListener("keydown",function(e){if(e.key==="Escape"&&document.activeElement&&document.activeElement.classList&&document.activeElement.classList.contains("rdp-help-btn"))document.activeElement.blur();});})();</script>'
  + '</body></html>\n';

const containersOnly = process.argv.includes('--containers-only');
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'preview.html');
if (!containersOnly && !process.argv.includes('--states-only')) {
  fs.writeFileSync(out, html.replace(/\r\n/g, '\n'), 'utf8');
  console.log('wrote ' + out + ' (' + html.length + ' bytes)');
}

// ── 4B 拓扑状态对照：同一批真实组件状态，输出可单独截图的静态页面；--capture DIR 同时调用本机 Edge 无头截图。 ──
const clone = (value) => JSON.parse(JSON.stringify(value));
const textOfTree = (node) => {
  if (node === null || node === undefined || typeof node !== 'object' && typeof node !== 'string' && typeof node !== 'number') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOfTree).join('');
  return node.props ? textOfTree(node.props.children) : '';
};
const collectTree = (node, pred, acc = []) => {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) { node.forEach((child) => collectTree(child, pred, acc)); return acc; }
  if (pred(node)) acc.push(node);
  if (node.props) collectTree(node.props.children, pred, acc);
  return acc;
};
const hasClass = (node, name) => String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
function renderStudioPage(snapshot, keepHookState) {
  mod.__test.setSwarmSnapshot(snapshot);
  if (!keepHookState) { hookState.length = 0; pendingEffects = []; }
  hookCursor = 0;
  pendingEffects = [];
  return resolve(mod.__test.SwarmStudio({ repoRoot: snapshot.repoRoot, embedded: false }));
}
function rerenderStudio(snapshot) {
  hookCursor = 0;
  pendingEffects = [];
  return resolve(mod.__test.SwarmStudio({ repoRoot: snapshot.repoRoot, embedded: false }));
}

const runningSnapshot = clone(baseSwarmSnapshot);
const pendingSnapshot = clone(baseSwarmSnapshot);
pendingSnapshot.activeWorkerCount = 0;
pendingSnapshot.pendingVerdictCount = 1;
pendingSnapshot.stages = pendingSnapshot.stages.map((s) => s.id === 'S4'
  ? { ...s, badge: '#1 21.3/25', status: 'done' }
  : s);
pendingSnapshot.graph.focusStage = 'S4';
pendingSnapshot.graph.nodes = pendingSnapshot.graph.nodes.map((n) => {
  if (n.id === 'hub-s4') return { ...n, subtitle: '3 票完成 · 互不串写', badge: '3 票完成', status: 'done' };
  if (n.id === 'w-agy') return { ...n, status: 'done', badge: '20/25 · GO', startedAt: undefined };
  return n;
});
pendingSnapshot.graph.edges = pendingSnapshot.graph.edges.map((e) => ({ ...e, status: 'done' }));

const noTargetSnapshot = clone(baseSwarmSnapshot);
noTargetSnapshot.activeWorkerCount = 0;
noTargetSnapshot.pendingVerdictCount = 0;
noTargetSnapshot.ideas = [];
noTargetSnapshot.stages = noTargetSnapshot.stages.map((s) => {
  if (s.id === 'S4') return { ...s, badge: '暂无有效票', status: 'ready' };
  if (s.id === 'S5') return { ...s, badge: '尚无可裁决候选', status: 'ready' };
  return s;
});
noTargetSnapshot.graph.nodes = noTargetSnapshot.graph.nodes
  .filter((n) => n.kind !== 'gate' && n.kind !== 'worker')
  .map((n) => (n.id === 'hub-s4' ? { ...n, subtitle: '等待盲审启动', badge: '0 票', status: 'ready' } : n));
noTargetSnapshot.graph.edges = noTargetSnapshot.graph.edges.filter((e) => ['e1', 'e2'].includes(e.id));

const conflictSnapshot = clone(pendingSnapshot);
conflictSnapshot.ideas = conflictSnapshot.ideas.map((it) => (it.ideaId === 'idea_07' ? { ...it, verdict: 'revise' } : it));
conflictSnapshot.graph.nodes.push({
  id: 'gate-s5-next', col: 3, x: 848, y: 414, kind: 'gate', title: '下一候选', subtitle: '分层 Token 预算校准', badge: 'REVISE', status: 'done', verdict: 'revise',
  inspect: {
    title: '方案 7 · 分层 Token 预算校准', kindLabel: '人类拍板', fileRel: 'ideas/sparse-routing/verdict-idea_07.md',
    canVerdict: true, ideaId: 'idea_07', topic: 'sparse-routing', currentVerdict: 'revise',
    sha: 'b2d5a77c9012', verdictSha: 'ab12cd34ef56',
    metaRows: [['当前方案', '方案 7'], ['五维总均分', '19.5 / 25（共 3 票）'], ['人工裁决', 'REVISE']],
    preview: '上一轮裁决：REVISE。请补充预算校准消融后再提交；本次修订已更新工单版本。',
  },
});
let conflictTree = renderStudioPage(conflictSnapshot, false);
collectTree(conflictTree, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: '保留草稿：先补充分层预算的消融读数，再决定是否 GO。' } });
conflictTree = rerenderStudio(conflictSnapshot);
const conflictGates = collectTree(conflictTree, (n) => n.type === 'g' && hasClass(n, 'rdp-gnode'));
conflictGates[conflictGates.length - 1].props.onClick();
conflictTree = rerenderStudio(conflictSnapshot);

const busySnapshot = clone(pendingSnapshot);
let busyTree = renderStudioPage(busySnapshot, false);
collectTree(busyTree, n=>n.type==='button' && hasClass(n,'rdp-vbtn-go'))[0].props.onClick();
busyTree = rerenderStudio(busySnapshot);
collectTree(busyTree, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: '主读数已越过 2σ，批准进入契约冻结。' } });
busyTree = rerenderStudio(busySnapshot);
const confirmButton = collectTree(busyTree, (n) => n.type === 'button' && /确认|正在写入/.test(textOfTree(n)))[0];
if (!confirmButton) throw new Error('verdict confirm button missing in preview');
globalThis.__DSH_TRANSPORT__ = { fetch: () => new Promise(() => {}) };
confirmButton.props.onClick();
busyTree = rerenderStudio(busySnapshot);
delete globalThis.__DSH_TRANSPORT__;

const longSnapshot = clone(pendingSnapshot);
longSnapshot.repoName = 'longitudinal-multimodal-research-workspace-with-an-extremely-long-name';
longSnapshot.activeTopic = 'sparse-routing-calibration-with-long-context';
longSnapshot.topics[0].id = longSnapshot.activeTopic;
longSnapshot.topics[0].label = '稀疏路由门控与分层预算校准：长课题名称';
longSnapshot.ideas[0].title = '跨尺度配对熵门控剪枝与分层 Token 预算联合校准：面向长上下文多模态推理的可复现实验方案';
longSnapshot.graph.nodes = longSnapshot.graph.nodes.map((n) => {
  if (n.id === 'in-brief') return { ...n, subtitle: '超长候选标题：跨尺度配对熵门控剪枝与预算校准' };
  if (n.id === 'hub-s4') return { ...n, badge: '3 票完成', status: 'done' };
  if (n.id === 'w-claude') return { ...n, subtitle: 'provider/ultra-long-model-name-routing-group-with-speed-and-context-calibration-2026-09' };
  if (n.id === 'w-agy') return { ...n, status: 'done', badge: '20/25 · GO', subtitle: 'gemini-4-carbon-high-extended-preview-long-context' };
  if (n.id === 'gate-s5') return { ...n, subtitle: '超长候选标题：跨尺度配对熵门控剪枝与分层预算联合校准' };
  return n;
});
let longTree = renderStudioPage(longSnapshot, false);

const pageCss = [
  '*{box-sizing:border-box}',
  'body{margin:0}',
  '.shot-body{min-height:100vh;padding:0;font-family:var(--dsw-font-family)}',
  '.shot-body.light{background:#e9e7df;color:#141413;' + LIGHT + '}',
  '.shot-body.dark{background:#141413;color:#faf9f5;' + DARK + '}',
  '.shot-stage{margin:0 auto;padding:20px 0 32px}',
  '.shot-meta{margin:0 20px 10px;font:600 12px/1.5 var(--dsw-font-family);color:var(--dsw-alias-label-secondary);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}',
  '.shot-meta span{font-weight:400;color:var(--dsw-alias-label-tertiary)}',
  '.shot-pane{background:var(--dsw-alias-bg-base);box-shadow:0 8px 28px rgba(15,23,42,.08);overflow:hidden}',
  '.shot-pane .rdp-swarm-shell{height:auto;min-height:0;overflow:visible}',
].join('');
function statePage(title, theme, width, content) {
  content = content.replace(/class="rdp-swarm-shell/g, 'data-rdp-theme="' + theme + '" class="rdp-swarm-shell');
  return '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + pageCss + css + '</style></head><body>'
    + '<main class="shot-body ' + theme + '" data-state="' + esc(title) + '"><div class="shot-stage" style="width:' + width + 'px;max-width:100%">'
    + '<div class="shot-meta">' + esc(title) + '<span>离线静态预览 · 非 DSH 真机 · 宽 ' + width + 'px · ' + (theme === 'dark' ? '深色' : '浅色') + '</span></div>'
    + '<div class="shot-pane">' + content + '</div></div></main></body></html>\n';
}
const previewDir = process.argv.includes('--ephemeral')
  ? process.cwd()
  : path.join(path.dirname(fileURLToPath(import.meta.url)), 'preview-states');
if (process.argv.includes('--ephemeral') && (!/^rd-preview-[a-zA-Z0-9]{6}$/.test(path.basename(previewDir))
    || path.dirname(previewDir)!==fs.realpathSync.native(os.tmpdir()) || fs.readdirSync(previewDir).length)) {
  throw Error('临时夹具需要本次测试创建的空目录');
}
fs.mkdirSync(previewDir, { recursive: true });
const foldPages = [];
const statePages = [
  { name: 'running-wide-light', title: '运行中 · 1 个任务运行 · 宽屏浅色', theme: 'light', width: 1280, height: 1320, html: ser(renderStudioPage(runningSnapshot, false)) },
  { name: 'running-wide-dark', title: '运行中 · 1 个任务运行 · 宽屏深色', theme: 'dark', width: 1280, height: 1320, html: ser(renderStudioPage(runningSnapshot, false)) },
  { name: 'running-narrow', title: '运行中 · 1 个任务运行 · 窄屏', theme: 'light', width: 390, height: 2450, html: ser(renderStudioPage(runningSnapshot, false)) },
  { name: 'pending-wide-light', title: '待裁决 · 任务已出票 · 宽屏浅色', theme: 'light', width: 1280, height: 1320, html: ser(renderStudioPage(pendingSnapshot, false)) },
  { name: 'no-target-wide-light', title: '无可裁决目标 · 尚无有效票 · 宽屏浅色', theme: 'light', width: 1280, height: 1220, html: ser(renderStudioPage(noTargetSnapshot, false)) },
  { name: 'conflict-wide-light', title: '裁决冲突 · 草稿保留待显式重绑 · 宽屏浅色', theme: 'light', width: 1280, height: 1380, html: ser(conflictTree) },
  { name: 'busy-wide-light', title: '裁决提交中 · 忙碌禁用 · 宽屏浅色', theme: 'light', width: 1280, height: 1320, html: ser(busyTree) },
  { name: 'busy-narrow', title: '裁决提交中 · 忙碌禁用 · 窄屏', theme: 'light', width: 390, height: 2450, html: ser(busyTree) },
  { name: 'long-narrow', title: '待裁决 · 长想法名与长模型名 · 窄屏', theme: 'light', width: 390, height: 2450, html: ser(longTree) },
];
const hostSettingsTree = await settled('ready', { openCapability: true, keepSwarm: true, swarmSnapshot: pendingSnapshot });
statePages.push({ name: 'settings-entry-wide-light', title: '设置页 · 科研拓扑入口 · 宿主支持打开 · 宽屏浅色', theme: 'light', width: 1280, height: 1160, html: ser(hostSettingsTree) });
// 回退分支会真实挂载嵌入 SwarmStudio；离线预览给它一个只读快照传输，避免把“预览没有宿主通道”误当产品错误。
globalThis.__DSH_TRANSPORT__ = {
  fetch: async (url) => {
    if (String(url).includes('swarm-state')) return { ok: true, status: 200, json: async () => ({ ok: true, value: pendingSnapshot }) };
    if (String(url).includes('executors')) return { ok: true, status: 200, json: async () => ({ ok: true, value: Object.assign({}, mod.__test.bridgeSnapshot(), { version: '2.3.1' }) }) };
    return { ok: false, status: 404, headers: { get: () => '0' }, json: async () => ({ ok: false }) };
  },
};
const fallbackSettingsTree = await settled('ready', { openCapability: false, keepSwarm: true, swarmSnapshot: pendingSnapshot });
delete globalThis.__DSH_TRANSPORT__;
statePages.push({ name: 'settings-fallback-wide-light', title: '设置页 · 科研拓扑入口 · 宿主不提供打开能力 · 宽屏浅色', theme: 'light', width: 1280, height: 1560, html: ser(fallbackSettingsTree) });

// 真实首屏假设：宿主 conversation.view 是定高滚动面板；不把 preview 的整页展开样式带进首屏证据。
function foldPage(title, theme, width, height, content) {
  content = content.replace(/class="rdp-swarm-shell/g, 'data-rdp-theme="' + theme + '" class="rdp-swarm-shell');
  const foldCss = '.shot-body{min-height:0;height:100vh;overflow:hidden}'
    + '.shot-stage{padding:0}'
    + '.shot-pane.is-fold{height:' + height + 'px;border-radius:0;box-shadow:none;overflow:hidden}'
    + '.shot-pane.is-fold .rdp-swarm-shell{height:' + height + 'px;min-height:0;overflow-y:auto;overflow-x:hidden}';
  return '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + pageCss + css + foldCss + '</style></head><body>'
    + '<main class="shot-body ' + theme + '" data-state="' + esc(title) + '"><div class="shot-stage" style="width:' + width + 'px;max-width:100%">'
    + '<div class="shot-pane is-fold">' + content + '</div></div></main></body></html>\n';
}
const byState = Object.fromEntries(statePages.map((s) => [s.name, s]));
foldPages.push(
  { name: 'firstfold-wide-light', title: '首屏假设 · 1280×900 定高面板 · 浅色', theme: 'light', width: 1280, height: 900, html: byState['running-wide-light'].html, fold: true },
  { name: 'firstfold-wide-dark', title: '首屏假设 · 1280×900 定高面板 · 深色', theme: 'dark', width: 1280, height: 900, html: byState['running-wide-dark'].html, fold: true },
  { name: 'firstfold-pending-wide-light', title: '首屏假设 · 1280×900 定高面板 · 待裁决', theme: 'light', width: 1280, height: 900, html: byState['pending-wide-light'].html, fold: true },
  { name: 'firstfold-narrow-light', title: '首屏假设 · 390×844 定高面板 · 窄屏', theme: 'light', width: 390, height: 844, html: byState['running-narrow'].html, fold: true },
);
if (!containersOnly) {
  for (const state of [...statePages, ...foldPages]) {
    const file = path.join(previewDir, state.name + '.html');
    const outHtml = state.fold
      ? foldPage(state.title, state.theme, state.width, state.height, state.html)
      : statePage(state.title, state.theme, state.width, state.html);
    fs.writeFileSync(file, outHtml.replace(/\r\n/g, '\n'), 'utf8');
  }
  console.log('wrote ' + (statePages.length + foldPages.length) + ' topology/setting state pages → ' + previewDir);
}

// 4D 离线容器夹具：viewport 保持宽屏，仅收紧插件容器壳，验证布局由真实内容槽宽度触发。
function containerPage(title, width, content) {
  const fixtureCss = '*{box-sizing:border-box}'
    + 'html,body{margin:0}'
    + 'body{padding:16px;background:#e9e7df;color:#141413;font-family:ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif}'
    + '.fixture-meta{margin:0 0 8px;font:600 12px/1.5 ui-sans-serif,system-ui;color:#5e5d59}'
    + '.fixture-host{display:block;width:' + width + 'px;max-width:100%;height:820px;overflow:auto;background:#ffffff;box-shadow:0 8px 28px rgba(15,23,42,.08);scrollbar-width:none}'
    + '.fixture-host::-webkit-scrollbar{display:none;width:0;height:0}';
  return '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + fixtureCss + css + '</style></head><body style="' + LIGHT + '">'
    + '<div class="fixture-meta">' + esc(title) + ' · 离线容器夹具（非 DSH 真机；外层 viewport 固定 960px）</div>'
    + '<div class="fixture-host" id="fixture-host" data-fixture-width="' + width + '" style="width:' + width + 'px">' + content + '</div>'
    + '</body></html>\n';
}
const fallbackHtmlForContainer = ser(fallbackSettingsTree);
if (!fallbackHtmlForContainer.includes('class="rdp-host-frame"')) throw new Error('容器夹具缺少 Page 宿主容器壳 rdp-host-frame');
const containerPages = [160, 180, 220, 560].map((width) => ({
  name: 'host-container-' + width + '-light',
  title: '设置正常内容 + 嵌入回退 · 插件容器 ' + width + 'px · 浅色',
  width,
}));
for (const page of containerPages) {
  const file = path.join(previewDir, page.name + '.html');
  fs.writeFileSync(file, containerPage(page.title, page.width, fallbackHtmlForContainer).replace(/\r\n/g, '\n'), 'utf8');
}
console.log('wrote ' + containerPages.length + ' host-container fixture pages → ' + previewDir);

const captureIndex = process.argv.indexOf('--capture');
if (captureIndex >= 0 && process.argv[captureIndex + 1]) {
  const outDir = path.resolve(process.argv[captureIndex + 1]);
  fs.mkdirSync(outDir, { recursive: true });
  const edgeCandidates = [process.env.EDGE_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/microsoft-edge', '/usr/bin/google-chrome'].filter(Boolean);
  const edge = edgeCandidates.find((p) => fs.existsSync(p));
  if (!edge) throw new Error('未找到可用于离线截图的无头 Edge/Chrome，请设置 EDGE_PATH');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-preview-'));
  try {
    for (const state of [...statePages, ...foldPages]) {
      const url = pathToFileURL(path.join(previewDir, state.name + '.html')).href;
      const png = path.join(outDir, state.name + '.png');
      const shot = spawnSync(edge, [
        '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions',
        '--force-device-scale-factor=1', '--user-data-dir=' + profile,
        // Chromium 无头窗口最小内容宽度约 500px；窄屏用 390px 组件容器 + 500px 视口完整截取，避免把浏览器下限误当组件溢出。
        '--window-size=' + Math.max(500, state.width) + ',' + state.height, '--virtual-time-budget=900',
        '--screenshot=' + png, url,
      ], { encoding: 'utf8', timeout: 60000 });
      if (shot.status !== 0 || !fs.existsSync(png)) throw new Error('截图失败 ' + state.name + ': ' + (shot.stderr || shot.stdout || ('exit ' + shot.status)).slice(0, 400));
      console.log('shot ' + state.name + ' → ' + png);
    }
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
const cls = [...new Set((html.match(/class="(rdp[^"]*)"/g) || []).map((s) => s.slice(7, -1)))].sort();
console.log('用到 ' + cls.length + ' 个 rdp-* 类：' + cls.join(' '));
