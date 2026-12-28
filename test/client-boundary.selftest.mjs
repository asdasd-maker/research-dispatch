// 第 2 批修复轮 2A：生命周期失效、卸载后 setter 防护与控制器稳定接口回归。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { parseCssRules, hasDecl, declValue } from './tools/css-structure.mjs';
import { createLifecycle } from '../src/client/lifecycle.js';
import { createTopologyController } from '../src/client/topology-controller.js';
import { createSettingsController } from '../src/client/settings-controller.js';

let ops = 0; const failures = [];
const ok = (cond, name) => { ops += 1; if (cond) console.log('  ✓ ' + name); else { failures.push(name); console.log('  ✗ ' + name); } };
const tick = async (n = 12) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const deferred = () => { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

// ── 1) 构建产物：销毁/重挂后，旧查询、旧动作、旧错误只能结清 Promise，不得写快照/错误或通知 ──
const styles = [];
const windowStub = { __ModuleLoader__: { load(reg) { windowStub.__reg = reg; } } };
const documentStub = {
  querySelector() { return styles[0] || null; },
  createElement() { return { dataset: {}, textContent: '', remove() { const i = styles.indexOf(this); if (i >= 0) styles.splice(i, 1); } }; },
  head: { appendChild(el) { styles.push(el); } },
};
globalThis.window = windowStub; globalThis.document = documentStub;
await import(new URL('../lib/client.js', import.meta.url).href + '?boundary=' + Date.now());
const ReactStub = {
  createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } }; },
  useState(v) { return [typeof v === 'function' ? v() : v, () => {}]; }, useEffect() {}, useSyncExternalStore(_s, g) { return g(); },
};
const mod = windowStub.__reg.factory((id) => { if (id === 'react') return ReactStub; throw new Error('unexpected require: ' + id); });
function mountBuilt() {
  const ctx = { cleanup: null, slots: { inject(_n, fn) { fn(); }, register(def, comp) { return { def, comp }; } }, effect(fn) { ctx.cleanup = fn(); } };
  mod.apply(ctx); return ctx;
}
{
  const ctx = mountBuilt(); const pending = deferred();
  mod.__test.setConnection({ rpc: { call: async () => pending.promise } });
  const req = mod.__test.fetchSwarmSnapshot({ repoRoot: '/repo', topic: 'old-topic' });
  ctx.cleanup();
  const freshCtx = mountBuilt(); let notices = 0;
  const stopWatch = mod.__test.subscribeBridge(() => { notices += 1; });
  pending.resolve({ ok: true, value: { repoRoot: '/repo', activeTopic: 'old-topic', revTag: 'late-query' } });
  const settled = await req; await tick();
  ok(settled === null && mod.__test.swarmSnapshot() === null, '构建产物：新代已挂载时，旧代延迟拓扑查询仍不写共享快照');
  ok(notices === 0, '构建产物：旧代延迟查询不通知新代桥接订阅者');
  ok(mod.__test.swarmSnapshot() === null, '下一次挂载读不到上一代延迟查询的旧数据');
  mod.__test.setConnection({ rpc: { call: async () => ({ ok: true, value: { repoRoot: '/repo', activeTopic: 'new-topic', revTag: 'fresh-new' } }) } });
  const fresh = await mod.__test.fetchSwarmSnapshot({ repoRoot: '/repo', topic: 'new-topic' });
  ok(fresh && fresh.revTag === 'fresh-new' && mod.__test.swarmSnapshot().revTag === 'fresh-new', '新代自身请求仍可正常写入新快照');
  stopWatch(); freshCtx.cleanup();
}
{
  const ctx = mountBuilt(); const pending = deferred(); let notices = 0;
  mod.__test.setConnection({ rpc: { call: async () => pending.promise } });
  const req = mod.__test.postDispatchAction({ repoRoot: '/repo', topic: 'old-topic', kind: 'pool' });
  ctx.cleanup(); const stopWatch = mod.__test.subscribeBridge(() => { notices += 1; });
  pending.resolve({ ok: true, value: { message: 'late', snapshot: { repoRoot: '/repo', activeTopic: 'old-topic', revTag: 'late-action' } } });
  let settled = null; try { settled = await req; } catch (e) { settled = e; } await tick();
  ok(settled && settled.ok === true, '构建产物：旧代延迟动作的 Promise 仍正常 resolve');
  ok(mod.__test.swarmSnapshot() === null && notices === 0, '构建产物：旧代延迟动作成功回包不写共享快照、不通知新订阅者');
  stopWatch();
}
{
  const ctx = mountBuilt(); const pending = deferred();
  mod.__test.setConnection({ rpc: { call: async () => { throw await pending.promise; } } });
  const req = mod.__test.fetchSwarmSnapshot({ repoRoot: '/repo', topic: 'old-topic' });
  ctx.cleanup(); let notices = 0; const stopWatch = mod.__test.subscribeBridge(() => { notices += 1; });
  pending.reject(new Error('late query failure')); const settled = await req; await tick();
  ok(settled === null && mod.__test.swarmLastError() === '' && notices === 0, '构建产物：旧代延迟查询错误不写错误状态、不通知，Promise 正常返回 null');
  stopWatch();
}
{
  const ctx = mountBuilt(); const pending = deferred();
  mod.__test.setConnection({ rpc: { call: async () => pending.promise } });
  const req = mod.__test.postDispatchAction({ repoRoot: '/repo', topic: 'old-topic', kind: 'run-brief', ideaId: 'idea_01' });
  ctx.cleanup(); let notices = 0; const stopWatch = mod.__test.subscribeBridge(() => { notices += 1; });
  pending.resolve({ ok: false, error: { message: 'late verdict conflict', details: { code: 'VERDICT_CHANGED', snapshot: { repoRoot: '/repo', revTag: 'late-error-snap' } } } });
  let err = null; try { await req; } catch (e) { err = e; } await tick();
  ok(err && err.code === 'VERDICT_CHANGED' && mod.__test.swarmSnapshot() === null, '构建产物：旧代延迟动作错误仍正常 reject，但不回写错误快照');
  ok(mod.__test.swarmLastError() === '' && notices === 0, '构建产物：旧代延迟动作错误不污染错误/通知状态');
  stopWatch();
}

