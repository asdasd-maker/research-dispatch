// 第 2 批前端重构专项自检：桥接并发、控制器去重/轮询/裁决草稿与设置部分同步。
//   node test/client-refactor.selftest.mjs
import assert from 'node:assert/strict';
import { createBridge } from '../src/client/bridge.js';
import { createTopologyController } from '../src/client/topology-controller.js';
import { createSettingsController } from '../src/client/settings-controller.js';

let ops = 0;
const ok = (cond, name) => { ops += 1; assert.ok(cond, name); console.log('  ✓ ' + name); };
const tick = async (n = 12) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };

function makeRuntime() {
  const states = [];
  let cursor = 0;
  let effects = [];
  const React = {
    createElement() { throw new Error('controller hook must stay headless'); },
    useState(init) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
  };
  return {
    React,
    render(fn) { cursor = 0; effects = []; return { result: fn(), effects: effects.slice() }; },
  };
}

const httpJson = (body, init = {}) => ({
  ok: init.ok !== false,
  status: init.status || (init.ok === false ? 500 : 200),
  headers: { get: (k) => String(k).toLowerCase() === 'x-research-dispatch-bridge' ? '1' : '' },
  json: async () => body,
});

// 1) 双栈一致：RPC 与 HTTP 对执行者、拓扑快照、动作返回值语义一致。
{
  const execSnap = { version: '2.3.1', repoRoot: '/repo', seatsFile: 'dispatch/seats.json', seatsSha: 'sha-0', catalog: 'agy:m1', status: 'agy:1' };
  const swarmSnap = { repoRoot: '/repo', activeTopic: 'topic-a', activeWorkerCount: 1, ideas: [], stages: [], topics: [], graph: { nodes: [], edges: [] } };
  const actionSnap = { ...swarmSnap, activeTopic: 'topic-b', activeWorkerCount: 2 };
  const actionValue = { message: '已完成', snapshot: actionSnap };
  const rpc = { call: async (_channel, method) => {
    if (method === 'research-dispatch/executors') return { ok: true, value: execSnap };
    if (method === 'research-dispatch/swarm-state') return { ok: true, value: swarmSnap };
    if (method === 'research-dispatch/action') return { ok: true, value: actionValue };
    return { ok: false, error: { message: 'unknown' } };
  } };
  const http = async (url) => {
    if (url === '/api/research-dispatch/executors') return httpJson({ ok: true, value: execSnap });
    if (url === '/api/research-dispatch/swarm-state') return httpJson({ ok: true, value: swarmSnap });
    if (url === '/api/research-dispatch/action') return httpJson({ ok: true, bridge: 'research-dispatch', value: actionValue, snapshot: actionSnap });
    throw new Error('unexpected bridge path: ' + url);
  };
  const run = async (transport) => {
    const bridge = createBridge({ diag: {} });
    const exec = await bridge.fetchBridgeSnapshot(transport);
    const swarm = await bridge.fetchSwarmSnapshot({ repoRoot: '/repo', topic: 'topic-a' }, transport);
    const action = await bridge.postDispatchAction({ repoRoot: '/repo', topic: 'topic-a', kind: 'pool' }, transport);
    return { exec, swarm, action: { value: action.value, snapshot: action.snapshot }, snapshot: bridge.swarmSnapshot(), bridgeSnapshot: bridge.bridgeSnapshot() };
  };
  const viaRpc = await run(rpc);
  const viaHttp = await run(http);
  ok(JSON.stringify(viaRpc) === JSON.stringify(viaHttp) && viaRpc.action.snapshot.activeWorkerCount === 2,
    '双栈响应一致：RPC 与 HTTP 返回相同执行者/拓扑/动作值并落到同一快照');
}

