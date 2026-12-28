// 第 4B 批专项自检：独立拓扑工作区、人工裁决形态、键盘画布、设置页轻入口与回退。
// 无浏览器、无真 React、无网络：直接加载单文件构建产物并渲染真实组件树。
import { bindSettingsView } from './tools/bound-host.mjs';
import fs from 'node:fs';
import { parseCssRules, rulesFor, declValue } from './tools/css-structure.mjs';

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
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
let reg = null;
globalThis.window = { __ModuleLoader__: { load: (r) => { reg = r; } } };
await import(new URL('../lib/client.js', import.meta.url).href);
const mod = reg.factory((id) => (id === 'react' ? fakeReact : (() => { throw new Error('unexpected require: ' + id); })()));

const fail = [];
let ops = 0;
const ok = (cond, msg) => { ops++; return cond ? console.log('  ✓ ' + msg) : (fail.push(msg), console.log('  ✗ ' + msg)); };
const tick = () => new Promise((r) => setImmediate(r));
const clone = (v) => JSON.parse(JSON.stringify(v));
const expand = (n) => {
  if (n === null || n === undefined || typeof n !== 'object') return n;
  if (Array.isArray(n)) return n.map(expand);
  if (typeof n.type === 'function') return expand(n.type(n.props || {}));
  return { ...n, props: { ...(n.props || {}), children: expand((n.props || {}).children) } };
};
const textOf = (n) => {
  if (n === null || n === undefined || n === false || n === true) return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(textOf).join('');
  if (typeof n.type === 'function') return textOf(n.type(n.props || {}));
  return n.props ? textOf(n.props.children) : '';
};
const findAll = (root, pred) => {
  const out = [];
  (function scan(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(scan); return; }
    if (pred(n)) out.push(n);
    if (n.props) scan(n.props.children);
  })(root);
  return out;
};
const byClass = (root, name) => findAll(root, (n) => String((n.props || {}).className || '').split(/\s+/).includes(name));
const buttonText = (b) => textOf((b.props || {}).children);

function renderStudio(snapshot, fresh = true) {
  if (fresh) { hookState.length = 0; pendingEffects = []; }
  mod.__test.setSwarmSnapshot(snapshot);
  hookCursor = 0;
  pendingEffects = [];
  return expand(mod.__test.SwarmStudio({ repoRoot: snapshot.repoRoot, embedded: false }));
}
function rerenderStudio(snapshot) {
  hookCursor = 0;
  pendingEffects = [];
  return expand(mod.__test.SwarmStudio({ repoRoot: snapshot.repoRoot, embedded: false }));
}

const dims = { novelty: 4.5, feasibility: 4, baseline_fit: 4.5, impl_cost: 4, expected_gain: 4.3 };
const baseSnapshot = {
  ok: true, repoRoot: '/repo/demo', repoName: 'demo', initialized: true, hasSeats: true,
  activeTopic: 'topic-a', activeWorkerCount: 1, pendingVerdictCount: 1,
  topics: [
    { id: 'topic-a', label: '主题 A', archived: false, briefCount: 2, rawCount: 1 },
    { id: 'archive/old', label: '旧课题', archived: true, briefCount: 3, rawCount: 0 },
  ],
  stages: [
    { id: 'S4', code: 'S4', title: '多票盲审', badge: '1 运行中', status: 'working' },
    { id: 'S5', code: 'S5', title: '人类拍板', badge: '1 待拍板', status: 'pending' },
  ],
  ideas: [
    { ideaId: 'idea_01', rank: 1, title: '配对熵门控剪枝', meanScore25: 21.3, voteCount: 3, verdict: 'pending' },
    { ideaId: 'idea_02', rank: 2, title: '分层 Token 预算校准', meanScore25: 19.5, voteCount: 3, verdict: 'revise' },
  ],
  graph: {
    focusStage: 'S4', focusIdeaId: 'idea_01',
    nodes: [
      {
        id: 'gate-a', x: 848, y: 255, kind: 'gate', title: '人工闸门 A', subtitle: '方案 1 · 待裁决', badge: '待裁决', status: 'pending',
        inspect: {
          title: '方案 1 · 配对熵门控剪枝', kindLabel: '人类拍板', canVerdict: true, ideaId: 'idea_01', topic: 'topic-a',
          currentVerdict: 'pending', sha: 'aaaaaaaaaaaa', verdictSha: '', preview: '已有评审摘要 A：主读数接近门槛，需人工确认。', dims,
        },
      },
      {
        id: 'w-1', x: 590, y: 150, kind: 'worker', seat: 'codex', title: '评审 1', subtitle: 'gpt-5', badge: '22/25 · GO', status: 'done',
        inspect: { title: '盲审 Worker：codex', kindLabel: '盲审', dims, preview: 'WORKER_PREVIEW', pushedInputs: [{ label: '唯一工单', rel: 'ideas/topic-a/briefs/idea_01.md', sha: '1234567890ab' }] },
      },
      { id: 'w-2', x: 590, y: 330, kind: 'worker', seat: 'claude', title: '评审 2', subtitle: 'claude-sonnet-4-5', badge: '21/25 · GO', status: 'working', startedAt: Date.now() - 2000 },
      {
        id: 'gate-b', x: 848, y: 420, kind: 'gate', title: '人工闸门 B', subtitle: '方案 2 · 待修订', badge: 'REVISE', status: 'done',
        inspect: {
          title: '方案 2 · 分层 Token 预算校准', kindLabel: '人类拍板', canVerdict: true, ideaId: 'idea_02', topic: 'topic-a',
          currentVerdict: 'revise', sha: 'bbbbbbbbbbbb', verdictSha: 'cccccccccccc', preview: '已有评审摘要 B：需要补齐预算消融。', dims,
        },
      },
    ],
    edges: [
      { id: 'e1', from: 'w-1', to: 'gate-a', status: 'done' },
      { id: 'e2', from: 'w-1', to: 'gate-b', status: 'ready' },
    ],
  },
};