// ── 2) 无头 hook 夹具：React setter 计数用于证明卸载后没有业务状态更新 ──
function makeRuntime() {
  const states = []; let cursor = 0; let effects = []; let writes = 0;
  const React = {
    createElement() { throw new Error('controller hook must stay headless'); },
    useState(init) { const i = cursor++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], (v) => { writes += 1; states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
    useEffect(fn) { effects.push(fn); },
  };
  return { React, render(fn) { cursor = 0; effects = []; return { result: fn(), effects: effects.slice() }; }, writes: () => writes };
}
const topoSnapshot = { repoRoot: '/repo', activeTopic: 'topic-a', activeWorkerCount: 0, stages: [], ideas: [], topics: [], graph: { nodes: [], edges: [] } };
function topoBridge({ fetchSwarmSnapshot, postDispatchAction }) {
  return {
    watchers: new Set(), connectionSeq: () => 0, swarmSnapshot: () => topoSnapshot, bridgeSnapshot: () => null, connection: () => null,
    fetchSwarmSnapshot, postDispatchAction,
    buildSwarmCtx: (o, fb) => ({ repo: String((o && o.repoRoot) || (fb && fb.repoRoot) || ''), topic: String((o && o.topic) || (fb && fb.activeTopic) || '') }),
    isSwarmCtxCompatible: () => true,
  };
}
function makeTopo(runtime, bridge, lifecycle) {
  const { useTopologyController } = createTopologyController({ React: runtime.React, bridge, domain: { humanIdeaCode: (x) => x }, isDshProfilePath: () => false, lifecycle });
  return () => runtime.render(() => useTopologyController({ repoRoot: '/repo', embedded: true }));
}

// 3) 拓扑：查询/动作成功/动作失败在卸载或代次失效后不触发任何 setter。
{
  const runtime = makeRuntime(); const fetchGate = deferred();
  const bridge = topoBridge({ fetchSwarmSnapshot: () => fetchGate.promise, postDispatchAction: async () => ({ ok: true }) });
  const render = makeTopo(runtime, bridge, createLifecycle());
  const page = render(); const stops = page.effects.map((fn) => fn());
  const before = runtime.writes();
  for (const stop of stops) if (typeof stop === 'function') stop();
  fetchGate.resolve({ ...topoSnapshot, revTag: 'late-component-query' }); await tick();
  ok(runtime.writes() === before && bridge.watchers.size === 0, '拓扑卸载：延迟查询回包不再调用 React setter，桥订阅已清除');
}
{
  const runtime = makeRuntime(); const postGate = deferred();
  const bridge = topoBridge({ fetchSwarmSnapshot: async () => topoSnapshot, postDispatchAction: () => postGate.promise });
  const render = makeTopo(runtime, bridge, createLifecycle());
  const page = render(); const stops = page.effects.map((fn) => fn()); await tick();
  const h = render().result; h.runAction({ kind: 'pool' }, '汇总文献池…');
  const before = runtime.writes();
  for (const stop of stops) if (typeof stop === 'function') stop();
  postGate.resolve({ ok: true, value: { message: '迟到完成' }, snapshot: { ...topoSnapshot, revTag: 'late-action' } }); await tick();
  ok(runtime.writes() === before, '拓扑卸载：延迟动作成功回包不再调用 setter');
}
{
  const runtime = makeRuntime(); const postGate = deferred();
  const bridge = topoBridge({ fetchSwarmSnapshot: async () => topoSnapshot, postDispatchAction: () => postGate.promise });
  const render = makeTopo(runtime, bridge, createLifecycle());
  const page = render(); const stops = page.effects.map((fn) => fn()); await tick();
  const h = render().result; h.runAction({ kind: 'pool' }, '汇总文献池…');
  const before = runtime.writes();
  for (const stop of stops) if (typeof stop === 'function') stop();
  postGate.reject(new Error('迟到失败')); await tick();
  ok(runtime.writes() === before, '拓扑卸载：延迟动作失败回包不再调用 setter');
}
{
  const runtime = makeRuntime(); const fetchGate = deferred(); const lifecycle = createLifecycle();
  const bridge = topoBridge({ fetchSwarmSnapshot: () => fetchGate.promise, postDispatchAction: async () => ({ ok: true }) });
  const render = makeTopo(runtime, bridge, lifecycle);
  const stops = render().effects.map((fn) => fn());
  const before = runtime.writes(); lifecycle.begin();
  fetchGate.resolve({ ...topoSnapshot, revTag: 'old-generation-query' }); await tick();
  ok(runtime.writes() === before, '拓扑运行时：apply 开启新代后，旧 hook 的查询回包不再调用 setter');
  for (const stop of stops) if (typeof stop === 'function') stop();
}

// 4) 设置控制器：加载/保存成功/保存失败在卸载后不触发 setter。
function makeSettingsFixture({ readDescriptor, writePatch }) {
  const runtime = makeRuntime(); const gate = createLifecycle();
  const service = { watchers: new Set(), readDescriptor, writePatch };
  const fields = [{ key: 'repoRoot', title: '项目文件夹', description: '', default: '' }];
  const domain = { fieldsOf: () => fields, propsFromSchema: () => ({}), isBackendOutdated: () => false, panelCatalog: () => [], effectiveStatusOf: () => ({}), FALLBACK_FIELDS: fields };
  const snap = { repoRoot: '/repo', seatsFile: 'dispatch/seats.json', seatsSha: 'sha-0', defaultRepoRoot: '/repo', workspaces: [], projectLineup: null, lastSyncStatus: { seq: 1, ok: true } };
  const bridge = {
    watchers: new Set(), connectionSeq: () => 0, connection: () => null, swarmSnapshot: () => null, bridgeSnapshot: () => snap,
    resolveRpcCaller: () => function rpcCaller() {}, resolveFetchFn: () => async function fetchFn() {}, fetchBridgeSnapshot: async () => snap,
  };
  const { useSettingsController } = createSettingsController({ React: runtime.React, bridge, service, domain, isDshProfilePath: () => false, resolveDirectoryPicker: () => null, lifecycle: gate });
  return { runtime, render: () => runtime.render(() => useSettingsController({})) };
}
const initialDesc = { ns: 'research-dispatch', revision: 1, user: {}, value: { repoRoot: '/repo', seatsFile: 'dispatch/seats.json', scoutCommand: 'codex', divergeCount: '10' }, schema: {} };
{
  const readGate = deferred(); const fixture = makeSettingsFixture({ readDescriptor: () => readGate.promise, writePatch: async () => ({ ok: true }) });
  const page = fixture.render(); const stops = page.effects.map((fn) => fn());
  const before = fixture.runtime.writes();
  for (const stop of stops) if (typeof stop === 'function') stop();
  readGate.resolve(initialDesc); await tick();
  ok(fixture.runtime.writes() === before, '设置卸载：延迟 describe 回包不再调用 setter');
}
{
  const writeGate = deferred(); let savedRevision = 0;
  const fixture = makeSettingsFixture({ readDescriptor: async () => initialDesc, writePatch: async (_ctx, _patch, revision) => { savedRevision = revision; return writeGate.promise; } });
  const first = fixture.render(); const stops = first.effects.map((fn) => fn()); await tick();
  let h = fixture.render().result; ok(h.live === true && h.phase === 'idle', '设置夹具：通过真实加载效果进入可编辑态');
  h.updateField('repoRoot', '/repo-2'); h = fixture.render().result; ok(h.dirty === true, '设置夹具：updateField 驱动脏态');
  h.save(); await tick(); const before = fixture.runtime.writes();
  for (const stop of stops) if (typeof stop === 'function') stop();
  writeGate.resolve({ ok: true }); await tick(24);
  ok(savedRevision === 1 && fixture.runtime.writes() === before, '设置卸载：延迟保存成功回包与后续读回不再调用 setter');
}
{
  const writeGate = deferred();
  const fixture = makeSettingsFixture({ readDescriptor: async () => initialDesc, writePatch: async () => writeGate.promise });
  const first = fixture.render(); const stops = first.effects.map((fn) => fn()); await tick();
  let h = fixture.render().result; h.updateField('repoRoot', '/repo-2'); h = fixture.render().result; h.save(); await tick();
  const before = fixture.runtime.writes(); for (const stop of stops) if (typeof stop === 'function') stop();
  writeGate.reject(new Error('late settings write failure')); await tick(24);
  ok(fixture.runtime.writes() === before, '设置卸载：延迟保存失败回包不再写 failed 反馈');
}

// 5) 控制器公开接口与 Page 边界：只读状态/派生数据/明确动作，不泄漏内部对象或通用 setter。
{
  const fixture = makeSettingsFixture({ readDescriptor: async () => initialDesc, writePatch: async () => ({ ok: true }) });
  const h = fixture.render().result; const keys = Object.keys(h);
  const forbidden = ['tracker', 'setSt', 'setDraft', 'setPhase', 'setProbing', 'setPickingDir', 'clearRetryState', 'updateSt', 'stripCommittedDraft', 'normRepoPathForCompare', 'normSeatsFileForCompare'];
  ok(forbidden.every((k) => !(k in h)), '设置控制器返回对象不含 tracker 或通用/内部 setter');
  ok(['updateField', 'applyDraftPatch', 'discardDraft', 'refreshExecutors', 'refreshAfterConflict', 'retrySync', 'save', 'selectProjectRoot'].every((k) => typeof h[k] === 'function'), '设置控制器公开具名命令：编辑、放弃、探测、刷新冲突、重试、保存');
  ok(['projLineup', 'workspaces', 'activeWorkers'].every((k) => k in h), '设置控制器提供只读投影：项目继承阵容、工作区与活动任务数');
}
{
  const runtime = makeRuntime(); const bridge = topoBridge({ fetchSwarmSnapshot: async () => topoSnapshot, postDispatchAction: async () => ({ ok: true }) });
  const render = makeTopo(runtime, bridge, createLifecycle()); const h = render().result;
  const forbidden = ['snapReqState', 'setLocalSnap', 'setBusyMsg', 'setActionFeedback', 'setDraftAnchor', 'setVerdictChoice', 'setVerdictNote', 'setAppendDeadEnd', 'setDeadEndSummary', 'setTopic', 'setSelectedNodeId', 'setInspectorTab'];
  ok(forbidden.every((k) => !(k in h)), '拓扑控制器返回对象不含内部请求状态或通用 setter');
  ok(['bindDraftAnchorIfNeeded', 'rebindVerdictDraft', 'clearVerdictDraft', 'chooseVerdict', 'editVerdictNote', 'setDeadEndEnabled', 'editDeadEndSummary', 'reportVerdictConflict', 'selectTopic', 'selectNode'].every((k) => typeof h[k] === 'function'), '拓扑控制器公开具名命令：裁决绑定/重绑/清空/编辑与导航');
}
{
  const src = await fs.readFile(new URL('../src/client/ui/settings-view.js', import.meta.url), 'utf8');
  const from = src.indexOf('    function SettingsView(props) {'); const to = src.indexOf('    return SettingsView;', from);
  const pageSource = src.slice(from, to);
  const forbidden = /\btracker\b|\bclearRetryState\b|\bsetSt\b|\bsetDraft\b|\bsetPhase\b|\bsetProbing\b|\bsetPickingDir\b|\bbridge\s*\.|fetchBridgeSnapshot\s*\(/;
  ok(from >= 0 && to > from && !forbidden.test(pageSource), '设置视图源码不触碰 tracker/通用 setter，也不直接调用 bridge 或读桥接快照');
}
// ── 6) 第 3 批结构边界：展示层只看投影，阶段解释只在展示模型，槽位壳不接桥接。 ──
{
  const childDir = new URL('../src/client/ui/settings/', import.meta.url);
  const childNames = (await fs.readdir(childDir)).filter((name) => name.endsWith('.js')).sort();
  const settingsSource = (await Promise.all([
    fs.readFile(new URL('../src/client/ui/settings-view.js', import.meta.url), 'utf8'),
    ...childNames.map((name) => fs.readFile(new URL(name, childDir), 'utf8')),
  ])).join('\n');
  const forbidden = /\btracker\b|\bclearRetryState\b|\bsetSt\b|\buseSettingsController\s*\(|\bprops\.ctx\b|\bphase\b|saved-unverified|sync-conflict:|sync-failed:|\bbridge\s*\.|fetchBridgeSnapshot\s*\(/;
  ok(settingsSource.includes('function SettingsView(props)') && !forbidden.test(settingsSource), '设置视图及其专属子组件只消费公开投影与派生展示字段，不读取控制器、不解析保存阶段字符串、不接桥接');
}
{
  const childDir = new URL('../src/client/ui/settings/', import.meta.url);
  const names = (await fs.readdir(childDir)).filter((name) => name.endsWith('.js')).sort();
  const sources = await Promise.all([
    fs.readFile(new URL('../src/client/ui/settings-view.js', import.meta.url), 'utf8'),
    ...names.map((name) => fs.readFile(new URL(name, childDir), 'utf8')),
  ]);
  const allSource = sources.join('\n');
  ok(['header.js', 'project-section.js', 'stage-row.js', 'review-votes-editor.js', 'save-footer.js'].every((name) => names.includes(name))
    && !/rdp-bento-matrix|rdp-bento-s(?:0|2|4)|grid-row\s*:\s*[12]/.test(allSource),
    '4A：设置页按 SettingsHeader/ProjectSection/StageRow/ReviewVotesEditor/SaveFooter 分层，旧 Bento 矩阵与显式 grid-row 视觉重排已移除');
}
{
  // 4B：展示层已按区域拆分；边界测试读取真实入口与 ui/topology/ 下全部区域文件，而不是只查入口。
  const topoDir = new URL('../src/client/ui/topology/', import.meta.url);
  const topoNames = (await fs.readdir(topoDir)).filter((name) => name.endsWith('.js')).sort();
  const topologySource = (await Promise.all([
    fs.readFile(new URL('../src/client/ui/topology-view.js', import.meta.url), 'utf8'),
    ...topoNames.map((name) => fs.readFile(new URL(name, topoDir), 'utf8')),
  ])).join('\n');
  const forbidden = /\btracker\b|\bsnapReqState\b|\bsetLocalSnap\b|\bsetBusyMsg\b|\bsetActionFeedback\b|\bsetDraftAnchor\b|\bsetVerdictChoice\b|\bsetVerdictNote\b|\bsetAppendDeadEnd\b|\bsetDeadEndSummary\b|\bsetTopic\b|\bsetSelectedNodeId\b|\bsetInspectorTab\b|\bbridge\s*\.|fetchBridgeSnapshot\s*\(|fetchSwarmSnapshot\s*\(|postDispatchAction\s*\(|useTopologyController\s*\(/;
  ok(topoNames.length >= 4
    && ['canvas.js', 'inspector.js', 'navigation.js', 'verdict-panel.js'].every((name) => topoNames.includes(name))
    && topologySource.includes('function TopologyView(props)') && !forbidden.test(topologySource),
    '4B：拓扑视图入口与 ui/topology/ 真实区域文件（导航/画布/检视器/裁决）全部不含 tracker、内部 setter、bridge、拉取函数或控制器 hook');
}
{
  const shellsSource = await fs.readFile(new URL('../src/client/ui/shells.js', import.meta.url), 'utf8');
  const forbidden = /\bbridge\s*\.|fetchSwarmSnapshot\s*\(|fetchBridgeSnapshot\s*\(|React\.use(?:State|Effect)\s*\(|\bpostDispatchAction\s*\(/;
  ok(shellsSource.includes('function SessionHeaderSwarmPillView(props)') && !forbidden.test(shellsSource), '槽位外壳只接收展示 props 与回调，不订阅或调用桥接、不持有请求状态');
}
{
  const required = ['UiIcon', 'UiSwitch', 'UiButton', 'UiHelpTip', 'ICO', 'ExecPicker', 'ModelPicker', 'EffortPicker', 'SwarmStudio', 'ConversationSwarmView', 'SessionHeaderSwarmPill', 'SettingsNavIcon'];
  const missing = required.filter((key) => key === 'ICO' ? (!mod.__test[key] || typeof mod.__test[key] !== 'object') : typeof mod.__test[key] !== 'function');
  ok(missing.length === 0, '入口测试门面保留原语、选择器、拓扑与会话壳兼容导出' + (missing.length ? '；缺少：' + missing.join(',') : ''));
}
{
  const cssCtx = mountBuilt();
  const styleNode = styles.length === 1 ? styles[0] : null;
  const cssText = String((styleNode && styleNode.textContent) || '');
  const rules = parseCssRules(cssText);
  const rootRule = rules.find((r) => r.selector === '.rdp' && r.chain.length === 0);
  const rootOk = !!rootRule && declValue(rootRule, 'display') === 'flex' && declValue(rootRule, 'flex-direction') === 'column'
    && declValue(rootRule, 'gap') === '12px' && declValue(rootRule, 'font-size') === '13px' && declValue(rootRule, 'line-height') === '1.58'
    && declValue(rootRule, 'container-type') === 'inline-size' && declValue(rootRule, 'padding-bottom') === '20px';
  const settingsRoot = rules.find((r) => r.selector === '.rdp.rdp-lineup' && r.chain.length === 0);
  const settingsRootOk = !!settingsRoot && declValue(settingsRoot, 'max-width') === '960px' && declValue(settingsRoot, 'color') === 'var(--v4-ink-1)';
  const controlsOk = hasDecl(rules, '.rdp-switch', 'position', 'relative') && hasDecl(rules, '.rdp-switch', 'display', 'inline-flex')
    && hasDecl(rules, '.rdp-switch', 'width', '36px') && hasDecl(rules, '.rdp-switch', 'height', '20px') && hasDecl(rules, '.rdp-switch', 'box-sizing', 'border-box')
    && hasDecl(rules, '.rdp-switch.is-on', 'background', 'var(--v4-accent)') && hasDecl(rules, '.rdp-switch:focus-visible', 'box-shadow')
    && hasDecl(rules, '.rdp-switch:disabled', 'opacity', '.48') && hasDecl(rules, '.rdp-switch.is-on .rdp-switch-thumb', 'transform', 'translateX(16px)')
    && hasDecl(rules, '.rdp-pick-btn', 'height', '30px') && hasDecl(rules, '.rdp-pick-btn:focus-visible', 'box-shadow') && hasDecl(rules, '.rdp-pick-btn:disabled', 'opacity', '.56')
    && hasDecl(rules, '.rdp-btn', 'height', '30px') && hasDecl(rules, '.rdp-btn:focus-visible', 'box-shadow') && hasDecl(rules, '.rdp-btn:disabled', 'opacity', '.44');
  const markersOk = rules.some((r) => r.selector === '.rdp-lineup .rdp-stage-row') && rules.some((r) => r.selector.split(',').some((s) => s.trim().endsWith('.rdp-effort-note')))
    && rules.some((r) => r.selector === '.rdp-topology-entry') && rules.some((r) => r.selector === '.rdp-context-main') && rules.some((r) => r.selector === '.rdp-verdict-dock');
  const forbiddenAbsent = !rules.some((r) => r.selector.includes('.rdp-bento-matrix')) && !rules.some((r) => /\.rdp-effort-btn\.is-(?:coupled|unsupported)/.test(r.selector));
  ok(styleNode && cssText === mod.__test.CSS() && rootOk && settingsRootOk && controlsOk && markersOk && forbiddenAbsent,
    '4B：单一插件样式标签仍注入完整 CSS；生成 CSS 的结构/状态校验保留根容器与设置根宽度、开关/选择器/按钮的选中-焦点-禁用契约、阵容编排与拓扑上下文/主层级裁决/设置轻入口规则，Bento 与失效 effort 状态样式缺席');
  cssCtx.cleanup();
}

console.log('前端 2A 边界自检：' + (ops - failures.length) + '/' + ops + ' 通过' + (failures.length ? '；失败：' + failures.join(' | ') : ''));
if (failures.length) process.exitCode = 1;