// 2) 迟到响应：旧轮询晚于新轮询返回，不得覆盖最新拓扑。
{
  const bridge = createBridge({ diag: {} });
  const pending = [];
  const transport = () => new Promise((resolve) => pending.push(resolve));
  const oldPoll = bridge.fetchSwarmSnapshot({ repoRoot: '/repo', topic: 'old-topic' }, transport);
  const newPoll = bridge.fetchSwarmSnapshot({ repoRoot: '/repo', topic: 'new-topic' }, transport);
  pending[1](httpJson({ ok: true, value: { repoRoot: '/repo', activeTopic: 'new-topic', revTag: 'fresh-v2' } }));
  const fresh = await newPoll;
  pending[0](httpJson({ ok: true, value: { repoRoot: '/repo', activeTopic: 'old-topic', revTag: 'late-v1' } }));
  const stale = await oldPoll;
  ok(fresh && fresh.revTag === 'fresh-v2' && stale === null
    && bridge.swarmSnapshot().revTag === 'fresh-v2' && bridge.swarmSnapshot().activeTopic === 'new-topic',
    '迟到响应：新请求先落地后，旧请求返回 null 且共享快照保持 fresh-v2');
}

function topoSnapshot(verdict, verdictSha) {
  const briefSha = 'brief-sha-1';
  return {
    repoRoot: '/repo', activeTopic: 'topic-a', activeWorkerCount: 0, stages: [], topics: [{ id: 'topic-a', label: '课题 A', briefCount: 1 }], workspaces: [],
    ideas: [{ ideaId: 'idea_01', title: '方案甲', topic: 'topic-a', verdict, verdictSha, sha: briefSha, rawSha: briefSha }],
    graph: { focusStage: 'S4', focusIdeaId: 'idea_01', nodes: [{ id: 'gate:idea_01', kind: 'gate', inspect: { canVerdict: true, ideaId: 'idea_01', topic: 'topic-a', currentVerdict: verdict, sha: briefSha, verdictSha } }], edges: [] },
  };
}
function topoBridge(snap, post) {
  return {
    watchers: new Set(), connectionSeq: () => 0, swarmSnapshot: () => snap, bridgeSnapshot: () => null,
    connection: () => null, fetchSwarmSnapshot: async () => null,
    postDispatchAction: (...args) => post(...args),
    buildSwarmCtx: (obj, fb) => ({ repo: String((obj && obj.repoRoot) || (fb && fb.repoRoot) || ''), topic: String((obj && obj.topic) || (fb && fb.activeTopic) || '') }),
    isSwarmCtxCompatible: () => true,
  };
}
const humanIdeaCode = (id) => id;

// 3) 重复提交：同一上下文、同一动作尚未返回时，第二次调用不重复发 RPC。
{
  const runtime = makeRuntime();
  const snap = topoSnapshot('pending', '');
  let calls = 0; let resolvePost;
  const bridge = topoBridge(snap, () => {
    calls += 1;
    if (calls === 1) return new Promise((resolve) => { resolvePost = resolve; });
    return Promise.resolve({ ok: true, value: { message: '再次完成' }, snapshot: snap });
  });
  const { useTopologyController } = createTopologyController({ React: runtime.React, bridge, domain: { humanIdeaCode }, isDshProfilePath: () => false });
  const render = () => runtime.render(() => useTopologyController({ repoRoot: '/repo', embedded: true })).result;
  let h = render();
  h.runAction({ kind: 'pool' }, '汇总文献池…');
  h.runAction({ kind: 'pool' }, '汇总文献池…');
  ok(calls === 1, '重复提交：同一动作在途期间连续触发两次只发出一次请求');
  resolvePost({ ok: true, value: { message: '完成' }, snapshot: snap });
  await tick();
  h = render();
  ok(h.actionFeedback && h.actionFeedback.ok === true && h.busyMsg === '', '重复提交：动作返回后释放锁并展示完成反馈');
  h.runAction({ kind: 'pool' }, '再次汇总…');
  await tick();
  ok(calls === 2, '重复提交：上一动作结束后允许发起新的同型动作');
}