// 1) 无可裁决目标：不渲染任何可操作裁决控件，只给下一步原因。
const noTarget = clone(baseSnapshot);
noTarget.ideas = [];
noTarget.pendingVerdictCount = 0;
noTarget.activeWorkerCount = 0;
noTarget.graph.nodes = [{
  id: 'gate-empty', x: 848, y: 255, kind: 'gate', title: '人类裁决', subtitle: '等待人类拍板', badge: '待拍板', status: 'ready',
  inspect: { title: '人类裁决', kindLabel: '人类拍板', canVerdict: false, ideaId: '', currentVerdict: 'pending', preview: '' },
}];
noTarget.graph.edges = [];
{
  const tree = renderStudio(noTarget, true);
  const actionButtons = findAll(tree, (n) => n.type === 'button' && (String(n.props.className || '').includes('rdp-vbtn') || /确认|GO 立项|REVISE 修订|KILL 淘汰/.test(buttonText(n))));
  const empty = byClass(tree, 'rdp-verdict-empty');
  ok(byClass(tree, 'rdp-verdict-dock').length === 0 && actionButtons.length === 0,
    '4B：没有可裁决目标时不渲染裁决面板、GO/REVISE/KILL 或确认按钮，避免看似可点的无效动作');
  ok(empty.length === 1 && textOf(empty[0]).includes('当前还没有可提交裁决') && textOf(empty[0]).includes('下一步'),
    '4B：无可裁决节点时给出明确的下一步说明（先补齐候选/盲审/人工闸门）');
  const body = byClass(tree, 'rdp-swarm-body')[0];
  const bodyKids = [].concat(body.props.children || []).flat(Infinity).filter((x) => x && typeof x === 'object');
  const rightRail = byClass(body, 'rdp-right-rail')[0];
  const railKids = [].concat(rightRail.props.children || []).flat(Infinity).filter((x) => x && typeof x === 'object');
  const workbenchKids = [].concat(bodyKids[0].props.children || []).flat(Infinity).filter((x) => x && typeof x === 'object');
  ok(byClass(bodyKids[0], 'rdp-workbench').length === 1 && byClass(workbenchKids[0], 'rdp-canvas-card').length === 1
    && byClass(workbenchKids[1], 'rdp-bottom-drawer').length === 1
    && byClass(bodyKids[1], 'rdp-right-rail').length === 1 && byClass(railKids[0], 'rdp-verdict-empty-wrap').length > 0 && railKids.length === 1,
    '方向 A 构图：左侧工作台为画布+底部节点抽屉；无目标时右栏只给无容器说明，不伪造空检视器或裁决动作');
}

// 2) 有目标时只渲染当前目标的一整套动作；版本与摘要随目标变化。
let tree = renderStudio(baseSnapshot, true);
{
  const docks = byClass(tree, 'rdp-verdict-dock');
  const optionButtons = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').includes('rdp-vbtn'));
  const confirm = findAll(tree, (n) => n.type === 'button' && buttonText(n) === '请先选择裁决');
  ok(confirm[0]?.props.disabled && optionButtons.every(x=>x.props['aria-pressed']==='false'),'A15 不预选 GO，未选择不能提交');
  const dockText = textOf(docks[0]);
  ok(docks.length === 1 && docks[0].props['data-verdict-idea'] === 'idea_01'
    && optionButtons.length === 3 && optionButtons.map(buttonText).join('|') === 'GO 立项|REVISE 修订|KILL 淘汰'
    && confirm.length === 1,
    '4B：有可裁决目标时只出现当前目标的一套 GO／REVISE／KILL 与确认动作');
  const drawerText = textOf(byClass(tree, 'rdp-bottom-drawer')[0]);
  ok(dockText.includes('配对熵门控剪枝') && dockText.includes('方案版本') && dockText.includes('aaaaaaaa')
    && dockText.includes('当前裁决') && dockText.includes('待裁决') && dockText.includes('裁决版本')
    && drawerText.includes('已有评审摘要 A'),
    '方向 A：右栏显示目标想法、当前裁决与方案/裁决版本；已有摘要进入画布底部的节点检视抽屉');
}

// 2a) 研究台构图：画布为主体，右栏合并裁决+检视器；主读数放大，候选默认只看当前一名。
{
  tree = renderStudio(baseSnapshot, true);
  const body = byClass(tree, 'rdp-swarm-body')[0];
  const bodyKids = [].concat(body.props.children || []).flat(Infinity).filter((x) => x && typeof x === 'object');
  const rail = byClass(tree, 'rdp-right-rail')[0];
  const bigScore = byClass(rail, 'rdp-verdict-big-score')[0];
  ok(byClass(bodyKids[0], 'rdp-workbench').length === 1 && byClass(bodyKids[1], 'rdp-right-rail').length === 1
    && byClass(rail, 'rdp-verdict-dock').length === 1 && byClass(rail, 'rdp-side-evidence').length === 1
    && byClass(byClass(rail, 'rdp-side-evidence')[0], 'rdp-dim-row').length === 5
    && bigScore && textOf(bigScore).includes('21.3') && textOf(bigScore).includes('/ 25')
    && byClass(rail, 'rdp-verdict-kv').length === 1,
    '方向 A：左侧画布为第一视觉主体，右栏同时承载人类裁决与五维证据，主读数放大到 30px 读数行');
  const mainChips = byClass(tree, 'rdp-idea-chip');
  const candBtn = byClass(tree, 'rdp-cand-btn')[0];
  ok(mainChips.length === 1 && candBtn && candBtn.props['aria-expanded'] === 'false'
    && textOf(candBtn).includes('候选') && textOf(candBtn).includes('方案 1'),
    '方向 A：顶栏候选选择器默认只显示“候选 · 方案 N”与展开箭头，其余候选收起');
  candBtn.props.onClick();
  tree = rerenderStudio(baseSnapshot);
  const options = byClass(tree, 'rdp-idea-option');
  const candAfter = byClass(tree, 'rdp-cand-btn')[0];
  ok(options.length === 1 && candAfter.props['aria-expanded'] === 'true' && byClass(tree, 'rdp-ideas-more').length === 1,
    '方向 A：点击候选选择器后才展开其余候选，保留真实候选切换入口');
}