// 4) 隐藏页面轮询：隐藏时停表且跳过旧回调，恢复可见立即补拉并重启定时器。
{
  const prevDoc = globalThis.document;
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;
  try {
    const listeners = new Map();
    const doc = {
      hidden: false,
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { if (listeners.has(type)) listeners.get(type).delete(fn); },
      fire(type) { for (const fn of [...(listeners.get(type) || [])]) fn(); },
    };
    globalThis.document = doc;
    let timerId = 0; const timers = new Map();
    globalThis.setInterval = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms, cleared: false }); return id; };
    globalThis.clearInterval = (id) => { const timer = timers.get(id); if (timer) timer.cleared = true; };
    const activeTimers = () => [...timers.values()].filter((t) => !t.cleared);
    let loads = 0;
    const bridge = { watchers: new Set(), connectionSeq: () => 0, swarmSnapshot: () => null, bridgeSnapshot: () => null, connection: () => null, fetchSwarmSnapshot: async () => { loads += 1; return null; } };
    const runtime = makeRuntime();
    const { useTopologyController } = createTopologyController({ React: runtime.React, bridge, domain: { humanIdeaCode }, isDshProfilePath: () => false });
    const first = runtime.render(() => useTopologyController({ repoRoot: '/repo', embedded: true }));
    const cleanups = first.effects.map((fn) => fn());
    ok(loads === 1 && activeTimers().length === 1 && activeTimers()[0].ms === 5000, '隐藏页面轮询：挂载立即拉取一次并建立 5 秒空闲轮询');
    activeTimers()[0].fn();
    ok(loads === 2, '隐藏页面轮询：可见状态下定时回调正常刷新');
    doc.hidden = true;
    doc.fire('visibilitychange');
    const staleTick = timers.get(1).fn;
    staleTick();
    ok(activeTimers().length === 0 && loads === 2, '隐藏页面轮询：进入隐藏态清除定时器并拒绝已排队旧回调');
    doc.hidden = false;
    doc.fire('visibilitychange');
    ok(loads === 3 && activeTimers().length === 1, '隐藏页面轮询：恢复可见立即补拉一次并重建定时器');
    activeTimers()[0].fn();
    ok(loads === 4, '隐藏页面轮询：恢复后的新定时器继续刷新');
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
    ok(activeTimers().length === 0 && bridge.watchers.size === 0 && (listeners.get('visibilitychange') || new Set()).size === 0,
      '隐藏页面轮询：卸载时清除定时器、桥订阅与可见性监听');
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    globalThis.setInterval = prevSetInterval;
    globalThis.clearInterval = prevClearInterval;
  }
}

// 5) 裁决冲突：409/VERDICT_CHANGED 携带新快照立即更新盘面，保留草稿并要求显式重绑。
{
  const runtime = makeRuntime();
  const stale = topoSnapshot('pending', '');
  const fresh = topoSnapshot('revise', 'verdict-sha-2');
  let calls = 0; let rejectPost;
  const bridge = topoBridge(stale, () => { calls += 1; return new Promise((_resolve, reject) => { rejectPost = reject; }); });
  const { useTopologyController } = createTopologyController({ React: runtime.React, bridge, domain: { humanIdeaCode }, isDshProfilePath: () => false });
  const render = () => runtime.render(() => useTopologyController({ repoRoot: '/repo', embedded: true })).result;
  let h = render();
  ok(h.verdictTarget && h.verdictTarget.ideaId === 'idea_01' && h.verdictTarget.verdictSha === '' && h.hasDraftEdits === false,
    '裁决冲突：初始锚点来自当前盘面，空草稿无冲突');
  h.editVerdictNote('窗口 B 的草稿意见');
  h = render();
  h.chooseVerdict('go');
  h = render();
  ok(h.hasDraftEdits === true && h.draftAnchor.verdictSha === '' && h.draftAnchorConflict === false,
    '裁决冲突：编辑后草稿绑定初始工单/裁决版本');
  h.runAction({ kind: 'verdict', decision: 'go', expectedBriefSha: 'brief-sha-1', expectedVerdictSha: '' }, '确认 GO');
  rejectPost(Object.assign(new Error('裁决文件已被其它窗口修改'), { code: 'VERDICT_CHANGED', snapshot: fresh }));
  await tick();
  h = render();
  ok(calls === 1 && h.actionFeedback && h.actionFeedback.ok === false && h.actionFeedback.text.includes('其它窗口修改'),
    '裁决冲突：动作失败反馈保留宿主可读错误');
  ok(h.verdictTarget.currentVerdict === 'revise' && h.verdictTarget.verdictSha === 'verdict-sha-2',
    '裁决冲突：错误回包的新快照立即更新裁决状态与版本');
  ok(h.verdictNote === '窗口 B 的草稿意见' && h.hasDraftEdits === true && h.draftAnchorConflict === true && h.draftAnchor.verdictSha === '',
    '裁决冲突：新版本到达后保留用户草稿并点亮版本冲突');
  h.rebindVerdictDraft();
  h = render();
  ok(h.draftAnchorConflict === false && h.draftAnchor.verdictSha === 'verdict-sha-2' && h.verdictNote === '窗口 B 的草稿意见',
    '裁决冲突：用户显式重绑当前版本后解除冲突且不丢草稿');
}