// 2b) 审美修复回归：摘要结构化去日志感、画布状态令牌化、窄屏画布可读。
{
  const summarySnap = clone(baseSnapshot);
  summarySnap.graph.nodes[0].inspect.preview = '# 评审汇总摘录（idea_01）\n- codex (gpt-5): 22/25 [GO]\n- claude (claude-sonnet-4-5): 21/25 [GO]';
  const summaryTree = renderStudio(summarySnap, true);
  const summaryText = textOf(byClass(summaryTree, 'rdp-quote')[0]);
  ok(!summaryText.includes('#') && !summaryText.includes('idea_') && !summaryText.includes('- codex')
    && summaryText.includes('评审汇总摘录') && summaryText.includes('codex (gpt-5): 22/25 [GO]')
    && byClass(summaryTree, 'rdp-quote').length === 1,
    '方向 A：已有摘要位于底部检视抽屉的引文块，去掉原始 Markdown 标记与内部 idea 编号，不再像日志粘贴');
  tree = renderStudio(baseSnapshot, true);
  const toneOf = (id) => byClass(byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === id), 'tone-active').length > 0 ? 'active'
    : (byClass(byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === id), 'tone-success').length > 0 ? 'success'
      : (byClass(byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === id), 'tone-warn').length > 0 ? 'warn' : 'muted'));
  const canvasSrc = fs.readFileSync(new URL('../src/client/ui/topology/canvas.js', import.meta.url), 'utf8');
  ok(toneOf('w-2') === 'active' && toneOf('w-1') === 'success' && toneOf('gate-a') === 'warn'
    && !canvasSrc.includes('nodeAccentColor') && canvasSrc.includes('stroke: "currentColor"') && canvasSrc.includes('fill: "var(--rdp-node-accent,currentColor)"'),
    '审美修复：画布节点只按运行/完成/待处理/失败状态着语义色，席位色退出，颜色改由 CSS 令牌跟随深色主题');
  const builtRules = parseCssRules(mod.__test.CSS());
  const dimFillRules = rulesFor(builtRules, '.rdp-dim-fill');
  const dimFillNeutral = dimFillRules.length > 0 && dimFillRules.every((r) => r.decls.every((d) => !/brand-primary|--v4-accent/.test(d.value)));
  const toneActiveAccent = rulesFor(builtRules, '.rdp-gnode.tone-active').some((r) => r.decls.some((d) => d.prop === '--rdp-node-accent' && /var\(--v4-accent/.test(d.value)));
  const stageCardRules = rulesFor(builtRules, '.rdp-stage-card');
  const stageCardOk = stageCardRules.some((r) => declValue(r, 'display') === 'flex')
    && stageCardRules.some((r) => /^1px solid var\(--dsw-alias-border-l2/.test(String(declValue(r, 'border-top') || '')));
  const vtagRule = rulesFor(builtRules, '.rdp-idea-chip .rdp-vtag')[0];
  const vtagOk = !!vtagRule && declValue(vtagRule, 'padding') === '0' && declValue(vtagRule, 'border-radius') === '0' && declValue(vtagRule, 'background') === 'transparent';
  ok(dimFillNeutral && toneActiveAccent && stageCardOk && vtagOk,
    '审美修复：五维评分条改中性色，阶段轨去等权圆角卡改发丝线序列，候选内嵌裁决标签去胶囊底色（生成 CSS 结构校验）');
  const pageTree = renderStudio(baseSnapshot, true);
  const pagerButtons = byClass(pageTree, 'rdp-col-page');
  const canvasViewportOk = rulesFor(builtRules, '.rdp-canvas-viewport').some((r) => declValue(r, 'overflow-x') === 'auto' && declValue(r, 'overflow-y') === 'hidden' && declValue(r, 'touch-action') === 'pan-x pan-y');
  const svgSizeOk = rulesFor(builtRules, '.rdp-svg').some((r) => declValue(r, 'min-height') === '0' && declValue(r, 'min-width') === '980px');
  const pagerCssOk = rulesFor(builtRules, '.rdp-canvas-col-pager').some((r) => declValue(r, 'display') === 'inline-flex');
  const noStretchBlank = !rulesFor(builtRules, '.rdp-svg').some((r) => declValue(r, 'min-height') === '360px');
  ok(canvasViewportOk && svgSizeOk && pagerCssOk && noStretchBlank
    && pagerButtons.length === 4 && pagerButtons.map(buttonText).join('|') === '输入源|派工|任务|裁决',
    '研究台构图：390px 窄屏画布保留可读比例，图例换成输入源/派工/任务/裁决四列定位按钮，去掉硬撑高度空白');
}

// 3) SVG 节点键盘语义：Tab 可达、Enter/Space 走既有 selectNode，当前选中不只靠颜色。
{
  const nodes = byClass(tree, 'rdp-gnode');
  const gateB = nodes.find((n) => n.props['data-node-id'] === 'gate-b');
  ok(nodes.length === 4 && nodes.every((n) => n.props.role === 'button' && n.props.tabIndex === 0 && typeof n.props['aria-label'] === 'string' && n.props['aria-label'].length > 0)
    && nodes.every((n) => n.props['aria-pressed'] === 'true' || n.props['aria-pressed'] === 'false')
    && gateB && gateB.props['aria-label'].includes('人工闸门 B') && gateB.props['aria-label'].includes('方案 2') && gateB.props['aria-label'].includes('REVISE'),
    '4B：全部工艺节点与人工闸门都有 role=button、tabIndex=0、可访问名称与 aria-pressed，Tab 顺序可遍历并离开画布到缩放栏');
  let prevented = false;
  gateB.props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true; } });
  tree = rerenderStudio(baseSnapshot);
  const selectedB = byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === 'gate-b');
  const dockB = byClass(tree, 'rdp-verdict-dock')[0];
  ok(prevented && selectedB.props['aria-pressed'] === 'true' && textOf(selectedB).includes('当前选中')
    && dockB.props['data-verdict-idea'] === 'idea_02' && textOf(byClass(tree, 'rdp-bottom-drawer')[0]).includes('已有评审摘要 B') && textOf(dockB).includes('bbbbbbbb'),
    '4B：节点聚焦后 Enter 选择人工闸门（走既有 selectNode），选中态有文字+aria-pressed，裁决区切到该目标版本');
  const activeCand = byClass(tree, 'rdp-cand-btn')[0];
  ok(!!activeCand && textOf(activeCand).includes('候选') && textOf(activeCand).includes('方案 2') && !textOf(activeCand).includes('方案 1'),
    '审美修复：画布选中另一人工闸门时，候选条“当前”高亮跟随裁决目标，避免同时出现两个当前候选');
  const worker = byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === 'w-1');
  worker.props.onKeyDown({ key: ' ', preventDefault() {} });
  tree = rerenderStudio(baseSnapshot);
  const selectedWorker = byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === 'w-1');
  ok(selectedWorker.props['aria-pressed'] === 'true' && textOf(byClass(tree, 'rdp-drawer')[0]).includes('盲审 Worker：codex')
    && findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').includes('rdp-vbtn')).length === 3,
    '4B：节点聚焦后 Space 选择工艺节点并切换检视器，人工裁决仍只有当前目标的一套控件');
}

// 4) 画布 +/−/0 复用既有缩放与复位；Ctrl 组合键不处理。
{
  const svgOf = (tr) => byClass(tr, 'rdp-svg')[0];
  const pctOf = (tr) => textOf(byClass(tr, 'rdp-zoom-pct')[0]);
  const transformOf = (tr) => byClass(tr, 'rdp-svg-stage')[0].props.transform;
  let svg = svgOf(tree);
  ok(svg.props.role === 'group' && svg.props.tabIndex === 0 && typeof svg.props.onKeyDown === 'function' && svg.props['aria-label'].includes('加号'),
    '4B：画布本身可聚焦为命名分组，并明确提示 +／−／0 键盘操作');
  let prevented = false;
  svg.props.onKeyDown({ key: '+', preventDefault() { prevented = true; } });
  tree = rerenderStudio(baseSnapshot);
  ok(prevented && pctOf(tree) === '115%' && transformOf(tree).includes('scale(1.15)'),
    '4B：画布聚焦时按 + 复用既有缩放动作到 115%');
  svgOf(tree).props.onKeyDown({ key: '-', preventDefault() {} });
  tree = rerenderStudio(baseSnapshot);
  ok(pctOf(tree) === '100%' && transformOf(tree).includes('translate(490,260) scale(1)'),
    '4B：画布聚焦时按 − 复用既有缩放动作回到 100%');
  svgOf(tree).props.onKeyDown({ key: '+', preventDefault() {} });
  tree = rerenderStudio(baseSnapshot);
  svgOf(tree).props.onKeyDown({ key: '0', preventDefault() {} });
  tree = rerenderStudio(baseSnapshot);
  ok(pctOf(tree) === '100%' && transformOf(tree).includes('translate(490,260) scale(1)'),
    '4B：画布聚焦时按 0 复用既有 resetViewport，缩放和平移一并复位');
  svgOf(tree).props.onKeyDown({ key: '+', ctrlKey: true, preventDefault() {} });
  tree = rerenderStudio(baseSnapshot);
  ok(pctOf(tree) === '100%', '4B：带 Ctrl 的 + 不拦截浏览器快捷键，画布缩放保持不变');
}

// 5) 指针取消释放拖拽；取消后的移动不再改变视口。
{
  let vp = byClass(tree, 'rdp-canvas-viewport')[0];
  vp.props.onPointerDown({ button: 0, pointerId: 1, clientX: 100, clientY: 120, target: { closest: () => null } });
  tree = rerenderStudio(baseSnapshot);
  const panning = byClass(tree, 'rdp-canvas-viewport')[0].props.className.includes('is-panning');
  byClass(tree, 'rdp-canvas-viewport')[0].props.onPointerMove({ clientX: 140, clientY: 145 });
  tree = rerenderStudio(baseSnapshot);
  const movedBeforeCancel = byClass(tree, 'rdp-svg-stage')[0].props.transform.includes('translate(530,285)');
  byClass(tree, 'rdp-canvas-viewport')[0].props.onPointerCancel({});
  tree = rerenderStudio(baseSnapshot);
  const canceled = !byClass(tree, 'rdp-canvas-viewport')[0].props.className.includes('is-panning');
  byClass(tree, 'rdp-canvas-viewport')[0].props.onPointerMove({ clientX: 240, clientY: 245 });
  tree = rerenderStudio(baseSnapshot);
  const stayed = byClass(tree, 'rdp-svg-stage')[0].props.transform.includes('translate(530,285)');
  ok(panning && movedBeforeCancel && canceled && stayed,
    '4B：背景拖拽仍平移；pointercancel 释放 is-panning，后续指针移动不再改变视口');
}

// 6) 草稿绑定与版本变化：保留备注，禁止误提交，显式重绑后才恢复确认。
{
  tree = renderStudio(baseSnapshot, true);
  const note = '保留草稿：先补充分层预算消融，再决定是否 GO。';
  findAll(tree,n=>n.type==='button' && buttonText(n)==='REVISE 修订')[0].props.onClick();
  byClass(tree, 'rdp-textarea')[0].props.onChange({ target: { value: note } });
  tree = rerenderStudio(baseSnapshot);
  const gateB = byClass(tree, 'rdp-gnode').find((n) => n.props['data-node-id'] === 'gate-b');
  gateB.props.onKeyDown({ key: 'Enter', preventDefault() {} });
  tree = rerenderStudio(baseSnapshot);
  const dock = byClass(tree, 'rdp-verdict-dock')[0];
  const conflict = byClass(tree, 'rdp-verdict-conflict')[0];
  const textarea = byClass(tree, 'rdp-textarea')[0];
  const confirm = findAll(tree, (n) => n.type === 'button' && buttonText(n).includes('确认 '))[0];
  const rebind = findAll(tree, (n) => n.type === 'button' && buttonText(n) === '确认绑定当前版本')[0];
  ok(conflict && textOf(conflict).includes('草稿已保留') && textOf(conflict).includes('原绑定') && textOf(conflict).includes('方案 1')
    && textOf(conflict).includes('当前目标') && textOf(conflict).includes('方案 2'),
    '4B：目标工单/版本变化时显示原绑定与当前目标，明确要求核对后显式重绑');
  ok(textarea.props.value === note && textarea.props.disabled !== true && confirm.props.disabled === true && dock.props['aria-busy'] === 'false',
    '4B：冲突时保留草稿原文并禁用确认按钮，防止把旧版本意见误提交到新目标');
  rebind.props.onClick();
  tree = rerenderStudio(baseSnapshot);
  const afterRebind = byClass(tree, 'rdp-verdict-dock')[0];
  const confirmAfter = findAll(tree, (n) => n.type === 'button' && buttonText(n).includes('确认 '))[0];
  ok(byClass(tree, 'rdp-verdict-conflict').length === 0 && byClass(tree, 'rdp-textarea')[0].props.value === note
    && confirmAfter.props.disabled !== true && textOf(afterRebind).includes('方案版本') && textOf(afterRebind).includes('bbbbbbbb'),
    '4B：显式确认绑定当前版本后保留草稿、解除拦截并以新目标版本允许提交');
}