// 6) 保存后部分同步：面板已写入但项目同步失败，保留 CAS 重试快照；resync 成功后才显示已保存。
{
  const runtime = makeRuntime();
  let desc = { ns: 'research-dispatch', revision: 1, user: {}, value: {
    repoRoot: '/repo', seatsFile: 'dispatch/seats.json', scoutCommand: 'codex', scoutModel: '', scoutEffort: '',
    divergeCommand: '', divergeModel: '', divergeEffort: '', divergeCount: '10', divergeUseDeadEnds: '',
    reviewVotes: '', noveltyCommand: '', noveltyModel: '', noveltyEffort: '',
  }, schema: {} };
  const fields = [{ key: 'scoutCommand', title: '文献调研工具', description: '', default: '' }];
  const writes = [];
  let written = false;
  const service = {
    watchers: new Set(),
    readDescriptor: async () => desc,
    writePatch: async (_ctx, patch, revision) => { writes.push({ patch, revision }); written = true; desc = { ...desc, revision: revision + 1, value: { ...desc.value, ...patch } }; return { ok: true }; },
  };
  const domain = { fieldsOf: () => fields, propsFromSchema: () => ({}), isBackendOutdated: () => false, panelCatalog: () => [], effectiveStatusOf: () => ({}), FALLBACK_FIELDS: fields };
  let bridgeSnap = { repoRoot: '/repo', seatsFile: 'dispatch/seats.json', seatsSha: 'sha-0', defaultRepoRoot: '/repo', lastSyncStatus: { seq: 1, ok: true } };
  const requests = [];
  const bridge = {
    watchers: new Set(), connectionSeq: () => 0, connection: () => null, swarmSnapshot: () => null,
    bridgeSnapshot: () => bridgeSnap, resolveRpcCaller: () => function rpcCaller() {}, resolveFetchFn: () => async function fetchFn() {},
    fetchBridgeSnapshot: async (_custom, body) => {
      requests.push({ ...(body || {}) });
      if (!body) return bridgeSnap;
      if (body.armCas) return { casArmed: true, casConflict: false, casToken: body.casToken, repoRoot: '/repo', seatsFile: 'dispatch/seats.json', seatsSha: body.expectedSeatsSha, lastSyncStatus: { seq: 1, ok: true } };
      if (body.resync) { bridgeSnap = { repoRoot: '/repo', seatsFile: 'dispatch/seats.json', seatsSha: 'sha-1', lastSyncStatus: { seq: 3, ok: true, casToken: body.casToken } }; return bridgeSnap; }
      if (!written) return bridgeSnap;
      bridgeSnap = { repoRoot: '/repo', seatsFile: 'dispatch/seats.json', seatsSha: 'sha-1', lastSyncStatus: { seq: 2, ok: false, reason: 'write-failed', error: '项目配置写入失败' } };
      return bridgeSnap;
    },
  };
  const { useSettingsController } = createSettingsController({ React: runtime.React, bridge, service, domain, isDshProfilePath: () => false, resolveDirectoryPicker: () => null });
  const render = () => runtime.render(() => useSettingsController({})).result;
  const initial = runtime.render(() => useSettingsController({}));
  for (const fn of initial.effects) fn();
  await tick();
  let h = render();
  h.updateField('scoutCommand', 'agy');
  h = render();
  ok(h.dirty === true && h.canRetrySync === false, '保存后部分同步：修改阵容字段后进入可保存脏态');
  h.save();
  await tick(24);
  h = render();
  ok(writes.length === 1 && writes[0].patch.scoutCommand === 'agy' && writes[0].revision === 1,
    '保存后部分同步：面板 update 携带原 revision 与最小 patch');
  const arm = requests.find((r) => r.armCas === true);
  ok(Boolean(arm) && arm.expectedSeatsSha === 'sha-0' && arm.changedKeys.includes('scoutCommand') && arm.expectedValues.scoutCommand === 'agy',
    '保存后部分同步：写入前按原 seatsSha 武装 CAS 并携带期望值');
  ok(h.phase === 'sync-failed:项目配置写入失败' && h.canRetrySync === true && h.dirty === false,
    '保存后部分同步：面板已提交但项目同步失败时展示失败并激活重试而非已保存');
  ok(!requests.some((r) => r.resync === true) && h.retrySync && !h.tracker,
    '保存后部分同步：首次失败后仅公开重试命令，未提前发起 resync 且不暴露内部 tracker');
  h.retrySync();
  await tick(24);
  h = render();
  const resync = requests.find((r) => r.resync === true);
  ok(writes.length === 1 && Boolean(resync) && resync.expectedSeatsSha === 'sha-0' && resync.casToken === arm.casToken && resync.changedKeys.includes('scoutCommand') && resync.panelValues.scoutCommand === 'agy',
    '保存后部分同步：重试仅走 resync 并原样携带 CAS 与变更面板值，不重复写设置');
  ok(h.phase === 'saved' && h.canRetrySync === false, '保存后部分同步：新 seq 同步成功后才转为已保存并清除重试态');

  // A project save is already committed to seats.json. Retry only the read,
  // never the legacy global settings or CAS writers.
  const scoped=makeRuntime();
  let current={...desc,revision:'p1'}, submitted=0, verified=false;
  const projectCalls=[];
  let scopedSnapshot={...bridgeSnap,seatsSha:'p1',projectLineup:{configured:true,diverge:{count:10}}};
  const project = createSettingsController({
    React:scoped.React, domain, isDshProfilePath:()=>false, resolveDirectoryPicker:()=>null,
    service:{watchers:new Set(),readDescriptor:async()=>current,
      writePatch:()=>assert.fail('global save attempted'),
      saveProject:async (patch,revision)=>{
        submitted++; assert.equal(revision,'p1');
        current={...current,value:{...current.value,...patch},revision:'p2'};
        return current;
      }},
    bridge:{...bridge,watchers:new Set(),bridgeSnapshot:()=>scopedSnapshot,fetchBridgeSnapshot:async(_custom,args)=>{
      projectCalls.push(args);
      if(submitted && !verified)return null;
      scopedSnapshot={...scopedSnapshot,seatsSha:current.revision};
      return scopedSnapshot;
    }}
  });
  const panel=()=>scoped.render(()=>project.useSettingsController({}));
  for(const effect of panel().effects)effect();
  await tick();
  assert.equal(panel().result.projLineup?.diverge.count,10);
  panel().result.updateField('scoutCommand','codex');
  panel().result.save();
  await tick();
  const waiting=panel().result;
  ok(submitted===1 && !waiting.dirty && waiting.canRetrySync && waiting.phase!=='saved',
    '本项目写入成功后读回丢失，可单独重试核对');
  assert.equal(waiting.projLineup,null,'unverified project version must hide obsolete lineup');
  verified=true;
  waiting.retrySync();await tick();
  ok(panel().result.phase==='saved' && panel().result.projLineup?.configured && submitted===1 && !projectCalls.some(p=>p?.armCas||p?.resync||p?.disarmCas),
    '项目重试只读回当前版本，不重复保存或调用旧版协议');
}

console.log('前端第 2 批专项自检通过：' + ops + ' 条断言。');