// 7) 忙碌态：提交中禁用重复裁决/备注/禁入开关与确认，草稿仍可见，状态文案说明在等什么。
{
  tree = renderStudio(baseSnapshot, true);
  const note = '主读数已越过 2σ，批准进入契约冻结。';
  byClass(tree, 'rdp-textarea')[0].props.onChange({ target: { value: note } });
  tree = rerenderStudio(baseSnapshot);
  findAll(tree, (n) => n.type === 'button' && buttonText(n).includes('KILL'))[0].props.onClick();
  tree = rerenderStudio(baseSnapshot);
  globalThis.__DSH_TRANSPORT__ = { fetch: () => new Promise(() => {}) };
  const confirm = findAll(tree, (n) => n.type === 'button' && buttonText(n).includes('确认 '))[0];
  confirm.props.onClick();
  tree = rerenderStudio(baseSnapshot);
  delete globalThis.__DSH_TRANSPORT__;
  const dock = byClass(tree, 'rdp-verdict-dock')[0];
  const optionButtons = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').includes('rdp-vbtn'));
  const confirmBusy = findAll(tree, (n) => n.type === 'button' && buttonText(n).includes('提交中'))[0];
  const textarea = byClass(tree, 'rdp-textarea')[0];
  const deadendSwitch = findAll(tree, (n) => n.type === 'button' && n.props.role === 'switch')[0];
  ok(dock.props['aria-busy'] === 'true' && optionButtons.length === 3 && optionButtons.every((b) => b.props.disabled === true)
    && textarea.props.disabled === true && textarea.props.value === note && !!deadendSwitch && deadendSwitch.props.disabled === true
    && confirmBusy && confirmBusy.props.disabled === true && textOf(dock).includes('正在写入人类裁决')
    && textOf(dock).includes('已禁用重复提交与裁决编辑'),
    '4B：提交中所有裁决动作、备注与死胡同开关禁用并显示忙碌文案；草稿未丢失、重复提交被拦截');
}

// 8) 设置页入口：宿主支持时只显示摘要+轻入口并调用 openView('research-swarm','')；不支持时保留可用嵌入回退。
let pendingDispose = null;
async function mountSettings(canOpen, slotProps = {}) {
  // 与真实 ctx.effect 生命周期一致：重新挂载前释放上一次 apply 的订阅，避免假 React 的全局 hook 数组被旧回调污染。
  if (pendingDispose) { try { pendingDispose(); } catch { /* 忽略 */ } pendingDispose = null; }
  hookState.length = 0; hookCursor = 0; pendingEffects = [];
  let registered = null;
  const opened = { ctx: null, slot: null };
  bindSettingsView(mod,{
    effect: (fn) => { pendingDispose = fn(); },
    slots: { inject: (n, fn) => { registered = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
    get: (name) => {
      if (name === 'conversationView' && canOpen) return { openView: (id, sub) => { opened.ctx = { id, sub }; } };
      return undefined;
    },
    remote: {
      settings: {
        describe: async () => ({
          ok: true,
          value: { namespaces: [{ ns: 'research-dispatch', revision: 1, user: {}, value: { repoRoot: '/repo/demo' }, schema: { uid: 1, refs: {} } }] },
        }),
        update: async () => ({ ok: true }),
      },
    },
  });
  mod.__test.setSwarmSnapshot({ ...clone(baseSnapshot), repoRoot: '/repo/demo' });
  hookCursor = 0; pendingEffects = [];
  let page = expand(registered.comp(slotProps));
  for (const fn of pendingEffects.slice()) { try { fn(); } catch { /* 忽略 */ } }
  await tick(); await tick();
  hookCursor = 0; pendingEffects = [];
  page = expand(registered.comp(slotProps));
  for (const fn of pendingEffects.slice()) { try { fn(); } catch { /* 忽略 */ } }
  await tick(); await tick();
  hookCursor = 0; pendingEffects = [];
  page = expand(registered.comp(slotProps));
  return { page, opened };
}
{
  const { page, opened } = await mountSettings(true);
  const openButtons = findAll(page, (n) => n.type === 'button' && buttonText(n).includes('打开科研拓扑'));
  const pageText = textOf(page);
  ok(openButtons.length === 1 && byClass(page, 'rdp-gnode').length === 0 && byClass(page, 'rdp-canvas-viewport').length === 0
    && !findAll(page, (n) => n.type === 'button' && n.props.role === 'tab' && buttonText(n).includes('科研拓扑')).length,
    '4B：宿主支持打开时，设置页阵容编排只显示一张状态摘要与「打开科研拓扑」轻入口，不再复制可交互画布或页签');
  openButtons[0].props.onClick();
  ok(opened.ctx && opened.ctx.id === 'research-swarm' && opened.ctx.sub === '' && byClass(page, 'rdp-topology-entry').length === 1
    && pageText.includes('等待你裁决') && pageText.includes('当前阶段'),
    '4B：轻入口经宿主 conversationView.openView("research-swarm","") 打开同一全屏视图，摘要能直接回答是否有待裁决事项');
}
{
  const { page, opened } = await mountSettings(true, { openView: (id, sub) => { opened.slot = { id, sub }; } });
  const button = findAll(page, (n) => n.type === 'button' && buttonText(n).includes('打开科研拓扑'))[0];
  button.props.onClick();
  ok(opened.slot && opened.slot.id === 'research-swarm' && opened.slot.sub === '' && !opened.ctx,
    '4B：slotProps.openView 可用时优先使用它，不绕过宿主已提供的槽位能力');
}
{
  const { page } = await mountSettings(false);
  const pageText = textOf(page);
  ok(!findAll(page, (n) => n.type === 'button' && buttonText(n).includes('打开科研拓扑')).length
    && pageText.includes('当前宿主未提供独立工作区入口') && pageText.includes('嵌入回退')
    && byClass(page, 'rdp-canvas-viewport').length === 1 && byClass(page, 'rdp-gnode').length >= 4
    && byClass(page, 'rdp-verdict-dock').length === 1,
    '4B：宿主不提供打开能力时不出现无响应按钮，保留明确说明且可交互、可裁决的嵌入拓扑回退');
}

// 9) 源码边界：键盘只绑画布/节点，不向 window/document 注册全局按键劫持。
{
  const dir = new URL('../src/client/ui/topology/', import.meta.url);
  const files = (await fs.promises.readdir(dir)).filter((name) => name.endsWith('.js'));
  const combined = (await Promise.all([
    fs.promises.readFile(new URL('../src/client/ui/topology-view.js', import.meta.url), 'utf8'),
    ...files.map((name) => fs.promises.readFile(new URL(name, dir), 'utf8')),
  ])).join('\n');
  ok(!/(?:window|document)\.addEventListener\(\s*['"]key(?:down|press|up)['"]/.test(combined)
    && combined.includes('onKeyDown: onCanvasKeyDown') && combined.includes('onKeyDown: (e) => onNodeKeyDown'),
    '4B：+／−／0 与 Enter/Space 只绑定在画布/节点自身，不注册 window/document 全局键盘监听');
}


// 10) 第 4C 批收口断言：非嵌入窄屏顶栏有且只有一套可见阶段轨 + 嵌入回退不渲染窄屏顶栏轨 + 主题跟随/覆盖优先级。
{
  const fullStages = ['S0','S1','S2','S3','S4','S4.5','S5','S6'].map((id, i) => ({
    id, code: id, title: '阶段' + i, status: i === 4 ? 'working' : 'ready', badge: 'B' + id,
  }));
  const snapFull = clone(baseSnapshot);
  snapFull.stages = fullStages;
  const nonEmbedded = renderStudio(snapFull, true);
  const wraps = byClass(nonEmbedded, 'rdp-topbar-stage-wrap');
  const embeddedTopbarRails = byClass(nonEmbedded, 'rdp-stage-rail-embedded');
  const narrowTabs = wraps.length === 1 ? findAll(wraps[0], (n) => n.type === 'button' && n.props.role === 'tab') : [];
  ok(wraps.length === 1 && narrowTabs.length === 8 && embeddedTopbarRails.length === 0 && byClass(nonEmbedded, 'rdp-studio-rail').length === 1
    && narrowTabs.every((t) => t.props.tabIndex !== -1 && typeof t.props.onClick === 'function')
    && narrowTabs[4].props['aria-selected'] === 'true' && textOf(narrowTabs[4]).includes('S4'),
    '4C：非嵌入全屏拓扑渲染顶栏紧凑阶段轨（8 个可 Tab 到达的 tab、选中态 aria-selected 正确），与左栏由 CSS display 互斥可见');
  const css4c = mod.__test.CSS();
  ok(/\.rdp-topbar-stage-wrap\{display:none\}/.test(css4c)
    && /@media \(max-width:900px\)/.test(css4c)
    && css4c.includes('.rdp-topbar-stage-wrap .rdp-rail{display:flex;flex-direction:row')
    && css4c.includes('.rdp-swarm-shell.rdp-v4-studio:not(.is-embedded) .rdp-studio-rail{display:none}'),
    '4C：CSS 保证 >900px 仅左栏阶段轨可见、≤900px 仅顶栏阶段轨可见，同一时刻不会两套同时进入键盘 Tab');
  // Render TopologyView directly with a selectStage spy to prove narrow topbar buttons wire to the exact same callback
  // (curStage in SwarmStudio prefers backend graph.focusStage, so clicking without a server echo keeps S4 by design).
  let calledStage = null;
  const props = {
    embedded: false, stages: fullStages, curStage: 'S4', ideas: snapFull.ideas, topics: snapFull.topics || [],
    workspaces: [], nodeList: snapFull.graph.nodes, edgeList: snapFull.graph.edges, nodeById: {}, selectedNode: null,
    inspect: null, curIdeaId: 'idea_01', activeWorkers: 0, verdictTarget: null, snap: snapFull, topic: 'topic-a',
    inspectorTab: 'preview', verdictChoice: 'go', verdictNote: '', appendDeadEnd: false, deadEndSummary: '', draftAnchor: null,
    busyMsg: '', actionFeedback: null, effectiveReqRoot: '/repo/demo', loadSnapshot() {}, runAction() {},
    selectStage: (id) => { calledStage = id; }, selectTopic() {}, selectWorkspace() {}, selectIdea() {}, selectNode() {},
    selectInspectorTab() {}, chooseVerdict() {}, editVerdictNote() {}, setDeadEndEnabled() {}, editDeadEndSummary() {},
    clearVerdictDraft() {}, rebindVerdictDraft() {}, reportVerdictConflict() {}, onSelectRepoRoot() {},
  };
  // Find TopologyView function via ConversationSwarmView? Instead use SwarmStudio tree and check the narrow tab's onClick === closure of selectStage:
  // We already know narrowTabs map StageRail(selectStage). Assert by injecting selectStage spy via rerender with controller setter? Simpler: use onClick identity via StageRail props.
  // TopologyView is the function type rendered inside SwarmStudio's return tree BEFORE expand:
  mod.__test.setSwarmSnapshot(snapFull);
  hookCursor = 0; pendingEffects = [];
  const unexpanded = mod.__test.SwarmStudio({ repoRoot: snapFull.repoRoot, embedded: false });
  const callTopologyView = (fn) => { if (!fn) return; if (typeof fn.type === 'function' && fn.type.name === 'TopologyView') fn = fn.type(fn.props); };
  // Call TopologyView directly with props to test behavior cleanly:
  let narrowCalled = null;
  const directView = unexpanded.type(Object.assign({}, unexpanded.props, { selectStage: (id) => { narrowCalled = id; } }));
  const directWrap = findAll(expand(directView), (n) => n.props && String(n.props.className || '').split(/\s+/).includes('rdp-topbar-stage-wrap'))[0];
  const directTabs = findAll(expand(directWrap), (n) => n.type === 'button' && n.props.role === 'tab');
  directTabs[2].props.onClick();
  ok(narrowCalled === 'S2' && directTabs.length === 8,
    '4C：点击窄屏顶栏阶段轨按钮把阶段 id 传给既有 selectStage 回调（传入值：' + narrowCalled + '）');

  // Embedded fallback renders StageRail once in topbar and no narrow-only rail
  mod.__test.setSwarmSnapshot(snapFull);
  hookState.length = 0; hookCursor = 0; pendingEffects = [];
  const embeddedTree = expand(mod.__test.SwarmStudio({ repoRoot: snapFull.repoRoot, embedded: true }));
  ok(byClass(embeddedTree, 'rdp-topbar-stage-wrap').length === 0 && byClass(embeddedTree, 'rdp-studio-rail').length === 0
    && byClass(embeddedTree, 'rdp-stage-rail-embedded').length === 1
    && findAll(embeddedTree, (n) => n.type === 'button' && n.props.role === 'tab').length === 8,
    '4C：嵌入回退只渲染一套顶部阶段轨，不渲染左侧栏或窄屏专用顶栏轨，不重复两套可见阶段按钮');
}
{
  // Theme runtime unit behavior: auto-follows ctx.theme.getTheme + theme/change, manual override beats host, back to auto restores host
  mod.__test.themeRuntime.attachContext(null);
  mod.__test.themeRuntime.setOverride(null);
  let handler = null;
  const listeners = new Set();
  const fakeTheme = {
    scheme: 'dark',
    getTheme() { return { active: { colorScheme: this.scheme } }; },
  };
  mod.__test.themeRuntime.attachContext({
    theme: fakeTheme,
    on(ev, fn) { if (ev === 'theme/change') handler = fn; return () => { handler = null; }; },
  });
  mod.__test.themeRuntime.setOverride(null);
  ok(mod.__test.themeRuntime.getState().override === null && mod.__test.themeRuntime.getState().effectiveScheme === 'dark',
    '4C 主题策略：默认自动跟随宿主（ctx.theme.getTheme().active.colorScheme = dark）');
  mod.__test.themeRuntime.setOverride('light');
  const manualOk = mod.__test.themeRuntime.getState().effectiveScheme === 'light';
  fakeTheme.scheme = 'dark'; if (handler) handler({ active: { colorScheme: 'dark' } });
  const manualHold = mod.__test.themeRuntime.getState().effectiveScheme === 'light';
  mod.__test.themeRuntime.setOverride(null);
  fakeTheme.scheme = 'light'; if (handler) handler({ active: { colorScheme: 'light' } });
  const backAuto = mod.__test.themeRuntime.getState().override === null && mod.__test.themeRuntime.getState().effectiveScheme === 'light';
  mod.__test.themeRuntime.setOverride(null);
  mod.__test.themeRuntime.detachContext();
  ok(manualOk && manualHold && backAuto, '4C 主题策略：手动覆盖优先于宿主切换，切回「自动」后立即跟随宿主 theme/change');
}

console.log('第 4B 批拓扑与人工裁决自检：' + (ops - fail.length) + '/' + ops + ' 通过' + (fail.length ? '；失败：' + fail.join(' | ') : ''));
if (fail.length) process.exitCode = 1;
