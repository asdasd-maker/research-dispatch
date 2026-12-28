// 设置页与宿主层离线自检（v2.3.0）：无浏览器、无真 React、无网络。
//   node plugin/research-dispatch/test/client.selftest.mjs
//
// 覆盖契约：
//   · schema 用真实形状 —— schemastery 的 toJSON() 是 { uid, refs }，覆盖全部 15 个字段；
//   · 五大分区按科研闭环顺序排布：工作流项目 → 文献调研 → 想法发散 → 多票评审 → 前置查重；
//   · 五合一真实 CLI 列表（codex / claude / dsh / agy / kimi，移除 api 与幻影 subagent，兼容旧 gemini/api 配置切走）；
//   · ModelPicker 彻底根治空模型死锁：常驻顶部搜索/自定义输入框、首项常驻恢复默认、0 模型可手输自定义回车选用；
//   · 宿主 apply() + loader/volatile-update 自动写穿同步 lineup 至 dispatch/seats.json，且绝不触碰手写 model_override。
import { boundHost, bindSettingsView } from './tools/bound-host.mjs';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 清理可能干扰路径解析的环境变量，并锁定离线无联网单测模式
delete process.env.DSH_DISPATCH_ROOT;
delete process.env.DSH_DISPATCH_CONFIG;
delete process.env.DSH_DISPATCH_SETTINGS;
process.env.AGY_SKIP_LIVE_MODELS = '1';

// ── 极简 React：useState 有真状态，useEffect 手动 flush，3 秒超时短路 ────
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

const fail = [];
let ops = 0;
const ok = (c, m) => { ops++; return c ? console.log('  ✓ ' + m) : (fail.push(m), console.log('  ✗ ' + m)); };
const tick = () => new Promise((r) => setImmediate(r));

ok(!!reg && reg.id === 'research-dispatch', '注册 id = research-dispatch');
const mod = reg.factory((id) => (id === 'react' ? fakeReact : (() => { throw new Error('不许 require ' + id); })()));

// ── inject 声明：必须是恰好这三个 ────────────────────────────────────
ok(JSON.stringify(mod.inject) === JSON.stringify(['slots', 'remote', 'remote.settings']),
  'inject 恰好是 ["slots","remote","remote.settings"]（多声明拿不到的服务会让 entry 永久 pending）');
const viaGet = await mod.__test.readDescriptor({ get: (n) => (n === 'remote' ? { settings: { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', value: { a: 1 } }] } }) } } : undefined) });
ok(viaGet && viaGet.ns === 'research-dispatch', 'ctx.get("remote") 兜底路径可读到描述');

{
  const api = { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', value: { a: 1 } }] } }) };
  const viaSub = await mod.__test.readDescriptor({ get: (n) => (n === 'remote.settings' ? api : undefined) });
  ok(viaSub && viaSub.ns === 'research-dispatch', 'ctx.get("remote.settings") 子服务路径可用（首选）');
}
{
  const pkgJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const deps = (pkgJson.dsh && pkgJson.dsh.client && pkgJson.dsh.client.inject) || [];
  ok(deps.includes('@deepseek-ai/dsh-client-ui-settings')
    && deps.includes('@deepseek-ai/dsh-client-connection')
    && deps.includes('@deepseek-ai/dsh-api-remotes'),
    'v2.2.1：包级 dsh.client.inject 同时声明 settings / connection / api-remotes 客户端依赖');
  ok(pkgJson.dsh.client.platform === 'web', '包级平台声明为 web');
}

// ── 回归：cordis 对未声明服务的读取抛异常时不打断注册 ───────────────────
{
  let reg2 = null;
  const trapCtx = {
    slots: { inject: (n, fn) => { reg2 = { slot: n, ...fn() }; }, register: (d, c) => ({ def: d, comp: c }) },
    get: () => undefined,
  };
  Object.defineProperty(trapCtx, 'remote', {
    get() { throw new Error('cannot get property "remote" without inject'); },
    configurable: true,
  });
  let threw = false;
  try { mod.apply(trapCtx); } catch { threw = true; }
  ok(!threw, 'ctx.remote 抛异常时 apply 不往外抛');
  ok(!!reg2 && reg2.slot === 'settings.section', 'ctx.remote 抛异常也不影响设置页注册');
}

// ── 注册 ──────────────────────────────────────────────────────────
let registered = null;
const ctx = {
  slots: { inject: (n, fn) => { registered = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
  remote: { settings: { describe: async () => [], update: async () => ({}) } },
};
mod.apply(ctx);
ok(registered && registered.slot === 'settings.section', '注册进 settings.section');
ok(registered.def.id === 'research-dispatch' && registered.def.label() === '科研派工', 'section id 与左栏标题');

{
  const api = { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', value: { a: 2 } }] } }) };
  const direct = await mod.__test.readDescriptor({ remote: { settings: api }, get: () => undefined });
  ok(direct && direct.ns === 'research-dispatch', '已声明时 ctx.remote.settings 直接可用');
}

// ── 模型清单与五合一执行者座位（移除 api，换入 agy 与 kimi）──────────────
{
  const cat = mod.__test.catalogOf({ executorCatalog: 'codex:gpt-5|o3;claude:claude-sonnet-4-5;dsh:;agy:gemini-4-carbon-high;kimi:kimi-k2-thinking' });
  ok(cat.length === 5 && cat[0].exec === 'codex' && cat[3].exec === 'agy' && cat[4].exec === 'kimi',
    'catalogOf 解析五类 CLI 探测串（含 agy）');

  const stMap = mod.__test.statusOf({ executorStatus: 'codex:1;claude:1;dsh:1;agy:0;kimi:1' });
  ok(stMap.codex === true && stMap.agy === false && stMap.kimi === true,
    'statusOf 解析 executorStatus 安装标记（1→true, 0→false）');

  mod.__test.resetModelDirs();
  const snap = { providers: [{ id: 'codex', models: [{ id: 'gpt-5' }, { id: 'gpt-9-runtime' }] }, { id: 'kimi', models: [{ id: 'kimi-latest' }] }] };
  const dirs = mod.__test.readModelDirectories({ get: (n) => (n === 'modelDirectories' ? { getSnapshot: () => snap } : undefined) });
  ok(dirs.codex && dirs.codex.includes('gpt-9-runtime'), 'readModelDirectories 读出运行时模型');
  const merged = mod.__test.mergeCatalog(cat, dirs);
  const codexRow = merged.find((c) => c.exec === 'codex');
  const kimiRow = merged.find((c) => c.exec === 'kimi');
  ok(codexRow.models.filter((m) => m === 'gpt-5').length === 1, '合并时同名去重');
  ok(codexRow.models.includes('gpt-9-runtime') && kimiRow.models.includes('kimi-latest'), '运行时模型并进对应执行者行');

  mod.__test.resetModelDirs();
  const none = mod.__test.readModelDirectories({ get: () => { throw new Error('no such service'); } });
  ok(JSON.stringify(none) === '{}', 'modelDirectories 抛错时返回空表');
  ok(!!(globalThis.window.__researchDispatch || {}).modelDirsError, '异常记入诊断');
  mod.__test.resetModelDirs();
}

// ── dsh 目录覆盖 & STAGE_SEATS 五合一无 api / subagent ────────────────
{
  mod.__test.resetModelDirs();
  mod.__test.resetLiveCatalog();
  const groups = [
    { id: 'cline-pass', name: 'Cline Pass', models: [{ id: 'qwen3.8-max', name: 'Qwen 3.8 Max' }] },
    { id: 'qoder', name: 'Qoder (订阅)', models: [{ id: 'auto', name: 'Auto' }, { id: 'deepseek-v4-pro', name: 'deepseek V4-Pro' }] },
    { id: 'magpie', name: 'Magpie', models: [{ id: 'auto/deepseek-v4.1-flash', name: 'deepseek V4.1-Flash · routing group' }] },
    { id: 'magpie-anthropic', name: 'Magpie · Anthropic', models: [{ id: 'zcode/GLM-5.3-Flash', name: 'GLM 5.3-Flash' }] },
  ];
  const ids = mod.__test.groupsToCatalog(groups);
  ok(ids.length === 5, 'groups 平铺成 5 个 provider/model id');
  ok(ids.includes('qoder/auto') && ids.includes('magpie/auto/deepseek-v4.1-flash')
    && ids.includes('magpie-anthropic/zcode/GLM-5.3-Flash') && ids.includes('cline-pass/qwen3.8-max'),
    '四组供应商都在（含多层斜杠路由模型）');

  const staticValue = { executorCatalog: 'codex:gpt-5;claude:opus;dsh:cline-pass/old-a;subagent:cline-pass/old-a;api:deepseek-chat;kimi:kimi-k2' };
  const noCtx = { get: () => undefined };

  const fallback = mod.__test.panelCatalog(staticValue, noCtx).find((c) => c.exec === 'dsh');
  ok(fallback && fallback.models.includes('cline-pass/old-a'), '拿不到宿主目录时退回静态探测');

  mod.__test.setLiveGroups(groups);
  const patched = mod.__test.panelCatalog(staticValue, noCtx);
  const dsh = patched.find((c) => c.exec === 'dsh');
  const sub = patched.find((c) => c.exec === 'subagent');
  const apiEntry = patched.find((c) => c.exec === 'api');
  const expectedSeats = ['codex', 'claude', 'dsh', 'agy', 'kimi'];
  ok(dsh && dsh.models.length === 5 && !dsh.models.includes('cline-pass/old-a'),
    'dsh 行以宿主目录为准');
  ok(!sub && !apiEntry
    && JSON.stringify(mod.__test.STAGE_SEATS) === JSON.stringify(expectedSeats)
    && JSON.stringify(mod.__test.REVIEW_SEATS) === JSON.stringify(expectedSeats)
    && JSON.stringify(mod.__test.DIVERGE_SEATS) === JSON.stringify(expectedSeats),
    '五合一清晰 Agent 列表：STAGE_SEATS / REVIEW_SEATS / DIVERGE_SEATS 均为 [codex,claude,dsh,agy,kimi]，剔除 api 与 subagent');
  ok(patched.find((c) => c.exec === 'codex').models.includes('gpt-5')
    && patched.find((c) => c.exec === 'kimi').models.includes('kimi-k2'),
    'codex / kimi 外部 CLI 座位不受 dsh 覆盖影响');

  mod.__test.resetLiveCatalog();
  ok(mod.__test.panelCatalog(staticValue, noCtx).find((c) => c.exec === 'dsh').models.includes('cline-pass/old-a'),
    '复位后回到静态探测');
}

// ── ModelPicker（v2.1.0）：常驻输入框 + 常驻恢复默认项 + 0 模型手输自定义不死锁 ──
{
  mod.__test.resetModelDirs();
  mod.__test.resetLiveCatalog();
  const groups = [
    { id: 'cline-pass', name: 'Cline Pass', models: [{ id: 'qwen3.8-max', name: 'Qwen 3.8 Max' }] },
    { id: 'qoder', name: 'Qoder (订阅)', models: [{ id: 'auto', name: 'Auto' }, { id: 'deepseek-v4-pro', name: 'deepseek V4-Pro' }] },
  ];
  const cat = [{ exec: 'dsh', models: [] }, { exec: 'codex', models: ['gpt-5'] }];
  const flat = mod.__test.groupedModels('dsh', cat);
  ok(flat.length === 1 && flat[0].label === '' && flat[0].items.length === 0,
    '没拿到宿主目录时 dsh 预设组为空');

  mod.__test.setLiveGroups(groups);
  const grouped = mod.__test.groupedModels('dsh', cat);
  ok(grouped.length === 2 && grouped[0].label === 'Cline Pass' && grouped[1].label === 'Qoder (订阅)',
    '按供应商分组展示');

  const kids = (n) => (n && n.props ? [].concat(n.props.children || []).flat(Infinity).filter(Boolean) : []);
  const txt = (n) => kids(n).map((x) => (typeof x === 'string' ? x
    : (x && x.props ? [].concat(x.props.children || []).flat(Infinity).join('') : ''))).join('');
  const byClass = (n, re) => {
    const out = [];
    const walk = (x) => {
      if (!x || typeof x !== 'object') return;
      const cls = (x.props || {}).className;
      if (typeof cls === 'string' && re.test(cls)) out.push(x);
      for (const c of kids(x)) walk(c);
    };
    walk(n);
    return out;
  };
  const rowsOf = (n) => byClass(n, /(^|\s)rdp-menu-item(\s|$)/);
  const capsOf = (n) => byClass(n, /rdp-menu-cap/).map(txt);

  const picked = [];
  const st = { menu: { key: null, hi: 0, q: '' }, setMenu(v) { st.menu = v; } };
  const pick = (state, value, grp = grouped) => mod.__test.ModelPicker(Object.assign(
    { value, groups: grp, disabled: false, placeholder: '默认' },
    mod.__test.menuProps(state, 'k1', grp, value, (v) => picked.push(v)),
  ));

  // 关闭态
  const closedTree = pick(st, 'qoder/auto');
  ok(closedTree.type === 'div' && closedTree.props.className === 'rdp-pick', '外层 .rdp-pick 锚点');
  const btn = kids(closedTree)[0];
  ok(btn.type === 'button' && /rdp-pick-btn/.test(btn.props.className), '关闭态是按钮');
  ok(txt(btn).includes('Auto') && !txt(btn).includes('qoder/auto'), '按钮显示模型友好名 Auto');
  ok(byClass(closedTree, /rdp-menu-search/).length === 0, '关闭态不渲染弹层与输入框');

  // 打开态（仅 3 个预设模型 ≤4）：依然常驻渲染顶部搜索兼自定义输入框 + 首项常驻「默认（使用该工具自身默认模型）」！
  st.menu = { key: 'k1', hi: 2, q: '' };
  const openTree = pick(st, 'qoder/auto');
  const searchInSmall = byClass(openTree, /rdp-menu-search/);
  ok(searchInSmall.length === 1 && String(searchInSmall[0].props.placeholder || '').includes('输入新模型名回车'),
    '候选数 ≤4（3 个）时打开弹层也始终渲染顶部搜索/自定义输入框');
  ok(capsOf(openTree).join('|') === 'Cline Pass|Qoder (订阅)', '供应商分组胶囊标题正常渲染');
  const openRows = rowsOf(openTree);
  ok(openRows.length === 4 && txt(openRows[0]).includes('默认模型'),
    '未输入过滤词时首项常驻「默认模型」（1 默认 + 3 预设 = 4 行）');
  const selRow = openRows.find((x) => x.props['aria-selected'] === 'true');
  ok(!!selRow && txt(byClass(selRow, /rdp-menu-name/)[0]) === 'Auto' && byClass(selRow, /rdp-menu-tick/).length === 1, '当前选中模型行带矢量勾选标记');

  // 点击首项常驻默认行 → 一键切回 ""（恢复该工具自身默认模型）
  openRows[0].props.onClick();
  ok(picked[0] === '' && st.menu.key === null, '点击首项常驻默认行可随时从具体模型一键恢复默认（""）');

  // 键盘导航：关闭态按 ArrowDown 打开并移至当前值（index 2: qoder/auto）下一项（index 3: qoder/deepseek-v4-pro）
  st.menu = { key: null, hi: 0, q: '' };
  kids(closedTree)[0].props.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
  ok(st.menu.key === 'k1' && st.menu.hi === 3, '关闭态按 ↓ 打开并把高亮移到当前值下一行（index 3）');
  const open2 = pick(st, 'qoder/auto');
  kids(open2)[0].props.onKeyDown({ key: 'Enter', preventDefault() {} });
  ok(picked[1] === 'qoder/deepseek-v4-pro' && st.menu.key === null, 'Enter 选中高亮行并收起');

  // ── 0 模型空目录场景：彻底根治「没有匹配的模型」死锁 ──────────────────
  const emptyGroups = [{ label: '', items: [] }];
  const pickedCustom = [];
  const stZero = { menu: { key: 'zero', hi: 0, q: '' }, setMenu(v) { stZero.menu = v; } };
  const renderZero = (val = '') => mod.__test.ModelPicker(Object.assign(
    { value: val, groups: emptyGroups, disabled: false, placeholder: '默认' },
    mod.__test.menuProps(stZero, 'zero', emptyGroups, val, (v) => pickedCustom.push(v)),
  ));

  const zeroOpen = renderZero('');
  const zeroInput = byClass(zeroOpen, /rdp-menu-search/)[0];
  ok(!!zeroInput, '0 个已探测模型时打开弹层也始终渲染顶部输入框（绝不锁死）');
  ok(rowsOf(zeroOpen).length === 1 && txt(rowsOf(zeroOpen)[0]).includes('默认模型'),
    '0 个已探测模型时仍提供常驻默认项');

  // 用户在 0 模型弹层输入自定义模型名并按回车
  zeroInput.props.onChange({ target: { value: '  claude-opus-4-1-custom  ' } });
  const zeroTyped = renderZero('');
  const zeroRowsAfter = rowsOf(zeroTyped);
  ok(zeroRowsAfter.length === 1 && txt(zeroRowsAfter[0]).includes('使用自定义模型：claude-opus-4-1-custom'),
    '输入任意非空新模型名时出现「使用自定义模型：<q.trim()>」选项');
  byClass(zeroTyped, /rdp-menu-search/)[0].props.onKeyDown({ key: 'Enter', preventDefault() {} });
  ok(pickedCustom[0] === 'claude-opus-4-1-custom' && stZero.menu.key === null,
    '0 模型下直接输入自定义模型名按 Enter 即刻写入并收起弹层');

  // 当输入与现有候选 value 完全重名时，不重复生成「使用自定义模型」行
  const stExact = { menu: { key: 'k1', hi: 0, q: 'qoder/auto' }, setMenu(v) { stExact.menu = v; } };
  const exactTree = mod.__test.ModelPicker(Object.assign(
    { value: '', groups: grouped, disabled: false, placeholder: '默认' },
    mod.__test.menuProps(stExact, 'k1', grouped, '', () => {}),
  ));
  ok(!rowsOf(exactTree).some((r) => txt(r).includes('使用自定义模型：')),
    '输入与现有候选 value 完全重名时不重复追加自定义行');

  // 不在目录里的已存自定义值在关闭态按钮上原样显示
  const goneTree = pick({ menu: { key: null, hi: 0, q: '' }, setMenu() {} }, 'my-saved-custom-model');
  ok(txt(kids(goneTree)[0]).includes('my-saved-custom-model'), '已保存的自定义模型在关闭态照原样显示');

  mod.__test.resetLiveCatalog();
}

// ── 可选光纤：拿宿主目录走 ctx.inject，不进静态 inject ─────────────────
{
  mod.__test.resetModelDirs();
  mod.__test.resetLiveCatalog();
  const deps = [];
  const api = { modelCatalog: async () => ({ ok: true, value: { groups: [{ id: 'magpie', name: 'Magpie', models: [{ id: 'auto/x', name: 'X' }] }] } }) };
  const ctx2 = {
    slots: { inject: (n, fn) => fn(), register: (d, c) => ({ def: d, comp: c }) },
    get: () => undefined,
    inject: (list, fn) => { deps.push(list.join(',')); fn({ 'remote.session': api, get: () => undefined }); },
    effect: () => {},
  };
  let threw = false;
  try { mod.apply(ctx2); } catch { threw = true; }
  ok(!threw, 'ctx.inject 存在时 apply 不抛');
  ok(deps.includes('remote.session'), '用可选光纤取 remote.session');
  await tick();
  const dsh = mod.__test.panelCatalog({ executorCatalog: 'dsh:' }, { get: () => undefined }).find((c) => c.exec === 'dsh');
  ok(!!dsh && dsh.models.includes('magpie/auto/x'), '光纤里拿到的目录进了面板清单');
  mod.__test.resetLiveCatalog();
  mod.__test.resetModelDirs();
}

// ── 两种"拿不到"必须可区分 ──────────────────────────────────────────
{
  const noGw = await mod.__test.readDescriptor({}).catch(() => 'THREW');
  ok(noGw === null, '没有设置服务时 readDescriptor 返回 null');
  const apiNoNs = { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'other', value: {} }] } }) };
  let err = null;
  try { await mod.__test.readDescriptor({ remote: { settings: apiNoNs }, get: () => undefined }); } catch (e) { err = e; }
  ok(!!err && err.code === 'NS_MISSING', 'describe 通了但无本命名空间 → 抛 NS_MISSING');
  let threw = false;
  try { await mod.__test.writePatch({}, {}); } catch (e) { threw = /设置服务/.test(String(e.message)); }
  ok(threw, '连不上设置服务时 writePatch 显式报错');
}

// ── schema 的真实形状（18 字段完整覆盖）────────────────────────────────
const REAL_SCHEMA = {
  uid: 90,
  refs: {
    '3': { type: 'string', meta: { description: '科研项目文件夹路径', default: '/repo', volatile: true } },
    '7': { type: 'string', meta: { description: '座位表相对路径', default: 'dispatch/seats.json', volatile: true } },
    '11': { type: 'string', meta: { description: '文献调研环节执行工具', default: '', volatile: true } },
    '13': { type: 'string', meta: { description: '文献调研环节模型名', default: '', volatile: true } },
    '14': { type: 'string', meta: { description: '文献调研思考强度', default: '', volatile: true } },
    '17': { type: 'string', meta: { description: '想法发散环节执行工具', default: '', volatile: true } },
    '21': { type: 'string', meta: { description: '想法发散环节模型名', default: '', volatile: true } },
    '22': { type: 'string', meta: { description: '想法发散思考强度', default: '', volatile: true } },
    '25': { type: 'string', meta: { description: '想法发散单轮默认产出条数', default: '', volatile: true } },
    '29': { type: 'string', meta: { description: '想法发散历史死胡同过滤', default: '', volatile: true } },
    '33': { type: 'string', meta: { description: '评审票（可自由增删）', default: '', volatile: true } },
    '37': { type: 'string', meta: { description: '前置查重环节执行工具', default: '', volatile: true } },
    '41': { type: 'string', meta: { description: '前置查重环节模型名', default: '', volatile: true } },
    '42': { type: 'string', meta: { description: '前置查重思考强度', default: '', volatile: true } },
    '45': { type: 'string', meta: { description: '只读：工具与候选模型目录', default: '', volatile: true } },
    '49': { type: 'string', meta: { description: '只读：工具安装状态', default: '', volatile: true } },
    '53': { type: 'string', meta: { description: '历史兼容字段', default: '', volatile: true } },
    '57': { type: 'string', meta: { description: '历史兼容字段', default: '', volatile: true } },
    '90': {
      type: 'object', meta: { default: {} },
      dict: {
        repoRoot: 3, seatsFile: 7,
        scoutCommand: 11, scoutModel: 13, scoutEffort: 14,
        divergeCommand: 17, divergeModel: 21, divergeEffort: 22, divergeCount: 25, divergeUseDeadEnds: 29,
        reviewVotes: 33,
        noveltyCommand: 37, noveltyModel: 41, noveltyEffort: 42,
        executorCatalog: 45, executorStatus: 49,
        otherStages: 53, stageOpinions: 57,
      },
    },
  },
};
const ALL_KEYS = [
  'repoRoot', 'seatsFile',
  'scoutCommand', 'scoutModel', 'scoutEffort',
  'divergeCommand', 'divergeModel', 'divergeEffort', 'divergeCount', 'divergeUseDeadEnds',
  'reviewVotes',
  'noveltyCommand', 'noveltyModel', 'noveltyEffort',
  'executorCatalog', 'executorStatus',
  'otherStages', 'stageOpinions',
];

{
  const props = mod.__test.propsFromSchema(REAL_SCHEMA);
  ok(!!props && !('properties' in REAL_SCHEMA), 'fixture 为真实 { uid, refs } 形状');
  const desc = { ns: 'research-dispatch', revision: 7, user: {}, value: {}, schema: REAL_SCHEMA };
  const fields = mod.__test.fieldsOf(desc);
  ok(fields.length === 18 && fields.map((f) => f.key).join(',') === ALL_KEYS.join(','),
    '真实形状下 18 个字段完整列出且顺序一致（实际 ' + fields.length + ' 个）');
  ok(/schema\.refs/.test(globalThis.window.__researchDispatch.fieldSource || ''), '字段来自 schema.refs');
}

{
  const noSchema = { ns: 'research-dispatch', value: { reviewVotes: 'codex:gpt-5' } };
  const f2 = mod.__test.fieldsOf(noSchema);
  ok(f2.length === 18, 'schema 缺失时合并完整 18 个已知字段（实际 ' + f2.length + ' 个）');
  ok(f2.some((f) => f.key === 'scoutCommand' && f.title === '文献调研工具')
    && f2.some((f) => f.key === 'noveltyCommand' && f.title === '前置查重工具'),
    '兜底字段保留四阶段可读标题');
}

// ── 页面级完整交互渲染：五大分区顺序、无 api、发散条数/死胡同开关、兼容旧 api ──
function mount(view) {
  hookState.length = 0;
  registered = null;
  bindSettingsView(mod,{
    slots: { inject: (n, fn) => { registered = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
    get: (n) => (view.get ? view.get(n) : undefined),
    remote: view.remote,
  });
}
function render() {
  hookCursor = 0;
  pendingEffects = [];
  const tree = registered.comp({});
  const texts = [];
  const inputs = [];
  const selects = [];
  const buttons = [];
  const notes = [];
  const voteCaptions = [];
  const voteControlCounts = [];
  const sections = [];
  (function walk(n) {
    if (n === null || n === undefined || n === false || n === true) return;
    if (typeof n === 'string' || typeof n === 'number') { texts.push(String(n)); return; }
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!n || typeof n !== 'object') return;
    if (typeof n.type === 'function') { walk(n.type(n.props)); return; }
    if (n.props && (n.props['data-section'] || n.props['data-stage'])) sections.push(n.props['data-section'] || n.props['data-stage']);
    if (n.type === 'input') inputs.push(n.props);
    if (n.type === 'select') selects.push(n.props);
    if (n.type === 'button') buttons.push(n.props);
    if (n.type === 'span' && n.props && n.props['data-effort-mode']) notes.push(n.props);
    if (n.props) {
      const cls = String(n.props.className || '');
      if (cls.includes('rdp-vote-caption')) voteCaptions.push(n.props);
      if (cls.includes('rdp-vote-controls')) voteControlCounts.push([].concat(n.props.children || []).reduce((sum, x) => sum + (Array.isArray(x) ? x.length : 1), 0));
      walk(n.props.children);
    }
  })(tree);
  return { tree, texts, inputs, selects, buttons, notes, voteCaptions, voteControlCounts, sections, effects: pendingEffects };
}
async function settle(page) {
  for (const fn of page.effects) { try { fn(); } catch { /* 忽略 */ } }
  await tick(); await tick();
  return render();
}
const optsOf = (p) => {
  const out = [];
  (function flat(n) { (Array.isArray(n) ? n : [n]).forEach((x) => { if (Array.isArray(x)) flat(x); else if (x && x.props) out.push(x.props); }); })(p.children || []);
  return out;
};

const FULL_VALUE = {
  repoRoot: '/workspace/demo-project',
  seatsFile: 'dispatch/seats.json',
  scoutCommand: '',
  scoutModel: '',
  scoutEffort: '',
  divergeCommand: '',
  divergeModel: '',
  divergeEffort: '',
  divergeCount: '',
  divergeUseDeadEnds: '',
  reviewVotes: '',
  noveltyCommand: '',
  noveltyModel: '',
  noveltyEffort: '',
  executorCatalog: 'codex:gpt-5|o3;claude:claude-sonnet-4-5;dsh:qoder/deepseek-v4-pro;agy:gemini-4-carbon-medium|gemini-4-carbon-high;kimi:kimi-k2-thinking',
  executorStatus: 'codex:1;claude:1;dsh:1;agy:0;kimi:1',
  otherStages: '',
  stageOpinions: '',
};

let savedPatches = [];
const readyApi = {
  describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', revision: 7, user: {}, value: FULL_VALUE, schema: REAL_SCHEMA }] } }),
  update: async (_ns, patch) => { savedPatches.push(patch); return { ok: true, value: {} }; },
};

{
  mount({ remote: { settings: readyApi } });
  let page = render();
  ok(page.texts.some((t) => t.includes('正在连接设置服务')), '首帧为连接提示（非空白）');
  page = await settle(page);

  // 4A：纵向阶段路径的 DOM 顺序与视觉顺序一致（不再使用 Bento 矩阵的 grid-row 错序）
  ok(page.sections.join(' > ') === 'project > S0 > S2 > S4 > S4.5',
    '4A：设置页渲染 DOM 严格按项目 → S0 → S2 → S4 → S4.5 纵向排布');
  // 五大分区按科研闭环清晰排列
  const SECTIONS = ['工作流项目', '文献调研', '想法发散', '多票评审', '前置查重'];
  const pos = SECTIONS.map((n) => page.texts.findIndex((t) => t === n));
  ok(pos.every((i) => i >= 0), '五大分区标题齐全（' + SECTIONS.join(' → ') + '）');
  ok(pos[0] < pos[1] && pos[1] < pos[2] && pos[2] < pos[3] && pos[3] < pos[4],
    '五大分区严格按科研闭环排序（索引 ' + pos.join(' < ') + '）');

  // JARGON 与内部键名零泄露
  const JARGON = /dispatch\/|\.sh\b|\.json|default_backends|seats\[|model_override|executor_override|subagent|tmux|kimi-k3|命名空间|网关/;
  ok(!page.texts.some((t) => JARGON.test(t)), '面板白话文案零内部文件名 / 字段名 / JARGON 泄露');
  ok(!page.texts.some((t) => ['repoRoot', 'seatsFile', 'scoutCommand', 'scoutEffort', 'divergeCommand', 'divergeEffort', 'divergeCount', 'divergeUseDeadEnds', 'noveltyCommand', 'noveltyEffort', 'executorCatalog', 'executorStatus', 'otherStages', 'stageOpinions'].includes(t)),
    '所有配置内部键名均由专用白话控件接管，不裸露在页面上');
  ok(page.texts.filter((t) => t === '高级项').length === 0, '无未知字段时不渲染「高级项」');
  ok(!/undefined/.test(page.texts.join(' ')), '无 undefined 泄漏');

  // v2.3.0：零原生 <select>，四阶段工具选择全部走定制 ExecPicker（不含 subagent、api 或旧版 gemini）
  ok(page.selects.length === 0, 'v2.3.0：页面彻底零原生 <select> 元素');
  const execBtnsOf = (pg) => pg.buttons.filter((b) => String(b.className || '').includes('rdp-exec-btn'));
  const scoutExecBtn = execBtnsOf(page)[0];
  ok(!!scoutExecBtn, '文献调研渲染定制 ExecPicker 触发按钮');
  scoutExecBtn.onClick();
  page = render();
  const openMenuOpts = page.buttons.filter((b) => b.role === 'option');
  const openValues = openMenuOpts.map((o) => o['data-exec-val']);
  const scoutLabels = openMenuOpts.map((o) => {
    const chunks = [];
    (function walkTxt(x) {
      if (typeof x === 'string' || typeof x === 'number') chunks.push(String(x));
      else if (Array.isArray(x)) x.forEach(walkTxt);
      else if (x && x.props) walkTxt(x.props.children);
    })(o.children);
    return chunks.join('');
  });
  ok(!openValues.includes('subagent') && !openValues.includes('api') && !openValues.includes('gemini'),
    '所有定制下拉框默认均不含 api、subagent 与旧版 gemini');
  ok(scoutLabels.some((l) => l.includes('codex · Codex CLI'))
    && scoutLabels.some((l) => l.includes('kimi · Kimi Code'))
    && scoutLabels.some((l) => l.includes('agy · Antigravity（未检测到命令）')),
    '定制下拉框展示 agy · Antigravity 等友好名称，并对 executorStatus=0 的工具柔和标注「（未检测到命令）」');

  // Escape 关闭定制工具下拉菜单，重新打开并选中 kimi
  execBtnsOf(page)[0].onKeyDown({ key: 'Escape', preventDefault() {} });
  page = render();
  ok(page.buttons.filter((b) => b.role === 'option').length === 0, '按 Escape 收起定制工具下拉菜单');

  // 工作流项目输入框 + 发散单轮默认条数 + 死胡同过滤 Switch 拨杆交互并保存
  const pathInput = page.inputs.find((p) => String(p.className || '').includes('rdp-in-path'));
  const numInput = page.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
  const deadEndsSwitch = page.buttons.find((b) => b.role === 'switch');
  ok(!!pathInput && pathInput.value === '/workspace/demo-project', '工作流项目展示 repoRoot 输入框');
  ok(!!numInput && numInput.value === '10' && numInput.max === 50,
    '想法发散内联展示单轮默认条数（空串回退展示 10，上限 max=50）');
  ok(!!deadEndsSwitch && deadEndsSwitch['aria-checked'] === 'true',
    '想法发散内联展示历史死胡同过滤无障碍 Switch（空串回退展示开启态 true）');

  pathInput.onChange({ target: { value: '/workspace/new-topic' } });
  numInput.onChange({ target: { value: '45' } });
  deadEndsSwitch.onClick(); // true -> false
  let editedPage = render();

  // 设置文献调研为 kimi
  execBtnsOf(editedPage)[0].onClick();
  editedPage = render();
  editedPage.buttons.find((b) => b.role === 'option' && b['data-exec-val'] === 'kimi').onClick();
  editedPage = render();

  // 同时设置前置查重为 agy
  const noveltyExecBtns = execBtnsOf(editedPage);
  noveltyExecBtns[noveltyExecBtns.length - 1].onClick();
  editedPage = render();
  editedPage.buttons.find((b) => b.role === 'option' && b['data-exec-val'] === 'agy').onClick();
  editedPage = render();

  // 加一票 codex
  const addBtn = editedPage.buttons.find((b) => String([].concat(b.children || []).join('')).includes('加一票'));
  addBtn.onClick();
  editedPage = render();
  const saveBtn = editedPage.buttons.find((b) => String([].concat(b.children || []).join('')) === '保存');
  ok(!!saveBtn && !saveBtn.disabled, '修改任意阶段配置后保存按钮激活');
  savedPatches = [];
  saveBtn.onClick();
  await tick(); await tick();
  ok(savedPatches.length === 1
    && savedPatches[0].repoRoot === '/workspace/new-topic'
    && savedPatches[0].scoutCommand === 'kimi'
    && savedPatches[0].divergeCount === '45'
    && savedPatches[0].divergeUseDeadEnds === 'false'
    && savedPatches[0].noveltyCommand === 'agy'
    && savedPatches[0].reviewVotes === 'codex:',
    '点击保存完整提交五分区改动（支持 agy 座位与 31–50 范围内条数如 45）');

  // 超上限 >50 自动钳制到 50，且在默认空串下显式切换 Switch 回 true 仍可写穿提交
  let pClamp = render();
  const numClamp = pClamp.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
  let deadSwitchClamp = pClamp.buttons.find((b) => b.role === 'switch');
  // 当前 FULL_VALUE.divergeUseDeadEnds 仍为空串（展示 true），连按两次 true->false->true 使 draft 显式置为 'true'
  deadSwitchClamp.onClick();
  pClamp = render();
  pClamp.buttons.find((b) => b.role === 'switch').onClick();
  numClamp.onChange({ target: { value: '99' } });
  const pClamp2 = render();
  const saveClamp = pClamp2.buttons.find((b) => String([].concat(b.children || []).join('')) === '保存');
  savedPatches = [];
  saveClamp.onClick();
  await tick(); await tick();
  ok(savedPatches.length === 1
    && savedPatches[0].divergeCount === '50'
    && savedPatches[0].divergeUseDeadEnds === 'true',
    '单轮条数超上限 99 钳制为 50，且在 value 为空串时显式选 true 仍可正常提交保存');
}

// ── 历史残留 api / gemini 兼容：仅在当前值为旧项时显示兼容项以便用户切走 ──
{
  const legacyApiVal = Object.assign({}, FULL_VALUE, {
    scoutCommand: 'gemini',
    divergeCommand: 'api',
    reviewVotes: 'api:deepseek-chat,kimi:kimi-k2',
  });
  mount({ remote: { settings: { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', revision: 8, user: {}, value: legacyApiVal, schema: REAL_SCHEMA }] } }), update: async () => ({ ok: true, value: {} }) } } });
  let pApi = await settle(render());
  const readOpenOpts = () => pApi.buttons.filter((b) => b.role === 'option').map((o) => {
    const chunks = [];
    (function walkTxt(x) {
      if (typeof x === 'string' || typeof x === 'number') chunks.push(String(x));
      else if (Array.isArray(x)) x.forEach(walkTxt);
      else if (x && x.props) walkTxt(x.props.children);
    })(o.children);
    return { value: o['data-exec-val'], label: chunks.join('') };
  });
  pApi.buttons.filter((b) => String(b.className || '').includes('rdp-exec-btn'))[0].onClick();
  pApi = render();
  const scoutOpts = readOpenOpts();
  pApi.buttons.filter((b) => String(b.className || '').includes('rdp-exec-btn'))[1].onClick();
  pApi = render();
  const divergeOpts = readOpenOpts().map((o) => o.value);
  ok(!scoutOpts.some((o) => o.value === 'api') && divergeOpts.includes('api'),
    '历史配置残留 api 时，仅在当前值为 api 的下拉框显示兼容项供切走，其余下拉框绝不出现 api');
  ok(scoutOpts.some((o) => o.value === 'gemini' && o.label.includes('建议切换至 agy'))
    && !divergeOpts.includes('gemini'),
    '历史配置残留 gemini 时，仅在当前值为 gemini 的下拉框提示「建议切换至 agy」，其余下拉框只展示 agy');
}

// ── NS_MISSING 与断连态：断连时五分区骨架保留且控件全部禁用 ─────────────
{
  mount({ remote: { settings: { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'other', value: {} }] } }) } } });
  const page = await settle(render());
  ok(page.texts.some((t) => t.includes('本页暂时没有可编辑项')) && !page.texts.some((t) => t.includes('连不上设置服务')),
    'NS_MISSING 与连接故障严格区分');
}
{
  mount({ remote: { settings: { describe: async () => { throw new Error('RPC 断开'); } } } });
  const page = await settle(render());
  ok(page.texts.some((t) => t.includes('连不上设置服务') && t.includes('RPC 断开')), 'describe 抛错报连不上设置服务');
  ok(['工作流项目', '文献调研', '想法发散', '多票评审', '前置查重'].every((s) => page.texts.includes(s)),
    '断连态下五大分区骨架完整保留（不整页空白）');
  const addBtn = page.buttons.find((b) => String([].concat(b.children || []).join('')).includes('加一票'));
  const pathIn = page.inputs.find((p) => String(p.className || '').includes('rdp-in-path'));
  ok(!!addBtn && addBtn.disabled === true && !!pathIn && pathIn.disabled === true, '断连态下交互控件全部禁用');
}

// ── 写回：update(ns, patch, revision) ────────────────────────────────
{
  const DESCRIPTOR = { ns: 'research-dispatch', revision: 7, user: {}, value: {}, schema: REAL_SCHEMA };
  const settingsApi = {
    describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'other', value: {} }, DESCRIPTOR] } }),
    update: async (...args) => { ctxW.__calls.push(args); return { ok: true, value: {} }; },
  };
  const ctxW = { get: (n) => (n === 'remote' ? { settingsController: settingsApi } : undefined), __calls: [] };
  const d = await mod.__test.readDescriptor(ctxW);
  ok(d && d.ns === 'research-dispatch', 'readDescriptor 兼容 settingsController');
  await mod.__test.writePatch(ctxW, { reviewVotes: 'codex:gpt-5,kimi:kimi-k2' }, 7);
  const call = ctxW.__calls[0];
  ok(call && call[0] === 'research-dispatch' && call[1].reviewVotes === 'codex:gpt-5,kimi:kimi-k2' && call[2] === 7,
    'writePatch 调 update(ns, patch, revision)');
}

// ── 宿主层 lib/index.js：统一五座探测 + Config 15 字段 + 写穿同步 seats.json ──
{
  const host = boundHost(await import(new URL('../lib/index.js', import.meta.url).href));
  const registryMod = await import(new URL('../lib/registry.mjs', import.meta.url).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-wt-v21-'));
  const fakeHome = path.join(tmp, 'clean-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const prevDiag = process.env.RESEARCH_DISPATCH_DIAG;
  const prevDshHome = process.env.DSH_HOME;
  delete process.env.RESEARCH_DISPATCH_DIAG;
  process.env.DSH_HOME = path.join(fakeHome, '.dsh');

  const catKeys = host.executorCatalog().split(';').map((s) => s.split(':')[0]);
  const statPairs = host.executorStatus().split(';');
  ok(JSON.stringify(catKeys) === JSON.stringify(['codex', 'claude', 'dsh', 'agy', 'kimi']),
    'host.executorCatalog() 精确覆盖 [codex,claude,dsh,agy,kimi] 五座，不含 api / subagent / 旧 gemini');
  ok(statPairs.length === 5 && statPairs.every((p) => /^(codex|claude|dsh|agy|kimi):(0|1)$/.test(p)),
    'host.executorStatus() 输出五座 0/1 安装标记');

  const repo = path.join(tmp, 'repo');
  const seatsFile = path.join(repo, 'dispatch', 'seats.json');
  fs.mkdirSync(path.dirname(seatsFile), { recursive: true });
  fs.writeFileSync(seatsFile, JSON.stringify({
    version: 2,
    default_backends: ['codex', 'claude', 'dsh'],
    lineup: {
      scout: { seat: 'codex', model: 'cli-preset-model' },
    },
    seats: [
      { id: 'codex', kind: 'cli', command: 'codex', argv: ['exec', '{payload}'], enabled: true, model_override: 'hand-written' },
      { id: 'claude', kind: 'cli', command: 'claude', argv: ['-p', '{payload}'], enabled: true },
      { id: 'dsh', kind: 'cli', command: 'dsh', argv: ['run', '{payload}'], enabled: true },
    ],
  }, null, 2) + '\n');

  // 构造 volatile 响应式包装配置，验证启动挂载绝不回放覆写 CLI lineup，仅在 loader/volatile-update 保存时写穿
  const liveState = {
    repoRoot: repo,
    seatsFile: 'dispatch/seats.json',
    scoutCommand: 'agy',
    scoutModel: 'gemini-4-carbon-high',
    divergeCommand: 'kimi',
    divergeModel: 'kimi-k2-thinking',
    divergeCount: '12',
    divergeUseDeadEnds: 'false',
    reviewVotes: 'codex:gpt-5,claude:claude-sonnet-4-5',
    noveltyCommand: 'claude',
    noveltyModel: 'claude-sonnet-4-5',
  };
  const volatileCfg = {};
  for (const k of Object.keys(liveState)) {
    volatileCfg[k] = { get: () => liveState[k] };
  }

  const listeners = {};
  let unsubVolatileCalled = false;
  host.apply({
    logger: () => ({ info() {}, error() {} }),
    on: (evt, fn) => {
      listeners[evt] = fn;
      if (evt === 'loader/volatile-update') return () => { unsubVolatileCalled = true; };
      return () => {};
    },
  }, volatileCfg);

  ok(typeof listeners['loader/volatile-update'] === 'function',
    'host.apply() 注册 loader/volatile-update 监听以响应面板保存');
  ok(!fs.existsSync(path.join(fakeHome, '.dsh', 'research-dispatch-diag.log')),
    '默认未设 RESEARCH_DISPATCH_DIAG 时绝不往 ~/.dsh 写诊断日志');

  ok(typeof registryMod.syncPanelLineupToSeats === 'function',
    'registry.mjs 导出 syncPanelLineupToSeats 供宿主写穿调用');
  if (typeof registryMod.syncPanelLineupToSeats === 'function') {
    const afterMount = JSON.parse(fs.readFileSync(seatsFile, 'utf8'));
    ok(afterMount.seats[0].model_override === 'hand-written',
      '写穿同步严守边界：绝不改动 seats[0].model_override 等手写座位属性');
    ok(afterMount.lineup && afterMount.lineup.scout
      && afterMount.lineup.scout.seat === 'codex'
      && afterMount.lineup.scout.model === 'cli-preset-model'
      && !afterMount.lineup.diverge,
      'P1-7：host.apply() 启动挂载绝不回放旧面板配置覆写 CLI 预置的 seats.json lineup');

    // 模拟用户在 DSH 面板仅修改 reviewVotes 与 divergeCount/divergeUseDeadEnds 并点击「保存」触发 loader/volatile-update
    // R5 P1-2：部分写穿仅同步变更键，未改动的 scout 保留 CLI 预置的 codex:cli-preset-model
    liveState.reviewVotes = 'codex:gpt-5,codex:o3,kimi:kimi-k2-thinking';
    liveState.divergeCount = '8';
    liveState.divergeUseDeadEnds = 'true';
    listeners['loader/volatile-update']();

    const afterPartialSave = JSON.parse(fs.readFileSync(seatsFile, 'utf8'));
    ok(afterPartialSave.lineup.scout && afterPartialSave.lineup.scout.seat === 'codex' && afterPartialSave.lineup.scout.model === 'cli-preset-model'
      && Array.isArray(afterPartialSave.lineup.review) && afterPartialSave.lineup.review.length === 3
      && afterPartialSave.lineup.review[1].seat === 'codex' && afterPartialSave.lineup.review[1].model === 'o3'
      && afterPartialSave.lineup.review[2].seat === 'kimi'
      && afterPartialSave.lineup.diverge.count === 8 && afterPartialSave.lineup.diverge.use_dead_ends === true
      && !afterPartialSave.lineup.novelty
      && afterPartialSave.seats[0].model_override === 'hand-written',
      'R5 P1-2：loader/volatile-update 仅写穿本次改动的 review/diverge 字段，绝不覆盖未改动的 CLI scout 预置');

    // 当用户在面板明确修改 scout 与 novelty 后再次触发 loader/volatile-update，全部四阶段按变更写穿且保留手写 model_override
    liveState.scoutModel = 'gemini-4-carbon-xhigh';
    liveState.noveltyModel = 'claude-opus-4-1';
    listeners['loader/volatile-update']();

    const afterSave = JSON.parse(fs.readFileSync(seatsFile, 'utf8'));
    ok(afterSave.lineup.scout && afterSave.lineup.scout.seat === 'agy' && afterSave.lineup.scout.model === 'gemini-4-carbon-xhigh'
      && Array.isArray(afterSave.lineup.review) && afterSave.lineup.review.length === 3
      && afterSave.lineup.review[1].seat === 'codex' && afterSave.lineup.review[1].model === 'o3'
      && afterSave.lineup.review[2].seat === 'kimi'
      && afterSave.lineup.diverge.count === 8 && afterSave.lineup.diverge.use_dead_ends === true
      && afterSave.lineup.novelty && afterSave.lineup.novelty.seat === 'claude' && afterSave.lineup.novelty.model === 'claude-opus-4-1'
      && afterSave.seats[0].model_override === 'hand-written',
      '触发 loader/volatile-update 后即时写穿全部已修改四阶段最新 lineup 至 seats.json 且保留手写 model_override');
  }

  if (typeof listeners.dispose === 'function') listeners.dispose();
  ok(unsubVolatileCalled === true, '插件 dispose 时正确释放 loader/volatile-update 订阅');

  // ── 回归测试（V21-BUG-1）：Config 默认空串不冲毁 CLI 预置 lineup.diverge.{count,use_dead_ends} ──
  {
    const repoBug1 = path.join(tmp, 'repo-bug1');
    const seatsBug1 = path.join(repoBug1, 'dispatch', 'seats.json');
    fs.mkdirSync(path.dirname(seatsBug1), { recursive: true });
    fs.writeFileSync(seatsBug1, JSON.stringify({
      version: 2,
      default_backends: ['codex', 'claude', 'dsh'],
      lineup: {
        diverge: { seat: 'gemini', model: '', count: 8, use_dead_ends: false },
      },
      seats: [
        { id: 'codex', kind: 'cli', command: 'codex', argv: ['exec', '{payload}'], enabled: true },
        { id: 'claude', kind: 'cli', command: 'claude', argv: ['-p', '{payload}'], enabled: true },
        { id: 'gemini', kind: 'cli', command: 'gemini', argv: ['-p', '{payload}'], enabled: true },
      ],
    }, null, 2) + '\n');

    // 1) 直接以 host.Config({ repoRoot }) 默认值挂载 apply()
    const evalCfg = host.Config({ repoRoot: repoBug1 });
    const bug1State = {};
    const bug1Volatile = {};
    for (const k of Object.keys(evalCfg)) {
      bug1State[k] = host.plainValue(evalCfg[k]);
      bug1Volatile[k] = { get: () => bug1State[k] };
    }
    const bug1Listeners = {};
    host.apply({
      logger: () => ({ info() {}, error() {} }),
      on: (evt, fn) => { bug1Listeners[evt] = fn; return () => {}; },
    }, bug1Volatile);

    const afterApplyDefault = JSON.parse(fs.readFileSync(seatsBug1, 'utf8'));
    ok(afterApplyDefault.lineup
      && afterApplyDefault.lineup.diverge
      && afterApplyDefault.lineup.diverge.seat === 'gemini'
      && afterApplyDefault.lineup.diverge.count === 8
      && afterApplyDefault.lineup.diverge.use_dead_ends === false,
      'V21-BUG-1：apply(ctx, Config({ repoRoot })) 绝不冲毁 CLI 预置的 count=8 与 use_dead_ends=false');

    // 2) 仅修改无关项 scoutCommand='claude' 保存时，发散 count=8 / use_dead_ends=false 仍原封不动
    bug1State.scoutCommand = 'claude';
    bug1Listeners['loader/volatile-update']();
    const afterUnrelatedSave = JSON.parse(fs.readFileSync(seatsBug1, 'utf8'));
    ok(afterUnrelatedSave.lineup.scout && afterUnrelatedSave.lineup.scout.seat === 'claude'
      && afterUnrelatedSave.lineup.diverge.count === 8
      && afterUnrelatedSave.lineup.diverge.use_dead_ends === false,
      'V21-BUG-1：面板仅保存无关项 scoutCommand=claude 时，seats.json 的 count=8 与 use_dead_ends=false 保持不变');

    // 3) 面板显式设置 divergeCount='10' 与 divergeUseDeadEnds='true' 时正常写穿覆盖
    bug1State.divergeCount = '10';
    bug1State.divergeUseDeadEnds = 'true';
    bug1Listeners['loader/volatile-update']();
    const afterExplicitSave = JSON.parse(fs.readFileSync(seatsBug1, 'utf8'));
    ok(afterExplicitSave.lineup.diverge.count === 10
      && afterExplicitSave.lineup.diverge.use_dead_ends === true,
      'V21-BUG-1：面板显式设置 divergeCount=10 / divergeUseDeadEnds=true 后正常写穿更新 seats.json');
    if (typeof bug1Listeners.dispose === 'function') bug1Listeners.dispose();
  }

  // Config 路径穿越防护与默认值核验
  const bad = ['C:/tmp/x.json', '/etc/x.json', '../outside.json', 'a/../../b.json', 'dispatch/notes.md'];
  ok(bad.every((v) => { try { host.Config({ seatsFile: v, repoRoot: repo }); return false; } catch { return true; } }),
    'Config 的 seatsFile 约束拒掉绝对路径 / .. / 非 .json');
  const defCfg = host.Config({ repoRoot: repo });
  ok(host.plainValue(defCfg.seatsFile) === 'dispatch/seats.json'
    && host.plainValue(defCfg.divergeCount) === ''
    && host.plainValue(defCfg.divergeUseDeadEnds) === '',
    'Config 默认值（seatsFile=dispatch/seats.json，divergeCount/divergeUseDeadEnds 均为空串跟随 seats.json）齐全');
  ok(host.plainValue({ get: () => 'dispatch/seats.json' }) === 'dispatch/seats.json'
    && host.plainValue('dispatch/seats.json') === 'dispatch/seats.json'
    && host.plainValue(undefined) === undefined,
    'plainValue 兼容 volatile 包装与裸值');

  // ── v2.1.1 回归：schema 默认目录兜底 + 托盘驻留旧后台检测提示 + 实时 /api/research-dispatch/executors 桥 ──
  {
    mod.__test.resetBridgeSnapshot();
    mod.__test.resetLiveCatalog();
    mod.__test.resetModelDirs();

    // 1) 当 desc.value.executorCatalog 为空或残留旧串时，自动合并 desc.schema 的 meta.default 模型目录
    const schemaWithDefaults = JSON.parse(JSON.stringify(REAL_SCHEMA));
    schemaWithDefaults.refs['45'].meta.default = 'codex:gpt-5.4;claude:claude-sonnet-4-5;dsh:;agy:gemini-4-carbon-medium|gemini-4-carbon-high;kimi:kimi-k2-thinking';
    schemaWithDefaults.refs['49'].meta.default = 'codex:1;claude:1;dsh:1;agy:1;kimi:0';
    const schemaProps = mod.__test.propsFromSchema(schemaWithDefaults);
    const catRecovered = mod.__test.panelCatalog({ executorCatalog: 'codex:;claude:;dsh:;gemini:;api:' }, { get: () => undefined }, schemaProps);
    const agyRow = catRecovered.find((c) => c.exec === 'agy');
    const stRecovered = mod.__test.effectiveStatusOf({ executorStatus: '' }, schemaProps);
    ok(!!agyRow && agyRow.models.includes('gemini-4-carbon-medium') && agyRow.models.includes('gemini-4-carbon-high'),
      'v2.1.2：desc.value.executorCatalog 为旧版空值时，自动从 desc.schema.default 恢复 agy 等完整探测模型列表');
    ok(stRecovered.agy === true && stRecovered.kimi === false,
      'v2.1.2：desc.value.executorStatus 为空时，自动从 desc.schema.default 恢复 CLI 安装标记');

    // 2) Windows 托盘驻留分脑（后台仍为 v2.0.0 或 v2.1.1 无 agy schema）时渲染明确托盘退出提示横幅
    const v20Schema = {
      uid: 30,
      refs: {
        '1': { type: 'string', meta: { default: '/repo', volatile: true } },
        '2': { type: 'string', meta: { default: '', volatile: true } },
        '3': { type: 'string', meta: { default: 'codex:;claude:;dsh:;gemini:;api:', volatile: true } },
        '30': {
          type: 'object',
          meta: { default: {} },
          dict: { repoRoot: 1, divergeCommand: 2, reviewVotes: 2, executorCatalog: 3 },
        },
      },
    };
    const v211Schema = JSON.parse(JSON.stringify(REAL_SCHEMA));
    v211Schema.refs['45'].meta.default = 'codex:gpt-5.4;claude:claude-sonnet-4-5;dsh:;gemini:gemini-2.5-pro;kimi:kimi-k2-thinking';
    ok(mod.__test.isBackendOutdated({ ns: 'research-dispatch', schema: v20Schema, value: {} }) === true
      && mod.__test.isBackendOutdated({ ns: 'research-dispatch', schema: v211Schema, value: {} }) === true
      && mod.__test.isBackendOutdated({ ns: 'research-dispatch', schema: schemaWithDefaults, value: {} }) === false
      && mod.__test.isBackendOutdated({ ns: 'research-dispatch', schema: REAL_SCHEMA, value: {} }) === false,
      'v2.1.2：isBackendOutdated 精准识别 v2.0.0 / v2.1.1 驻留旧后台 schema 与 v2.1.2 含 agy 正常后台');

    mount({
      remote: {
        settings: {
          describe: async () => ({
            ok: true,
            value: { namespaces: [{ ns: 'research-dispatch', revision: 1, user: {}, value: { executorCatalog: 'gemini:' }, schema: v20Schema }] },
          }),
        },
      },
    });
    const stalePage = await settle(render());
    ok(stalePage.texts.some((t) => t.includes('系统托盘') && t.includes('退出')),
      'v2.1.1：后台仍驻留旧版时顶部显式提示从右下角系统托盘退出重开');

    // 3) 宿主 /api/research-dispatch/executors 实时桥路由（安全守卫 + POST 探测回传 + 前端合并刷新）
    let registeredRoute = null;
    let routeDisposed = false;
    host.apply({
      logger: () => ({ info() {}, error() {} }),
      inject: (deps, fn) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          fn({
            webServer: {
              register: (r) => {
                registeredRoute = r;
                return () => { routeDisposed = true; };
              },
            },
            effect: (eff) => {
              const clean = eff();
              registeredRoute.__dispose = clean;
            },
          });
        }
      },
      on: () => () => {},
    }, { repoRoot: repo });

    ok(!!registeredRoute && registeredRoute.kind === 'exact' && registeredRoute.path === '/api/research-dispatch/executors',
      'v2.1.1：host.apply() 通过 webServer 可选光纤注册 /api/research-dispatch/executors 实时探测桥');

    const callBridge = async (reqInit) => {
      let statusCode = 0;
      let rawBody = '';
      const mockRes = {
        writeHead(code) { statusCode = code; },
        end(payload) { rawBody = String(payload || ''); },
      };
      await registeredRoute.handler(reqInit, mockRes);
      return {
        status: statusCode,
        ok: statusCode >= 200 && statusCode < 300,
        json: async () => JSON.parse(rawBody || '{}'),
      };
    };

    const crossSiteResp = await callBridge({
      method: 'POST',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    ok(crossSiteResp.status === 403, 'v2.1.1：跨站请求被实时桥 403 拦截');

    const getResp = await callBridge({
      method: 'GET',
      headers: { host: '127.0.0.1:3080' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    ok(getResp.status === 405, 'v2.1.1：非 POST 请求返回 405');

    const liveSnap = await mod.__test.fetchBridgeSnapshot((url, opts) => callBridge({
      method: opts.method,
      headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
      socket: { remoteAddress: '127.0.0.1' },
    }));
    ok(!!liveSnap && liveSnap.version === host.PLUGIN_VERSION && liveSnap.catalog.includes('agy:'),
      'v2.3.1：fetchBridgeSnapshot 走实时桥拉回最新本机五类 CLI（含 agy）模型目录');

    const catFromBridge = mod.__test.panelCatalog({ executorCatalog: '' }, { get: () => undefined }, null);
    ok(catFromBridge.some((c) => c.exec === 'agy' && c.models.length >= 6),
      'v2.1.2：即使 value 与 schema 均为空，实时桥快照仍可为面板注入完整探测模型（如 agy ≥6 个模型）');

    if (registeredRoute && typeof registeredRoute.__dispose === 'function') registeredRoute.__dispose();
    ok(routeDisposed === true, 'v2.1.2：webServer 路由卸载时干净释放');

    // 4) 离线 schemaShim().object(...).toJSON() 与 propsFromSchema 100% 兼容
    const shimZ = host.__schemaShimForTest();
    const shimSchema = shimZ.object({
      executorCatalog: shimZ.string().default('agy:gemini-4-carbon-high').extra('volatile', true),
    });
    const shimProps = mod.__test.propsFromSchema(shimSchema.toJSON());
    ok(!!shimProps && shimProps.executorCatalog && shimProps.executorCatalog.default === 'agy:gemini-4-carbon-high',
      'v2.1.2：离线 schemaShim.toJSON() 产出标准 { uid, refs } 并被 propsFromSchema 正常读取');

    mod.__test.resetBridgeSnapshot();
  }

  // ── v2.2.0 新增契约：四槽位注册 + .dsh/profiles 黑名单净化 + seats.json 双向回显 + /swarm 拓扑与人类裁决台 ──
  {
    const expandTree = (n) => {
      if (n === null || n === undefined || typeof n !== 'object') return n;
      if (Array.isArray(n)) return n.map(expandTree);
      if (typeof n.type === 'function') return expandTree(n.type(n.props || {}));
      return { ...n, props: { ...(n.props || {}), children: expandTree((n.props || {}).children) } };
    };
    const findAll = (rootNode, pred) => {
      const acc = [];
      (function scan(x) {
        if (x === null || x === undefined || typeof x !== 'object') return;
        if (Array.isArray(x)) { x.forEach(scan); return; }
        if (typeof x.type === 'function') { scan(x.type(x.props || {})); return; }
        if (pred(x)) acc.push(x);
        if (x.props) scan(x.props.children);
      })(rootNode);
      return acc;
    };
    const textOf = (rootNode) => {
      const chunks = [];
      (function scan(x) {
        if (x === null || x === undefined || x === false || x === true) return;
        if (typeof x === 'string' || typeof x === 'number') { chunks.push(String(x)); return; }
        if (Array.isArray(x)) { x.forEach(scan); return; }
        if (typeof x.type === 'function') { scan(x.type(x.props || {})); return; }
        if (x && x.props) scan(x.props.children);
      })(rootNode);
      return chunks.join('');
    };
    const JARGON_RE = /dispatch\/|\.sh\b|\.json|default_backends|seats\[|model_override|executor_override|subagent|tmux|kimi-k3|命名空间|网关/;

    // 1) 四槽位注册验证（settings.section.icon / conversation.view / conversation.session.header.utilities / settings.section）
    const slotBag = [];
    let openedView = null;
    mod.apply({
      slots: {
        inject: (slotName, fn) => { slotBag.push({ slot: slotName, ...fn() }); },
        register: (def, comp) => ({ def, comp }),
      },
      get: (n) => (n === 'conversationView' ? { openView: (id, sub) => { openedView = { id, sub }; } } : undefined),
      remote: { settings: { describe: async () => ({ ok: true, value: { namespaces: [] } }) } },
    });
    const slotNames = slotBag.map((s) => s.slot);
    ok(slotNames.includes('settings.section.icon') && !slotNames.includes('conversation.view')
      && slotNames.includes('conversation.session.header.utilities')
      && slotNames[slotNames.length - 1] === 'settings.section',
      'D05：不向全局标签列表注册科研拓扑，保留会话槽和设置');
    const pillSlot = slotBag.find((s) => s.slot === 'conversation.session.header.utilities');
    const convViewSlot = {comp:props=>({type:mod.__test.ConversationSwarmView,props})};
    hookCursor = 0;
    ok(!expandTree(pillSlot.comp({session:{id:'s1',cwd:repo}})),
      'D07：未确认会话权限前不显示科研入口');
    hookCursor = 0;
    const pillTree = expandTree({type:mod.__test.SessionHeaderSwarmPill,props:{projectRoot:repo,openView:(id,sub)=>{openedView={id,sub}}}});
    pillTree.props.onClick();
    ok(!!openedView && openedView.id === 'research-swarm','已启用的会话顶栏打开工作区');

    // 2) .dsh/profiles/desktop 黑名单净化与 DSH workspace.json 自动识别
    const fakeDshRoot = process.env.DSH_HOME;
    const fakeProfileDir = path.join(fakeDshRoot, 'profiles', 'desktop');
    fs.mkdirSync(path.join(fakeDshRoot, 'storages'), { recursive: true });
    fs.mkdirSync(fakeProfileDir, { recursive: true });
    fs.writeFileSync(path.join(fakeDshRoot, 'storages', 'workspace.json'), JSON.stringify({
      tables: {
        workspaces: {
          ws_bad: { id: 'ws_bad', path: fakeProfileDir, name: 'desktop', updatedAt: '2026-11-15T01:00:00Z' },
          ws_good: { id: 'ws_good', path: repo, name: '科研工作流', updatedAt: '2026-11-15T00:00:00Z' },
        },
      },
    }), 'utf8');
    ok(host.resolveDefaultRepoRoot(fakeProfileDir) === repo
      && host.repoRootOf({ repoRoot: fakeProfileDir }) === repo,
      'v2.2.0：宿主层遇到 .dsh/profiles/desktop 自动拉黑并切换到含 dispatch/seats.json 的真实科研工作区');

    // 3) 多路由 webServer 桥（/executors + /swarm-state + /action）+ 前端项目继承回显 + 科研拓扑 SVG 渲染 + 人工拍板写盘
    fs.mkdirSync(path.join(repo, 'ideas', 'demo-topic', 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'ideas', 'demo-topic', 'cards'), { recursive: true });
    const demoBriefText = '# idea_01: Dual-Stage Sparse Gating\n\n<!-- meta isha=111122223333 bsha=444455556666 -->\n- 预测: +2.0\n- 主读数: acc\n- 判据: >= 2sigma\n';
    const demoBriefSha = crypto.createHash('sha256').update(demoBriefText.replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(repo, 'ideas', 'demo-topic', 'briefs', 'idea_01.md'), demoBriefText, 'utf8');
    fs.writeFileSync(path.join(repo, 'ideas', 'demo-topic', 'cards', 'idea_01.codex.md'), [
      '<!-- meta role=reviewer idea=idea_01 seat=codex model=gpt-5 sha=' + demoBriefSha + ' -->',
      '```yaml',
      'idea_id: idea_01',
      'reviewer: codex',
      'model: gpt-5',
      'novelty: { score: 4, reason: "门控分解清晰" }',
      'feasibility: { score: 4, reason: "单卡两小时可验" }',
      'baseline_fit: { score: 5, reason: "零侵入挂载基线" }',
      'impl_cost: { score: 4, reason: "仅改 40 行" }',
      'expected_gain: { score: 4, reason: "越过 2sigma" }',
      'verdict: go',
      'kill_reason: null',
      'confidence: 0.85',
      'missing_info: []',
      '```',
      '建议推进短探针核验。',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(repo, 'ideas', 'demo-topic', 'cards', 'idea_01.manifest'), [
      '<!-- manifest schema=2 idea=idea_01 sha=' + demoBriefSha + ' status=OK -->',
      'votes: codex',
      'codex → verdict: go',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(repo, 'ideas', 'demo-topic', '_summary.md'), [
      '# 评审汇总（demo-topic）',
      '',
      '| Rank | Idea | N | F | C | Cost | G | 总均分(/25) | 票型 | 裁决 |',
      '|---|---|---|---|---|---|---|---|---|---|',
      '| #1 | idea_01 | 4.0 | 4.0 | 5.0 | 4.0 | 4.0 | 21.0 | 1G/0R/0K | *(待填)* |',
      '',
    ].join('\n'), 'utf8');

    const routeMap = {};
    host.apply({
      logger: () => ({ info() {}, error() {} }),
      inject: (deps, fn) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          fn({
            webServer: { register: (r) => { routeMap[r.path] = r; return () => {}; } },
            effect: (eff) => { eff(); },
          });
        }
      },
      on: () => () => {},
    }, { repoRoot: repo });

    ok(!!routeMap['/api/research-dispatch/executors']
      && !!routeMap['/api/research-dispatch/swarm-state']
      && !!routeMap['/api/research-dispatch/action'],
      'v2.2.0：webServer 注册齐备 /executors、/swarm-state、/action 三条本地回环桥路由');

    const mockFetch = async (url, opts = {}) => {
      const u = new URL(url, 'http://127.0.0.1:3080');
      const r = routeMap[u.pathname];
      if (!r) return { status: 404, ok: false, json: async () => ({ ok: false }) };
      let code = 0;
      let raw = '';
      const bodyBuf = opts.body ? Buffer.from(String(opts.body), 'utf8') : Buffer.alloc(0);
      const reqObj = {
        method: opts.method || 'POST',
        url: u.pathname + u.search,
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
        socket: { remoteAddress: '127.0.0.1' },
        [Symbol.asyncIterator]: async function* () { if (bodyBuf.length) yield bodyBuf; },
      };
      await r.handler(reqObj, {
        writeHead(c) { code = c; },
        end(p) { raw = String(p || ''); },
      });
      return { status: code, ok: code >= 200 && code < 300, json: async () => JSON.parse(raw || '{}') };
    };
    const prevFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;

    try {
      await mod.__test.fetchBridgeSnapshot(mockFetch, fakeProfileDir);
      let savedPatch = null;
      let settingsOpened = null;
      mount({
        get: (n) => (n === 'conversationView' ? { openView: (id, sub) => { settingsOpened = { id, sub }; } } : undefined),
        remote: {
          settings: {
            describe: async () => ({
              ok: true,
              value: {
                namespaces: [{
                  ns: 'research-dispatch',
                  revision: 9,
                  user: {},
                  value: {
                    ...FULL_VALUE,
                    repoRoot: fakeProfileDir,
                    scoutCommand: '',
                    divergeCommand: '',
                    reviewVotes: '',
                    noveltyCommand: '',
                  },
                  schema: REAL_SCHEMA,
                }],
              },
            }),
            update: async (arg) => { savedPatch = arg; return { ok: true }; },
          },
        },
      });

      let p22 = await settle(render());
      const pathInput = p22.inputs.find((p) => String(p.className || '').includes('rdp-in-path'));
      ok(pathInput && pathInput.value === repo,
        'v2.2.0：前端面板发现旧配置误存 .dsh/profiles/desktop 时自动净化为真实科研项目根目录');
      ok(p22.texts.some((t) => t.includes('项目默认：')) && p22.texts.some((t) => t.includes('载入默认')),
        'v2.2.0：面板留空时自动回显项目 seats.json 真实默认阵容与一键载入微调按钮');
      ok(p22.buttons.filter((b) => String(b.className || '').includes('rdp-help-btn')).length >= 6,
        'v2.3.2：冗余大段文字已收纳至问号悬停提示（rdp-help-btn）');
      const jargonHit = p22.texts.find((t) => JARGON_RE.test(t));
      ok(!jargonHit, 'v2.2.0：Bento 升级后的「阵容编排」页依然保持零底层术语泄漏' + (jargonHit ? '（命中：' + jargonHit + '）' : ''));

      // 4B：设置页不再嵌入可交互拓扑；有宿主打开能力时只显示摘要与轻入口，点击交给 conversation.view。
      p22 = await settle(render());
      const openTopologyBtn = p22.buttons.find((b) => textOf(b.children).includes('打开科研拓扑'));
      ok(!!openTopologyBtn && !p22.buttons.some((b) => b.role === 'tab' && textOf(b.children).includes('科研拓扑')),
        '4B：宿主提供打开能力时，设置页只显示「打开科研拓扑」轻入口，不再提供嵌入画布页签');
      openTopologyBtn.onClick();
      ok(!!settingsOpened && settingsOpened.id === 'research-swarm' && settingsOpened.sub === '',
        '4B：设置页轻入口复用宿主 conversationView.openView("research-swarm", "") 打开同一全屏工作区');
      hookCursor = 0;
      const expandedSettings = expandTree(p22.tree);
      const settingsGraphNodes = findAll(expandedSettings, (n) => n.type === 'g' && String(n.props.className || '').includes('rdp-gnode'));
      ok(settingsGraphNodes.length === 0 && p22.texts.some((t) => t.includes('待你裁决') || t.includes('等待你裁决') || t.includes('正在同步')),
        '4B：设置页轻入口保留可判断待办的拓扑状态摘要，不复制第二套可交互画布');

      // 全屏 conversation.view 继续渲染真实拓扑：S0→S6 阶段轨、贝塞尔边、节点与自然候选标签。
      await mod.__test.fetchSwarmSnapshot({ repoRoot: repo }, mockFetch);
      hookCursor = 0;
      const expandedSwarm = expandTree(convViewSlot.comp({
        sessionId: 's1',
        useSessions: (selector) => selector({ byId: { s1: { cwd: repo } } }),
      }));
      const svgPaths = findAll(expandedSwarm, (n) => n.type === 'path' && String(n.props.className || '').includes('rdp-edge'));
      const svgNodes = findAll(expandedSwarm, (n) => n.type === 'g' && String(n.props.className || '').includes('rdp-gnode'));
      const ideaChips = findAll(expandedSwarm, (n) => n.type === 'button' && String(n.props.className || '').includes('rdp-idea-chip'));
      const fullSwarmText = textOf(expandedSwarm);
      ok(ideaChips.length >= 1 && !textOf(ideaChips[0].props.children).includes('idea_01'),
        'v2.3.3：全屏拓扑的候选胶囊仍不暴露 idea_01 内部代码名，改为自然标题/方案编号');
      ok(svgPaths.length >= 4 && svgNodes.length >= 5 && fullSwarmText.includes('21.0 / 25') && fullSwarmText.includes('待裁决'),
        '方向 A：全屏 conversation.view 仍渲染 S0→S6 阶段刻度、三次贝塞尔拓扑边与节点，并以自然标题和大读数 21.0 / 25 呈现待裁决候选');

      // [P1 #3] 缺省 expectedBriefSha 必须被宿主桥 400 拦截，不允许绕过版本指纹锁
      let missingShaErr = '';
      try {
        await mod.__test.postDispatchAction({
          kind: 'verdict',
          repoRoot: repo,
          topic: 'demo-topic',
          ideaId: 'idea_01',
          decision: 'kill',
        }, mockFetch);
      } catch (e) {
        missingShaErr = String((e && e.message) || e);
      }
      ok(missingShaErr.includes('expectedBriefSha'),
        'P1 #3：HTTP /action 缺省 expectedBriefSha 时显式拒绝写盘');

      // [P1 #5] HTTP 回环桥拒绝操作未授权的外部 repoRoot（403）
      const unauthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-unauth-ws-'));
      let unauthErr = '';
      try {
        await mod.__test.postDispatchAction({
          kind: 'init',
          repoRoot: unauthDir,
        }, mockFetch);
      } catch (e) {
        unauthErr = String((e && e.message) || e);
      } finally {
        try { fs.rmSync(unauthDir, { recursive: true, force: true }); } catch {}
      }
      ok(unauthErr.includes('未授权'),
        'P1 #5：HTTP 回环桥 /action 拒绝对未授权外部 repoRoot 执行写入或初始化');

      // [P2 #17] 业务 404（BRIEF_NOT_FOUND）必须透出业务错误且不得误判为旧后台 SWARM_ROUTE_MISSING
      let missingBriefErr = '';
      try {
        await mod.__test.postDispatchAction({
          kind: 'verdict',
          repoRoot: repo,
          topic: 'demo-topic',
          ideaId: 'idea_99',
          expectedBriefSha: demoBriefSha,
          decision: 'go',
        }, mockFetch);
      } catch (e) {
        missingBriefErr = String((e && e.message) || e);
      }
      ok(missingBriefErr.includes('不存在') && mod.__test.isBackendOutdated({ ns: 'research-dispatch', schema: REAL_SCHEMA, value: {} }) === false,
        'P2 #17：HTTP 404 业务错误（BRIEF_NOT_FOUND）透出可读业务提示且绝不误触发旧后台警告');

      // [P2 #6] 通用路由器的普通 JSON 404（无桥接标识与业务 code）仍须准确判定为旧后台路由未挂载
      const generic404Fetch = async () => ({
        status: 404,
        ok: false,
        headers: { get: () => '' },
        json: async () => ({ error: 'Not Found' }),
      });
      let generic404Err = '';
      try {
        await mod.__test.postDispatchAction({ kind: 'pool', repoRoot: repo }, generic404Fetch);
      } catch (e) {
        generic404Err = String((e && e.message) || e);
      }
      ok(generic404Err.includes('旧版进程') && mod.__test.isBackendOutdated({ ns: 'research-dispatch', schema: REAL_SCHEMA, value: {} }) === true,
        'P2 #6：通用路由器 JSON 404（不含桥接响应头或业务 code）准确触发旧后台提示');
      mod.__test.resetSwarmSnapshot();

      // [新 P2-A] /executors 同样拦截未授权外部 repoRoot（403）
      const unauthExecDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-unauth-exec-'));
      let unauthExecStatus = 0;
      try {
        const respExec = await mockFetch('/api/research-dispatch/executors', {
          method: 'POST',
          body: JSON.stringify({ repoRoot: unauthExecDir, refresh: false }),
        });
        unauthExecStatus = respExec.status;
      } finally {
        try { fs.rmSync(unauthExecDir, { recursive: true, force: true }); } catch {}
      }
      ok(unauthExecStatus === 403,
        '新 P2-A：/executors 接口同样拒绝读取未授权外部工作区配置（403）');

      // [P1 #7] 动作发出 → 新轮询发出 → 动作先返回 v2 → 旧轮询晚返回 v1：共享快照必须保持 v2 不被回退
      let releaseAction = null;
      let releaseSlowPoll = null;
      const actionPromise = mod.__test.postDispatchAction({ kind: 'pool', repoRoot: repo }, async () => new Promise((resolve) => {
        releaseAction = () => resolve({
          status: 200,
          ok: true,
          headers: { get: () => '1' },
          json: async () => ({ ok: true, value: { ok: true }, snapshot: { repoRoot: repo, revTag: 'fresh-v2' } }),
        });
      }));
      const slowPollPromise = mod.__test.fetchSwarmSnapshot({ repoRoot: repo }, async () => new Promise((resolve) => {
        releaseSlowPoll = () => resolve({
          status: 200,
          ok: true,
          headers: { get: () => '1' },
          json: async () => ({ ok: true, value: { repoRoot: repo, revTag: 'stale-v1' } }),
        });
      }));
      releaseAction();
      await actionPromise;
      releaseSlowPoll();
      await slowPollPromise;
      ok(mod.__test.swarmSnapshot() && mod.__test.swarmSnapshot().revTag === 'fresh-v2',
        'P1 #7：动作发出→新轮询发出→动作先返回 v2→旧轮询晚返回 v1，共享快照保持 fresh-v2 不回退');
      mod.__test.resetSwarmSnapshot();

      // 验证人类唯一裁决权：点击 KILL 裁决动作通过 /action 路由原子写入 verdict-idea_01.md 与 dead-ends.md
      const verdictResp = await mod.__test.postDispatchAction({
        kind: 'verdict',
        repoRoot: repo,
        topic: 'demo-topic',
        ideaId: 'idea_01',
        expectedBriefSha: demoBriefSha,
        decision: 'kill',
        reason: '机制与现有门控等价',
        deadEndLine: '禁止简单双阶段稀疏门控重命名',
      }, mockFetch);
      const verdictDisk = fs.readFileSync(path.join(repo, 'ideas', 'demo-topic', 'verdict-idea_01.md'), 'utf8');
      const deadEndsDisk = fs.readFileSync(path.join(repo, 'ideas', 'demo-topic', 'dead-ends.md'), 'utf8');
      ok(verdictResp && verdictResp.ok === true
        && verdictDisk.includes('决定: kill')
        && deadEndsDisk.includes('禁止简单双阶段稀疏门控重命名'),
        'v2.2.0：人类裁决台落盘写入 verdict-idea_01.md（决定: kill）并同步沉淀课题 dead-ends.md');

      let badActionErr = '';
      try {
        await mod.__test.postDispatchAction({
          kind: 'verdict',
          repoRoot: repo,
          topic: 'demo-topic',
          ideaId: 'idea_01',
          decision: 'auto_approve',
        }, mockFetch);
      } catch (e) {
        badActionErr = String((e && e.message) || e);
      }
      ok(badActionErr.includes('go、revise 或 kill'),
        'v2.2.0：非法裁决枚举（非 go/revise/kill）被宿主闸门严格拦截');
      void savedPatch;
    } finally {
      globalThis.fetch = prevFetch;
      mod.__test.resetBridgeSnapshot();
      mod.__test.resetSwarmSnapshot();
    }

    // 4) v2.2.1 Electron 桌面端（file:// 协议 + 无 webServer + connection.fetch.register / connection.rpc）端到端回归
    const connRoutes = {};
    let webFallbackDisposed = false;
    let disposeConnScope = null;
    let deferredConnInject = null;
    host.apply({
      logger: () => ({ info() {}, error() {} }),
      inject: (deps, fn) => {
        // 模拟 webServer 先就绪、connection 后异步就绪，验证 connection 挂载后自动卸载备用 webServer 防 /api 冲突
        if (Array.isArray(deps) && deps.includes('webServer')) {
          fn({
            webServer: { register: () => () => { webFallbackDisposed = true; } },
            effect: (eff) => { eff(); },
          });
        }
        if (Array.isArray(deps) && deps.includes('connection')) {
          deferredConnInject = fn;
        }
      },
      on: () => () => {},
    }, { repoRoot: repo });
    if (deferredConnInject) {
      deferredConnInject({
        connection: {
          fetch: {
            register: (route) => {
              connRoutes[route.path] = route;
              return () => { delete connRoutes[route.path]; };
            },
          },
        },
        on: (ev, cb) => { if (ev === 'dispose') disposeConnScope = cb; },
      });
    }

    ok(!!connRoutes['/api/research-dispatch/swarm-state']
      && !!connRoutes['/api/research-dispatch/action']
      && !!connRoutes['/api/research-dispatch/executors']
      && webFallbackDisposed === true,
      'v2.2.1：宿主 connection.fetch.register 注册齐三条跨端 RPC 路由，并自动释放先挂载的备用 webServer 路由');

    // 严格复刻 @deepseek-ai/dsh-client-connection 的 parseConnectionResponse 协议校验
    let rpcSeq = 0;
    const strictElectronRpc = {
      async call(channel, endpoint, payload) {
        const fullPath = channel + '/' + endpoint;
        const route = connRoutes[fullPath];
        if (!route) throw new Error('transport failure for ' + fullPath + ': HTTP 404');
        const rpcId = 'rpc-' + (++rpcSeq);
        const req = new Request('http://dsh.internal' + fullPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
        });
        const resp = await route.fetch(req);
        if (!resp.ok) throw new Error('transport failure for ' + fullPath + ': HTTP ' + resp.status);
        const env = await resp.json();
        if (!env || env.type !== 'server-response' || env.rpcId !== rpcId || !env.result || typeof env.result !== 'object') {
          throw new TypeError('invalid server-response envelope');
        }
        if (env.result.ok === true) {
          return { ok: true, value: env.result.value };
        }
        const er = env.result.error;
        if (!er || typeof er.code !== 'string' || typeof er.message !== 'string'
          || !er.details || typeof er.details !== 'object' || Array.isArray(er.details)) {
          throw new TypeError('invalid error envelope details');
        }
        return { ok: false, error: er };
      },
    };

    const prevFetchDesktop = globalThis.fetch;
    const prevLoc = globalThis.window.location;
    globalThis.fetch = undefined;
    globalThis.window.location = { protocol: 'file:', origin: 'null' };
    mod.__test.resetBridgeSnapshot();
    mod.__test.resetSwarmSnapshot();

    try {
      let desktopOpened = null;
      mount({
        get: (n) => (n === 'connection'
          ? { rpc: strictElectronRpc }
          : (n === 'conversationView' ? { openView: (id, sub) => { desktopOpened = { id, sub }; } } : undefined)),
        remote: {
          settings: {
            describe: async () => ({
              ok: true,
              value: {
                namespaces: [{
                  ns: 'research-dispatch',
                  revision: 10,
                  user: {},
                  value: { ...FULL_VALUE, repoRoot: repo },
                  schema: REAL_SCHEMA,
                }],
              },
            }),
            update: async () => ({ ok: true }),
          },
        },
      });

      let pDesktop = await settle(render());
      ok(!!mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().version === host.PLUGIN_VERSION,
        'v2.3.1：Electron file:// 环境下无 HTTP fetch 时，自动走 connection.rpc 拉通执行者模型目录');

      const toSwarmBtn = pDesktop.buttons.find((b) => textOf(b.children).includes('打开科研拓扑'));
      toSwarmBtn.onClick();
      ok(!!desktopOpened && desktopOpened.id === 'research-swarm' && desktopOpened.sub === '',
        '4B：Electron 桌面端设置页轻入口同样经 conversationView.openView 打开全屏科研拓扑');
      await mod.__test.fetchSwarmSnapshot({ repoRoot: repo });
      hookState.length = 0;
      hookCursor = 0;
      pendingEffects = [];
      const expandedDesktopSwarm = expandTree(mod.__test.ConversationSwarmView({
        sessionId: 's1',
        useSessions: (selector) => selector({ byId: { s1: { cwd: repo } } }),
      }));
      const desktopNodes = findAll(expandedDesktopSwarm, (n) => n.type === 'g' && String(n.props.className || '').includes('rdp-gnode'));
      const desktopSwarmText = textOf(expandedDesktopSwarm);
      const stuckLoading = desktopSwarmText.includes('正在同步实时科研拓扑盘面');
      ok(!stuckLoading && desktopNodes.length >= 5 && desktopSwarmText.includes('21.0 / 25') && desktopSwarmText.includes('方案 1'),
        'v2.2.1：Electron 桌面端（file:// + connection.rpc）全屏研究台仍渲染真实节点与自然候选读数，不再卡死加载态');

      // 验证 connection.rpc 下的拍板动作：parseConnectionResponse 剥离顶层字段后仍从 value.snapshot 更新拓扑快照
      const goViaRpc = await mod.__test.postDispatchAction({
        kind: 'verdict',
        repoRoot: repo,
        topic: 'demo-topic',
        ideaId: 'idea_01',
        expectedBriefSha: demoBriefSha,
        decision: 'go',
        note: 'Electron RPC 拍板验收通过',
      });
      const goDisk = fs.readFileSync(path.join(repo, 'ideas', 'demo-topic', 'verdict-idea_01.md'), 'utf8');
      const snapIdeas = (mod.__test.swarmSnapshot() && mod.__test.swarmSnapshot().ideas) || [];
      ok(goViaRpc.ok === true
        && goDisk.includes('决定: go')
        && snapIdeas.some((it) => it.ideaId === 'idea_01' && it.verdict === 'go'),
        'v2.2.1：Electron connection.rpc 拍板动作回传符合严格协议校验并实时刷新前端拓扑状态');

      // 验证 connection.rpc 错误包格式（details 必为纯对象）与非 404 异常显式提示（绝不静默卡死）
      let badRpcErr = '';
      try {
        await mod.__test.postDispatchAction({
          kind: 'verdict',
          repoRoot: repo,
          topic: 'demo-topic',
          ideaId: 'idea_01',
          decision: 'invalid_choice',
        });
      } catch (e) {
        badRpcErr = String((e && e.message) || e);
      }
      ok(badRpcErr.includes('go、revise 或 kill'),
        'v2.2.1：connection.rpc 失败回包满足 error.details 纯对象校验且透出可读中文错误');

      // 验证旧版托盘驻留进程（HTTP 404）与通道故障时，画布显式告警而不无限转圈
      mod.__test.resetSwarmSnapshot();
      mod.__test.setConnection({
        rpc: {
          call: async () => { throw new Error('transport failure for /api/research-dispatch/swarm-state: HTTP 404'); },
        },
      });
      await mod.__test.fetchSwarmSnapshot({ repoRoot: repo });
      hookState.length = 0; hookCursor = 0; pendingEffects = [];
      const routeMissingText = textOf(expandTree(mod.__test.ConversationSwarmView({
        sessionId: 's1', useSessions: (selector) => selector({ byId: { s1: { cwd: repo } } }),
      })));
      ok(mod.__test.swarmRouteMissing() === true
        && routeMissingText.includes('系统托盘')
        && !routeMissingText.includes('正在同步实时科研拓扑盘面'),
        'v2.2.1：旧后台未挂载路由返回 HTTP 404 时，全屏拓扑立即提示从系统托盘退出重开而非永久卡加载');

      mod.__test.resetSwarmSnapshot();
      mod.__test.setConnection({
        rpc: {
          call: async () => { throw new Error('IPC channel disconnected'); },
        },
      });
      await mod.__test.fetchSwarmSnapshot({ repoRoot: repo });
      hookState.length = 0; hookCursor = 0; pendingEffects = [];
      const ipcErrorText = textOf(expandTree(mod.__test.ConversationSwarmView({
        sessionId: 's1', useSessions: (selector) => selector({ byId: { s1: { cwd: repo } } }),
      })));
      ok(mod.__test.swarmLastError().includes('IPC channel disconnected')
        && ipcErrorText.includes('实时拓扑同步未成功')
        && ipcErrorText.includes('重试') && ipcErrorText.includes('IPC channel disconnected')
        && !ipcErrorText.includes('正在同步实时科研拓扑盘面'),
        'v2.2.1：IPC 异常时全屏拓扑显式展示错误原因与重试引导，绝不静默卡死');

      // 验证 Electron Origin: null / file:// 回环放行与跨站阻断
      ok(host.isLocalBridgeRequestAllowed({
        headers: { host: '127.0.0.1:3080', origin: 'null' },
        socket: { remoteAddress: '127.0.0.1' },
      }) === true
        && host.isLocalBridgeRequestAllowed({
          headers: { host: 'localhost:3080', origin: 'file://' },
          socket: { remoteAddress: '::1' },
        }) === true
        && host.isLocalBridgeRequestAllowed({
          headers: { host: '127.0.0.1:3080', origin: 'https://evil.example' },
          socket: { remoteAddress: '127.0.0.1' },
        }) === false
        && host.isLocalBridgeRequestAllowed({
          headers: { host: '127.0.0.1:3080', origin: 'file://' },
          socket: { remoteAddress: '192.168.1.99' },
        }) === false,
      'v2.2.1：回环鉴权放行本机 Electron Origin:null/file://，严格拦截外部站点与非本机来源');

      if (typeof disposeConnScope === 'function') disposeConnScope();
      ok(Object.keys(connRoutes).length === 0, 'v2.2.1：connection 作用域卸载时干净注销全部 RPC 路由');
    } finally {
      globalThis.fetch = prevFetchDesktop;
      globalThis.window.location = prevLoc;
      mod.__test.setConnection(null);
      mod.__test.resetBridgeSnapshot();
      mod.__test.resetSwarmSnapshot();
    }

    // 5) v2.3.0 精修契约：① 视觉反廉价静态审计 ② 无 Prim 离线 SVG 兜底 + 原生目录选择 ③ 注入模拟 Prim 原语契约 ④ /swarm 画布缩放平移
    {
      const expand23 = (n) => {
        if (n === null || n === undefined || typeof n !== 'object') return n;
        if (Array.isArray(n)) return n.map(expand23);
        if (typeof n.type === 'function') return expand23(n.type(n.props || {}));
        return { ...n, props: { ...(n.props || {}), children: expand23((n.props || {}).children) } };
      };
      const find23 = (rootNode, pred) => {
        const acc = [];
        (function scan(x) {
          if (x === null || x === undefined || typeof x !== 'object') return;
          if (Array.isArray(x)) { x.forEach(scan); return; }
          if (typeof x.type === 'function') { scan(x.type(x.props || {})); return; }
          if (pred(x)) acc.push(x);
          if (x.props) scan(x.props.children);
        })(rootNode);
        return acc;
      };
      const txt23 = (rootNode) => {
        const chunks = [];
        (function scan(x) {
          if (x === null || x === undefined || x === false || x === true) return;
          if (typeof x === 'string' || typeof x === 'number') { chunks.push(String(x)); return; }
          if (Array.isArray(x)) { x.forEach(scan); return; }
          if (typeof x.type === 'function') { scan(x.type(x.props || {})); return; }
          if (x && x.props) scan(x.props.children);
        })(rootNode);
        return chunks.join('');
      };

      // ① 静态反廉价与版本兼容审计
      const cssStr = mod.__test.CSS();
      const rawClientCode = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
      const codeNoComments = rawClientCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const decorativeGradient = /(?:^|[;{])\s*(?:background|background-image)\s*:[^;{}]*linear-gradient/i.test(cssStr);
      const filmFadeMask = /mask-image\s*:\s*linear-gradient\(90deg,#000 calc\(100% - 40px\),transparent\)/i.test(cssStr);
      ok(!decorativeGradient && filmFadeMask && /tabular-nums/.test(cssStr),
        'v2.3.0：CSS 不使用 linear-gradient 作装饰背景；仅允许胶片边缘功能性渐隐遮罩，全量数值启用 tabular-nums 等宽排版');
      ok(!/--dsw-alias-(?:state-warning-|button-primary-text)/.test(rawClientCode)
        && /--dsw-alias-state-warn-primary/.test(cssStr)
        && /--dsw-alias-label-primary-foreground/.test(cssStr),
        'v2.3.0：CSS 全量对齐 DSH 官方真实令牌（--dsw-alias-state-warn-primary / --dsw-alias-label-primary-foreground），零幻觉变量名');
      ok(!/[▾▸✓✕✦●↻👤①②③④]/.test(codeNoComments),
        'v2.3.0：client.js 运行代码彻底清零 Unicode 伪图标字符（全部升级为矢量 SVG / 官方 Icon*）');
      mod.__test.setBridgeSnapshot({ version: '2.2.0', catalog: 'agy:m1' });
      const v220Outdated = mod.__test.isBackendOutdated({ schema: REAL_SCHEMA, value: {} });
      mod.__test.setBridgeSnapshot({ version: '2.2.1', catalog: 'agy:m1' });
      const v221Outdated = mod.__test.isBackendOutdated({ schema: REAL_SCHEMA, value: {} });
      mod.__test.setBridgeSnapshot({ version: '2.3.0', catalog: 'agy:m1' });
      const v230Outdated = mod.__test.isBackendOutdated({ schema: REAL_SCHEMA, value: {} });
      mod.__test.resetBridgeSnapshot();
      ok(v220Outdated === true && v221Outdated === false && v230Outdated === false,
        'v2.3.0：isBackendOutdated 拦截无 RPC 桥的 ≤2.2.0 旧后台，放行 2.2.1 与 2.3.0');

      // ② 无 Prim 离线沙箱降级渲染 + 原生目录选择（null 取消静默无错 + 选中路径回填）+ 页脚安静/高亮切换
      ok(mod.__test.getPrimitives() === null, 'v2.3.0：离线沙箱默认安全降级 Prim === null 不抛异常');
      let dirPickCalls = 0;
      let nextPickedDir = null;
      hookState.length = 0;
      let regDir = null;
      bindSettingsView(mod,{
        slots: { inject: (n, fn) => { regDir = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
        get: () => undefined,
        uiWorkspace: {
          pickDirectory: async () => { dirPickCalls += 1; return nextPickedDir; },
        },
        remote: { settings: readyApi },
      });
      const renderExpanded23 = () => {
        hookCursor = 0;
        pendingEffects = [];
        return expand23(registered.comp({}));
      };
      registered = regDir;
      let pDir = await settle(render());
      const expClean = renderExpanded23();
      const footClean = find23(expClean, (n) => n.type === 'div' && String(n.props.className || '').includes('rdp-foot'))[0];
      const svgFallbackIcons = find23(expClean, (n) => n.type === 'svg' && String(n.props.className || '').includes('rdp-svg-ico'));
      ok(!!footClean && String(footClean.props.className).includes('is-quiet') && svgFallbackIcons.length >= 6,
        'v2.3.0：无改动时底部操作栏保持 is-quiet 安静态，且离线沙箱正常渲染 1.5px 描边矢量 SVG 图标');

      const browseBtn = pDir.buttons.find((b) => String(b.className || '').includes('rdp-browse-btn'));
      ok(!!browseBtn && txt23(browseBtn.children).includes('浏览'),
        'v2.3.0：检测到 uiWorkspace.pickDirectory 服务时在项目路径旁展示原生「浏览…」按钮');

      // 用户取消选择（返回 null）→ 静默保持原路径且不置 dirty
      nextPickedDir = null;
      browseBtn.onClick();
      await tick(); await tick();
      pDir = render();
      ok(dirPickCalls === 1
        && pDir.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).value === '/workspace/demo-project'
        && pDir.buttons.find((b) => txt23(b.children) === '保存').disabled === true,
        'v2.3.0：原生文件夹选择框用户取消（返回 null）时静默不报错、不污染草稿');

      // 用户选中新目录 → 自动更新路径草稿并抬升底部保存栏为 is-elevated
      nextPickedDir = '/workspace/picked-via-native-dialog';
      pDir.buttons.find((b) => String(b.className || '').includes('rdp-browse-btn')).onClick();
      await tick(); await tick();
      pDir = render();
      const footDirty = find23(renderExpanded23(), (n) => n.type === 'div' && String(n.props.className || '').includes('rdp-foot'))[0];
      ok(dirPickCalls === 2
        && pDir.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).value === '/workspace/picked-via-native-dialog'
        && !!footDirty && String(footDirty.props.className).includes('is-elevated'),
        'v2.3.0：原生文件夹选择返回路径后即时写入输入框，并将底部保存栏切换至 is-elevated 高亮态');

      // ③ 注入模拟 @deepseek-ai/dsh-client-ui-primitives 核验原生组件调用与精确 Props 契约
      const primCalls = { Button: 0, Switch: [], Tag: 0, StateDot: 0, Menu: [], Icons: [] };
      const makeIconMock = (iconName) => (p) => {
        const definedKeys = Object.keys(p || {}).filter((k) => p[k] !== undefined);
        primCalls.Icons.push({ name: iconName, keys: definedKeys });
        return fakeReact.createElement('svg', { 'data-prim-icon': iconName, width: p && p.size });
      };
      const mockPrim = {
        Button: (p) => {
          primCalls.Button += 1;
          return fakeReact.createElement('button', {
            type: 'button',
            'data-prim-btn': p.variant,
            disabled: p.disabled,
            className: p.className,
            onClick: p.onClick,
          }, p.icon, p.children);
        },
        Switch: (p) => {
          primCalls.Switch.push(p);
          return fakeReact.createElement('button', {
            type: 'button',
            role: 'switch',
            'data-prim-switch': '1',
            'aria-checked': String(Boolean(p.checked)),
            'aria-label': p.label,
            disabled: p.disabled,
            onClick: () => p.onChange(!p.checked),
          });
        },
        Tag: (p) => {
          primCalls.Tag += 1;
          return fakeReact.createElement('span', { 'data-prim-tag': p.tone }, p.children);
        },
        StateDot: (p) => {
          primCalls.StateDot += 1;
          return fakeReact.createElement('span', { 'data-prim-dot': p.state });
        },
        Menu: (p) => {
          primCalls.Menu.push(p);
          return fakeReact.createElement('span', { 'data-prim-menu': p.open ? 'open' : 'closed' },
            p.anchor,
            p.open ? p.items.map((it) => fakeReact.createElement('button', {
              type: 'button',
              key: it.id,
              'data-prim-item': it.id,
              onClick: () => p.onSelect(it.id),
            }, it.label)) : null);
        },
        IconFolderOpenOutline16: makeIconMock('IconFolderOpenOutline16'),
        IconRefreshOutline14: makeIconMock('IconRefreshOutline14'),
        IconChevronDownOutline14: makeIconMock('IconChevronDownOutline14'),
        IconCheckOutline14: makeIconMock('IconCheckOutline14'),
        IconPlusOutline16: makeIconMock('IconPlusOutline16'),
        IconBranchOutline16: makeIconMock('IconBranchOutline16'),
      };

      const modWithPrim = reg.factory((id) => {
        if (id === 'react') return fakeReact;
        if (id === '@deepseek-ai/dsh-client-ui-primitives') return mockPrim;
        throw new Error('unexpected require: ' + id);
      });
      ok(modWithPrim.__test.getPrimitives() === mockPrim,
        'v2.3.0：宿主持有 @deepseek-ai/dsh-client-ui-primitives 时自动启用官方原语模块');

      hookState.length = 0;
      let regPrimSlot = null;
      bindSettingsView(modWithPrim,{
        slots: { inject: (n, fn) => { regPrimSlot = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
        get: () => undefined,
        remote: { settings: readyApi },
      });
      registered = regPrimSlot;
      let pPrim = await settle(render());
      ok(primCalls.Button > 0
        && primCalls.StateDot > 0
        && primCalls.Switch.length >= 1
        && primCalls.Menu.length >= 3
        && primCalls.Menu.every((m) => m.portal === true && m.selectedId === '__default__')
        && primCalls.Icons.length > 0
        && primCalls.Icons.every((ic) => ic.keys.every((k) => k === 'size' || k === 'className')),
        'v2.3.0：Prim 原语模式下正确调用 Button / Switch / StateDot / Menu(portal:true) / Icon*(仅传 size/className)');

      // 验证 Prim.Switch 布尔值回调与 Prim.Menu(portal:true) 在 document mousedown 先于 click 冒泡时不提前卸载
      const prevDoc23 = globalThis.document;
      const docListeners23 = new Map();
      globalThis.document = {
        addEventListener: (ev, fn) => {
          if (!docListeners23.has(ev)) docListeners23.set(ev, new Set());
          docListeners23.get(ev).add(fn);
        },
        removeEventListener: (ev, fn) => {
          if (docListeners23.has(ev)) docListeners23.get(ev).delete(fn);
        },
      };
      const fireDocMouseDown23 = (target) => {
        const set = docListeners23.get('mousedown');
        if (set) for (const fn of [...set]) fn({ target });
      };
      try {
        const primSw = pPrim.buttons.find((b) => b['data-prim-switch'] === '1');
        primSw.onClick();
        pPrim = render();
        const primExecTrigger = pPrim.buttons.find((b) => String(b.className || '').includes('rdp-exec-btn'));
        primExecTrigger.onClick();
        pPrim = render();
        const cleanups23 = [];
        for (const eff of pPrim.effects) {
          const cl = eff();
          if (typeof cl === 'function') cleanups23.push(cl);
        }
        const agyMenuItemBeforeDown = pPrim.buttons.find((b) => b['data-prim-item'] === 'agy');
        ok(!!agyMenuItemBeforeDown, 'v2.3.0：Prim.Menu 展开渲染全部 CLI 选项');

        // 模拟 createPortal(menu, document.body) 下的真实点击顺序：先冒泡 document mousedown（不在 .rdp-pick 内，在 [role="menu"] 内），再触发 onClick
        fireDocMouseDown23({
          closest: (sel) => (sel === '[role="menu"]' ? { role: 'menu' } : null),
        });
        pPrim = render();
        const agyMenuItemAfterDown = pPrim.buttons.find((b) => b['data-prim-item'] === 'agy');
        ok(!!agyMenuItemAfterDown,
          'v2.3.0：portaled Prim.Menu 菜单项触发 document mousedown 时不被 Page 提前卸载');

        agyMenuItemAfterDown.onClick();
        for (const cl of cleanups23) cl();
        pPrim = render();
        savedPatches = [];
        pPrim.buttons.find((b) => txt23(b.children) === '保存').onClick();
        await tick(); await tick();
        ok(savedPatches.length === 1
          && savedPatches[0].divergeUseDeadEnds === 'false'
          && savedPatches[0].scoutCommand === 'agy',
          'v2.3.0：Prim.Switch 布尔回调与 portaled Prim.Menu 点击选择完整驱动设置保存');
      } finally {
        if (prevDoc23 === undefined) delete globalThis.document;
        else globalThis.document = prevDoc23;
      }

      // ④ /swarm 拓扑画布缩放、滚轮钳制、拖拽平移、重置视图与 working 连线脉冲断言
      mod.__test.setSwarmSnapshot({
        ok: true,
        repoRoot: repo,
        repoName: '科研工作流',
        initialized: true,
        activeTopic: 'demo-topic',
        activeWorkerCount: 1,
        stages: [{ id: 'S4', code: 'S4', title: '多票盲审', badge: '1 运行中', status: 'working' }],
        ideas: [{ ideaId: 'idea_01', rank: 1, meanScore25: 21.0, voteCount: 2, verdict: 'pending' }],
        graph: {
          focusStage: 'S4',
          focusIdeaId: 'idea_01',
          nodes: [
            { id: 'n-in', x: 118, y: 255, kind: 'input', title: '工单 idea_01', subtitle: 'brief', badge: 'sha:111', status: 'done' },
            { id: 'n-hub', x: 342, y: 255, kind: 'hub', title: '盲审调度', subtitle: 'fanout', badge: '2 票', status: 'working' },
            { id: 'n-w1', x: 590, y: 180, kind: 'worker', seat: 'codex', title: 'codex 票', subtitle: 'gpt-5', badge: 'GO', status: 'done' },
            { id: 'n-w2', x: 590, y: 330, kind: 'worker', seat: 'agy', title: 'agy 票', subtitle: 'gemini-4', badge: '运行中', status: 'working' },
            { id: 'n-gate', x: 848, y: 255, kind: 'gate', title: '人类拍板', subtitle: '21.0/25', badge: '待裁决', status: 'pending' },
          ],
          edges: [
            { id: 'ed-done', from: 'n-in', to: 'n-hub', status: 'done' },
            { id: 'ed-w1', from: 'n-hub', to: 'n-w1', status: 'done' },
            { id: 'ed-working', from: 'n-hub', to: 'n-w2', status: 'working' },
            { id: 'ed-gate', from: 'n-w1', to: 'n-gate', status: 'pending' },
          ],
        },
      });
      hookState.length = 0;
      const renderSwarm23 = () => {
        hookCursor = 0;
        pendingEffects = [];
        return expand23(mod.__test.SwarmStudio({ repoRoot: repo, embedded: true }));
      };

      let swTree = renderSwarm23();
      const pulses = find23(swTree, (n) => n.type === 'circle' && String(n.props.className || '').includes('rdp-edge-pulse'));
      const pctOf = (tr) => txt23(find23(tr, (n) => String((n.props || {}).className || '').includes('rdp-zoom-pct'))[0]);
      const stageTrOf = (tr) => find23(tr, (n) => n.type === 'g' && String((n.props || {}).className || '').includes('rdp-svg-stage'))[0].props.transform;
      const zoomBtnOf = (tr, act) => find23(tr, (n) => n.type === 'button' && (n.props || {})['data-zoom-act'] === act)[0];
      const viewportOf = (tr) => find23(tr, (n) => n.type === 'div' && String((n.props || {}).className || '').includes('rdp-canvas-viewport'))[0];

      ok(pulses.length === 1 && pctOf(swTree) === '100%',
        'v2.3.0：/swarm 画布默认 100% 视图，且仅在 working 连线上渲染微光流动脉冲点（共 1 条）');

      // 点击 + 放大至 115%
      zoomBtnOf(swTree, 'in').props.onClick();
      swTree = renderSwarm23();
      ok(pctOf(swTree) === '115%' && stageTrOf(swTree).includes('scale(1.15)'),
        'v2.3.0：点击悬浮控制条 + 按钮放大拓扑画布至 115%');

      // 连续滚轮放大验证上限钳制 165%（1.65x）
      for (let i = 0; i < 10; i++) viewportOf(swTree).props.onWheel({ deltaY: -100, preventDefault() {} });
      swTree = renderSwarm23();
      ok(pctOf(swTree) === '165%' && zoomBtnOf(swTree, 'in').props.disabled === true,
        'v2.3.0：滚轮放大严格钳制在上限 165%（1.65x）并禁用 + 按钮');

      // 连续滚轮缩小验证下限钳制 65%（0.65x）
      for (let i = 0; i < 15; i++) viewportOf(swTree).props.onWheel({ deltaY: 100, preventDefault() {} });
      swTree = renderSwarm23();
      ok(pctOf(swTree) === '65%' && zoomBtnOf(swTree, 'out').props.disabled === true,
        'v2.3.0：滚轮缩小严格钳制在下限 65%（0.65x）并禁用 - 按钮');

      // 背景指针拖拽平移画布
      viewportOf(swTree).props.onPointerDown({ button: 0, pointerId: 1, clientX: 100, clientY: 120, target: { closest: () => null } });
      swTree = renderSwarm23();
      viewportOf(swTree).props.onPointerMove({ clientX: 165, clientY: 95 });
      viewportOf(swTree).props.onPointerUp({});
      swTree = renderSwarm23();
      ok(stageTrOf(swTree).includes('translate(555,235)'),
        'v2.3.0：背景拖拽顺滑更新拓扑视口平移偏移（+65, -25）');

      // 点击「重置视图」一键归零至 100% 与原位 (490,260)
      zoomBtnOf(swTree, 'reset').props.onClick();
      swTree = renderSwarm23();
      ok(pctOf(swTree) === '100%' && stageTrOf(swTree).includes('translate(490,260) scale(1)'),
        'v2.3.0：点击「重置视图」按钮一键将缩放与平移复位至 100% 初始坐标');

      // ⑤ 模型思考强度（EffortPicker）与 /swarm Docked Tab / Verdict 台断言
      ok(mod.__test.embeddedModelEffort('gemini-4-carbon-high') === 'high'
        && mod.__test.embeddedModelEffort('kimi-k2-thinking') === 'thinking'
        && mod.__test.embeddedModelEffort('gpt-5') === '',
        'v2.3.1：embeddedModelEffort 准确识别 *-high / *-thinking 内置模型，不误判普通模型');

      const parsedVotesEff = mod.__test.parseVoteRows('codex:gpt-5@high,agy:gemini-4-carbon-high@low,claude@xhigh');
      ok(parsedVotesEff.length === 3
        && parsedVotesEff[0].effort === 'high'
        && parsedVotesEff[1].effort === ''
        && parsedVotesEff[2].effort === 'xhigh'
        && mod.__test.voteString(parsedVotesEff) === 'codex:gpt-5@high,agy:gemini-4-carbon-high,claude:@xhigh',
        'v2.3.1：parseVoteRows / voteString 往返编码 @effort，并自动剥离内置强度模型上的多余覆盖');

      // 验证 Prim.Menu 版 EffortPicker：selectable 调起 Prim.Menu(portal:true)、内置模型显示只读随模型、kimi 非 thinking 显示不支持
      primCalls.Menu.length = 0;
      hookState.length = 0;
      const effApiValue = {
        ...FULL_VALUE,
        scoutCommand: 'codex',
        scoutModel: 'gpt-5',
        scoutEffort: '',
        divergeCommand: 'kimi',
        divergeModel: 'kimi-k2-thinking',
        noveltyCommand: 'agy',
        noveltyModel: 'gemini-4-carbon-high',
        reviewVotes: 'codex:gpt-5@high,kimi:kimi-k2.5',
      };
      const effReadyApi = {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'research-dispatch', revision: 9, user: {}, value: effApiValue, schema: REAL_SCHEMA }] } }),
        update: async (_ns, patch) => { savedPatches.push(patch); return { ok: true, value: {} }; },
      };
      bindSettingsView(modWithPrim,{
        slots: { inject: (n, fn) => { regPrimSlot = { slot: n, ...fn() }; }, register: (def, comp) => ({ def, comp }) },
        get: () => undefined,
        remote: { settings: effReadyApi },
      });
      registered = regPrimSlot;
      let pEff = await settle(render());
      const coupledNotes = pEff.notes.filter((n) => n['data-effort-mode'] === 'coupled');
      const unsupNotes = pEff.notes.filter((n) => n['data-effort-mode'] === 'unsupported');
      const selEffortBtns = pEff.buttons.filter((b) => b['data-effort-mode'] === 'selectable');
      ok(coupledNotes.length === 2
        && coupledNotes.every((n) => n.role === 'note' && !Object.prototype.hasOwnProperty.call(n, 'disabled'))
        && coupledNotes.some((n) => txt23(n.children).includes('随模型 · thinking'))
        && coupledNotes.some((n) => txt23(n.children).includes('随模型 · high')),
        'v2.3.1：*-thinking 与 *-high 模型以只读说明呈现「随模型」思考强度，不再伪装成第三个控件');
      ok(unsupNotes.length === 1 && unsupNotes[0].role === 'note' && txt23(unsupNotes[0].children).includes('不透传')
        && pEff.notes.length === 3 && !pEff.buttons.some((b) => ['coupled', 'unsupported'].includes(b['data-effort-mode'])),
        'v2.3.1：不支持席位以非交互说明诚实标注默认不透传');
      const inheritedEffortTree = mod.__test.EffortPicker({
        exec: '', model: '', effectiveModel: 'claude-sonnet-4-5', value: '', inheritedEffort: 'high', disabled: true, ariaLabel: '由谁查重思考强度',
      });
      const inheritedEffortNote = [].concat(inheritedEffortTree.props.children || []).flat(Infinity).find((n) => n && n.props && n.props['data-effort-mode'] === 'inherited');
      ok(inheritedEffortTree.type === 'div' && !inheritedEffortTree.props.children.some((n) => n && n.type === 'button')
        && inheritedEffortNote && inheritedEffortNote.type === 'span' && inheritedEffortNote.props.role === 'note'
        && txt23(inheritedEffortNote.props.children).includes('随项目 · high'),
        '审美二轮：未覆盖且项目默认有明确强度时，以只读说明「随项目」呈现，与随模型/不透传同一语法');
      const voteDeletes = pEff.buttons.filter((b) => String(b.className || '').includes('rdp-item-vote-del'));
      const deleteOrder = pEff.buttons.map((b, i) => (String(b.className || '').includes('rdp-item-vote-del') ? i : -1)).filter((i) => i >= 0);
      const voteExecOrder = pEff.buttons.map((b, i) => (/^票 \d+ 执行工具$/.test(String(b['aria-label'] || '')) ? i : -1)).filter((i) => i >= 0);
      ok(pEff.voteCaptions.length === 2 && pEff.voteCaptions.every((c) => txt23(c.children).includes('删除'))
        && voteDeletes.length === 2 && deleteOrder.length === 2 && voteExecOrder.length === 2 && deleteOrder.every((di, i) => di < voteExecOrder[i])
        && pEff.voteControlCounts.length === 2 && pEff.voteControlCounts.every((n) => n === 3),
        'v2.3.1：删除按钮归属票号同行，票控件网格只余工具、模型与思考强度三项');
      ok(selEffortBtns.length >= 2 && primCalls.Menu.some((m) => m.selectedId === 'high' && m.portal === true),
        'v2.3.1：支持席位（codex:gpt-5）使用 Prim.Menu(portal:true) 展示可选思考强度');
      // 点击文献调研 EffortPicker 触发打开菜单并选中 medium → 保存 scoutEffort
      const scoutEffBtn = selEffortBtns.find((b) => String(b['aria-label'] || '').includes('由谁调研'));
      scoutEffBtn.onClick();
      pEff = render();
      const medItem = pEff.buttons.find((b) => b['data-prim-item'] === 'medium');
      ok(!!medItem, 'v2.3.1：点击思考强度选择器展开 Prim.Menu 含 默认 / low / medium / high / xhigh');
      medItem.onClick();
      pEff = render();
      savedPatches = [];
      pEff.buttons.find((b) => txt23(b.children) === '保存').onClick();
      await tick(); await tick();
      ok(savedPatches.length === 1 && savedPatches[0].scoutEffort === 'medium',
        'v2.3.1：选择思考强度 medium 并保存后完整提交 scoutEffort: "medium"');

      // 验证 /swarm 右侧 Dock 选项卡切换与常驻人类唯一裁决台（即使切换检视 Worker 节点也不消失）
      mod.__test.setSwarmSnapshot({
        ok: true,
        repoRoot: repo,
        repoName: '科研工作流',
        initialized: true,
        activeTopic: 'demo-topic',
        stages: [{ id: 'S4', code: 'S4', title: '多票盲审', badge: '2 票', status: 'done' }],
        ideas: [{ ideaId: 'idea_01', rank: 1, meanScore25: 21.0, voteCount: 2, verdict: 'pending' }],
        graph: {
          focusStage: 'S4',
          focusIdeaId: 'idea_01',
          nodes: [
            {
              id: 'w-codex',
              x: 590,
              y: 180,
              kind: 'worker',
              seat: 'codex',
              title: 'codex 票',
              subtitle: 'gpt-5 · high',
              badge: '21/25 · GO',
              status: 'done',
              inspect: {
                title: '盲审 Worker：codex',
                dims: { novelty: 4, feasibility: 4, baseline_fit: 4, impl_cost: 5, expected_gain: 4 },
                pushedInputs: [{ label: '唯一工单', rel: 'ideas/demo-topic/briefs/idea_01.md', sha: '112233445566' }],
                preview: 'WORKER_RAW_PREVIEW_TOKEN',
              },
            },
            {
              id: 'gate-s5',
              x: 848,
              y: 255,
              kind: 'gate',
              title: '人类拍板',
              subtitle: '21.0/25',
              badge: '待裁决',
              status: 'pending',
              inspect: {
                title: '人类裁决单',
                canVerdict: true,
                ideaId: 'idea_01',
                metaRows: [['总均分', '21.0 / 25']],
              },
            },
          ],
          edges: [{ id: 'e-wg', from: 'w-codex', to: 'gate-s5', status: 'done' }],
        },
      });
      hookState.length = 0;
      swTree = renderSwarm23();
      const workerG = find23(swTree, (n) => n.type === 'g' && String((n.props || {}).className || '').includes('rdp-gnode'))[0];
      workerG.props.onClick();
      swTree = renderSwarm23();
      const verdictDockVisible = find23(swTree, (n) => String((n.props || {}).className || '').includes('rdp-verdict-dock')).length === 1;
      const bottomDrawer = find23(swTree, (n) => String((n.props || {}).className || '').includes('rdp-bottom-drawer'))[0];
      ok(verdictDockVisible && !!bottomDrawer && txt23(bottomDrawer.props.children).includes('盲审 Worker：codex'),
        '方向 A：点击沙箱 Worker 后右栏常驻人类裁决台，底部节点检视抽屉随实际选中节点切换');
      const hasPreviewInAudit = find23(swTree, (n) => String((n.props || {}).className || '').includes('rdp-quote') && txt23((n.props || {}).children).includes('WORKER_RAW_PREVIEW_TOKEN')).length === 1;
      ok(hasPreviewInAudit, '方向 A：底部检视抽屉直接展示推式隔离来源与原始证据预览，无需另切页签');

      // ⑥ Codex 复审回归（P0-02 缺 socket.remoteAddress 拒绝 / N20 乱序快照不覆盖 / P2-21 部分注册回滚与断链恢复）
      ok(host.isLocalBridgeRequestAllowed({
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
        socket: {},
      }) === false, 'P0-02：缺失 socket.remoteAddress 的 HTTP 请求必须默认 fail-closed 拒绝');

      // N20：乱序响应——先发慢请求、后发快请求，慢请求晚到绝不覆盖新快照
      mod.__test.resetSwarmSnapshot();
      mod.__test.setConnection(null);
      let resolveSlow = null;
      const slowPromise = new Promise((r) => { resolveSlow = r; });
      const seqFetch = async (_u, init) => {
        const body = JSON.parse(String((init && init.body) || '{}'));
        if (body.topic === 'slow-old') {
          await slowPromise;
          return { status: 200, ok: true, json: async () => ({ ok: true, value: { repoRoot: repo, activeTopic: 'slow-old', ideas: [] } }) };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, value: { repoRoot: repo, activeTopic: 'fast-new', ideas: [] } }) };
      };
      const pSlow = mod.__test.fetchSwarmSnapshot({ repoRoot: repo, topic: 'slow-old' }, seqFetch);
      const pFast = mod.__test.fetchSwarmSnapshot({ repoRoot: repo, topic: 'fast-new' }, seqFetch);
      await pFast;
      resolveSlow();
      await pSlow;
      ok(mod.__test.swarmSnapshot() && mod.__test.swarmSnapshot().activeTopic === 'fast-new',
        'N20：迟到的旧拓扑快照响应被单调请求序号丢弃，不覆盖最新课题状态');

      // P2-4：跨课题切换竞态——课题 A 的动作发起后切换到课题 B 并加载成功，随后 A 的动作迟到返回不得把共享快照回滚为 A
      mod.__test.resetSwarmSnapshot();
      let resolveActA = null;
      const actAPromise = new Promise((r) => { resolveActA = r; });
      const crossTopicFetch = async (url, init) => {
        const body = JSON.parse(String((init && init.body) || '{}'));
        if (String(url).includes('/action')) {
          await actAPromise;
          return {
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              snapshot: { repoRoot: repo, activeTopic: 'topic-a', ideas: [] },
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            value: { repoRoot: repo, activeTopic: body.topic || 'topic-b', ideas: [] },
          }),
        };
      };
      const pActA = mod.__test.postDispatchAction({ repoRoot: repo, topic: 'topic-a', action: 'run-brief', ideaId: 'idea_01' }, crossTopicFetch);
      await mod.__test.fetchSwarmSnapshot({ repoRoot: repo, topic: 'topic-b' }, crossTopicFetch);
      ok(mod.__test.swarmSnapshot() && mod.__test.swarmSnapshot().activeTopic === 'topic-b',
        'P2-4 前置：切换到 topic-b 后快照应为 topic-b');
      // 模拟 topic-b 加载后触发一次不带 topic 的自动轮询，其间 topic-a 动作迟到返回绝不得覆盖 topic-b
      let resolveAutoPoll = null;
      const autoPollGate = new Promise((r) => { resolveAutoPoll = r; });
      const pAutoPoll = mod.__test.fetchSwarmSnapshot({ repoRoot: repo }, async () => {
        await autoPollGate;
        return {
          status: 200,
          ok: true,
          json: async () => ({ ok: true, value: { repoRoot: repo, activeTopic: 'topic-b', ideas: [] } }),
        };
      });
      resolveActA();
      await pActA;
      ok(mod.__test.swarmSnapshot() && mod.__test.swarmSnapshot().activeTopic === 'topic-b',
        'P2-4：即便期间发起了不带 topic 的自动轮询，topic-a 的迟到动作快照也绝不得覆盖 topic-b');
      resolveAutoPoll();
      const autoPollVal = await pAutoPoll;
      ok(autoPollVal && autoPollVal.activeTopic === 'topic-b' && mod.__test.swarmSnapshot().activeTopic === 'topic-b',
        'P2-4：被拒的迟到动作不递增序号，后续 topic-b 自动轮询正常落地');

      // P2-21：webServer 部分注册失败完整回滚，且 connection 注销后自动重挂 HTTP 备用路由
      let regAttempt = 0;
      let rollbackDisposed = 0;
      host.apply({
        logger: () => ({ info() {}, error() {} }),
        inject: (deps, fn) => {
          if (Array.isArray(deps) && deps.includes('webServer')) {
            fn({
              webServer: {
                register: () => {
                  regAttempt += 1;
                  if (regAttempt === 2) throw new Error('second-route-boom');
                  return () => { rollbackDisposed += 1; };
                },
              },
              effect: (eff) => { eff(); },
            });
          }
        },
        on: () => () => {},
      }, { repoRoot: repo });
      ok(rollbackDisposed === 1, 'P2-21：webServer 第 2 条路由注册失败时自动回滚第 1 条已注册路由');

      let connDisposeCb = null;
      let webRegisteredCount = 0;
      let webUnmountedCount = 0;
      host.apply({
        logger: () => ({ info() {}, error() {} }),
        inject: (deps, fn) => {
          if (Array.isArray(deps) && deps.includes('connection')) {
            fn({
              connection: { fetch: { register: () => () => {} } },
              on: (ev, cb) => { if (ev === 'dispose') connDisposeCb = cb; },
            });
          } else if (Array.isArray(deps) && deps.includes('webServer')) {
            fn({
              webServer: {
                register: () => {
                  webRegisteredCount += 1;
                  return () => { webUnmountedCount += 1; };
                },
              },
              effect: (eff) => { eff(); },
            });
          }
        },
        on: () => () => {},
      }, { repoRoot: repo });
      if (typeof connDisposeCb === 'function') connDisposeCb();
      ok(webRegisteredCount === 4 && webUnmountedCount === 0,
        'P2-21：connection 通道卸载后自动重挂 4 条 HTTP 备用路由，含项目范围');

      // P1-7：写穿失败（ok: false）必须记入 logger.error、通过 /executors 暴露 lastSyncStatus，且前端不得误报「已保存并同步」
      {
        const syncFailErrors = [];
        const syncFailRoutes = new Map();
        const syncFailListeners = {};
        const brokenSyncRoot = path.join(tmp, 'repo-sync-fail');
        fs.mkdirSync(path.join(brokenSyncRoot, 'dispatch'), { recursive: true });
        fs.writeFileSync(path.join(brokenSyncRoot, 'dispatch', 'seats.json'), '{invalid-json', 'utf8');
        const failState = {
          repoRoot: brokenSyncRoot,
          seatsFile: 'dispatch/seats.json',
          scoutCommand: '',
          scoutModel: '',
          scoutEffort: '',
        };
        const failVolatile = {};
        for (const k of Object.keys(failState)) failVolatile[k] = { get: () => failState[k] };
        host.apply({
          logger: () => ({ info() {}, error: (m) => syncFailErrors.push(String(m)) }),
          on: (evt, fn) => { syncFailListeners[evt] = fn; return () => {}; },
          inject: (deps, fn) => {
            if (Array.isArray(deps) && deps.includes('webServer')) {
              fn({
                webServer: {
                  register: (route) => {
                    if (route && route.path) syncFailRoutes.set(route.path, route.handler);
                    return () => {};
                  },
                },
                effect: (eff) => { eff(); },
              });
            }
          },
        }, failVolatile);
        failState.scoutCommand = 'codex';
        syncFailListeners['loader/volatile-update']();
        ok(syncFailErrors.some((e) => e.includes('写穿同步失败')),
          'P1-7：syncPanelLineupToSeats 返回 ok:false 时宿主必须向 logger.error 报错留痕');

        const execHandler = syncFailRoutes.get('/api/research-dispatch/executors');
        let execStatusPayload = null;
        let execOtherRepoPayload = null;
        if (typeof execHandler === 'function') {
          await execHandler(
            {
              method: 'POST',
              headers: { host: '127.0.0.1:18789' },
              socket: { remoteAddress: '127.0.0.1' },
              body: { repoRoot: brokenSyncRoot, refresh: false },
            },
            {
              writeHead() {},
              end(txt) { execStatusPayload = JSON.parse(String(txt || '{}')); },
            },
          );
          await execHandler(
            {
              method: 'POST',
              headers: { host: '127.0.0.1:18789' },
              socket: { remoteAddress: '127.0.0.1' },
              body: { repoRoot: repo, refresh: false },
            },
            {
              writeHead() {},
              end(txt) { execOtherRepoPayload = JSON.parse(String(txt || '{}')); },
            },
          );
        }
        ok(execStatusPayload && execStatusPayload.ok === true
          && execStatusPayload.value && execStatusPayload.value.lastSyncStatus
          && execStatusPayload.value.lastSyncStatus.ok === false
          && execStatusPayload.value.lastSyncStatus.reason === 'bad-config'
          && Number(execStatusPayload.value.lastSyncStatus.seq) >= 1,
          'P1-7：/executors 桥接快照必须透出带单调 seq 的 lastSyncStatus.ok=false 与失败原因');
        ok(execOtherRepoPayload && execOtherRepoPayload.ok === true
          && execOtherRepoPayload.value && execOtherRepoPayload.value.lastSyncStatus === null,
          'P1-7：repoA 同步失败状态绝不得泄露给 repoB 的 /executors 请求');

        // 前端保存流程通过 RPC 收到递增 seq 的 lastSyncStatus.ok=false（即使客户端/服务端存在时钟偏移）时，必须展示「同步失败」；同 seq 陈旧失败不误报
        let rpcSyncSeq = 5;
        let rpcSyncFail = true;
        const mockFailSha = '111111111111';
        const mockFailConn = {
          rpc: {
            call: async (_ch, method, body) => {
              if (method === 'research-dispatch/executors') {
                const isArm = Boolean(body && body.armCas === true);
                return {
                  ok: true,
                  value: {
                    catalog: 'codex:gpt-5',
                    status: 'codex:1',
                    version: '2.3.1',
                    defaultRepoRoot: brokenSyncRoot,
                    repoRoot: brokenSyncRoot,
                    seatsSha: mockFailSha,
                    ...(isArm ? {
                      casArmed: true,
                      casConflict: false,
                      casToken: body.casToken,
                      casExpectedSeatsSha: mockFailSha,
                    } : {}),
                    workspaces: [],
                    lastSyncStatus: {
                      seq: rpcSyncSeq,
                      ok: !rpcSyncFail,
                      reason: rpcSyncFail ? 'bad-config' : '',
                      error: rpcSyncFail ? '配置文件损坏' : '',
                      at: 1000, // 刻意模拟大幅时钟偏移，验证基于 seq 判定
                    },
                  },
                };
              }
              return { ok: false, error: { message: 'unexpected' } };
            },
          },
        };
        try {
          mount({
            get: (n) => (n === 'connection' ? mockFailConn : undefined),
            remote: {
              settings: {
                describe: async () => ({
                  ok: true,
                  value: {
                    namespaces: [{
                      ns: 'research-dispatch',
                      revision: 12,
                      user: {},
                      value: {
                        ...FULL_VALUE,
                        repoRoot: brokenSyncRoot,
                        scoutCommand: '',
                      },
                      schema: REAL_SCHEMA,
                    }],
                  },
                }),
                update: async () => { rpcSyncSeq += 1; return { ok: true }; },
              },
            },
          });
          let viewSync = await settle(render());
          // 修改发散默认条数草稿并点击「保存」（seq 5 → 6，即便 at=1000 时钟偏移也应检出本次失败）
          const numIn = viewSync.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
          if (numIn && numIn.onChange) numIn.onChange({ target: { value: '12' } });
          viewSync = render();
          const saveBtn = viewSync.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存');
          if (saveBtn && saveBtn.onClick) saveBtn.onClick();
          for (let wi = 0; wi < 10; wi++) await tick();
          viewSync = render();
          ok(viewSync.texts.some((t) => t.includes('同步失败')) && !viewSync.texts.some((t) => t.includes('已保存并同步')),
            'P1-7：写穿失败时前端按单调 seq 识别（抗时钟偏移）并提示「同步失败」而非误报「已保存并同步」');
        } finally {
          mod.__test.setConnection(null);
        }

        // R2 P1-5：① 桥接不可达 / 未返回新同步回执时绝不误报「已保存并同步」，应展示「未确认同步」且允许点击「重试同步」；
        // ② 显式同步失败且 readDescriptor 返回新值（dirty=false）时，主按钮必须保持可点击「重试同步」，触发 resync:true 成功后转「已保存并同步」；
        // ③ 后端 /api/research-dispatch/executors 收到 resync:true 时在修复 seats.json 后重跑 syncPanelNow 并递增 seq 返回 ok:true。
        {
          // (a) 后端 resync:true 写穿恢复验证
          fs.writeFileSync(
            path.join(brokenSyncRoot, 'dispatch', 'seats.json'),
            JSON.stringify({ version: 1, default_backends: ['codex'], seats: [{ id: 'codex', kind: 'cli', command: 'codex', argv: [] }] }, null, 2),
            'utf8',
          );
          let resyncPayload = null;
          if (typeof execHandler === 'function') {
            await execHandler(
              {
                method: 'POST',
                headers: { host: '127.0.0.1:18789' },
                socket: { remoteAddress: '127.0.0.1' },
                body: { repoRoot: brokenSyncRoot, refresh: false, resync: true },
              },
              {
                writeHead() {},
                end(txt) { resyncPayload = JSON.parse(String(txt || '{}')); },
              },
            );
          }
          ok(resyncPayload && resyncPayload.ok === true
            && resyncPayload.value && resyncPayload.value.lastSyncStatus
            && resyncPayload.value.lastSyncStatus.ok === true
            && Number(resyncPayload.value.lastSyncStatus.seq) > Number(execStatusPayload.value.lastSyncStatus.seq),
            'R2 P1-5：/executors 收到 resync:true 时在授权工作区重跑 syncPanelNow 并返回递增 seq 的 ok:true');

          // (b) 前端：保存后验证桥接不可达 → saved-unverified + 可重试；同步失败且 desc 更新至新值（dirty=false）→ 按钮保持「重试同步」可点击并经 resync:true 恢复「已保存并同步」
          let serverCountVal = '';
          let bridgeMode = 'ready';
          let mockSeq = 10;
          const mockRetrySha = '222222222222';
          const resyncPayloadsSeen = [];
          const mockRetryConn = {
            rpc: {
              call: async (_ch, method, body) => {
                if (method === 'research-dispatch/executors') {
                  if (body && body.resync === true) resyncPayloadsSeen.push(body);
                  if (bridgeMode === 'unreachable') {
                    return { ok: false, error: { message: 'bridge unavailable' } };
                  }
                  const isArm = Boolean(body && body.armCas === true);
                  if (body && body.resync === true) mockSeq += 1;
                  return {
                    ok: true,
                    value: {
                      catalog: 'codex:gpt-5',
                      status: 'codex:1',
                      version: '2.3.1',
                      defaultRepoRoot: brokenSyncRoot,
                      repoRoot: brokenSyncRoot,
                      seatsSha: mockRetrySha,
                      ...(isArm ? {
                        casArmed: true,
                        casConflict: false,
                        casToken: body.casToken,
                        casExpectedSeatsSha: mockRetrySha,
                      } : {}),
                      workspaces: [],
                      lastSyncStatus: {
                        seq: mockSeq,
                        ok: bridgeMode === 'ok' || bridgeMode === 'ready',
                        reason: bridgeMode === 'fail' ? 'bad-config' : '',
                        error: bridgeMode === 'fail' ? '配置文件仍损坏' : '',
                        ...(body && body.casToken ? { casToken: body.casToken } : {}),
                        at: 1000,
                      },
                    },
                  };
                }
                return { ok: false, error: { message: 'unexpected' } };
              },
            },
          };
          try {
            mod.__test.setBridgeSnapshot(null);
            mount({
              get: (n) => (n === 'connection' ? mockRetryConn : undefined),
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 15,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: brokenSyncRoot,
                          divergeCount: serverCountVal,
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async (_ns, patch) => {
                    if (patch.divergeCount !== undefined) serverCountVal = patch.divergeCount;
                    bridgeMode = 'unreachable';
                    return { ok: true };
                  },
                },
              },
            });
            let vUnv = await settle(render());
            const numInUnv = vUnv.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            if (numInUnv && numInUnv.onChange) numInUnv.onChange({ target: { value: '14' } });
            vUnv = render();
            const saveBtn1 = vUnv.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存');
            if (saveBtn1 && saveBtn1.onClick) saveBtn1.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vUnv = render();
            const retryBtnUnv = vUnv.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
            ok(vUnv.texts.some((t) => t.includes('未确认同步'))
              && !vUnv.texts.some((t) => t.includes('已保存并同步'))
              && Boolean(retryBtnUnv) && !retryBtnUnv.disabled,
              'R2 P1-5：桥接不可达时严禁误报「已保存并同步」，应展示「未确认同步」且激活「重试同步」按钮');

            // 切至显式同步失败：即便 desc 已返回新值（dirty=false），按钮也必须可点击「重试同步」
            bridgeMode = 'fail';
            retryBtnUnv.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vUnv = render();
            const retryBtnFail = vUnv.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
            ok(vUnv.texts.some((t) => t.includes('同步失败'))
              && Boolean(retryBtnFail) && !retryBtnFail.disabled,
              'R2 P1-5：显式同步失败且 dirty=false 时「重试同步」按钮仍须保持可用（不可被禁用锁死）');

            // 修复后再次点击「重试同步」→ 透传 resync:true 且收到新 seq ok:true 后转「已保存并同步」
            bridgeMode = 'ok';
            retryBtnFail.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vUnv = render();
            ok(resyncPayloadsSeen.length >= 2
              && vUnv.texts.some((t) => t.includes('已保存并同步'))
              && !vUnv.texts.some((t) => t.includes('同步失败')),
              'R2 P1-5：点击「重试同步」发送 resync:true 并在收到新鲜 ok:true 回执后切换为「已保存并同步」');
          } finally {
            mod.__test.setConnection(null);
            mod.__test.setBridgeSnapshot(null);
          }
        }

        // R3 P1-5：resync:true 携带 expectedSeatsSha CAS 校验 —— 若期间 CLI 改写了 dispatch/seats.json，
        // 必须拒绝覆盖并返回 reason='seats-changed'，完整保留 CLI 改动且前端提示冲突刷新（绝不误报已保存）
        {
          const regMod = await import(new URL('../lib/registry.mjs', import.meta.url).href);
          const casSeatsRepo = path.join(tmp, 'repo-r3-p1-5-cas');
          fs.mkdirSync(path.join(casSeatsRepo, 'dispatch'), { recursive: true });
          const casSeatsFile = path.join(casSeatsRepo, 'dispatch', 'seats.json');
          fs.writeFileSync(
            casSeatsFile,
            JSON.stringify({
              version: 2,
              default_backends: ['codex'],
              lineup: { scout: { seat: 'codex', model: 'init-model' } },
              seats: [
                { id: 'codex', kind: 'cli', command: 'codex', argv: [] },
                { id: 'claude', kind: 'cli', command: 'claude', argv: [] },
              ],
            }, null, 2) + '\n',
            'utf8',
          );
          const sha0 = regMod.computeSeatsSha(casSeatsRepo, 'dispatch/seats.json');
          ok(typeof sha0 === 'string' && sha0.length === 12,
            'R3 P1-5：computeSeatsSha 计算 12 位 seats.json 内容指纹');

          // (a) registry.syncPanelLineupToSeats 直接 CAS 校验
          const badCas = regMod.syncPanelLineupToSeats(
            casSeatsRepo,
            'dispatch/seats.json',
            { scoutCommand: 'codex', scoutModel: 'panel-stale-model' },
            { expectedSeatsSha: '000000000000' },
          );
          ok(badCas.ok === false && badCas.synced === false && badCas.reason === 'seats-changed' && badCas.seatsSha === sha0,
            'R3 P1-5：expectedSeatsSha 不匹配时 syncPanelLineupToSeats 返回 seats-changed 且不写盘');
          ok(JSON.parse(fs.readFileSync(casSeatsFile, 'utf8')).lineup.scout.model === 'init-model',
            'R3 P1-5：CAS 拦截后磁盘 seats.json 保持原内容不被覆盖');

          // (b) 端到端宿主 /executors + 前端保存失败 → CLI 修改 seats.json → 点击「重试同步」触发 seats-changed 冲突保护
          const casRoutes = new Map();
          const casState = {
            repoRoot: casSeatsRepo,
            seatsFile: 'dispatch/seats.json',
            scoutCommand: 'codex',
            scoutModel: 'panel-edit-model',
            scoutEffort: '',
            divergeCount: '10',
          };
          const casVolatile = {};
          for (const k of Object.keys(casState)) casVolatile[k] = { get: () => casState[k] };
          host.apply({
            logger: () => ({ info() {}, error() {} }),
            on: () => () => {},
            inject: (deps, fn) => {
              if (Array.isArray(deps) && deps.includes('webServer')) {
                fn({
                  webServer: {
                    register: (route) => {
                      if (route && route.path) casRoutes.set(route.path, route.handler);
                      return () => {};
                    },
                  },
                  effect: (eff) => { eff(); },
                });
              }
            },
          }, casVolatile);
          const casExecHandler = casRoutes.get('/api/research-dispatch/executors');
          const callRealExec = async (body) => {
            let out = null;
            await casExecHandler(
              {
                method: 'POST',
                headers: { host: '127.0.0.1:18789' },
                socket: { remoteAddress: '127.0.0.1' },
                body,
              },
              {
                writeHead() {},
                end(txt) { out = JSON.parse(String(txt || '{}')); },
              },
            );
            return out;
          };

          let dropPostSaveBridge = false;
          const seenExecBodies = [];
          const casConn = {
            rpc: {
              call: async (_ch, method, body) => {
                if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                seenExecBodies.push(body);
                if (dropPostSaveBridge && !(body && body.armCas === true)) {
                  return { ok: false, error: { message: 'transient bridge error' } };
                }
                const out = await callRealExec(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              },
            },
          };

          try {
            mod.__test.setBridgeSnapshot(null);
            mount({
              get: (n) => (n === 'connection' ? casConn : undefined),
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 21,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: casSeatsRepo,
                          scoutCommand: casState.scoutCommand,
                          scoutModel: casState.scoutModel,
                          divergeCount: casState.divergeCount,
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async (_ns, patch) => {
                    if (patch.divergeCount !== undefined) casState.divergeCount = patch.divergeCount;
                    return { ok: true };
                  },
                },
              },
            });

            let vCas = await settle(render());
            ok(mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsSha === sha0,
              'R3 P1-5：首次加载面板后 /executors 快照暴露当前 seatsSha');

            // 模拟保存瞬间桥接不可达 → 进入 saved-unverified，内部锁定 retryExpectedSeatsSha = sha0
            dropPostSaveBridge = true;
            const numInCas = vCas.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            if (numInCas && numInCas.onChange) numInCas.onChange({ target: { value: '16' } });
            vCas = render();
            const saveBtnCas = vCas.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存');
            saveBtnCas.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vCas = render();
            const retryBtnCas = vCas.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
            ok(vCas.texts.some((t) => t.includes('未确认同步')) && Boolean(retryBtnCas) && !retryBtnCas.disabled,
              'R3 P1-5：保存后桥接中断进入未确认同步并保留重试按钮');

            // 在用户点击重试前，CLI 独立修改了 dispatch/seats.json（模拟 CLI lineup）
            const cliRes = regMod.updateLineup(casSeatsRepo, { scout: 'claude:cli-chosen-model' });
            ok(cliRes && cliRes.ok === true, 'R3 P1-5 前置：CLI updateLineup 修改 seats.json 成功');
            const shaAfterCli = regMod.computeSeatsSha(casSeatsRepo, 'dispatch/seats.json');
            ok(shaAfterCli !== sha0, 'R3 P1-5 前置：CLI 修改后 seatsSha 发生变化');

            // 桥接恢复后点击「重试同步」→ 透传 expectedSeatsSha: sha0，后端返回 seats-changed 拒绝覆盖 CLI 改动
            dropPostSaveBridge = false;
            retryBtnCas.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vCas = render();
            const resyncCall = seenExecBodies.find((b) => b && b.resync === true);
            const diskAfterRetry = JSON.parse(fs.readFileSync(casSeatsFile, 'utf8'));
            ok(Boolean(resyncCall) && resyncCall.expectedSeatsSha === sha0,
              'R3 P1-5：重试同步请求必须携带保存前捕获的 expectedSeatsSha');
            ok(diskAfterRetry.lineup && diskAfterRetry.lineup.scout
              && diskAfterRetry.lineup.scout.seat === 'claude'
              && diskAfterRetry.lineup.scout.model === 'cli-chosen-model',
              'R3 P1-5：resync:true 冲突被 CAS 拦截，CLI 写入的 scout=claude:cli-chosen-model 完整保留不被覆盖');
            const refreshBtnCas = vCas.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
            ok(vCas.texts.some((t) => t.includes('已被外部修改') || t.includes('请刷新'))
              && !vCas.texts.some((t) => t.includes('已保存并同步'))
              && Boolean(refreshBtnCas) && !refreshBtnCas.disabled,
              'R3 P1-5：发生 seats-changed 冲突时前端展示冲突刷新提示、绝不误报已保存并切换为安全「刷新配置」按钮');

            // 点击「刷新配置」仅重新拉取状态（不发 resync:true），CLI 改动仍完好无损
            const resyncCountBeforeRefresh = seenExecBodies.filter((b) => b && b.resync === true).length;
            refreshBtnCas.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vCas = render();
            const resyncCountAfterRefresh = seenExecBodies.filter((b) => b && b.resync === true).length;
            const diskAfterRefresh = JSON.parse(fs.readFileSync(casSeatsFile, 'utf8'));
            ok(resyncCountAfterRefresh === resyncCountBeforeRefresh
              && diskAfterRefresh.lineup.scout.model === 'cli-chosen-model'
              && mod.__test.bridgeSnapshot().seatsSha === shaAfterCli,
              'R3 P1-5：点击「刷新配置」安全同步最新 seatsSha 且绝不发 resync:true 覆写 CLI 改动');

            // (c) Verifier #61 2a：Windows 盘符大小写 / 正反斜杠 / 尾部斜杠差异下仍准确匹配 BRIDGE_SNAPSHOT 并携带 expectedSeatsSha
            const winAltRoot = casSeatsRepo.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => (d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase()) + ':') + '/';
            seenExecBodies.length = 0;
            dropPostSaveBridge = false;
            mod.__test.setBridgeSnapshot({
              catalog: 'codex:gpt-5',
              status: 'codex:1',
              version: '2.3.1',
              defaultRepoRoot: casSeatsRepo,
              repoRoot: casSeatsRepo,
              seatsSha: shaAfterCli,
              workspaces: [],
              lastSyncStatus: { seq: 100, ok: true, reason: '', error: '', at: Date.now() },
            });
            let winDescCount = casState.divergeCount;
            mount({
              get: (n) => (n === 'connection' ? casConn : undefined),
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 22,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: winAltRoot,
                          scoutCommand: 'codex',
                          scoutModel: 'panel-win-fmt',
                          divergeCount: winDescCount,
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async (_ns, patch) => {
                    if (patch.divergeCount !== undefined) winDescCount = patch.divergeCount;
                    return { ok: true };
                  },
                },
              },
            });
            dropPostSaveBridge = true;
            let vWin = await settle(render());
            // 重置快照为规范路径与 shaAfterCli（模拟打开页时后端返回 path.resolve 形态，但面板配置存的是斜杠/大小写变体）
            mod.__test.setBridgeSnapshot({
              catalog: 'codex:gpt-5',
              status: 'codex:1',
              version: '2.3.1',
              defaultRepoRoot: casSeatsRepo,
              repoRoot: casSeatsRepo,
              seatsSha: shaAfterCli,
              workspaces: [],
              lastSyncStatus: { seq: 100, ok: true, reason: '', error: '', at: Date.now() },
            });
            const numInWin = vWin.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            if (numInWin && numInWin.onChange) numInWin.onChange({ target: { value: '18' } });
            vWin = render();
            vWin.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vWin = render();
            dropPostSaveBridge = false;
            const retryWinBtn = vWin.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
            ok(Boolean(retryWinBtn) && !retryWinBtn.disabled, 'Verifier #61 2a 前置：路径格式变体保存后进入未确认重试态');
            seenExecBodies.length = 0;
            retryWinBtn.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            const winResyncCall = seenExecBodies.find((b) => b && b.resync === true);
            ok(Boolean(winResyncCall) && winResyncCall.expectedSeatsSha === shaAfterCli,
              'Verifier #61 2a：Windows 路径正反斜杠/尾部斜杠/盘符大小写差异不得绕过 expectedSeatsSha CAS');

            // (d) Verifier #61 2b：手动在输入框键入新 repoRoot（保存前未预拉快照）且首次写穿失败时，应回退捕获 post-save bridgeSnap.seatsSha
            const typedRepoB = path.join(tmp, 'repo-r3-p1-5-typed-b');
            fs.mkdirSync(path.join(typedRepoB, 'dispatch'), { recursive: true });
            const typedSeatsB = path.join(typedRepoB, 'dispatch', 'seats.json');
            fs.writeFileSync(
              typedSeatsB,
              JSON.stringify({
                version: 2,
                default_backends: ['codex'],
                lineup: { scout: { seat: 'codex', model: 'repoB-init' } },
                seats: [
                  { id: 'codex', kind: 'cli', command: 'codex', argv: [] },
                  { id: 'claude', kind: 'cli', command: 'claude', argv: [] },
                ],
              }, null, 2) + '\n',
              'utf8',
            );
            const shaB0 = regMod.computeSeatsSha(typedRepoB, 'dispatch/seats.json');
            let typedRootVal = casSeatsRepo;
            let typedSeq = 200;
            let typedMode = 'fail-first';
            const typedBodies = [];
            const typedConn = {
              rpc: {
                call: async (_ch, method, body) => {
                  if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                  typedBodies.push(body);
                  if (body && body.resync === true) {
                    const syncRes = regMod.syncPanelLineupToSeats(
                      typedRepoB,
                      'dispatch/seats.json',
                      { scoutCommand: 'codex', scoutModel: 'panel-clobber-b' },
                      { expectedSeatsSha: body.expectedSeatsSha },
                    );
                    typedSeq += 1;
                    return {
                      ok: true,
                      value: {
                        catalog: 'codex:gpt-5',
                        status: 'codex:1',
                        version: '2.3.1',
                        defaultRepoRoot: typedRepoB,
                        repoRoot: typedRepoB,
                        seatsSha: syncRes.seatsSha || regMod.computeSeatsSha(typedRepoB, 'dispatch/seats.json'),
                        workspaces: [],
                        lastSyncStatus: {
                          seq: typedSeq,
                          ok: Boolean(syncRes.ok),
                          synced: Boolean(syncRes.synced),
                          reason: syncRes.reason || '',
                          error: syncRes.error || '',
                          at: Date.now(),
                        },
                      },
                    };
                  }
                  const isRepoB = body && body.repoRoot === typedRepoB;
                  if (isRepoB && typedMode === 'fail-first') {
                    typedSeq += 1;
                    return {
                      ok: true,
                      value: {
                        catalog: 'codex:gpt-5',
                        status: 'codex:1',
                        version: '2.3.1',
                        defaultRepoRoot: typedRepoB,
                        repoRoot: typedRepoB,
                        seatsSha: shaB0,
                        workspaces: [],
                        lastSyncStatus: {
                          seq: typedSeq,
                          ok: false,
                          synced: false,
                          reason: 'lock-timeout',
                          error: '锁暂时被占用',
                          at: Date.now(),
                        },
                      },
                    };
                  }
                  return {
                    ok: true,
                    value: {
                      catalog: 'codex:gpt-5',
                      status: 'codex:1',
                      version: '2.3.1',
                      defaultRepoRoot: casSeatsRepo,
                      repoRoot: casSeatsRepo,
                      seatsSha: shaAfterCli,
                      workspaces: [],
                      lastSyncStatus: { seq: typedSeq, ok: true, reason: '', error: '', at: Date.now() },
                    },
                  };
                },
              },
            };
            mod.__test.setBridgeSnapshot(null);
            mount({
              get: (n) => (n === 'connection' ? typedConn : undefined),
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 23,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: typedRootVal,
                          scoutCommand: 'codex',
                          scoutModel: 'panel-clobber-b',
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async (_ns, patch) => {
                    if (patch.repoRoot !== undefined) typedRootVal = patch.repoRoot;
                    return { ok: true };
                  },
                },
              },
            });
            let vTyped = await settle(render());
            // 直接在输入框键入新 repoB（仅改 repoRoot 非阵容键）并保存：即便目标曾有历史失败回执，纯切换项目不写 seats.json，直接「已保存并同步」且不触碰 repoB 磁盘
            const pathInTyped = vTyped.inputs.find((p) => String(p.className || '').includes('rdp-in-path'));
            pathInTyped.onChange({ target: { value: typedRepoB } });
            vTyped = render();
            vTyped.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vTyped = render();
            const diskRepoB = JSON.parse(fs.readFileSync(typedSeatsB, 'utf8'));
            ok(vTyped.texts.some((t) => t.includes('已保存并同步'))
              && !vTyped.texts.some((t) => t.includes('同步失败'))
              && !vTyped.texts.some((t) => t.includes('配置冲突'))
              && diskRepoB.lineup.scout.model === 'repoB-init',
              'Verifier #61 2b（R7 Verifier P2 更新）：手输纯切 repoRoot 不写穿 seats.json，忽略目标历史失败直接「已保存并同步」且保留 repoB 原配置');
          } finally {
            mod.__test.setConnection(null);
            mod.__test.setBridgeSnapshot(null);
          }
        }

        // R4 P1-1：DSH 首次保存 CAS 保护（armCas 预检 + loader/volatile-update 期间竞态拦截）：
        // (a) CLI 在面板首次点击「保存」前修改 dispatch/seats.json → armCas 预检立即中止，不调 writePatch、保留草稿、保留 CLI 改动；
        // (b) 面板通过 armCas 预检后，在 writePatch 进行期间 CLI 竞态修改 seats.json → loader/volatile-update 消费已武装 expectedSeatsSha，
        //     syncPanelLineupToSeats 在文件锁内返回 reason='seats-changed'，前端呈 sync-conflict 且保留 CLI 改动。
        {
          const regMod = await import(new URL('../lib/registry.mjs', import.meta.url).href);
          const firstCasRepo = path.join(tmp, 'repo-r4-p1-1-first-save-cas');
          fs.mkdirSync(path.join(firstCasRepo, 'dispatch'), { recursive: true });
          const firstCasSeatsFile = path.join(firstCasRepo, 'dispatch', 'seats.json');
          fs.writeFileSync(
            firstCasSeatsFile,
            JSON.stringify({
              version: 2,
              default_backends: ['codex'],
              lineup: { scout: { seat: 'codex', model: 'initial-disk-model' } },
              seats: [
                { id: 'codex', kind: 'cli', command: 'codex', argv: [] },
                { id: 'claude', kind: 'cli', command: 'claude', argv: [] },
              ],
            }, null, 2) + '\n',
            'utf8',
          );
          const shaInit = regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json');

          const firstCasRoutes = new Map();
          const firstCasListeners = {};
          const firstCasState = {
            repoRoot: firstCasRepo,
            seatsFile: 'dispatch/seats.json',
            scoutCommand: 'codex',
            scoutModel: 'panel-stale-model',
            scoutEffort: '',
            divergeCount: '10',
          };
          const firstCasVolatile = {};
          for (const k of Object.keys(firstCasState)) firstCasVolatile[k] = { get: () => firstCasState[k] };
          host.apply({
            logger: () => ({ info() {}, error() {} }),
            on: (evt, fn) => { firstCasListeners[evt] = fn; return () => {}; },
            inject: (deps, fn) => {
              if (Array.isArray(deps) && deps.includes('webServer')) {
                fn({
                  webServer: {
                    register: (route) => {
                      if (route && route.path) firstCasRoutes.set(route.path, route.handler);
                      return () => {};
                    },
                  },
                  effect: (eff) => { eff(); },
                });
              }
            },
          }, firstCasVolatile);

          const firstExecHandler = firstCasRoutes.get('/api/research-dispatch/executors');
          const callFirstExec = async (body) => {
            let out = null;
            await firstExecHandler(
              {
                method: 'POST',
                headers: { host: '127.0.0.1:18789' },
                socket: { remoteAddress: '127.0.0.1' },
                body,
              },
              {
                writeHead() {},
                end(txt) { out = JSON.parse(String(txt || '{}')); },
              },
            );
            return out;
          };

          const seenFirstBodies = [];
          let execCallOverride = null;
          const firstCasConn = {
            rpc: {
              call: async (_ch, method, body) => {
                if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                seenFirstBodies.push(body);
                if (typeof execCallOverride === 'function') {
                  return execCallOverride(body, callFirstExec);
                }
                const out = await callFirstExec(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              },
            },
          };

          let writePatchCalls = 0;
          let onWritePatchHook = null;
          let failWritePatchWith = null;
          try {
            mod.__test.setBridgeSnapshot(null);
            mount({
              get: (n) => (n === 'connection' ? firstCasConn : undefined),
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 31,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: firstCasRepo,
                          scoutCommand: firstCasState.scoutCommand,
                          scoutModel: firstCasState.scoutModel,
                          divergeCount: firstCasState.divergeCount,
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async (_ns, patch) => {
                    writePatchCalls += 1;
                    if (failWritePatchWith) {
                      const err = failWritePatchWith;
                      failWritePatchWith = null;
                      throw err;
                    }
                    if (patch.divergeCount !== undefined) firstCasState.divergeCount = patch.divergeCount;
                    if (patch.scoutCommand !== undefined) firstCasState.scoutCommand = patch.scoutCommand;
                    if (patch.scoutModel !== undefined) firstCasState.scoutModel = patch.scoutModel;
                    if (typeof onWritePatchHook === 'function') onWritePatchHook(patch);
                    if (typeof firstCasListeners['loader/volatile-update'] === 'function') {
                      firstCasListeners['loader/volatile-update']();
                    }
                    return { ok: true };
                  },
                },
              },
            });

            // (a) 面板加载后（捕获 shaInit），CLI 修改 seats.json → 面板首次点击「保存」必须被 armCas 预检拦截
            let vFirst = await settle(render());
            ok(mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsSha === shaInit,
              'R4 P1-1 前置：面板加载完成捕获初始 seatsSha');

            const cliPreRes = regMod.updateLineup(firstCasRepo, { scout: 'claude:cli-before-first-save' });
            ok(cliPreRes && cliPreRes.ok === true, 'R4 P1-1(a) 前置：CLI 修改 seats.json 成功');
            const shaAfterPreCli = regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json');
            ok(shaAfterPreCli !== shaInit, 'R4 P1-1(a) 前置：CLI 修改后 seatsSha 变更');

            const numInA = vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            numInA.onChange({ target: { value: '22' } });
            vFirst = render();
            seenFirstBodies.length = 0;
            writePatchCalls = 0;
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();

            const armCallA = seenFirstBodies.find((b) => b && b.armCas === true);
            const diskAfterPreAbort = JSON.parse(fs.readFileSync(firstCasSeatsFile, 'utf8'));
            const numAfterPreAbort = vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            const refreshBtnA = vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
            ok(Boolean(armCallA) && armCallA.expectedSeatsSha === shaInit,
              'R4 P1-1(a)：首次保存必须在 writePatch 前发送 armCas:true 与 expectedSeatsSha');
            ok(writePatchCalls === 0,
              'R4 P1-1(a)：检测到外部修改时必须在调用 writePatch 之前中止（不污染 cordis.patch.yml）');
            ok(numAfterPreAbort && numAfterPreAbort.value === '22',
              'R4 P1-1(a)：预检中止后完整保留用户草稿（divergeCount=22）');
            ok(diskAfterPreAbort.lineup.scout.seat === 'claude'
              && diskAfterPreAbort.lineup.scout.model === 'cli-before-first-save',
              'R4 P1-1(a)：CLI 改动完好保留不被面板首次保存覆写');
            ok(vFirst.texts.some((t) => t.includes('已被外部修改'))
              && !vFirst.texts.some((t) => t.includes('已保存并同步'))
              && Boolean(refreshBtnA) && !refreshBtnA.disabled
              && mod.__test.bridgeSnapshot().seatsSha === shaInit,
              'R4 P1-1(a)：前端进入 sync-conflict 态、展示「刷新配置」按钮且不静默推进旧 seatsSha');

            // 点击「刷新配置」安全同步至 shaAfterPreCli（不写盘不发 resync）
            refreshBtnA.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            ok(writePatchCalls === 0 && mod.__test.bridgeSnapshot().seatsSha === shaAfterPreCli,
              'R4 P1-1(a)：点击「刷新配置」更新最新 seatsSha 且绝不覆写磁盘');

            // (b) 竞态窗口保护：armCas 预检通过后、writePatch 执行期间 CLI 并发改写 seats.json →
            //     loader/volatile-update 消费 pendingCasByTarget，在文件锁内以 seats-changed 拦截且保留 CLI 改动
            const numInB = vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            numInB.onChange({ target: { value: '24' } });
            vFirst = render();
            seenFirstBodies.length = 0;
            writePatchCalls = 0;
            onWritePatchHook = () => {
              // 模拟 armCas 已武装但 loader/volatile-update 尚未落盘前的并发 CLI 写入
              regMod.updateLineup(firstCasRepo, { scout: 'claude:cli-during-writepatch-race' });
            };
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            onWritePatchHook = null;

            const armCallB = seenFirstBodies.find((b) => b && b.armCas === true);
            const diskAfterRace = JSON.parse(fs.readFileSync(firstCasSeatsFile, 'utf8'));
            const refreshBtnB = vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
            ok(Boolean(armCallB) && armCallB.expectedSeatsSha === shaAfterPreCli && writePatchCalls === 1,
              'R4 P1-1(b)：预检通过后武装 expectedSeatsSha 并继续 writePatch');
            ok(diskAfterRace.lineup.scout.seat === 'claude'
              && diskAfterRace.lineup.scout.model === 'cli-during-writepatch-race'
              && (!diskAfterRace.lineup.diverge || diskAfterRace.lineup.diverge.count !== 24),
              'R4 P1-1(b)：writePatch 期间竞态被 loader/volatile-update 消费的 armed CAS 拦截，CLI 改动完整保留');
            ok(vFirst.texts.some((t) => t.includes('已被外部修改'))
              && !vFirst.texts.some((t) => t.includes('已保存并同步'))
              && Boolean(refreshBtnB) && !refreshBtnB.disabled,
              'R4 P1-1(b)：竞态触发 reason=seats-changed 后前端展示 sync-conflict 与「刷新配置」按钮');

            // (c) Verifier #72 Defect 2：刷新配置 in-flight 禁用态（刷新中）→ 桥接失败保草稿并可重试 → 刷新成功后二次保存恢复已保存并同步
            // 先让面板刷新到最新 shaAfterRace，再由 CLI 改写触发预检冲突（dirty=true）以检验刷新中/刷新失败保草稿
            refreshBtnB.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            regMod.updateLineup(firstCasRepo, { scout: 'claude:cli-before-refresh-test' });
            const shaBeforeRefreshTest = regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json');

            vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
            vFirst = render();
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            const refreshBtnC = vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
            ok(Boolean(refreshBtnC) && !refreshBtnC.disabled
              && vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '28',
              'R4 P1-1(c) 前置：进入 pre-writePatch 冲突态并保留草稿 divergeCount=28');

            // 拦截刷新请求挂起：验证 in-flight 时按钮切为禁用「刷新中」且不翻回「保存」
            let releaseRefreshFail = null;
            execCallOverride = () => new Promise((resolve) => {
              releaseRefreshFail = () => resolve({ ok: false, error: { message: 'bridge temporarily down' } });
            });
            refreshBtnC.onClick();
            await tick();
            const vInFlight = render();
            const refreshingBtn = vInFlight.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新中');
            const discardInFlight = vInFlight.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '放弃');
            const straySaveInFlight = vInFlight.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存');
            ok(Boolean(refreshingBtn) && refreshingBtn.disabled === true
              && Boolean(discardInFlight) && discardInFlight.disabled === true
              && !straySaveInFlight
              && vInFlight.texts.some((t) => t.includes('正在刷新项目配置')),
              'R4 P1-1(c)：点击「刷新配置」请求进行中必须锁定为禁用「刷新中」，严禁提前翻回可点「保存」');

            // 令刷新失败（fetchBridgeSnapshot 返回 null）：必须保留草稿 28 且保持 sync-conflict 可重试
            releaseRefreshFail();
            for (let wi = 0; wi < 10; wi++) await tick();
            execCallOverride = null;
            vFirst = render();
            const refreshBtnRetry = vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
            const numAfterRefreshFail = vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            ok(numAfterRefreshFail && numAfterRefreshFail.value === '28'
              && vFirst.texts.some((t) => t.includes('刷新配置失败'))
              && Boolean(refreshBtnRetry) && !refreshBtnRetry.disabled,
              'R4 P1-1(c)：刷新失败时绝不静默清空草稿，保持 sync-conflict 提示并可重试刷新');

            // 恢复通道后再次点击「刷新配置」→ 同步至 shaBeforeRefreshTest、清空草稿、回到 idle；再编辑并保存成功
            refreshBtnRetry.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            ok(mod.__test.bridgeSnapshot().seatsSha === shaBeforeRefreshTest
              && vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === String(firstCasState.divergeCount),
              'R4 P1-1(c)：通道恢复后「刷新配置」更新最新 seatsSha 并安全清空旧草稿');

            vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '26' } });
            vFirst = render();
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            const diskAfterRecoverSave = JSON.parse(fs.readFileSync(firstCasSeatsFile, 'utf8'));
            ok(vFirst.texts.some((t) => t.includes('已保存并同步'))
              && diskAfterRecoverSave.lineup.diverge && diskAfterRecoverSave.lineup.diverge.count === 26,
              'R4 P1-1(c)：刷新恢复后再次编辑保存走完整 armCas → writePatch → syncPanelNow 闭环并成功落盘');

            // (d) Verifier #72 Defect 1：armCas 武装后若 writePatch 抛错，必须按 casToken 自动 disarmCas，
            //     严禁残留 30s 脏 CAS 条目导致后续非 armCas 的 loader/volatile-update 误报 seats-changed
            const shaBeforeFailWrite = mod.__test.bridgeSnapshot().seatsSha;
            vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '30' } });
            vFirst = render();
            seenFirstBodies.length = 0;
            failWritePatchWith = new Error('revision conflict');
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 12; wi++) await tick();
            vFirst = render();

            const armCallD = seenFirstBodies.find((b) => b && b.armCas === true);
            const disarmCallD = seenFirstBodies.find((b) => b && b.disarmCas === true);
            ok(Boolean(armCallD) && Boolean(armCallD.casToken)
              && Boolean(disarmCallD)
              && disarmCallD.casToken === armCallD.casToken
              && disarmCallD.expectedSeatsSha === shaBeforeFailWrite,
              'R4 P1-1(d)：writePatch 抛错后必须按原 casToken 发送 disarmCas:true 释放已武装条目');
            ok(mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsSha === shaBeforeFailWrite
              && vFirst.texts.some((t) => t.includes('revision conflict')),
              'R4 P1-1(d)：disarmCas 返回绝不覆盖 BRIDGE_SNAPSHOT，前端如实展示 writePatch 报错');

            // 验证 disarmCas 确实清除了服务端 pendingCasByTarget：期间 CLI 修改 seats.json，随后非 armCas 的 loader/volatile-update 不会误报 seats-changed
            regMod.updateLineup(firstCasRepo, { scout: 'claude:cli-after-disarm' });
            firstCasState.divergeCount = '31';
            const syncAfterDisarm = firstCasListeners['loader/volatile-update']();
            ok(syncAfterDisarm && syncAfterDisarm.ok === true,
              'R4 P1-1(d)：disarmCas 清除后，后续非 armCas 的 loader/volatile-update 不会被残留 CAS 误杀为 seats-changed');

            // 验证服务端 casToken 隔离：错 token 绝不可 disarm 他人武装的条目，正确 token 方可 disarm
            const curShaTok = regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json');
            const armResTok = await callFirstExec({
              repoRoot: firstCasRepo,
              refresh: false,
              armCas: true,
              casToken: 'tok-owner-1',
              expectedSeatsSha: curShaTok,
            });
            const wrongDisarm = await callFirstExec({
              repoRoot: firstCasRepo,
              refresh: false,
              disarmCas: true,
              casToken: 'tok-other-2',
              expectedSeatsSha: curShaTok,
            });
            const rightDisarm = await callFirstExec({
              repoRoot: firstCasRepo,
              refresh: false,
              disarmCas: true,
              casToken: 'tok-owner-1',
              expectedSeatsSha: curShaTok,
            });
            ok(armResTok && armResTok.casConflict === false
              && wrongDisarm && wrongDisarm.disarmed === false
              && rightDisarm && rightDisarm.disarmed === true,
              'R4 P1-1(d)：服务端 disarmCas 严格校验 casToken，错 token 拒绝释放、原 token 精准释放');

            // (e) Verifier #78：被拒绝的陈旧 armCas 绝不可清空另一在途保存已武装的 pendingCasByTarget；
            //     以及顶部「刷新模型探测」在 sync-conflict 下仅当 fetchBridgeSnapshot 成功返回非空 snap 时才清除冲突态
            const shaBeforeTabRace = regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json');
            const tabAArm = await callFirstExec({
              repoRoot: firstCasRepo,
              refresh: false,
              armCas: true,
              casToken: 'tok-tab-a',
              expectedSeatsSha: shaBeforeTabRace,
            });
            regMod.updateLineup(firstCasRepo, { scout: 'claude:cli-winner-tab-race' });
            const tabBStaleArm = await callFirstExec({
              repoRoot: firstCasRepo,
              refresh: false,
              armCas: true,
              casToken: 'tok-tab-b',
              expectedSeatsSha: shaBeforeTabRace,
            });
            firstCasState.scoutCommand = 'codex';
            firstCasState.scoutModel = 'panel-clobber-attempt';
            const tabASyncRes = firstCasListeners['loader/volatile-update']();
            const diskAfterTabRace = JSON.parse(fs.readFileSync(firstCasSeatsFile, 'utf8'));
            ok(tabAArm && tabAArm.casConflict === false
              && tabBStaleArm && tabBStaleArm.casConflict === true
              && tabASyncRes && tabASyncRes.ok === false && tabASyncRes.reason === 'seats-changed'
              && diskAfterTabRace.lineup.scout.seat === 'claude'
              && diskAfterTabRace.lineup.scout.model === 'cli-winner-tab-race',
              'R4 P1-1(e)：Tab B 被拒的陈旧 armCas 绝不得清空 Tab A 已武装条目，CLI 写入在竞态窗口内完整受保');

            // 顶部「刷新模型探测」：先制造 sync-conflict，令探测失败时仍保持冲突态；成功返回后才切回 idle
            const staleShaForProbe = mod.__test.bridgeSnapshot().seatsSha;
            ok(staleShaForProbe !== regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json'),
              'R4 P1-1(e) 前置：当前快照 seatsSha 落后于磁盘');
            vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '33' } });
            vFirst = render();
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            ok(vFirst.texts.some((t) => t.includes('已被外部修改')),
              'R4 P1-1(e) 前置：进入 sync-conflict 态');

            let releaseProbeFail = null;
            execCallOverride = () => new Promise((resolve) => {
              releaseProbeFail = () => resolve({ ok: false, error: { message: 'probe down' } });
            });
            const probeRefreshBtn1 = vFirst.buttons.find((b) => String(b.className || '').includes('rdp-fleet-refresh'));
            probeRefreshBtn1.onClick();
            await tick();
            const vProbing = render();
            ok(vProbing.texts.some((t) => t.includes('已被外部修改')),
              'R4 P1-1(e)：点击顶部「刷新模型探测」进行中严禁提前清空 sync-conflict 态');
            releaseProbeFail();
            for (let wi = 0; wi < 10; wi++) await tick();
            execCallOverride = null;
            vFirst = render();
            ok(vFirst.texts.some((t) => t.includes('已被外部修改')),
              'R4 P1-1(e)：顶部「刷新模型探测」失败返回 null 时仍保留 sync-conflict 态');

            const probeRefreshBtn2 = vFirst.buttons.find((b) => String(b.className || '').includes('rdp-fleet-refresh'));
            probeRefreshBtn2.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            ok(!vFirst.texts.some((t) => t.includes('已被外部修改'))
              && mod.__test.bridgeSnapshot().seatsSha === regMod.computeSeatsSha(firstCasRepo, 'dispatch/seats.json'),
              'R4 P1-1(e)：顶部「刷新模型探测」成功返回新快照后清除 sync-conflict 并同步最新 seatsSha');

            // Verifier #80：saved-unverified 下点击顶部「刷新模型探测」不得清空 retryExpectedSeatsSha
            const shaBeforeUnvProbe = mod.__test.bridgeSnapshot().seatsSha;
            execCallOverride = async (body, callOrig) => {
              if (body && body.armCas === true) {
                const out = await callOrig(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              }
              return { ok: false, error: { message: 'bridge outage during post-save verify' } };
            };
            vFirst.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '35' } });
            vFirst = render();
            vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            ok(vFirst.texts.some((t) => t.includes('未确认同步')),
              'R4 P1-1(e) #80 前置：桥接中断进入 saved-unverified 态');

            // 期间 CLI 修改 seats.json，桥接恢复后用户先点顶部「刷新模型探测」，再点「重试同步」
            regMod.updateLineup(firstCasRepo, { scout: 'claude:cli-winner-after-unv-probe' });
            execCallOverride = null;
            vFirst.buttons.find((b) => String(b.className || '').includes('rdp-fleet-refresh')).onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            seenFirstBodies.length = 0;
            const retryAfterProbeBtn = vFirst.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
            ok(Boolean(retryAfterProbeBtn) && !retryAfterProbeBtn.disabled,
              'R4 P1-1(e) #80：saved-unverified 下探测刷新后「重试同步」仍保持可用');
            retryAfterProbeBtn.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vFirst = render();
            const resyncAfterProbe = seenFirstBodies.find((b) => b && b.resync === true);
            const diskAfterUnvProbeRetry = JSON.parse(fs.readFileSync(firstCasSeatsFile, 'utf8'));
            ok(Boolean(resyncAfterProbe) && resyncAfterProbe.expectedSeatsSha === shaBeforeUnvProbe
              && diskAfterUnvProbeRetry.lineup.scout.model === 'cli-winner-after-unv-probe'
              && vFirst.texts.some((t) => t.includes('已被外部修改')),
              'R4 P1-1(e) #80：saved-unverified 下点「刷新模型探测」保留 retryExpectedSeatsSha，后续「重试同步」仍准确拦截 CLI 改动');
          } finally {
            mod.__test.setConnection(null);
            mod.__test.setBridgeSnapshot(null);
          }
        }

        // R5 P1-1(a)/(b) + R5 P1-2：
        // - R5 P1-1(a)：bridge 激活（capturedSeatsSha !== undefined）时 armCas 失败/返回 null 必须 fail-closed，
        //               在 writePatch 之前中止、保留草稿、保留 CLI seats.json 改动、展示 sync-failed:；
        // - R5 P1-1(b)：armed CAS 条目超时（>30s TTL）后 loader/volatile-update 到达必须 fail-closed（reason='cas-expired'），
        //               记录 lastSyncStatus 且绝不覆写 CLI 改动；并验证 disarmCas 在超时后仍可干净释放自身条目；
        // - R5 P1-2：部分写穿（onlyKeys）+ 完整 Codex 复现链路：面板曾存 scout: codex -> CLI 改为 scout: agy ->
        //            面板仅改 divergeCount: 12 -> 冲突 -> 刷新配置 -> 仅改 divergeCount: 12 保存 ->
        //            成功落盘 divergeCount === 12 且完整保留 CLI 的 scout === 'agy'（含 resync:true 带 changedKeys）。
        {
          const regMod = await import(new URL('../lib/registry.mjs', import.meta.url).href);
          const r5Repo = path.join(tmp, 'repo-r5-cas-partial');
          fs.mkdirSync(path.join(r5Repo, 'dispatch'), { recursive: true });
          const r5SeatsFile = path.join(r5Repo, 'dispatch', 'seats.json');
          fs.writeFileSync(
            r5SeatsFile,
            JSON.stringify({
              version: 2,
              default_backends: ['codex'],
              lineup: {
                scout: { seat: 'codex', model: 'gpt-5' },
                diverge: { seat: 'claude', model: 'claude-sonnet-4-5', count: 10, use_dead_ends: true },
              },
              seats: [
                { id: 'codex', kind: 'cli', command: 'codex', argv: [] },
                { id: 'claude', kind: 'cli', command: 'claude', argv: [] },
                { id: 'agy', kind: 'cli', command: 'agy', argv: [] },
              ],
            }, null, 2) + '\n',
            'utf8',
          );

          // ── R5 P1-2 底层单测：syncPanelLineupToSeats(onlyKeys) 阶段组一致更新且绝不触碰未改动阶段 ──
          {
            const unitEmpty = regMod.syncPanelLineupToSeats(
              r5Repo,
              'dispatch/seats.json',
              { scoutCommand: 'claude', scoutModel: 'should-not-write', divergeCount: '25' },
              { onlyKeys: [] },
            );
            const unitRepoOnly = regMod.syncPanelLineupToSeats(
              r5Repo,
              'dispatch/seats.json',
              { scoutCommand: 'claude', scoutModel: 'should-not-write' },
              { onlyKeys: ['repoRoot'] },
            );
            ok(unitEmpty.ok === true && unitEmpty.synced === false && unitEmpty.reason === 'no-changes'
              && unitRepoOnly.ok === true && unitRepoOnly.synced === false && unitRepoOnly.reason === 'no-changes',
              'R5 P1-2：onlyKeys 为空或仅含非阵容键（如 repoRoot）时返回 no-changes 且不触碰 seats.json');

            // 仅改 divergeCount：保留 scout=codex:gpt-5 与 diverge.seat=claude，仅更新 count=14
            const unitCountOnly = regMod.syncPanelLineupToSeats(
              r5Repo,
              'dispatch/seats.json',
              { scoutCommand: 'claude', scoutModel: 'stale-panel', divergeCommand: 'codex', divergeCount: '14' },
              { onlyKeys: ['divergeCount'] },
            );
            const diskAfterUnitCount = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
            ok(unitCountOnly.ok === true && unitCountOnly.synced === true
              && diskAfterUnitCount.lineup.diverge.count === 14
              && diskAfterUnitCount.lineup.diverge.seat === 'claude'
              && diskAfterUnitCount.lineup.scout.seat === 'codex'
              && diskAfterUnitCount.lineup.scout.model === 'gpt-5',
              'R5 P1-2：onlyKeys=["divergeCount"] 仅更新发散条数，完整保留未改动 scout 与 diverge.seat');

            // 仅改 scoutModel：自动同组带入 scoutCommand/scoutEffort，完整更新 scout 同时绝不触碰 diverge/review/novelty
            const unitScoutModel = regMod.syncPanelLineupToSeats(
              r5Repo,
              'dispatch/seats.json',
              { scoutCommand: 'codex', scoutModel: 'o3', scoutEffort: 'high', divergeCount: '99', noveltyCommand: 'agy' },
              { onlyKeys: ['scoutModel'] },
            );
            const diskAfterUnitScout = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
            ok(unitScoutModel.ok === true && unitScoutModel.synced === true
              && diskAfterUnitScout.lineup.scout.seat === 'codex'
              && diskAfterUnitScout.lineup.scout.model === 'o3'
              && diskAfterUnitScout.lineup.scout.effort === 'high'
              && diskAfterUnitScout.lineup.diverge.count === 14
              && !diskAfterUnitScout.lineup.novelty,
              'R5 P1-2：onlyKeys=["scoutModel"] 同组联动 scoutCommand/scoutEffort 更新 scout，绝不触碰未改动 diverge/novelty');

            // 还原初始状态（scout: codex, count: 10）供端到端用例使用
            regMod.updateLineup(r5Repo, { scout: 'codex:gpt-5', divergeCount: 10 });
          }

          const r5Routes = new Map();
          const r5Listeners = {};
          const r5State = {
            repoRoot: r5Repo,
            seatsFile: 'dispatch/seats.json',
            scoutCommand: 'codex',
            scoutModel: 'gpt-5',
            scoutEffort: '',
            divergeCommand: '',
            divergeModel: '',
            divergeEffort: '',
            divergeCount: '10',
            divergeUseDeadEnds: '',
            reviewVotes: '',
            noveltyCommand: '',
            noveltyModel: '',
            noveltyEffort: '',
          };
          const r5Volatile = {};
          for (const k of Object.keys(r5State)) r5Volatile[k] = { get: () => r5State[k] };

          host.apply({
            logger: () => ({ info() {}, error() {} }),
            on: (evt, fn) => { r5Listeners[evt] = fn; return () => {}; },
            inject: (deps, fn) => {
              if (Array.isArray(deps) && deps.includes('webServer')) {
                fn({
                  webServer: {
                    register: (route) => {
                      if (route && route.path) r5Routes.set(route.path, route.handler);
                      return () => {};
                    },
                  },
                  effect: (eff) => { eff(); },
                });
              }
            },
          }, r5Volatile);

          const r5ExecHandler = r5Routes.get('/api/research-dispatch/executors');
          const callR5Exec = async (body) => {
            let out = null;
            await r5ExecHandler(
              {
                method: 'POST',
                headers: { host: '127.0.0.1:18789' },
                socket: { remoteAddress: '127.0.0.1' },
                body,
              },
              {
                writeHead() {},
                end(txt) { out = JSON.parse(String(txt || '{}')); },
              },
            );
            return out;
          };

          const r5SeenBodies = [];
          let r5RpcOverride = null;
          let r5WritePatchCalls = 0;
          let r5TriggerVolatileOnUpdate = true;
          let r5OnBeforeVolatile = null;
          const r5Conn = {
            rpc: {
              call: async (_ch, method, body) => {
                if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                r5SeenBodies.push(body);
                if (typeof r5RpcOverride === 'function') {
                  return r5RpcOverride(body, callR5Exec);
                }
                const out = await callR5Exec(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              },
            },
          };

          try {
            mod.__test.setBridgeSnapshot(null);
            mount({
              get: (n) => (n === 'connection' ? r5Conn : undefined),
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 50,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: r5Repo,
                          scoutCommand: r5State.scoutCommand,
                          scoutModel: r5State.scoutModel,
                          scoutEffort: r5State.scoutEffort,
                          divergeCount: r5State.divergeCount,
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async (_ns, patch) => {
                    r5WritePatchCalls += 1;
                    for (const [k, v] of Object.entries(patch || {})) {
                      r5State[k] = v;
                    }
                    if (typeof r5OnBeforeVolatile === 'function') {
                      r5OnBeforeVolatile(patch);
                    }
                    if (r5TriggerVolatileOnUpdate && typeof r5Listeners['loader/volatile-update'] === 'function') {
                      r5Listeners['loader/volatile-update']();
                    }
                    return { ok: true };
                  },
                },
              },
            });

            let vR5 = await settle(render());
            const shaR5Init = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
            ok(mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsSha === shaR5Init,
              'R5 前置：面板加载完成并捕获初始 seatsSha');

            // ── R5 P1-1(a)：bridge 激活时 armCas 失败/返回 null → 必须在 writePatch 前中止，保草稿保 CLI ──
            regMod.updateLineup(r5Repo, { scout: 'agy' });
            const shaAfterCliAgy = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
            r5RpcOverride = async () => ({ ok: false, error: { message: 'bridge unreachable' } });
            vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '19' } });
            vR5 = render();
            r5WritePatchCalls = 0;
            vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vR5 = render();

            const diskAfterArmFail = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
            const numAfterArmFail = vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            const saveBtnAfterArmFail = vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存');
            ok(r5WritePatchCalls === 0,
              'R5 P1-1(a)：armCas 返回 null 时必须在 writePatch 之前 fail-closed 中止（零写入）');
            ok(diskAfterArmFail.lineup.scout.seat === 'agy' && diskAfterArmFail.lineup.diverge.count === 10,
              'R5 P1-1(a)：armCas 失败中止后磁盘 CLI 改动（scout=agy）完整保留不被覆盖');
            ok(numAfterArmFail && numAfterArmFail.value === '19'
              && vR5.texts.some((t) => t.includes('无法连接项目同步桥接，未写入配置，请重试'))
              && Boolean(saveBtnAfterArmFail) && !saveBtnAfterArmFail.disabled,
              'R5 P1-1(a)：armCas 失败后保留用户草稿（19）、展示 sync-failed: 提示并保持可点「保存」重试');

            // ── R5 P1-2：完整 Codex 复现（面板曾存 scout:codex → CLI 改为 scout:agy → 面板仅改 divergeCount:12 →
            //            冲突 → 刷新配置 → 仅改 divergeCount:12 保存 → divergeCount=12 且 scout=agy 完好无损）──
            r5RpcOverride = null;
            r5SeenBodies.length = 0;
            r5WritePatchCalls = 0;
            // 修改草稿为 12 并点击保存 → 命中 CLI 改 scout=agy 的冲突
            vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '12' } });
            vR5 = render();
            vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vR5 = render();
            const r5RefreshBtn = vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
            ok(r5WritePatchCalls === 0
              && vR5.texts.some((t) => t.includes('已被外部修改'))
              && Boolean(r5RefreshBtn) && !r5RefreshBtn.disabled,
              'R5 P1-2：桥接恢复后检测到 CLI 改 scout=agy，拦截首次保存并提示「刷新配置」');

            // 点击「刷新配置」→ 更新至 shaAfterCliAgy 并展示项目当前 scout=agy
            r5RefreshBtn.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vR5 = render();
            ok(mod.__test.bridgeSnapshot().seatsSha === shaAfterCliAgy
              && vR5.texts.some((t) => t.includes('项目当前：agy')),
              'R5 P1-2：点击「刷新配置」同步最新 seatsSha 并展示项目当前 CLI 席位（项目当前：agy）');

            // 再次仅改 divergeCount: 12 并点击「保存」→ armCas 携带 changedKeys:['divergeCount']，部分写穿保留 scout=agy！
            r5SeenBodies.length = 0;
            r5WritePatchCalls = 0;
            vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '12' } });
            vR5 = render();
            vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vR5 = render();

            const armP12 = r5SeenBodies.find((b) => b && b.armCas === true);
            const diskAfterP12 = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
            ok(Boolean(armP12)
              && Array.isArray(armP12.changedKeys)
              && armP12.changedKeys.length === 1
              && armP12.changedKeys[0] === 'divergeCount'
              && r5WritePatchCalls === 1,
              'R5 P1-2：armCas 仅携带本次编辑键 changedKeys=["divergeCount"]');
            ok(vR5.texts.some((t) => t.includes('已保存并同步'))
              && diskAfterP12.lineup.diverge && diskAfterP12.lineup.diverge.count === 12
              && diskAfterP12.lineup.diverge.seat === 'claude'
              && diskAfterP12.lineup.scout && diskAfterP12.lineup.scout.seat === 'agy',
              'R5 P1-2：刷新后仅改 divergeCount=12 保存成功，seats.json 落盘 divergeCount=12 且 CLI 的 scout=agy 完整保留不被旧面板 codex 覆写');

            // 验证 resync:true 同样携带 retryChangedKeys，重试同步也绝不覆写未改动阶段
            r5TriggerVolatileOnUpdate = false;
            r5RpcOverride = async (body, callOrig) => {
              if (body && body.armCas === true) {
                const out = await callOrig(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              }
              return { ok: false, error: { message: 'post-save verify dropped' } };
            };
            vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '15' } });
            vR5 = render();
            vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vR5 = render();
            r5RpcOverride = null;
            r5SeenBodies.length = 0;
            const r5RetryBtn = vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
            ok(Boolean(r5RetryBtn) && !r5RetryBtn.disabled, 'R5 P1-2 resync 前置：保存后验证中断进入重试同步态');
            r5RetryBtn.onClick();
            for (let wi = 0; wi < 10; wi++) await tick();
            vR5 = render();
            const r5ResyncBody = r5SeenBodies.find((b) => b && b.resync === true);
            const diskAfterResyncP12 = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
            ok(Boolean(r5ResyncBody)
              && Array.isArray(r5ResyncBody.changedKeys)
              && r5ResyncBody.changedKeys.join(',') === 'divergeCount'
              && diskAfterResyncP12.lineup.diverge.count === 15
              && diskAfterResyncP12.lineup.scout.seat === 'agy'
              && vR5.texts.some((t) => t.includes('已保存并同步')),
              'R5 P1-2：resync:true 携带 retryChangedKeys=["divergeCount"]，重试同步仅更新 divergeCount=15 且保留 CLI scout=agy');

            // ── R5 P1-1(b)：armed CAS 超时（>30s TTL）后 loader/volatile-update 到达必须 fail-closed（cas-expired）──
            const origDateNow = Date.now;
            try {
              const t0 = origDateNow();
              Date.now = () => t0;
              const shaBeforeExpire = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
              const armExp = await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-exp-1',
                expectedSeatsSha: shaBeforeExpire,
                changedKeys: ['divergeCount'],
              });
              ok(armExp && armExp.casConflict === false, 'R5 P1-1(b) 前置：成功武装 CAS 条目');

              // 期间 CLI 修改 seats.json（scout -> claude:cli-during-ttl-window），同时模拟超过 30s TTL
              regMod.updateLineup(r5Repo, { scout: 'claude:cli-during-ttl-window' });
              Date.now = () => t0 + 31000;

              // 即使期间有其它 token 的 disarmCas 探测，也绝不可提前清掉已过期的目标条目让后续写入绕过
              const wrongTokDuringExp = await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                disarmCas: true,
                casToken: 'tok-unrelated',
                expectedSeatsSha: shaBeforeExpire,
              });
              ok(wrongTokDuringExp && wrongTokDuringExp.disarmed === false,
                'R5 P1-1(b)：无关 disarmCas 不得清理已超时武装条目');

              r5State.divergeCount = '21';
              const expSyncRes = r5Listeners['loader/volatile-update']();
              const diskAfterExp = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
              const statusAfterExp = await callR5Exec({ repoRoot: r5Repo, refresh: false });
              ok(expSyncRes && expSyncRes.ok === false && expSyncRes.synced === false && expSyncRes.reason === 'cas-expired'
                && String(expSyncRes.error || '').includes('保存超时'),
                'R5 P1-1(b)：armed CAS 超过 TTL 后 syncPanelNow 必须 fail-closed 返回 reason="cas-expired"');
              ok(diskAfterExp.lineup.scout.seat === 'claude'
                && diskAfterExp.lineup.scout.model === 'cli-during-ttl-window'
                && diskAfterExp.lineup.diverge.count === 15,
                'R5 P1-1(b)：cas-expired 拦截后绝不覆写 CLI 改动与旧 divergeCount');
              ok(statusAfterExp && statusAfterExp.value && statusAfterExp.value.lastSyncStatus
                && statusAfterExp.value.lastSyncStatus.ok === false
                && statusAfterExp.value.lastSyncStatus.reason === 'cas-expired',
                'R5 P1-1(b)：cas-expired 失败同步记入 lastSyncStatus，供前端明确感知并安全刷新/重试');

              // 验证超时后的原 casToken disarmCas 仍可干净删除自身条目（防止失败 writePatch 残留超时条目）
              Date.now = () => t0 + 40000;
              const shaForDisarmExp = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
              await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-slow-fail-write',
                expectedSeatsSha: shaForDisarmExp,
                changedKeys: ['divergeCount'],
              });
              Date.now = () => t0 + 75000;
              const disarmSlowFail = await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                disarmCas: true,
                casToken: 'tok-slow-fail-write',
                expectedSeatsSha: shaForDisarmExp,
              });
              r5State.divergeCount = '23';
              const syncAfterSlowDisarm = r5Listeners['loader/volatile-update']();
              ok(disarmSlowFail && disarmSlowFail.disarmed === true
                && syncAfterSlowDisarm && syncAfterSlowDisarm.ok === true
                && JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8')).lineup.diverge.count === 23
                && JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8')).lineup.scout.model === 'cli-during-ttl-window',
                'R5 P1-1(b)：writePatch 慢失败后的原 casToken disarmCas 仍能干净清除自身条目，后续保存不受残留超时条目误杀');

              // ── R5 Verifier #91(a)：多标签页并发 armCas 队列隔离（不互相覆写/不丢 diffKeys/disarmCas 与 resync 不误删其它 Tab 条目）──
              Date.now = () => t0 + 80000;
              regMod.updateLineup(r5Repo, { scout: 'agy', divergeCount: 10 });
              const shaMulti0 = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
              const armTab1 = await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-multi-tab1',
                expectedSeatsSha: shaMulti0,
                changedKeys: ['divergeCount'],
              });
              const armTab2 = await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-multi-tab2',
                expectedSeatsSha: shaMulti0,
                changedKeys: ['noveltyCommand'],
              });
              ok(armTab1 && armTab1.casConflict === false && armTab2 && armTab2.casConflict === false,
                'R5 #91(a) 前置：双标签页先后并发 armCas 不同编辑键均成功入队');

              // Tab 1 先提交 divergeCount=12：仅消费 tok1 并落盘 divergeCount=12（绝不被 Tab 2 的 changedKeys 劫持吞掉）
              r5State.divergeCount = '12';
              const tab1CommitRes = r5Listeners['loader/volatile-update']();
              const diskAfterTab1 = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
              ok(tab1CommitRes && tab1CommitRes.ok === true && tab1CommitRes.synced === true
                && diskAfterTab1.lineup.diverge.count === 12
                && diskAfterTab1.lineup.scout.seat === 'agy'
                && !diskAfterTab1.lineup.novelty,
                'R5 #91(a)：Tab 1 提交 divergeCount=12 精准消费自身条目并写穿，绝不被 Tab 2 覆盖或静默丢改动');

              // 期间 CLI 改写 scout，随后 Tab 2 提交 noveltyCommand='agy'：队列仍保有 tok2，必须命中 seats-changed 而非绕过 CAS
              regMod.updateLineup(r5Repo, { scout: 'claude:cli-midflight-multi' });
              r5State.noveltyCommand = 'agy';
              const tab2CommitRes = r5Listeners['loader/volatile-update']();
              const diskAfterTab2 = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
              ok(tab2CommitRes && tab2CommitRes.ok === false && tab2CommitRes.reason === 'seats-changed'
                && diskAfterTab2.lineup.scout.model === 'cli-midflight-multi'
                && !diskAfterTab2.lineup.novelty,
                'R5 #91(a)：Tab 1 消费后 Tab 2 武装条目仍在队列中，遭遇 CLI 并发改动仍被 seats-changed 严格拦截');

              // 验证 Tab 2 disarmCas(tok2) 与针对 Tab 2 键的 resync 均绝不解除 Tab 1 武装保护
              const shaMulti1 = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
              await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-keep-tab1',
                expectedSeatsSha: shaMulti1,
                changedKeys: ['divergeCount'],
              });
              await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-drop-tab2',
                expectedSeatsSha: shaMulti1,
                changedKeys: ['noveltyCommand'],
              });
              const disarmOnlyTab2 = await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                disarmCas: true,
                casToken: 'tok-drop-tab2',
                expectedSeatsSha: shaMulti1,
              });
              // CLI 修改后，Tab 1 提交仍必须受 tok-keep-tab1 保护拦截
              regMod.updateLineup(r5Repo, { scout: 'claude:cli-after-tab2-disarm' });
              r5State.divergeCount = '17';
              const tab1AfterTab2Disarm = r5Listeners['loader/volatile-update']();
              ok(disarmOnlyTab2 && disarmOnlyTab2.disarmed === true
                && tab1AfterTab2Disarm && tab1AfterTab2Disarm.ok === false && tab1AfterTab2Disarm.reason === 'seats-changed'
                && JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8')).lineup.scout.model === 'cli-after-tab2-disarm',
                'R5 #91(a)：Tab 2 disarmCas(tok2) 仅移除自身队列项，绝不解除 Tab 1 的 CAS 保护');

              // 验证针对 Tab 2 键的 resync:true 也绝不清空 Tab 1 尚在途的武装条目
              const shaMulti2 = regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json');
              await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                armCas: true,
                casToken: 'tok-survive-resync',
                expectedSeatsSha: shaMulti2,
                changedKeys: ['divergeCount'],
              });
              await callR5Exec({
                repoRoot: r5Repo,
                refresh: false,
                resync: true,
                expectedSeatsSha: shaMulti2,
                changedKeys: ['noveltyCommand'],
              });
              regMod.updateLineup(r5Repo, { scout: 'claude:cli-after-tab2-resync' });
              r5State.divergeCount = '18';
              const tab1AfterTab2Resync = r5Listeners['loader/volatile-update']();
              ok(tab1AfterTab2Resync && tab1AfterTab2Resync.ok === false && tab1AfterTab2Resync.reason === 'seats-changed'
                && JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8')).lineup.scout.model === 'cli-after-tab2-resync',
                'R5 #91(a)：其它标签页的 resync:true 绝不清空 Tab 1 在途武装条目');

              // ── R5 Verifier #91(b)：client.js UI 端到端响应 reason="cas-expired"（显示同步失败、保值、安全重试/冲突）──
              Date.now = () => t0 + 120000;
              r5TriggerVolatileOnUpdate = true;
              r5RpcOverride = null;
              // 先点击顶部刷新同步到最新 seatsSha
              vR5.buttons.find((b) => String(b.className || '').includes('rdp-fleet-refresh')).onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR5 = render();
              const shaBeforeUiExp = mod.__test.bridgeSnapshot().seatsSha;
              ok(shaBeforeUiExp === regMod.computeSeatsSha(r5Repo, 'dispatch/seats.json'),
                'R5 #91(b) 前置：前端已同步最新 seatsSha');

              // 用户编辑 divergeCount=27 并保存；writePatch 触发 loader/volatile-update 前时钟跃迁 +31s 触发 cas-expired
              r5OnBeforeVolatile = () => { Date.now = () => t0 + 151000; };
              vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '27' } });
              vR5 = render();
              vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 12; wi++) await tick();
              r5OnBeforeVolatile = null;
              vR5 = render();

              const retryAfterExpBtn = vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
              const numAfterUiExp = vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
              ok(vR5.texts.some((t) => t.includes('保存超时'))
                && !vR5.texts.some((t) => t.includes('已保存并同步'))
                && numAfterUiExp && numAfterUiExp.value === '27'
                && Boolean(retryAfterExpBtn) && !retryAfterExpBtn.disabled
                && JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8')).lineup.diverge.count === 12,
                'R5 #91(b)：client.js 收到 cas-expired 时展示「保存超时」同步失败、保留已改值 27、不覆写 seats.json 并激活「重试同步」');

              // (1) 若超时窗口内 CLI 改写了 seats.json，点击「重试同步」带 expectedSeatsSha + changedKeys 触发 seats-changed 并切换至「刷新配置」
              regMod.updateLineup(r5Repo, { scout: 'agy' });
              r5SeenBodies.length = 0;
              retryAfterExpBtn.onClick();
              for (let wi = 0; wi < 12; wi++) await tick();
              vR5 = render();
              const resyncAfterExpBody = r5SeenBodies.find((b) => b && b.resync === true);
              const refreshAfterExpBtn = vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
              ok(Boolean(resyncAfterExpBody)
                && resyncAfterExpBody.expectedSeatsSha === shaBeforeUiExp
                && Array.isArray(resyncAfterExpBody.changedKeys) && resyncAfterExpBody.changedKeys.join(',') === 'divergeCount'
                && vR5.texts.some((t) => t.includes('已被外部修改'))
                && Boolean(refreshAfterExpBtn) && !refreshAfterExpBtn.disabled
                && JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8')).lineup.scout.seat === 'agy',
                'R5 #91(b)：cas-expired 后点击「重试同步」携带 expectedSeatsSha 与 changedKeys，遇 CLI 改动转 sync-conflict 完整保 CLI');

              // (2) 刷新配置后再做一次无 CLI 并发的 cas-expired → 点击「重试同步」安全补写 divergeCount=29 且保留 CLI scout=agy
              refreshAfterExpBtn.onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR5 = render();
              Date.now = () => t0 + 200000;
              r5OnBeforeVolatile = () => { Date.now = () => t0 + 235000; };
              vR5.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '29' } });
              vR5 = render();
              vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 12; wi++) await tick();
              r5OnBeforeVolatile = null;
              vR5 = render();
              const retryCleanExpBtn = vR5.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
              ok(vR5.texts.some((t) => t.includes('保存超时')) && Boolean(retryCleanExpBtn),
                'R5 #91(b) 前置：无并发修改场景进入 cas-expired 重试态');
              retryCleanExpBtn.onClick();
              for (let wi = 0; wi < 12; wi++) await tick();
              vR5 = render();
              const diskAfterCleanExpRetry = JSON.parse(fs.readFileSync(r5SeatsFile, 'utf8'));
              ok(vR5.texts.some((t) => t.includes('已保存并同步'))
                && diskAfterCleanExpRetry.lineup.diverge.count === 29
                && diskAfterCleanExpRetry.lineup.scout.seat === 'agy',
                'R5 #91(b)：无 CLI 并发时 cas-expired 点击「重试同步」校验原 seatsSha 通过并部分写穿 divergeCount=29，保留 CLI scout=agy');
            } finally {
              r5OnBeforeVolatile = null;
              Date.now = origDateNow;
            }
          } finally {
            mod.__test.setConnection(null);
            mod.__test.setBridgeSnapshot(null);
          }
        }

        // ── R6 全量回归：CAS 防窃取/防误删/多标签歧义/孤儿替换/严格武装回执/未同步键续传/空 repoRoot/项目当前提示/useDeadEnds 别名 ──
        {
          const regMod = await import(new URL('../lib/registry.mjs', import.meta.url).href);
          const r6RepoA = path.join(tmp, 'repo-r6-a');
          const r6RepoB = path.join(tmp, 'repo-r6-b');
          fs.mkdirSync(path.join(r6RepoA, 'dispatch'), { recursive: true });
          fs.mkdirSync(path.join(r6RepoB, 'dispatch'), { recursive: true });
          const r6SeatsA = path.join(r6RepoA, 'dispatch', 'seats.json');
          const r6SeatsB = path.join(r6RepoB, 'dispatch', 'seats.json');
          const baseSeatsDoc = (scoutSeat, scoutModel, count = 10, useDead = true) => JSON.stringify({
            version: 2,
            default_backends: ['codex'],
            lineup: {
              scout: { seat: scoutSeat, model: scoutModel },
              diverge: { seat: 'claude', model: 'claude-sonnet-4-5', count, use_dead_ends: useDead },
            },
            seats: [
              { id: 'codex', kind: 'cli', command: 'codex', argv: [] },
              { id: 'claude', kind: 'cli', command: 'claude', argv: [] },
              { id: 'agy', kind: 'cli', command: 'agy', argv: [] },
              { id: 'kimi', kind: 'cli', command: 'kimi', argv: [] },
            ],
          }, null, 2) + '\n';
          fs.writeFileSync(r6SeatsA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
          fs.writeFileSync(r6SeatsB, baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false), 'utf8');

          // (9) Auditor P2-3：registry.mjs { divergeUseDeadEnds: undefined, useDeadEnds: false } 别名边界
          {
            const aliasRes = regMod.syncPanelLineupToSeats(
              r6RepoA,
              'dispatch/seats.json',
              { divergeUseDeadEnds: undefined, useDeadEnds: false },
              { onlyKeys: ['divergeUseDeadEnds'] },
            );
            const diskAlias = JSON.parse(fs.readFileSync(r6SeatsA, 'utf8'));
            ok(aliasRes && aliasRes.ok === true && aliasRes.synced === true
              && diskAlias.lineup.diverge.use_dead_ends === false,
              'R6 P2-3：rawSrc 含显式 { divergeUseDeadEnds: undefined, useDeadEnds: false } 时 onlyKeys 正确回退读取 useDeadEnds=false');
            regMod.updateLineup(r6RepoA, { useDeadEnds: true });
          }

          const r6Routes = new Map();
          const r6Listeners = {};
          const r6State = {
            repoRoot: r6RepoA,
            seatsFile: 'dispatch/seats.json',
            scoutCommand: 'codex',
            scoutModel: 'gpt-5',
            scoutEffort: '',
            divergeCommand: '',
            divergeModel: '',
            divergeEffort: '',
            divergeCount: '10',
            divergeUseDeadEnds: 'true',
            reviewVotes: '',
            noveltyCommand: '',
            noveltyModel: '',
            noveltyEffort: '',
          };
          const r6Volatile = {};
          for (const k of Object.keys(r6State)) r6Volatile[k] = { get: () => r6State[k] };

          host.apply({
            logger: () => ({ info() {}, error() {} }),
            on: (evt, fn) => { r6Listeners[evt] = fn; return () => {}; },
            inject: (deps, fn) => {
              if (Array.isArray(deps) && deps.includes('webServer')) {
                fn({
                  webServer: {
                    register: (route) => {
                      if (route && route.path) r6Routes.set(route.path, route.handler);
                      return () => {};
                    },
                  },
                  effect: (eff) => { eff(); },
                });
              }
            },
          }, r6Volatile);

          const r6ExecHandler = r6Routes.get('/api/research-dispatch/executors');
          const callR6Exec = async (body) => {
            let out = null;
            await r6ExecHandler(
              {
                method: 'POST',
                headers: { host: '127.0.0.1:18789' },
                socket: { remoteAddress: '127.0.0.1' },
                body,
              },
              {
                writeHead() {},
                end(txt) { out = JSON.parse(String(txt || '{}')); },
              },
            );
            return out;
          };

          // (1) Codex P1-1 + Auditor P1-1：空 diffKeys=[] 与无关键 loader/volatile-update 绝不窃取在途 CAS（含通配与具名条目）
          {
            const shaSteal0 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
            const armSteal = await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-r6-nosteal-1',
              clientId: 'cid-nosteal-1',
              expectedSeatsSha: shaSteal0,
              changedKeys: ['divergeCount'],
            });
            ok(armSteal && armSteal.casArmed === true && armSteal.casConflict === false
              && armSteal.casToken === 'tok-r6-nosteal-1' && armSteal.casExpectedSeatsSha === shaSteal0
              && armSteal.value && armSteal.value.casArmed === true && armSteal.value.casToken === 'tok-r6-nosteal-1',
              'R6 P1-2 服务端回执：armCas 成功时顶层与 value 均显式返回 casArmed/casConflict/casToken/casExpectedSeatsSha');

            // 触发空 diffKeys=[]（如宿主重载）与无关键（noveltyCommand）的 loader/volatile-update，均不得窃取 divergeCount 的 CAS
            const noopSync = r6Listeners['loader/volatile-update']();
            r6State.noveltyCommand = 'kimi';
            const unrelatedSync = r6Listeners['loader/volatile-update']();
            ok(noopSync && noopSync.ok === true && noopSync.reason === 'no-changes'
              && unrelatedSync && unrelatedSync.ok === true,
              'R6 P1-1 前置：空 diffKeys 与无关 noveltyCommand 同步独立完成');

            // CLI 修改 seats.json 后，Tab 1 真正的 divergeCount 更新到达仍被原 CAS 严格拦截
            regMod.updateLineup(r6RepoA, { scout: 'claude:cli-nosteal-winner' });
            r6State.divergeCount = '13';
            const realTab1Res = r6Listeners['loader/volatile-update']();
            const diskAfterNoSteal = JSON.parse(fs.readFileSync(r6SeatsA, 'utf8'));
            ok(realTab1Res && realTab1Res.ok === false && realTab1Res.reason === 'seats-changed'
              && diskAfterNoSteal.lineup.scout.model === 'cli-nosteal-winner'
              && diskAfterNoSteal.lineup.diverge.count === 10,
              'R6 P1-1：空 diffKeys=[] 与无关键 loader/volatile-update 绝不窃取 Tab 1 在途 CAS');

            // 通配条目（未传 changedKeys）同样不被空 diffKeys=[] 窃取
            const shaWild = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-r6-wild',
              expectedSeatsSha: shaWild,
            });
            r6Listeners['loader/volatile-update'](); // diffKeys=[]
            regMod.updateLineup(r6RepoA, { scout: 'claude:cli-wild-winner' });
            r6State.divergeCount = '14';
            const wildRes = r6Listeners['loader/volatile-update']();
            ok(wildRes && wildRes.ok === false && wildRes.reason === 'seats-changed'
              && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.scout.model === 'cli-wild-winner',
              'R6 P1-1：空 diffKeys=[] 同样不得窃取无 changedKeys 的通配 CAS 条目');
          }

          // (2) Codex P1-1：Tab A resync:true 不带 Tab B token 绝不删除 Tab B 同键在途 CAS；带原 token 方可精准清理
          {
            const shaResync0 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-tab-b-only',
              clientId: 'cid-tab-b',
              expectedSeatsSha: shaResync0,
              changedKeys: ['divergeCount'],
            });
            // Tab A 发起同键 resync:true（无 casToken）与错 casToken：均不得移除 Tab B 的带 token 条目
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              resync: true,
              expectedSeatsSha: shaResync0,
              changedKeys: ['divergeCount'],
            });
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              resync: true,
              casToken: 'tok-tab-a-other',
              expectedSeatsSha: shaResync0,
              changedKeys: ['divergeCount'],
            });
            // 模拟 CLI 修改后，Tab B 仍受 tok-tab-b-only 保护拦截
            regMod.updateLineup(r6RepoA, { scout: 'claude:cli-tab-b-protected' });
            r6State.divergeCount = '15';
            const tabBAfterResync = r6Listeners['loader/volatile-update']();
            ok(tabBAfterResync && tabBAfterResync.ok === false && tabBAfterResync.reason === 'seats-changed'
              && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.scout.model === 'cli-tab-b-protected',
              'R6 P1-1：Tab A 不带 Tab B casToken 的同键 resync:true 绝不删除 Tab B 的在途 CAS 条目');

            // 带正确 casToken 的 resync:true 精准移除自身在途条目
            const shaResync1 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-tab-self-clean',
              expectedSeatsSha: shaResync1,
              changedKeys: ['divergeCount'],
            });
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              resync: true,
              casToken: 'tok-tab-self-clean',
              expectedSeatsSha: shaResync1,
              changedKeys: ['divergeCount'],
            });
            // 若自身条目已被移除，后续 CLI 修改后的非 armCas volatile-update 不会被旧条目误杀
            regMod.updateLineup(r6RepoA, { scout: 'agy' });
            r6State.divergeCount = '16';
            const afterSelfResync = r6Listeners['loader/volatile-update']();
            ok(afterSelfResync && afterSelfResync.ok === true
              && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.diverge.count === 16,
              'R6 P1-1：resync:true 携带匹配 casToken 时精准清除自身已武装条目');
          }

          // (3) Codex P1-1：双标签页同字段不同 expectedSeatsSha（及过期+未过期混杂）竞态 fail-closed（旧 Tab 不能借用新 Tab SHA）
          {
            const shaAmb0 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-amb-tab1',
              clientId: 'cid-amb-1',
              expectedSeatsSha: shaAmb0,
              changedKeys: ['divergeCount'],
            });
            // 同时武装一个无关键 Tab 3（noveltyCommand），确认歧义清理不伤及无关键
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-amb-tab3-unrelated',
              clientId: 'cid-amb-3',
              expectedSeatsSha: shaAmb0,
              changedKeys: ['noveltyCommand'],
            });
            // CLI 改盘产生 shaAmb1，Tab 2 刷新后武装同键 divergeCount（不同 expectedSeatsSha）
            regMod.updateLineup(r6RepoA, { scout: 'claude:cli-amb-winner' });
            const shaAmb1 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
            await callR6Exec({
              repoRoot: r6RepoA,
              refresh: false,
              armCas: true,
              casToken: 'tok-amb-tab2',
              clientId: 'cid-amb-2',
              expectedSeatsSha: shaAmb1,
              changedKeys: ['divergeCount'],
            });

            // 此时无 token 的 divergeCount 更新到达（Callback #1）：存在两个不同 SHA 的命中项 → 必须 fail-closed 且保留 1 次冲突守卫！
            r6State.divergeCount = '22';
            const ambRes = r6Listeners['loader/volatile-update']();
            const diskAfterAmb = JSON.parse(fs.readFileSync(r6SeatsA, 'utf8'));
            const stAfterAmb = await callR6Exec({ repoRoot: r6RepoA, refresh: false });
            ok(ambRes && ambRes.ok === false && ambRes.synced === false && ambRes.reason === 'seats-changed'
              && String(ambRes.error || '').includes('多标签页并发保存冲突')
              && diskAfterAmb.lineup.diverge.count === 16
              && diskAfterAmb.lineup.scout.model === 'cli-amb-winner'
              && stAfterAmb && stAfterAmb.value && stAfterAmb.value.lastSyncStatus
              && stAfterAmb.value.lastSyncStatus.reason === 'seats-changed',
              'R6 P1-1：双标签页同字段不同 expectedSeatsSha 竞态 Callback #1 必须 fail-closed（旧 Tab 绝不能借用新 Tab SHA 覆写）');

            // 验证 Tab 3 无关键 noveltyCommand 条目仍保留在队列中（由于 CLI 已改盘至 shaAmb1，Tab 3 提交被原 shaAmb0 拦截）
            r6State.noveltyCommand = 'agy';
            const tab3AfterAmb = r6Listeners['loader/volatile-update']();
            ok(tab3AfterAmb && tab3AfterAmb.ok === false && tab3AfterAmb.reason === 'seats-changed',
              'R6 P1-1：歧义冲突仅收敛歧义命中项，完整保留其他无关键标签页的在途 CAS');

            // R7 Codex P1-1：另一冲突标签页的 Callback #2 随后到达 → 仍必须被冲突守卫以 seats-changed 拦截并耗尽守卫
            r6State.divergeCount = '23';
            const ambRes2 = r6Listeners['loader/volatile-update']();
            const diskAfterAmb2 = JSON.parse(fs.readFileSync(r6SeatsA, 'utf8'));
            ok(ambRes2 && ambRes2.ok === false && ambRes2.synced === false && ambRes2.reason === 'seats-changed'
              && String(ambRes2.error || '').includes('多标签页并发保存冲突')
              && diskAfterAmb2.lineup.diverge.count === 16
              && diskAfterAmb2.lineup.scout.model === 'cli-amb-winner',
              'R7 Codex P1-1：不同 SHA 竞态的 Callback #2 仍被冲突守卫拦截且不覆写磁盘');

            // 守卫耗尽后，后续刷新并正常提交不再被残留守卫误杀
            r6State.divergeCount = '16';
            const afterGuardDrain = r6Listeners['loader/volatile-update']();
            ok(afterGuardDrain && afterGuardDrain.ok === true,
              'R7 Codex P1-1：Callback #2 耗尽冲突守卫后队列清空，后续提交恢复正常');

            // 过期与未过期混杂同样 fail-closed，且 Callback #2 仍被冲突守卫拦截并排空
            const origNowAmb = Date.now;
            try {
              const tAmb = origNowAmb();
              Date.now = () => tAmb;
              const shaMix = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
              await callR6Exec({
                repoRoot: r6RepoA,
                refresh: false,
                armCas: true,
                casToken: 'tok-mix-old',
                clientId: 'cid-mix-1',
                expectedSeatsSha: shaMix,
                changedKeys: ['divergeCount'],
              });
              Date.now = () => tAmb + 35000;
              await callR6Exec({
                repoRoot: r6RepoA,
                refresh: false,
                armCas: true,
                casToken: 'tok-mix-new',
                clientId: 'cid-mix-2',
                expectedSeatsSha: shaMix,
                changedKeys: ['divergeCount'],
              });
              r6State.divergeCount = '25';
              const mixRes = r6Listeners['loader/volatile-update']();
              ok(mixRes && mixRes.ok === false && mixRes.reason === 'seats-changed'
                && String(mixRes.error || '').includes('多标签页并发保存冲突')
                && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.diverge.count === 16,
                'R6 P1-1：同字段过期与未过期 CAS 混杂 Callback #1 同样 fail-closed 拦截');

              r6State.divergeCount = '26';
              const mixRes2 = r6Listeners['loader/volatile-update']();
              ok(mixRes2 && mixRes2.ok === false && mixRes2.reason === 'seats-changed'
                && String(mixRes2.error || '').includes('多标签页并发保存冲突')
                && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.diverge.count === 16,
                'R7 Codex P1-1：过期+未过期混杂 Callback #2 同样被守卫拦截并耗尽守卫');

              // R7 Codex P1-1：disarmCas 与 resync:true 传入已折叠进冲突守卫的 token 均不得提前扣减/清除保护 Callback #2 的守卫
              Date.now = () => tAmb + 40000;
              const shaDisGuard0 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
              await callR6Exec({
                repoRoot: r6RepoA,
                refresh: false,
                armCas: true,
                casToken: 'tok-disguard-1',
                clientId: 'cid-dg-1',
                expectedSeatsSha: shaDisGuard0,
                changedKeys: ['divergeCount'],
              });
              regMod.updateLineup(r6RepoA, { scout: 'claude:cli-disguard' });
              const shaDisGuard1 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
              await callR6Exec({
                repoRoot: r6RepoA,
                refresh: false,
                armCas: true,
                casToken: 'tok-disguard-2',
                clientId: 'cid-dg-2',
                expectedSeatsSha: shaDisGuard1,
                changedKeys: ['divergeCount'],
              });
              r6State.divergeCount = '27';
              const dgCb1 = r6Listeners['loader/volatile-update']();
              const dgDisarm = await callR6Exec({
                repoRoot: r6RepoA,
                refresh: false,
                disarmCas: true,
                casToken: 'tok-disguard-2',
                expectedSeatsSha: shaDisGuard1,
              });
              await callR6Exec({
                repoRoot: r6RepoA,
                refresh: false,
                resync: true,
                casToken: 'tok-disguard-1',
                expectedSeatsSha: shaDisGuard0,
                changedKeys: ['divergeCount'],
              });
              r6State.divergeCount = '28';
              const dgCb2 = r6Listeners['loader/volatile-update']();
              r6State.divergeCount = '16';
              const dgAfterDrain = r6Listeners['loader/volatile-update']();
              ok(dgCb1 && dgCb1.ok === false && dgCb1.reason === 'seats-changed'
                && dgDisarm && dgDisarm.disarmed === false
                && dgCb2 && dgCb2.ok === false && dgCb2.reason === 'seats-changed'
                && String(dgCb2.error || '').includes('多标签页并发保存冲突')
                && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.diverge.count === 16
                && dgAfterDrain && dgAfterDrain.ok === true,
                'R7 Codex P1-1：disarmCas 与 resync:true 绝不提前扣减/清除冲突守卫，Callback #2 仍被严格拦截并排空');
            } finally {
              Date.now = origNowAmb;
            }
          }

          // (4)-(7) 客户端全流程回归：失联响应 disarmCas + clientId 孤儿替换、未就绪/手输切项目/缺 casArmed fail-closed、
          //         cas-expired 未同步键续传、清空 repoRoot="" 不误用旧快照
          {
            // 还原 r6RepoA 初始状态
            fs.writeFileSync(r6SeatsA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
            r6State.repoRoot = r6RepoA;
            r6State.scoutCommand = 'codex';
            r6State.scoutModel = 'gpt-5';
            r6State.divergeCount = '10';
            r6State.divergeUseDeadEnds = 'true';
            r6State.noveltyCommand = '';
            // 同步 prevPanelCfg（仅更新内部基线快照）
            r6Listeners['loader/volatile-update']();

            const r6SeenBodies = [];
            let r6RpcOverride = null;
            let r6WritePatchCalls = 0;
            let r6OnBeforeVolatile = null;
            const r6UiConn = {
              rpc: {
                call: async (_ch, method, body) => {
                  if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                  r6SeenBodies.push(body);
                  if (typeof r6RpcOverride === 'function') {
                    return r6RpcOverride(body, callR6Exec);
                  }
                  const out = await callR6Exec(body);
                  return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
                },
              },
            };

            try {
              // (5a) 快照尚未就绪（BRIDGE_SNAPSHOT === null）+ 有桥接传输时改阵容 → writePatch 前 fail-closed 中止、保草稿并后台刷新快照
              mod.__test.setBridgeSnapshot(null);
              r6SeenBodies.length = 0;
              r6WritePatchCalls = 0;
              let blockInitialSnap = true;
              r6RpcOverride = async (body, orig) => {
                if (blockInitialSnap) return { ok: false, error: { message: 'still loading' } };
                const out = await orig(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              };
              mount({
                get: (n) => (n === 'connection' ? r6UiConn : undefined),
                remote: {
                  settings: {
                    describe: async () => ({
                      ok: true,
                      value: {
                        namespaces: [{
                          ns: 'research-dispatch',
                          revision: 60,
                          user: {},
                          value: {
                            ...FULL_VALUE,
                            repoRoot: r6State.repoRoot,
                            scoutCommand: r6State.scoutCommand,
                            scoutModel: r6State.scoutModel,
                            divergeCount: r6State.divergeCount,
                            divergeUseDeadEnds: r6State.divergeUseDeadEnds,
                            noveltyCommand: r6State.noveltyCommand,
                          },
                          schema: REAL_SCHEMA,
                        }],
                      },
                    }),
                    update: async (_ns, patch) => {
                      r6WritePatchCalls += 1;
                      for (const [k, v] of Object.entries(patch || {})) r6State[k] = v;
                      if (typeof r6OnBeforeVolatile === 'function') r6OnBeforeVolatile(patch);
                      if (typeof r6Listeners['loader/volatile-update'] === 'function') {
                        r6Listeners['loader/volatile-update']();
                      }
                      return { ok: true };
                    },
                  },
                },
              });

              let vR6 = await settle(render());
              ok(mod.__test.bridgeSnapshot() === null, 'R6 P1-2(5a) 前置：初始快照未就绪');
              blockInitialSnap = false;
              r6SeenBodies.length = 0;
              vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '21' } });
              vR6 = render();
              vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR6 = render();
              ok(r6WritePatchCalls === 0
                && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '21'
                && vR6.texts.some((t) => t.includes('尚未获取目标项目配置快照，未写入配置，请稍后重试'))
                && mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsSha === regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json'),
                'R6 P1-2(5a)：快照未就绪时编辑阵容在 writePatch 前 fail-closed 中止、保留草稿并后台刷新目标快照');

              // (5b) 手输切换至未预拉快照的新项目 r6RepoB 同时编辑阵容 → 在 writePatch 前 fail-closed 中止并保草稿
              r6SeenBodies.length = 0;
              r6WritePatchCalls = 0;
              r6RpcOverride = async (body) => {
                // 返回 r6RepoB 快照供后台刷新
                return {
                  ok: true,
                  value: {
                    catalog: 'codex:gpt-5',
                    status: 'codex:1',
                    version: '2.3.1',
                    defaultRepoRoot: r6RepoA,
                    repoRoot: body && body.repoRoot ? body.repoRoot : r6RepoA,
                    seatsSha: regMod.computeSeatsSha(r6RepoB, 'dispatch/seats.json'),
                    workspaces: [],
                    lastSyncStatus: null,
                  },
                };
              };
              vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r6RepoB } });
              vR6 = render();
              vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR6 = render();
              ok(r6WritePatchCalls === 0
                && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).value === r6RepoB
                && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '21'
                && vR6.texts.some((t) => t.includes('尚未获取目标项目配置快照，未写入配置，请稍后重试'))
                && r6SeenBodies.some((b) => b && b.repoRoot === r6RepoB && !b.armCas),
                'R6 P1-2(5b)：手输切换不同项目同时改阵容在 writePatch 前 fail-closed 中止、保草稿并后台拉取目标快照');

              // (7) 清空 repoRoot="" 同时编辑阵容：当前快照为 r6RepoB（defaultRepoRoot=r6RepoA），严禁误匹配 r6RepoB 的 shaB！
              r6SeenBodies.length = 0;
              r6WritePatchCalls = 0;
              const shaBNow = regMod.computeSeatsSha(r6RepoB, 'dispatch/seats.json');
              ok(mod.__test.bridgeSnapshot().repoRoot === r6RepoB && mod.__test.bridgeSnapshot().seatsSha === shaBNow,
                'R6 P1-4(7) 前置：当前快照绑定 r6RepoB，defaultRepoRoot 为 r6RepoA');
              vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: '' } });
              vR6 = render();
              vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR6 = render();
              const armOnClear = r6SeenBodies.find((b) => b && b.armCas === true);
              const refreshDefaultOnClear = r6SeenBodies.find((b) => b && !b.armCas && b.repoRoot === r6RepoA);
              ok(r6WritePatchCalls === 0
                && !armOnClear
                && Boolean(refreshDefaultOnClear)
                && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).value === ''
                && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '21'
                && vR6.texts.some((t) => t.includes('尚未获取目标项目配置快照')),
                'R6 P1-4(7)：清空 repoRoot="" 回退默认项目同时改阵容时，按 defaultRepoRoot 校验不误匹配旧项目快照且 fail-closed');

              // 还原回 r6RepoA 正常快照
              r6RpcOverride = null;
              vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '放弃').onClick();
              vR6 = render();
              await mod.__test.fetchBridgeSnapshot(null, { repoRoot: r6RepoA, refresh: false });
              vR6 = render();

              // (5c) armCas 返回 {} 或缺少 casArmed:true 时：尽力 disarmCas、不污染 BRIDGE_SNAPSHOT、不调 writePatch、保草稿
              const shaBeforeEmptyReceipt = mod.__test.bridgeSnapshot().seatsSha;
              for (const badPayload of [{}, { repoRoot: r6RepoA, seatsSha: shaBeforeEmptyReceipt, casConflict: false }]) {
                r6SeenBodies.length = 0;
                r6WritePatchCalls = 0;
                r6RpcOverride = async (body) => {
                  if (body && body.armCas === true) return { ok: true, value: badPayload };
                  return { ok: true, value: { disarmed: true } };
                };
                vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '24' } });
                vR6 = render();
                vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                vR6 = render();
                const armBad = r6SeenBodies.find((b) => b && b.armCas === true);
                const disarmBad = r6SeenBodies.find((b) => b && b.disarmCas === true);
                ok(r6WritePatchCalls === 0
                  && Boolean(armBad) && Boolean(disarmBad) && disarmBad.casToken === armBad.casToken
                  && mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsSha === shaBeforeEmptyReceipt
                  && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '24'
                  && vR6.texts.some((t) => t.includes('未返回有效的 CAS 武装确认')),
                  'R6 P1-2(5c)：armCas 返回 ' + JSON.stringify(badPayload) + ' 时 fail-closed 中止、发 disarmCas、保草稿且不污染快照');
              }

              // (4) Auditor P1-2：armCas 服务端已入队但响应丢失 → 前端发尽力 disarmCas；即使 disarmCas 也丢失，同 clientId 刷新后重试直接替换孤儿不毒化
              r6SeenBodies.length = 0;
              r6WritePatchCalls = 0;
              let dropArmAndDisarmResp = true;
              r6RpcOverride = async (body, orig) => {
                if (dropArmAndDisarmResp && body && body.armCas === true) {
                  // 服务端真实入队，但网络丢失响应返回 null
                  await orig(body);
                  return { ok: false, error: { message: 'arm response lost' } };
                }
                if (dropArmAndDisarmResp && body && body.disarmCas === true) {
                  // 刻意让尽力 disarmCas 也超时失联，制造同 clientId 孤儿条目残留于服务端队列
                  return { ok: false, error: { message: 'disarm also lost' } };
                }
                const out = await orig(body);
                return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
              };
              vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '17' } });
              vR6 = render();
              vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR6 = render();
              const lostArmCall = r6SeenBodies.find((b) => b && b.armCas === true);
              const bestEffortDisarm = r6SeenBodies.find((b) => b && b.disarmCas === true);
              ok(r6WritePatchCalls === 0
                && Boolean(lostArmCall) && Boolean(lostArmCall.clientId)
                && Boolean(bestEffortDisarm) && bestEffortDisarm.casToken === lostArmCall.casToken
                && vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '17',
                'R6 P1-2(4)：armCas 响应丢失时客户端携带 clientId、触发尽力 disarmCas 并在 writePatch 前中止保草稿');

              // 期间 CLI 改盘，用户点击顶部「刷新模型探测」拿到新 sha 后再次保存同字段（同 clientId 自动替换孤儿，不发生假冲突/歧义！）
              dropArmAndDisarmResp = false;
              r6RpcOverride = null;
              regMod.updateLineup(r6RepoA, { scout: 'claude:cli-orphan-replace-test' });
              vR6.buttons.find((b) => String(b.className || '').includes('rdp-fleet-refresh')).onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR6 = render();
              r6SeenBodies.length = 0;
              r6WritePatchCalls = 0;
              vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
              for (let wi = 0; wi < 10; wi++) await tick();
              vR6 = render();
              const retryArmSameCid = r6SeenBodies.find((b) => b && b.armCas === true);
              const diskAfterOrphanReplace = JSON.parse(fs.readFileSync(r6SeatsA, 'utf8'));
              ok(Boolean(retryArmSameCid) && retryArmSameCid.clientId === lostArmCall.clientId
                && r6WritePatchCalls === 1
                && vR6.texts.some((t) => t.includes('已保存并同步'))
                && diskAfterOrphanReplace.lineup.diverge.count === 17
                && diskAfterOrphanReplace.lineup.scout.model === 'cli-orphan-replace-test',
                'R6 P1-2(4)：同 Page 实例重试携带相同 clientId 自动替换服务端残留孤儿条目，成功保存且不误毒化也不覆写 CLI 改动');

              // (6) Auditor P1-3：cas-expired 后未点「重试同步」而是继续编辑另一字段保存 → 自动合并前次未同步键与原 expectedSeatsSha
              const origNowCarry = Date.now;
              try {
                const tCarry = origNowCarry();
                Date.now = () => tCarry;
                const shaCarry0 = regMod.computeSeatsSha(r6RepoA, 'dispatch/seats.json');
                // Save #1：改 divergeCount=28，writePatch 后时钟跳 +35s 触发 cas-expired（DSH 设置已写 28，盘上仍为 17）
                r6OnBeforeVolatile = () => { Date.now = () => tCarry + 35000; };
                vR6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                vR6 = render();
                vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                r6OnBeforeVolatile = null;
                vR6 = render();
                ok(vR6.texts.some((t) => t.includes('保存超时'))
                  && r6State.divergeCount === '28'
                  && JSON.parse(fs.readFileSync(r6SeatsA, 'utf8')).lineup.diverge.count === 17,
                  'R6 P1-3(6) 前置：Save #1 写入设置 divergeCount=28 后遭遇 cas-expired，盘上仍为 17');

                // Save #2：用户未点重试，而是继续切换「历史死胡同过滤」为关闭并点保存 → 合并 ['divergeCount', 'divergeUseDeadEnds'] 并沿用 shaCarry0！
                Date.now = () => tCarry + 40000;
                r6SeenBodies.length = 0;
                r6WritePatchCalls = 0;
                const deadSwitch = vR6.buttons.find((b) => String(b.className || '').includes('rdp-deadends-switch'));
                if (deadSwitch && deadSwitch.onClick) deadSwitch.onClick();
                vR6 = render();
                vR6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                vR6 = render();
                const carryArm = r6SeenBodies.find((b) => b && b.armCas === true);
                const diskAfterCarry = JSON.parse(fs.readFileSync(r6SeatsA, 'utf8'));
                ok(Boolean(carryArm)
                  && carryArm.expectedSeatsSha === shaCarry0
                  && Array.isArray(carryArm.changedKeys)
                  && carryArm.changedKeys.includes('divergeCount')
                  && carryArm.changedKeys.includes('divergeUseDeadEnds')
                  && vR6.texts.some((t) => t.includes('已保存并同步'))
                  && diskAfterCarry.lineup.diverge.count === 28
                  && diskAfterCarry.lineup.diverge.use_dead_ends === false
                  && diskAfterCarry.lineup.scout.model === 'cli-orphan-replace-test',
                  'R6 P1-3(6)：cas-expired 后编辑另一字段保存自动合并前次未同步键（divergeCount）与原 expectedSeatsSha，双键一并落盘且保 CLI scout');
              } finally {
                r6OnBeforeVolatile = null;
                Date.now = origNowCarry;
              }
            } finally {
              mod.__test.setConnection(null);
              mod.__test.setBridgeSnapshot(null);
            }
          }

          // (8) Auditor P1-5：「项目当前」差异提示补全（divergeCount / divergeUseDeadEnds / reviewVotes）+ 内置强度模型不误报 + 手输新路径隐藏旧项目提示
          {
            const projDisplaySnap = {
              catalog: 'codex:gpt-5;claude:claude-sonnet-4-5;agy:gemini-4-carbon-high',
              status: 'codex:1;claude:1;agy:1',
              version: '2.3.1',
              defaultRepoRoot: r6RepoA,
              repoRoot: r6RepoA,
              seatsSha: 'aaaaaaaaaaaa',
              workspaces: [],
              projectLineup: {
                configured: true,
                scout: {
                  seat: 'agy',
                  model: 'gemini-4-carbon-high',
                  resolvedModel: 'gemini-4-carbon-high',
                  effort: '',
                  embeddedEffort: 'high',
                  supportsEffort: true,
                },
                diverge: {
                  seat: 'codex',
                  model: 'gpt-5',
                  resolvedModel: 'gpt-5',
                  effort: 'high',
                  embeddedEffort: '',
                  supportsEffort: true,
                  count: 16,
                  useDeadEnds: false,
                },
                review: [
                  {
                    tag: 'claude',
                    seat: 'claude',
                    model: 'claude-sonnet-4-5',
                    resolvedModel: 'claude-sonnet-4-5',
                    effort: 'high',
                    embeddedEffort: '',
                    supportsEffort: true,
                  },
                  {
                    tag: 'agy',
                    seat: 'agy',
                    model: 'gemini-4-carbon-high',
                    resolvedModel: 'gemini-4-carbon-high',
                    effort: '',
                    embeddedEffort: 'high',
                    supportsEffort: true,
                  },
                ],
                novelty: {
                  seat: 'claude',
                  model: 'claude-sonnet-4-5',
                  resolvedModel: 'claude-sonnet-4-5',
                  effort: '',
                  embeddedEffort: '',
                  supportsEffort: true,
                },
              },
              lastSyncStatus: null,
            };

            // (8a) 面板 divergeCount="" / divergeUseDeadEnds="" 空串回落到 projLineup.diverge（16 / false），无误报差异徽标
            mod.__test.setBridgeSnapshot(projDisplaySnap);
            mount({
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 70,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: r6RepoA,
                          scoutCommand: 'agy',
                          scoutModel: 'gemini-4-carbon-high',
                          scoutEffort: 'high', // 内置强度模型残留旧 effort → 不得误报项目当前差异
                          divergeCommand: 'codex',
                          divergeModel: 'gpt-5',
                          divergeEffort: 'high',
                          divergeCount: '',
                          divergeUseDeadEnds: '',
                          reviewVotes: 'claude:claude-sonnet-4-5@high,agy:gemini-4-carbon-high@high',
                          noveltyCommand: 'claude',
                          noveltyModel: 'claude-sonnet-4-5',
                          noveltyEffort: '',
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async () => ({ ok: true }),
                },
              },
            });
            let vDispA = await settle(render());
            const numDispA = vDispA.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
            const swDispA = vDispA.buttons.find((b) => String(b.className || '').includes('rdp-deadends-switch'));
            ok(numDispA && numDispA.value === '16'
              && swDispA && swDispA['aria-checked'] === 'false'
              && !vDispA.texts.some((t) => t.includes('项目当前：')),
              'R6 P1-5(8a)：空串回落 projLineup.diverge（16/关闭）且内置强度模型残留 effort 时单阶段与评审票均不误报「项目当前」差异');

            // (8b) 面板 divergeCount=10 / divergeUseDeadEnds=true / reviewVotes 不同 → 三大字段完整呈现「项目当前」提示；手输新路径 r6RepoB 隐藏旧项目提示
            mod.__test.setBridgeSnapshot(projDisplaySnap);
            mount({
              remote: {
                settings: {
                  describe: async () => ({
                    ok: true,
                    value: {
                      namespaces: [{
                        ns: 'research-dispatch',
                        revision: 71,
                        user: {},
                        value: {
                          ...FULL_VALUE,
                          repoRoot: r6RepoA,
                          scoutCommand: 'agy',
                          scoutModel: 'gemini-4-carbon-high',
                          scoutEffort: 'high',
                          divergeCommand: 'codex',
                          divergeModel: 'gpt-5',
                          divergeEffort: 'high',
                          divergeCount: '10',
                          divergeUseDeadEnds: 'true',
                          reviewVotes: 'codex:gpt-5',
                          noveltyCommand: 'claude',
                          noveltyModel: 'claude-sonnet-4-5',
                          noveltyEffort: '',
                        },
                        schema: REAL_SCHEMA,
                      }],
                    },
                  }),
                  update: async () => ({ ok: true }),
                },
              },
            });
            let vDispB = await settle(render());
            ok(vDispB.texts.some((t) => t === '项目当前：16 条')
              && vDispB.texts.some((t) => t === '项目当前：关闭（纯空白）')
              && vDispB.texts.some((t) => t === '项目默认阵容')
              && !vDispB.texts.some((t) => t === '项目当前：' || t === '继承项目默认阵容')
              && vDispB.texts.some((t) => t.includes('claude · claude-sonnet-4-5 · high'))
              && vDispB.texts.some((t) => t.includes('agy · gemini-4-carbon-high · 随模型·high'))
              && !vDispB.texts.some((t) => t.includes('项目当前：agy')),
              'R6 P1-5(8b)：divergeCount / divergeUseDeadEnds 展示「项目当前」差异；评审参考块统一为中性标签「项目默认阵容」，内置强度模型 scout 不误报');

            // 手输切换新路径 r6RepoB（未拉新快照前）→ 立即隐藏属于 r6RepoA 的所有「项目当前」提示
            vDispB.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r6RepoB } });
            vDispB = render();
            ok(!vDispB.texts.some((t) => t.includes('项目当前：')),
              'R6 P1-5(8b)：手输新项目路径后立即隐藏旧项目快照的「项目当前」差异提示');

            mod.__test.setBridgeSnapshot(null);
          }

          // ── R7 全量回归：Codex P1-2/P1-3 + Auditor P1-1/P1-2/P2-3 ──────────────────────
          {
            const r7RepoA = path.join(tmp, 'repo-r7-a');
            const r7RepoB = path.join(tmp, 'repo-r7-b');
            fs.mkdirSync(path.join(r7RepoA, 'dispatch'), { recursive: true });
            fs.mkdirSync(path.join(r7RepoB, 'dispatch'), { recursive: true });
            const r7SeatsA = path.join(r7RepoA, 'dispatch', 'seats.json');
            const r7SeatsB = path.join(r7RepoB, 'dispatch', 'seats.json');

            // 在隔离的 DSH_HOME/storages/workspace.json 中注册 r7RepoA / r7RepoB 双工作区，模拟真实多项目授权环境
            const r7WsDir = path.join(process.env.DSH_HOME, 'storages');
            const r7WsFile = path.join(r7WsDir, 'workspace.json');
            const prevWsText = fs.existsSync(r7WsFile) ? fs.readFileSync(r7WsFile, 'utf8') : null;
            fs.mkdirSync(r7WsDir, { recursive: true });
            fs.writeFileSync(r7WsFile, JSON.stringify({
              global: { workspaceIds: ['ws-r7-a', 'ws-r7-b'] },
              tables: {
                workspaces: {
                  'ws-r7-a': { path: r7RepoA, name: 'repo-r7-a', updatedAt: 2000 },
                  'ws-r7-b': { path: r7RepoB, name: 'repo-r7-b', updatedAt: 1000 },
                },
              },
            }, null, 2), 'utf8');

            const R7_SCHEMA = {
              uid: 90,
              refs: {
                ...REAL_SCHEMA.refs,
                '61': { type: 'string', meta: { description: '扩展非阵容项', default: '', volatile: true } },
                '90': {
                  type: 'object',
                  meta: { default: {} },
                  dict: {
                    ...REAL_SCHEMA.refs['90'].dict,
                    customExtra: 61,
                  },
                },
              },
            };

            const createR7Harness = (initSeatsA, initSeatsB, initStateOverrides = {}) => {
              fs.writeFileSync(r7SeatsA, initSeatsA, 'utf8');
              fs.writeFileSync(r7SeatsB, initSeatsB, 'utf8');
              const routes = new Map();
              const listeners = {};
              const state = {
                repoRoot: r7RepoA,
                seatsFile: 'dispatch/seats.json',
                scoutCommand: 'codex',
                scoutModel: 'gpt-5',
                scoutEffort: '',
                divergeCommand: '',
                divergeModel: '',
                divergeEffort: '',
                divergeCount: '10',
                divergeUseDeadEnds: 'true',
                reviewVotes: '',
                noveltyCommand: '',
                noveltyModel: '',
                noveltyEffort: '',
                customExtra: 'init',
                ...initStateOverrides,
              };
              const volatileCfg = {};
              for (const k of Object.keys(state)) volatileCfg[k] = { get: () => state[k] };
              host.apply({
                logger: () => ({ info() {}, error() {} }),
                on: (evt, fn) => { listeners[evt] = fn; return () => {}; },
                inject: (deps, fn) => {
                  if (Array.isArray(deps) && deps.includes('webServer')) {
                    fn({
                      webServer: {
                        register: (route) => {
                          if (route && route.path) routes.set(route.path, route.handler);
                          return () => {};
                        },
                      },
                      effect: (eff) => { eff(); },
                    });
                  }
                },
              }, volatileCfg);
              const execHandler = routes.get('/api/research-dispatch/executors');
              const callExec = async (body) => {
                let out = null;
                await execHandler(
                  {
                    method: 'POST',
                    headers: { host: '127.0.0.1:18789' },
                    socket: { remoteAddress: '127.0.0.1' },
                    body,
                  },
                  {
                    writeHead() {},
                    end(txt) { out = JSON.parse(String(txt || '{}')); },
                  },
                );
                return out;
              };
              const seenBodies = [];
              const hooks = {
                rpcOverride: null,
                triggerVolatile: true,
                onBeforeVolatile: null,
                onAfterVolatile: null,
                customUpdate: null,
                customDescribe: null,
              };
              const conn = {
                rpc: {
                  call: async (_ch, method, body) => {
                    if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                    seenBodies.push(body);
                    if (typeof hooks.rpcOverride === 'function') return hooks.rpcOverride(body, callExec);
                    const out = await callExec(body);
                    return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
                  },
                },
              };
              const defaultDescribe = async () => ({
                ok: true,
                value: {
                  namespaces: [{
                    ns: 'research-dispatch',
                    revision: 80,
                    user: {},
                    value: { ...FULL_VALUE, ...state },
                    schema: R7_SCHEMA,
                  }],
                },
              });
              const mountPanel = () => {
                mod.__test.setBridgeSnapshot(null);
                mount({
                  get: (n) => (n === 'connection' ? conn : undefined),
                  remote: {
                    settings: {
                      describe: async () => (typeof hooks.customDescribe === 'function' ? hooks.customDescribe(defaultDescribe) : defaultDescribe()),
                      update: async (_ns, patch) => {
                        if (typeof hooks.customUpdate === 'function') return hooks.customUpdate(patch);
                        for (const [k, v] of Object.entries(patch || {})) state[k] = v;
                        if (typeof hooks.onBeforeVolatile === 'function') hooks.onBeforeVolatile(patch);
                        if (hooks.triggerVolatile && typeof listeners['loader/volatile-update'] === 'function') {
                          listeners['loader/volatile-update']();
                        }
                        if (typeof hooks.onAfterVolatile === 'function') hooks.onAfterVolatile(patch);
                        return { ok: true };
                      },
                    },
                  },
                });
              };
              return { state, listeners, callExec, seenBodies, hooks, mountPanel };
            };

            try {
              // (R7-1) Codex P1-2：失败回执后紧跟空 loader/volatile-update（no-changes）绝不可覆盖先前的失败回执；
              //        客户端收到 lineup 保存的 no-changes 或异 token 回执时绝不可亮绿「已保存并同步」
              {
                const h1 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                h1.mountPanel();
                let v7 = await settle(render());
                const origNowP12 = Date.now;
                try {
                  const t12 = origNowP12();
                  Date.now = () => t12;
                  // 模拟 writePatch 后时钟跃迁触发 cas-expired，紧接着在客户端读取回执之前再触发一次空 loader/volatile-update（no-changes）
                  h1.hooks.onBeforeVolatile = () => { Date.now = () => t12 + 35000; };
                  h1.hooks.onAfterVolatile = () => { h1.listeners['loader/volatile-update'](); };
                  v7.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '19' } });
                  v7 = render();
                  v7.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  h1.hooks.onBeforeVolatile = null;
                  h1.hooks.onAfterVolatile = null;
                  v7 = render();
                  const retryBtnP12 = v7.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
                  ok(v7.texts.some((t) => t.includes('保存超时'))
                    && !v7.texts.some((t) => t.includes('已保存并同步'))
                    && Boolean(retryBtnP12) && !retryBtnP12.disabled
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 10,
                    'R7 Codex P1-2：cas-expired 后夹杂空 loader/volatile-update（no-changes）绝不覆盖失败回执，客户端仍保留重试同步');

                  // 服务端直接验证：seats-changed 失败回执同样不被随后的空 no-changes 覆盖
                  Date.now = () => t12 + 40000;
                  const shaSc = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h1.callExec({ repoRoot: r7RepoA, refresh: false, armCas: true, casToken: 'tok-p12-sc', expectedSeatsSha: shaSc, changedKeys: ['divergeCount'] });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-p12-sc' });
                  h1.state.divergeCount = '20';
                  const scFail = h1.listeners['loader/volatile-update']();
                  const noopAfterSc = h1.listeners['loader/volatile-update']();
                  const stAfterNoop = await h1.callExec({ repoRoot: r7RepoA, refresh: false });
                  ok(scFail && scFail.ok === false && scFail.reason === 'seats-changed'
                    && noopAfterSc && noopAfterSc.ok === true && noopAfterSc.reason === 'no-changes'
                    && stAfterNoop && stAfterNoop.value && stAfterNoop.value.lastSyncStatus
                    && stAfterNoop.value.lastSyncStatus.ok === false
                    && stAfterNoop.value.lastSyncStatus.reason === 'seats-changed',
                    'R7 Codex P1-2：seats-changed 失败回执同样绝不被随后的空 no-changes 覆盖');

                  // 客户端独立验证：(a) lineup 保存收到 fresh ok:true + reason:'no-changes'；(b) 收到异 casToken 回执 → 均降级 saved-unverified 保留重试
                  Date.now = () => t12 + 45000;
                  for (const fakeCase of [
                    { label: 'reason="no-changes"', status: { seq: 9998, ok: true, synced: false, reason: 'no-changes' }, nextVal: '21' },
                    { label: '异 casToken', status: { seq: 9999, ok: true, synced: true, reason: '', casToken: 'tok-foreign-tab' }, nextVal: '22' },
                  ]) {
                    const h1c = createR7Harness(
                      baseSeatsDoc('codex', 'gpt-5', 10, true),
                      baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                    );
                    h1c.mountPanel();
                    let vc = await settle(render());
                    const shaFake = mod.__test.bridgeSnapshot().seatsSha;
                    h1c.hooks.triggerVolatile = false;
                    h1c.hooks.rpcOverride = async (body, orig) => {
                      if (body && body.armCas === true) {
                        const out = await orig(body);
                        return { ok: true, value: out.value };
                      }
                      return {
                        ok: true,
                        value: {
                          catalog: 'codex:gpt-5',
                          status: 'codex:1',
                          version: '2.3.1',
                          defaultRepoRoot: r7RepoA,
                          repoRoot: r7RepoA,
                          seatsSha: shaFake,
                          workspaces: [],
                          lastSyncStatus: { ...fakeCase.status, seatsSha: shaFake, at: Date.now() },
                        },
                      };
                    };
                    vc.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: fakeCase.nextVal } });
                    vc = render();
                    vc.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                    for (let wi = 0; wi < 10; wi++) await tick();
                    vc = render();
                    const retryBtn = vc.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
                    ok(!vc.texts.some((t) => t.includes('已保存并同步'))
                      && vc.texts.some((t) => t.includes('未确认同步'))
                      && Boolean(retryBtn) && !retryBtn.disabled,
                      'R7 Codex P1-2：客户端 lineup 保存收到 ' + fakeCase.label + ' 绝不亮绿「已保存并同步」，降级 saved-unverified 保留重试');
                  }
                } finally {
                  Date.now = origNowP12;
                }
              }

              // (R7-2) Codex P1-3：跨项目重试必须绑定原保存配置快照（Project A 存 22 进入重试 -> 全局切 Project B 改 5 -> A 重试写 22 而非 5）；
              //        且服务端拒绝无 panelValues / 缺扩展键的跨项目 direct resync:true（stale-panel-snapshot）
              {
                const h2 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                h2.mountPanel();
                let v7A = await settle(render());
                // Project A 保存 divergeCount='22'，但 loader/volatile-update 未触达且 post-save 验证失败 → 进入 saved-unverified
                h2.hooks.triggerVolatile = false;
                h2.hooks.rpcOverride = async (body, orig) => {
                  if (body && body.armCas === true) {
                    const out = await orig(body);
                    return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: 'fail' } };
                  }
                  return { ok: false, error: { message: 'verify dropped' } };
                };
                v7A.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '22' } });
                v7A = render();
                v7A.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                h2.hooks.rpcOverride = null;
                h2.hooks.triggerVolatile = true;
                v7A = render();
                const retryBtnA = v7A.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
                ok(Boolean(retryBtnA) && !retryBtnA.disabled
                  && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 10,
                  'R7 Codex P1-3 前置：Project A 保存 divergeCount=22 后进入重试同步态');

                // 全局 cfgObj 切换到 Project B 并改为 divergeCount='5'
                h2.state.repoRoot = r7RepoB;
                h2.state.divergeCount = '5';
                h2.state.scoutCommand = 'agy';
                h2.state.scoutModel = 'gemini-4-carbon-high';

                // 服务端直接校验：(a) 不传 panelValues 与 (b) 传残缺 panelValues（缺同组扩展键 scoutCommand）均必须 stale-panel-snapshot fail-closed！
                const shaAStill = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                const directNoSnapRes = await h2.callExec({
                  repoRoot: r7RepoA,
                  refresh: false,
                  resync: true,
                  expectedSeatsSha: shaAStill,
                  changedKeys: ['divergeCount'],
                });
                const partialSnapRes = await h2.callExec({
                  repoRoot: r7RepoA,
                  refresh: false,
                  resync: true,
                  expectedSeatsSha: shaAStill,
                  changedKeys: ['scoutModel'],
                  panelValues: { scoutModel: 'o3' },
                });
                const diskAAfterDirect = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                ok(directNoSnapRes && directNoSnapRes.ok === true
                  && directNoSnapRes.value && directNoSnapRes.value.lastSyncStatus
                  && directNoSnapRes.value.lastSyncStatus.ok === false
                  && directNoSnapRes.value.lastSyncStatus.reason === 'stale-panel-snapshot'
                  && partialSnapRes && partialSnapRes.ok === true
                  && partialSnapRes.value && partialSnapRes.value.lastSyncStatus
                  && partialSnapRes.value.lastSyncStatus.ok === false
                  && partialSnapRes.value.lastSyncStatus.reason === 'stale-panel-snapshot'
                  && diskAAfterDirect.lineup.diverge.count === 10
                  && diskAAfterDirect.lineup.scout.seat === 'codex',
                  'R7 Codex P1-3：全局切至 Project B 后，服务端拒绝无 panelValues 及缺扩展键的 Project A resync:true（stale-panel-snapshot）且不写盘');

                // Project A 标签页点击「重试同步」→ 自动携带原快照 panelValues（divergeCount='22'）→ 准确写入 22 至 Project A，绝不串写 5 或改 Project B！
                h2.seenBodies.length = 0;
                retryBtnA.onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v7A = render();
                const resyncWithSnap = h2.seenBodies.find((b) => b && b.resync === true);
                const diskAAfterRetry = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                const diskBAfterRetry = JSON.parse(fs.readFileSync(r7SeatsB, 'utf8'));
                ok(Boolean(resyncWithSnap)
                  && resyncWithSnap.panelValues && resyncWithSnap.panelValues.divergeCount === '22'
                  && v7A.texts.some((t) => t.includes('已保存并同步'))
                  && diskAAfterRetry.lineup.diverge.count === 22
                  && diskAAfterRetry.lineup.scout.seat === 'codex'
                  && diskBAfterRetry.lineup.diverge.count === 14
                  && diskBAfterRetry.lineup.scout.seat === 'agy',
                  'R7 Codex P1-3：全局切至 Project B（count=5）后，Project A 点击重试同步携带原快照准确写入 22 且隔离 Project B');
              }

              // (R7-3) Auditor P1-1：saved-unverified → resync:true 成功后推进 prevPanelCfg，消除幽灵 diffKeys：
              //        (a) 同项目 CLI 改 scout 后面板仅改 divergeCount → 保留 CLI scout；
              //        (b) 面板仅切 repoRoot 到 Project B → Project B seats.json 完好无损
              {
                const h3 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                h3.mountPanel();
                let v7P11 = await settle(render());
                // Step 1: 面板改 scoutCommand='claude' 保存，loader/volatile-update 未触达（prevPanelCfg.scoutCommand 仍为 'codex'）→ saved-unverified
                h3.hooks.triggerVolatile = false;
                h3.hooks.rpcOverride = async (body, orig) => {
                  if (body && body.armCas === true) {
                    const out = await orig(body);
                    return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: 'fail' } };
                  }
                  return { ok: false, error: { message: 'verify timeout' } };
                };
                v7P11.buttons.filter((b) => String(b.className || '').includes('rdp-exec-btn'))[0].onClick();
                v7P11 = render();
                v7P11.buttons.find((b) => b.role === 'option' && b['data-exec-val'] === 'claude').onClick();
                v7P11 = render();
                v7P11.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                h3.hooks.rpcOverride = null;
                h3.hooks.triggerVolatile = true;
                v7P11 = render();

                // Step 2: 点击「重试同步」成功 → 推进 prevPanelCfg.scoutCommand='claude'
                v7P11.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v7P11 = render();
                ok(v7P11.texts.some((t) => t.includes('已保存并同步'))
                  && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.scout.seat === 'claude',
                  'R7 Auditor P1-1(a) 前置：saved-unverified 经重试同步成功将 scout 写为 claude');

                // Step 3a: CLI 改 scout='agy'，用户刷新后仅改 divergeCount='15' 并保存 → 不得因幽灵 diffKeys 把 scout 覆写回 claude！
                regMod.updateLineup(r7RepoA, { scout: 'agy' });
                v7P11.buttons.find((b) => String(b.className || '').includes('rdp-fleet-refresh')).onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                v7P11 = render();
                v7P11.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '15' } });
                v7P11 = render();
                v7P11.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v7P11 = render();
                const diskA11 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                ok(v7P11.texts.some((t) => t.includes('已保存并同步'))
                  && diskA11.lineup.diverge.count === 15
                  && diskA11.lineup.scout.seat === 'agy',
                  'R7 Auditor P1-1(a)：resync 成功后推进 prevPanelCfg，后续仅改 divergeCount 保存完整保留 CLI scout=agy');

                // Step 3b: 再次制造 saved-unverified -> resync 成功（scoutCommand='kimi'），然后仅切换 repoRoot 至 Project B → Project B 不受幽灵 diffKeys 污染！
                h3.hooks.triggerVolatile = false;
                h3.hooks.rpcOverride = async (body, orig) => {
                  if (body && body.armCas === true) {
                    const out = await orig(body);
                    return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: 'fail' } };
                  }
                  return { ok: false, error: { message: 'verify timeout' } };
                };
                v7P11.buttons.filter((b) => String(b.className || '').includes('rdp-exec-btn'))[0].onClick();
                v7P11 = render();
                v7P11.buttons.find((b) => b.role === 'option' && b['data-exec-val'] === 'kimi').onClick();
                v7P11 = render();
                v7P11.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                h3.hooks.rpcOverride = null;
                h3.hooks.triggerVolatile = true;
                v7P11 = render();
                v7P11.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v7P11 = render();
                const seatsBTextBefore = fs.readFileSync(r7SeatsB, 'utf8');
                v7P11.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r7RepoB } });
                v7P11 = render();
                v7P11.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v7P11 = render();
                ok(v7P11.texts.some((t) => t.includes('已保存并同步'))
                  && fs.readFileSync(r7SeatsB, 'utf8') === seatsBTextBefore,
                  'R7 Auditor P1-1(b)：resync 成功后仅切 repoRoot 到 Project B，绝不向 Project B 写入幽灵 scout 配置');
              }

              // (R7-4) Auditor P1-2：cas-expired 在 divergeCount='28' 后，Save #2 仅改非阵容字段（repoRoot 尾部斜杠 / customExtra）
              //        → 自动续传落盘 diverge.count=28、清零孤儿 CAS、显示「已保存并同步」
              for (const nonLineupCase of [
                {
                  name: 'repoRoot 尾部斜杠',
                  edit: (pg) => pg.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r7RepoA + path.sep } }),
                },
                {
                  name: '扩展非阵容字段 customExtra',
                  edit: (pg) => pg.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'edited-non-lineup' } }),
                },
              ]) {
                const h4 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 17, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '17', customExtra: 'init' },
                );
                h4.mountPanel();
                let v7P12 = await settle(render());
                const origNowAud12 = Date.now;
                try {
                  const tA12 = origNowAud12();
                  Date.now = () => tA12;
                  const shaA12 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  h4.hooks.onBeforeVolatile = () => { Date.now = () => tA12 + 35000; };
                  v7P12.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                  v7P12 = render();
                  v7P12.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  h4.hooks.onBeforeVolatile = null;
                  v7P12 = render();
                  ok(v7P12.texts.some((t) => t.includes('保存超时'))
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 17,
                    'R7 Auditor P1-2（' + nonLineupCase.name + '）前置：Save #1 修改 divergeCount=28 遇 cas-expired，磁盘仍为 17');

                  // Save #2 仅修改非阵容字段
                  Date.now = () => tA12 + 40000;
                  h4.seenBodies.length = 0;
                  nonLineupCase.edit(v7P12);
                  v7P12 = render();
                  v7P12.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 14; wi++) await tick();
                  v7P12 = render();

                  const armBodyA12 = h4.seenBodies.find((b) => b && b.armCas === true);
                  const resyncBodyA12 = h4.seenBodies.find((b) => b && b.resync === true);
                  const diskAfterAud12 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(Boolean(armBodyA12) && armBodyA12.expectedSeatsSha === shaA12
                    && Boolean(resyncBodyA12) && resyncBodyA12.casToken === armBodyA12.casToken
                    && diskAfterAud12.lineup.diverge.count === 28
                    && v7P12.texts.some((t) => t.includes('已保存并同步')),
                    'R7 Auditor P1-2（' + nonLineupCase.name + '）：自动触发带原 token 的 resync 落盘 divergeCount=28 并显示已保存并同步');

                  // 验证服务端队列已零孤儿 CAS：CLI 改盘后下一次普通 divergeCount 更新不会被残留的 shaA12 误杀
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-after-aud12' });
                  h4.state.divergeCount = '29';
                  const probeNoOrphan = h4.listeners['loader/volatile-update']();
                  ok(probeNoOrphan && probeNoOrphan.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 29,
                    'R7 Auditor P1-2（' + nonLineupCase.name + '）：续传 resync 精准移除原武装 CAS，队列零孤儿残留');
                } finally {
                  Date.now = origNowAud12;
                }
              }

              // (R7-5) Auditor P2-3：writePatch 挂起期间 setLiveGroups 触发 runLoad 绝不中止 save() 或把按钮锁死在「保存中」，
              //        且早于 writePatch 的陈旧 runLoad 迟到返回绝不覆写更新后的 desc
              {
                const h5 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 20, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '20' },
                );
                h5.mountPanel();
                let v7P23 = await settle(render());
                let releaseWritePatch = null;
                let holdStaleDescribe = false;
                let releaseStaleDescribe = null;
                h5.hooks.customDescribe = (origDescribe) => {
                  if (holdStaleDescribe) {
                    holdStaleDescribe = false;
                    const staleSnapPromise = origDescribe();
                    return new Promise((resolve) => {
                      releaseStaleDescribe = () => staleSnapPromise.then(resolve);
                    });
                  }
                  return origDescribe();
                };
                h5.hooks.customUpdate = (patch) => new Promise((resolve) => {
                  releaseWritePatch = () => {
                    for (const [k, v] of Object.entries(patch || {})) h5.state[k] = v;
                    if (typeof h5.listeners['loader/volatile-update'] === 'function') {
                      h5.listeners['loader/volatile-update']();
                    }
                    resolve({ ok: true });
                  };
                });
                v7P23.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '31' } });
                v7P23 = render();
                v7P23.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 6; wi++) await tick();
                v7P23 = render();
                ok(typeof releaseWritePatch === 'function'
                  && v7P23.buttons.some((b) => String([].concat(b.children || []).join('')).trim() === '保存中'),
                  'R7 Auditor P2-3 前置：save() 处于 writePatch 挂起中的「保存中」状态');

                // 在 writePatch 仍未返回时触发 setLiveGroups（模拟异步 modelCatalog 完成触发 watchers/runLoad），并刻意让该陈旧 runLoad 延迟到 save 完成后返回
                holdStaleDescribe = true;
                mod.__test.setLiveGroups([{ id: 'qoder', name: 'Qoder', models: [{ id: 'auto', name: 'Auto' }] }]);
                for (let wi = 0; wi < 6; wi++) await tick();

                // 放行 writePatch → save() 必须完整收尾，退出「保存中」并显示「已保存并同步」
                releaseWritePatch();
                h5.hooks.customUpdate = null;
                for (let wi = 0; wi < 12; wi++) await tick();
                // 此时再放行早先捕获旧值（20）的迟到 runLoad → 必须因 loadSeq 已推进而被丢弃，不能把输入框回滚回 20！
                if (typeof releaseStaleDescribe === 'function') releaseStaleDescribe();
                for (let wi = 0; wi < 8; wi++) await tick();
                v7P23 = render();
                const numAfterP23 = v7P23.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
                ok(!v7P23.buttons.some((b) => String([].concat(b.children || []).join('')).trim() === '保存中')
                  && v7P23.texts.some((t) => t.includes('已保存并同步'))
                  && numAfterP23 && numAfterP23.value === '31'
                  && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 31,
                  'R7 Auditor P2-3：save() 期间 setLiveGroups 触发 runLoad 绝不中断保存，且迟到旧 runLoad 绝不回滚新 desc（仍为 31）');

                // 再次验证改动后保存按钮完全可用（未被锁死）
                v7P23.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '32' } });
                v7P23 = render();
                const nextSaveBtn = v7P23.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存');
                ok(Boolean(nextSaveBtn) && !nextSaveBtn.disabled,
                  'R7 Auditor P2-3：并发 runLoad 后底栏按钮保持可交互不被锁死');
                mod.__test.resetLiveCatalog();
              }

              // ── R7b 终审边界回归 (a)-(g)：Verifier P1/P2 + Codex R7 P1-1/P1-2/P1-3/#4/#5 ──

              // (R7b-a) Verifier P1：全部已过期的不同 SHA 冲突条目绝不可折叠为立即可剪枝守卫，两次回调均必须返回 cas-expired
              {
                const ha = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                const origNowA = Date.now;
                try {
                  const t0 = origNowA();
                  Date.now = () => t0;
                  const sha1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await ha.callExec({
                    repoRoot: r7RepoA,
                    refresh: false,
                    armCas: true,
                    casToken: 'tok-allexp-1',
                    clientId: 'cid-allexp-1',
                    expectedSeatsSha: sha1,
                    changedKeys: ['divergeCount'],
                  });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-allexp' });
                  const sha2 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  Date.now = () => t0 + 1000;
                  await ha.callExec({
                    repoRoot: r7RepoA,
                    refresh: false,
                    armCas: true,
                    casToken: 'tok-allexp-2',
                    clientId: 'cid-allexp-2',
                    expectedSeatsSha: sha2,
                    changedKeys: ['divergeCount'],
                  });
                  Date.now = () => t0 + 40000;
                  ha.state.divergeCount = '22';
                  const cb1 = ha.listeners['loader/volatile-update']();
                  const st1 = await ha.callExec({ repoRoot: r7RepoA, refresh: false });
                  Date.now = () => t0 + 40001;
                  ha.state.divergeCount = '23';
                  const cb2 = ha.listeners['loader/volatile-update']();
                  const st2 = await ha.callExec({ repoRoot: r7RepoA, refresh: false });
                  const diskAfterAllExp = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(cb1 && cb1.ok === false && cb1.reason === 'cas-expired'
                    && st1 && st1.value && st1.value.lastSyncStatus && st1.value.lastSyncStatus.casToken === 'tok-allexp-1'
                    && cb2 && cb2.ok === false && cb2.reason === 'cas-expired'
                    && st2 && st2.value && st2.value.lastSyncStatus && st2.value.lastSyncStatus.casToken === 'tok-allexp-2'
                    && diskAfterAllExp.lineup.diverge.count === 10
                    && diskAfterAllExp.lineup.scout.model === 'cli-allexp',
                    'R7b(a) Verifier P1：全部已过期不同 SHA 冲突条目两次回调均 fail-closed 返回 cas-expired 且携带各自 casToken，不绕过 CAS');
                } finally {
                  Date.now = origNowA;
                }
              }

              // (R7b-b) Codex R7 P1-1：Callback #1 在 t=29s 建守卫 → Callback #2 在 t=31s 与 t=70s 均 fail-closed；且 >30s 后新 armCas 清理过期守卫
              {
                const hb = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                const origNowB = Date.now;
                try {
                  const armTwoConflict = async (baseT, tag) => {
                    Date.now = () => baseT;
                    const s1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                    await hb.callExec({
                      repoRoot: r7RepoA, refresh: false, armCas: true,
                      casToken: 'tok-' + tag + '-1', clientId: 'cid-' + tag + '-1',
                      expectedSeatsSha: s1, changedKeys: ['divergeCount'],
                    });
                    regMod.updateLineup(r7RepoA, { scout: 'claude:cli-' + tag });
                    const s2 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                    Date.now = () => baseT + 1000;
                    await hb.callExec({
                      repoRoot: r7RepoA, refresh: false, armCas: true,
                      casToken: 'tok-' + tag + '-2', clientId: 'cid-' + tag + '-2',
                      expectedSeatsSha: s2, changedKeys: ['divergeCount'],
                    });
                  };
                  const tb = origNowB();
                  // b1: Callback #1 @ t=29s, Callback #2 @ t=31s → 均 seats-changed（新守卫获完整 30s 窗口）
                  await armTwoConflict(tb, 'b1');
                  Date.now = () => tb + 29000;
                  hb.state.divergeCount = '21';
                  const b1Cb1 = hb.listeners['loader/volatile-update']();
                  Date.now = () => tb + 31000;
                  hb.state.divergeCount = '22';
                  const b1Cb2 = hb.listeners['loader/volatile-update']();
                  ok(b1Cb1 && b1Cb1.ok === false && b1Cb1.reason === 'seats-changed'
                    && b1Cb2 && b1Cb2.ok === false && b1Cb2.reason === 'seats-changed'
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 10,
                    'R7b(b1) Codex R7 P1-1：Callback #1 @ t=29s 建守卫后 Callback #2 @ t=31s 仍被 seats-changed 拦截');

                  // b2: Callback #1 @ t=29s, Callback #2 迟到 @ t=70s → 守卫虽已超时仍 fail-closed 返回 cas-expired（绝不放行）
                  const tb2 = tb + 100000;
                  await armTwoConflict(tb2, 'b2');
                  Date.now = () => tb2 + 29000;
                  hb.state.divergeCount = '23';
                  const b2Cb1 = hb.listeners['loader/volatile-update']();
                  Date.now = () => tb2 + 70000;
                  hb.state.divergeCount = '24';
                  const b2Cb2 = hb.listeners['loader/volatile-update']();
                  ok(b2Cb1 && b2Cb1.ok === false && b2Cb1.reason === 'seats-changed'
                    && b2Cb2 && b2Cb2.ok === false && b2Cb2.reason === 'cas-expired'
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 10,
                    'R7b(b2) Codex R7 P1-1：Callback #2 迟到 @ t=70s 命中超时守卫仍 fail-closed 返回 cas-expired');

                  // b3: Callback #1 @ t=29s 后 Tab 2 崩溃，>30s 后新 Tab 3 armCas 自动剪枝过期守卫并成功写盘
                  const tb3 = tb + 250000;
                  await armTwoConflict(tb3, 'b3');
                  Date.now = () => tb3 + 29000;
                  hb.state.divergeCount = '25';
                  const b3Cb1 = hb.listeners['loader/volatile-update']();
                  Date.now = () => tb3 + 70000;
                  const shaFresh3 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  const armFresh3 = await hb.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-b3-fresh', clientId: 'cid-b3-fresh',
                    expectedSeatsSha: shaFresh3, changedKeys: ['divergeCount'],
                  });
                  hb.state.divergeCount = '26';
                  const b3FreshSave = hb.listeners['loader/volatile-update']();
                  ok(b3Cb1 && b3Cb1.ok === false && b3Cb1.reason === 'seats-changed'
                    && armFresh3 && armFresh3.casArmed === true
                    && b3FreshSave && b3FreshSave.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 26,
                    'R7b(b3) Codex R7 P1-1：超时守卫在 >30s 后被新 armCas 自动剪枝，新重试成功落盘不永久阻塞');
                } finally {
                  Date.now = origNowB;
                }
              }

              // (R7b-c) Codex R7 P1-2：已武装 casToken 时客户端拒绝缺 casToken 的 ok:true 回执（降级 saved-unverified）
              {
                const hc = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                hc.mountPanel();
                let vc = await settle(render());
                const shaC = mod.__test.bridgeSnapshot().seatsSha;
                hc.hooks.triggerVolatile = false;
                hc.hooks.rpcOverride = async (body, orig) => {
                  if (body && body.armCas === true) {
                    const out = await orig(body);
                    return { ok: true, value: out.value };
                  }
                  return {
                    ok: true,
                    value: {
                      catalog: 'codex:gpt-5',
                      status: 'codex:1',
                      version: '2.3.1',
                      defaultRepoRoot: r7RepoA,
                      repoRoot: r7RepoA,
                      seatsFile: 'dispatch/seats.json',
                      seatsSha: shaC,
                      workspaces: [],
                      lastSyncStatus: { seq: 8888, ok: true, synced: true, reason: '', seatsSha: shaC, at: Date.now() },
                    },
                  };
                };
                vc.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '27' } });
                vc = render();
                vc.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                vc = render();
                const retryTokenlessBtn = vc.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
                ok(!vc.texts.some((t) => t.includes('已保存并同步'))
                  && vc.texts.some((t) => t.includes('未确认同步'))
                  && Boolean(retryTokenlessBtn) && !retryTokenlessBtn.disabled,
                  'R7b(c) Codex R7 P1-2：armed casToken 下收到缺失 casToken 的 ok:true 回执时必须拒绝标绿并降级 saved-unverified');
              }

              // (R7b-d) Verifier P2 Trigger A（冲突刷新后保存 customExtra → saved 无死循环）& Trigger B（切 repoRoot 回历史失败项目 → saved 无误报冲突）
              {
                const hd = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { customExtra: 'init' },
                );
                hd.mountPanel();
                let vd = await settle(render());
                // 先在 Project A 制造真实服务端 seats-changed 失败回执（seq >= 1, ok: false）
                hd.hooks.onBeforeVolatile = () => {
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-trigger-a' });
                };
                vd.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '25' } });
                vd = render();
                vd.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                hd.hooks.onBeforeVolatile = null;
                vd = render();
                const refBtnD = vd.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '刷新配置');
                ok(Boolean(refBtnD) && vd.texts.some((t) => t.includes('已被外部修改')),
                  'R7b(d) Trigger A 前置：Project A 进入 seats-changed 冲突态');

                // Trigger A：点击「刷新配置」后仅编辑非阵容字段 customExtra 并保存 → 必须直接「已保存并同步」（不进入 saved-unverified 死循环）
                refBtnD.onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                vd = render();
                vd.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'updated-extra' } });
                vd = render();
                vd.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                vd = render();
                ok(vd.texts.some((t) => t.includes('已保存并同步'))
                  && !vd.texts.some((t) => t.includes('未确认同步'))
                  && !vd.buttons.some((b) => String([].concat(b.children || []).join('')).trim() === '重试同步'),
                  'R7b(d) Verifier P2 Trigger A：冲突刷新后保存纯非阵容字段 customExtra 直接「已保存并同步」，无 saved-unverified 死循环');

                // Trigger B：从 Project B（无失败回执 prevSyncSeq=0）手动切回含历史失败回执的 Project A（仅改 repoRoot）→ 直接「已保存并同步」无误报冲突
                hd.state.repoRoot = r7RepoB;
                hd.mountPanel();
                let vdB = await settle(render());
                const seatsATextBeforeB = fs.readFileSync(r7SeatsA, 'utf8');
                vdB.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r7RepoA } });
                vdB = render();
                vdB.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                vdB = render();
                ok(vdB.texts.some((t) => t.includes('已保存并同步'))
                  && !vdB.texts.some((t) => t.includes('配置冲突'))
                  && !vdB.texts.some((t) => t.includes('同步失败'))
                  && fs.readFileSync(r7SeatsA, 'utf8') === seatsATextBeforeB,
                  'R7b(d) Verifier P2 Trigger B：从 Project B 仅切 repoRoot 回历史失败 Project A 直接「已保存并同步」，不误报冲突也不写盘');
              }

              // (R7b-e) Codex R7 P1-3：(a) B→A 切回续传保持 A 的 scoutCommand+scoutModel 不被 B 污染；(b) 重试绑定原 seatsFile（seats-a.json vs seats-b.json）
              {
                // (e1) B→A carry-over
                const he1 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { scoutCommand: 'codex', scoutModel: 'gpt-5', divergeCount: '10' },
                );
                he1.mountPanel();
                let ve1 = await settle(render());
                const origNowE1 = Date.now;
                try {
                  const tE1 = origNowE1();
                  Date.now = () => tE1;
                  // Project A 改 scoutModel='o3' 遭遇 cas-expired → retryPanelValues 锁定 { scoutCommand:'codex', scoutModel:'o3' }
                  he1.hooks.onBeforeVolatile = () => { Date.now = () => tE1 + 35000; };
                  // 打开文献调研模型选择器并输入自定义模型 o3
                  const pickBtnsE1 = ve1.buttons.filter((b) => String(b.className || '').includes('rdp-pick-btn') && !String(b.className || '').includes('rdp-exec-btn') && !String(b.className || '').includes('rdp-effort-btn'));
                  pickBtnsE1[0].onClick();
                  ve1 = render();
                  const searchInE1 = ve1.inputs.find((p) => String(p.className || '').includes('rdp-menu-search'));
                  searchInE1.onChange({ target: { value: 'o3' } });
                  ve1 = render();
                  ve1.inputs.find((p) => String(p.className || '').includes('rdp-menu-search')).onKeyDown({ key: 'Enter', preventDefault() {} });
                  ve1 = render();
                  ve1.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  he1.hooks.onBeforeVolatile = null;
                  ve1 = render();
                  ok(ve1.texts.some((t) => t.includes('保存超时'))
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.scout.model === 'gpt-5',
                    'R7b(e1) 前置：Project A 修改 scoutModel=o3 遇 cas-expired 进入重试态');

                  // 另一标签页将全局 cfgObj 切至 Project B（scoutCommand='agy', scoutModel='gemini-4-carbon-high'），并经 setLiveGroups 刷新 Tab A 的 desc.value 至 B
                  Date.now = () => tE1 + 40000;
                  he1.state.repoRoot = r7RepoB;
                  he1.state.scoutCommand = 'agy';
                  he1.state.scoutModel = 'gemini-4-carbon-high';
                  he1.listeners['loader/volatile-update']();
                  mod.__test.setLiveGroups([{ id: 'qoder', name: 'Qoder', models: [{ id: 'auto', name: 'Auto' }] }]);
                  for (let wi = 0; wi < 8; wi++) await tick();
                  ve1 = render();

                  // Tab A 仅把 repoRoot 改回 Project A 并点击保存 → 续传必须使用 Project A 原快照（codex:o3），绝不把 Project B 的 agy 串写到 Project A！
                  ve1.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r7RepoA } });
                  ve1 = render();
                  ve1.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 14; wi++) await tick();
                  ve1 = render();
                  const diskAE1 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  const diskBE1 = JSON.parse(fs.readFileSync(r7SeatsB, 'utf8'));
                  ok(ve1.texts.some((t) => t.includes('已保存并同步'))
                    && diskAE1.lineup.scout.seat === 'codex'
                    && diskAE1.lineup.scout.model === 'o3'
                    && diskBE1.lineup.scout.seat === 'agy'
                    && diskBE1.lineup.scout.model === 'gemini-4-carbon-high',
                    'R7b(e1) Codex R7 P1-3(a)：B→A 切回续传完整沿用 A 原快照（codex:o3），绝不把 B 的 scoutCommand=agy 串写进 A');

                  // R8 P2-3（R9 收紧验证）：不插额外 volatile-update，直接由另一标签页（新 clientId）armCas + volatile-update 保存 scoutModel，证实 B→A 续传零孤儿 CAS 残留
                  const shaAfterE1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  const armTab2E1 = await he1.callExec({
                    repoRoot: r7RepoA,
                    refresh: false,
                    armCas: true,
                    casToken: 'tok-r9-e1-tab2',
                    clientId: 'cid-r9-e1-tab2',
                    expectedSeatsSha: shaAfterE1,
                    changedKeys: ['scoutModel'],
                  });
                  he1.state.scoutCommand = 'codex';
                  he1.state.scoutModel = 'o4-mini';
                  const tab2E1Sync = he1.listeners['loader/volatile-update']();
                  ok(armTab2E1 && armTab2E1.casArmed === true
                    && tab2E1Sync && tab2E1Sync.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.scout.model === 'o4-mini',
                    'R8 P2-3：B→A 非阵容续传成功后零孤儿 CAS 残留，另一标签页直接 armCas + volatile-update 保存 scoutModel 成功落盘');
                } finally {
                  he1.hooks.onBeforeVolatile = null;
                  mod.__test.resetLiveCatalog();
                  Date.now = origNowE1;
                }

                // (e2) seatsFile 绑定：seats-a.json vs seats-b.json
                const r7SeatsAltA = path.join(r7RepoA, 'dispatch', 'seats-a.json');
                const r7SeatsAltB = path.join(r7RepoA, 'dispatch', 'seats-b.json');
                fs.writeFileSync(r7SeatsAltA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
                fs.writeFileSync(r7SeatsAltB, baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false), 'utf8');
                try {
                  const he2 = createR7Harness(
                    baseSeatsDoc('codex', 'gpt-5', 10, true),
                    baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                    { repoRoot: r7RepoA, seatsFile: 'dispatch/seats-a.json', divergeCount: '10' },
                  );
                  he2.mountPanel();
                  let ve2 = await settle(render());
                  // 在 seats-a.json 下保存 divergeCount='24' → 进入 saved-unverified（绑定 retrySeatsFile='dispatch/seats-a.json'）
                  he2.hooks.triggerVolatile = false;
                  he2.hooks.rpcOverride = async (body, orig) => {
                    if (body && body.armCas === true) {
                      const out = await orig(body);
                      return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: 'fail' } };
                    }
                    return { ok: false, error: { message: 'verify dropped' } };
                  };
                  ve2.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '24' } });
                  ve2 = render();
                  ve2.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 10; wi++) await tick();
                  he2.hooks.rpcOverride = null;
                  he2.hooks.triggerVolatile = true;
                  ve2 = render();

                  // 全局 cfgObj 切换 seatsFile 至 dispatch/seats-b.json 且 divergeCount='6'
                  he2.state.seatsFile = 'dispatch/seats-b.json';
                  he2.state.divergeCount = '6';
                  he2.seenBodies.length = 0;
                  ve2.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  ve2 = render();
                  const resyncSf = he2.seenBodies.find((b) => b && b.resync === true);
                  const diskAltA = JSON.parse(fs.readFileSync(r7SeatsAltA, 'utf8'));
                  const diskAltB = JSON.parse(fs.readFileSync(r7SeatsAltB, 'utf8'));
                  ok(Boolean(resyncSf) && resyncSf.seatsFile === 'dispatch/seats-a.json'
                    && ve2.texts.some((t) => t.includes('已保存并同步'))
                    && diskAltA.lineup.diverge.count === 24
                    && diskAltB.lineup.diverge.count === 14,
                    'R7b(e2) Codex R7 P1-3(b)：重试同步严格绑定原 seatsFile（seats-a.json），全局切至 seats-b.json 后仍准确写入 seats-a.json 且不碰 seats-b.json');
                } finally {
                  try { fs.rmSync(r7SeatsAltA, { force: true }); } catch {}
                  try { fs.rmSync(r7SeatsAltB, { force: true }); } catch {}
                }
              }

              // (R7b-f) Codex R7 #4：乱序 resync:true 早于延迟的 cfgObj 更新到达，随后 CLI 改盘 → 迟到的 volatile-update 仍被保留的 CAS 拦截
              {
                const hf = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '10' },
                );
                const shaF0 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                await hf.callExec({
                  repoRoot: r7RepoA,
                  refresh: false,
                  armCas: true,
                  casToken: 'tok-ooo-r7',
                  clientId: 'cid-ooo-r7',
                  expectedSeatsSha: shaF0,
                  changedKeys: ['divergeCount'],
                });
                // 乱序 resync:true 携带 panelValues.divergeCount='25' 先行到达，而此时 cfgObj.divergeCount 仍为旧值 '10'
                const oooResync = await hf.callExec({
                  repoRoot: r7RepoA,
                  refresh: false,
                  resync: true,
                  casToken: 'tok-ooo-r7',
                  expectedSeatsSha: shaF0,
                  changedKeys: ['divergeCount'],
                  panelValues: { ...hf.state, divergeCount: '25' },
                });
                // CLI 接着把 divergeCount 改为 30
                regMod.updateLineup(r7RepoA, { divergeCount: 30 });
                // 迟到的 cfgObj 更新与 loader/volatile-update 到达（divergeCount='25'）→ 因 tok-ooo-r7 尚未移除，必须被 seats-changed 拦截保住 CLI 的 30！
                hf.state.divergeCount = '25';
                const delayedVolatile = hf.listeners['loader/volatile-update']();
                const diskAfterOoo = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                ok(oooResync && oooResync.ok === true
                  && oooResync.value && oooResync.value.lastSyncStatus && oooResync.value.lastSyncStatus.ok === true
                  && delayedVolatile && delayedVolatile.ok === false && delayedVolatile.reason === 'seats-changed'
                  && diskAfterOoo.lineup.diverge.count === 30,
                  'R7b(f) Codex R7 #4：cfgObj 尚未追平时 resync:true 保留已武装 CAS，迟到的 volatile-update 遇 CLI 改动仍被 seats-changed 拦截');
              }

              // (R7b-g) Codex R7 #5：续传非阵容保存期间 writePatch 成功但 readDescriptor 抛错 → 仍执行后续 resync:true 落盘并清理 CAS
              {
                const hg = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 17, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '17', customExtra: 'init' },
                );
                hg.mountPanel();
                let vg = await settle(render());
                const origNowG = Date.now;
                try {
                  const tG = origNowG();
                  Date.now = () => tG;
                  hg.hooks.onBeforeVolatile = () => { Date.now = () => tG + 35000; };
                  vg.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                  vg = render();
                  vg.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  hg.hooks.onBeforeVolatile = null;
                  vg = render();
                  ok(vg.texts.some((t) => t.includes('保存超时'))
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 17,
                    'R7b(g) 前置：Save #1 修改 divergeCount=28 遇 cas-expired');

                  // Save #2 仅修改 customExtra，同时让 writePatch 后的 readDescriptor 瞬态抛错
                  Date.now = () => tG + 40000;
                  hg.seenBodies.length = 0;
                  hg.hooks.customDescribe = async () => { throw new Error('transient describe failure'); };
                  vg.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'after-describe-err' } });
                  vg = render();
                  vg.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 14; wi++) await tick();
                  hg.hooks.customDescribe = null;
                  vg = render();
                  const resyncG = hg.seenBodies.find((b) => b && b.resync === true);
                  const diskAfterG = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  // 验证服务端 CAS 已被清零（后续 CLI 改盘 + 普通更新无误杀）
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-after-g' });
                  hg.state.divergeCount = '29';
                  const probeNoOrphanG = hg.listeners['loader/volatile-update']();
                  ok(Boolean(resyncG)
                    && vg.texts.some((t) => t.includes('已保存并同步'))
                    && diskAfterG.lineup.diverge.count === 28
                    && probeNoOrphanG && probeNoOrphanG.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 29,
                    'R7b(g) Codex R7 #5：writePatch 后 readDescriptor 瞬态抛错仍执行续传 resync:true 落盘 28、显示已保存并同步且零孤儿 CAS');
                } finally {
                  hg.hooks.onBeforeVolatile = null;
                  hg.hooks.customDescribe = null;
                  Date.now = origNowG;
                }
              }

              // ── R8 终审微缺口回归 (1)-(6)：Codex R8 P1-1/P1-2 + P2-1/P2-2/P2-4 ──

              // (R8-1) Codex R8 P1-1：超时 divergeCount 守卫绝不被无关 reviewVotes 的 armCas 剪枝，迟到 divergeCount 回调仍 fail-closed（cas-expired）
              {
                const hr1 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                const origNowR1 = Date.now;
                try {
                  const tR1 = origNowR1();
                  Date.now = () => tR1;
                  const s1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await hr1.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r8-div-1', clientId: 'cid-r8-1',
                    expectedSeatsSha: s1, changedKeys: ['divergeCount'],
                  });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r8-p11' });
                  const s2 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  Date.now = () => tR1 + 1000;
                  await hr1.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r8-div-2', clientId: 'cid-r8-2',
                    expectedSeatsSha: s2, changedKeys: ['divergeCount'],
                  });
                  // Callback #1 @ t=29s 建立 divergeCount 冲突守卫（remaining=1, at=t+29000）
                  Date.now = () => tR1 + 29000;
                  hr1.state.divergeCount = '21';
                  const r8Cb1 = hr1.listeners['loader/volatile-update']();
                  // t=70s 守卫已过期，此时另一标签页 armCas 无关字段 reviewVotes → 不得删除 divergeCount 守卫！
                  Date.now = () => tR1 + 70000;
                  await hr1.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r8-rev', clientId: 'cid-r8-rev',
                    expectedSeatsSha: s2, changedKeys: ['reviewVotes'],
                  });
                  // 迟到的 divergeCount Callback #2 到达 → 仍必须 fail-closed（cas-expired）保住 CLI 改动
                  hr1.state.divergeCount = '22';
                  const r8LateDiv = hr1.listeners['loader/volatile-update']();
                  const diskAfterR81 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(r8Cb1 && r8Cb1.ok === false && r8Cb1.reason === 'seats-changed'
                    && r8LateDiv && r8LateDiv.ok === false && r8LateDiv.reason === 'cas-expired'
                    && diskAfterR81.lineup.diverge.count === 10
                    && diskAfterR81.lineup.scout.model === 'cli-r8-p11',
                    'R8 P1-1：超时 divergeCount 守卫不被无关 reviewVotes armCas 剪枝，迟到 divergeCount 回调仍 cas-expired 保 CLI');
                } finally {
                  Date.now = origNowR1;
                }
              }

              // (R8-2) Codex R8 P1-2：同一保存中既切 repoRoot（B→A）又改阵容字段（scoutEffort），即便已加载 A 快照也必须在 armCas/writePatch 前中止保草稿
              {
                const hr2 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { repoRoot: r7RepoB, scoutCommand: 'agy', scoutModel: 'gemini-4-carbon-high', scoutEffort: '' },
                );
                let r82WriteCalls = 0;
                hr2.hooks.customUpdate = async () => { r82WriteCalls += 1; return { ok: true }; };
                hr2.mountPanel();
                let vr2 = await settle(render());
                // 点击工作区胶囊切换到 Project A（同步触发预拉 Project A 快照，此时 BRIDGE_SNAPSHOT.repoRoot === r7RepoA）
                const wsBtnA = vr2.buttons.find((b) => String(b.className || '').includes('rdp-ws-pill') && b.title === r7RepoA);
                wsBtnA.onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                vr2 = render();
                ok(mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().repoRoot === r7RepoA,
                  'R8 P1-2 前置：切路径后已预拉目标 Project A 快照');
                // 在未先保存路径切换前，同时修改发散条数（阵容字段）并点击保存
                hr2.seenBodies.length = 0;
                const seatsATextR82 = fs.readFileSync(r7SeatsA, 'utf8');
                vr2.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '23' } });
                vr2 = render();
                vr2.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                vr2 = render();
                ok(r82WriteCalls === 0
                  && !hr2.seenBodies.some((b) => b && b.armCas === true)
                  && vr2.texts.some((t) => t.includes('请先仅保存路径切换'))
                  && vr2.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).value === r7RepoA
                  && vr2.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '23'
                  && fs.readFileSync(r7SeatsA, 'utf8') === seatsATextR82,
                  'R8 P1-2：B→A 切路径同次改阵容在 armCas/writePatch 前中止、保留草稿且不污染 Project A');
              }

              // (R8-3) Codex R8 P2-1：setBridgeSnapshot 保留 seatsFile，且缓存 seats-a.json 快照时针对 seats-b.json 改阵容在 writePatch 前 fail-closed 直至拉取 seats-b 快照
              {
                const r8SeatsA = path.join(r7RepoA, 'dispatch', 'seats-a.json');
                const r8SeatsB = path.join(r7RepoA, 'dispatch', 'seats-b.json');
                fs.writeFileSync(r8SeatsA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
                fs.writeFileSync(r8SeatsB, baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false), 'utf8');
                try {
                  mod.__test.setBridgeSnapshot({
                    catalog: 'codex:gpt-5',
                    status: 'codex:1',
                    version: '2.3.1',
                    defaultRepoRoot: r7RepoA,
                    repoRoot: r7RepoA,
                    seatsFile: 'dispatch/seats-a.json',
                    seatsSha: regMod.computeSeatsSha(r7RepoA, 'dispatch/seats-a.json'),
                  });
                  ok(mod.__test.bridgeSnapshot() && mod.__test.bridgeSnapshot().seatsFile === 'dispatch/seats-a.json',
                    'R8 P2-1：setBridgeSnapshot 完整保留 seatsFile 字段');

                  const hr3 = createR7Harness(
                    baseSeatsDoc('codex', 'gpt-5', 10, true),
                    baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                    { repoRoot: r7RepoA, seatsFile: 'dispatch/seats-b.json', divergeCount: '14' },
                  );
                  let r83WriteCalls = 0;
                  hr3.hooks.customUpdate = async (patch) => {
                    r83WriteCalls += 1;
                    for (const [k, v] of Object.entries(patch || {})) hr3.state[k] = v;
                    hr3.listeners['loader/volatile-update']();
                    return { ok: true };
                  };
                  hr3.mountPanel();
                  let vr3 = await settle(render());
                  // 强制覆盖缓存快照为 seats-a.json（模拟旧 seatsFile 快照尚未切到 seats-b.json）
                  mod.__test.setBridgeSnapshot({
                    catalog: 'codex:gpt-5',
                    status: 'codex:1',
                    version: '2.3.1',
                    defaultRepoRoot: r7RepoA,
                    repoRoot: r7RepoA,
                    seatsFile: 'dispatch/seats-a.json',
                    seatsSha: regMod.computeSeatsSha(r7RepoA, 'dispatch/seats-a.json'),
                  });
                  hr3.seenBodies.length = 0;
                  vr3.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '18' } });
                  vr3 = render();
                  vr3.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 10; wi++) await tick();
                  vr3 = render();
                  ok(r83WriteCalls === 0
                    && vr3.texts.some((t) => t.includes('尚未获取目标项目配置快照'))
                    && hr3.seenBodies.some((b) => b && !b.armCas && b.seatsFile === 'dispatch/seats-b.json')
                    && mod.__test.bridgeSnapshot().seatsFile === 'dispatch/seats-b.json',
                    'R8 P2-1：缓存 seats-a.json 快照时编辑 seats-b.json 在 writePatch 前 fail-closed 并后台拉取 seats-b.json 快照');

                  // 拉取到 seats-b.json 快照后再次点击保存 → 成功写入 seats-b.json（18），不碰 seats-a.json（10）
                  vr3.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  vr3 = render();
                  ok(r83WriteCalls === 1
                    && vr3.texts.some((t) => t.includes('已保存并同步'))
                    && JSON.parse(fs.readFileSync(r8SeatsB, 'utf8')).lineup.diverge.count === 18
                    && JSON.parse(fs.readFileSync(r8SeatsA, 'utf8')).lineup.diverge.count === 10,
                    'R8 P2-1：获取 seats-b.json 快照后保存成功写入 seats-b.json 且隔离 seats-a.json');
                } finally {
                  try { fs.rmSync(r8SeatsA, { force: true }); } catch {}
                  try { fs.rmSync(r8SeatsB, { force: true }); } catch {}
                }
              }

              // (R8-4) Codex R8 P2-2：异标签页非空 casToken 的 ok:false 回执绝不清空本页重试态，也不压制本页续传 follow-up resync
              {
                // (4a) applySyncReceipt 收到异 token ok:false (seats-changed) → 保留重试（降级 saved-unverified，不进 sync-conflict）
                const hr4a = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                hr4a.mountPanel();
                let vr4a = await settle(render());
                const sha4a = mod.__test.bridgeSnapshot().seatsSha;
                hr4a.hooks.triggerVolatile = false;
                hr4a.hooks.rpcOverride = async (body, orig) => {
                  if (body && body.armCas === true) {
                    const out = await orig(body);
                    return { ok: true, value: out.value };
                  }
                  return {
                    ok: true,
                    value: {
                      catalog: 'codex:gpt-5',
                      status: 'codex:1',
                      version: '2.3.1',
                      defaultRepoRoot: r7RepoA,
                      repoRoot: r7RepoA,
                      seatsFile: 'dispatch/seats.json',
                      seatsSha: sha4a,
                      workspaces: [],
                      lastSyncStatus: { seq: 9500, ok: false, synced: false, reason: 'seats-changed', casToken: 'tok-other-tab-fail', error: '异标签页冲突', at: Date.now() },
                    },
                  };
                };
                vr4a.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '26' } });
                vr4a = render();
                vr4a.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 10; wi++) await tick();
                vr4a = render();
                const retry4aBtn = vr4a.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
                ok(vr4a.texts.some((t) => t.includes('未确认同步'))
                  && !vr4a.texts.some((t) => t.includes('配置冲突'))
                  && Boolean(retry4aBtn) && !retry4aBtn.disabled,
                  'R8 P2-2(a)：异标签页非空 casToken 的 ok:false 回执绝不清空本页重试态或误转 sync-conflict');

                // (4b) 续传非阵容保存期间 post-write 快照夹带异 token ok:false → 不得压制 follow-up resync:true
                const hr4b = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 17, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '17', customExtra: 'init' },
                );
                hr4b.mountPanel();
                let vr4b = await settle(render());
                const origNow4b = Date.now;
                try {
                  const t4b = origNow4b();
                  Date.now = () => t4b;
                  hr4b.hooks.onBeforeVolatile = () => { Date.now = () => t4b + 35000; };
                  vr4b.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                  vr4b = render();
                  vr4b.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  hr4b.hooks.onBeforeVolatile = null;
                  vr4b = render();

                  Date.now = () => t4b + 40000;
                  let injectedForeignFail = false;
                  hr4b.hooks.rpcOverride = async (body, orig) => {
                    if (!injectedForeignFail && body && !body.armCas && !body.resync && !body.disarmCas) {
                      // 真实在服务端制造另一标签页（异 casToken）的单调递增 ok:false 回执，确保 seq 单调递增
                      await orig({
                        repoRoot: r7RepoA,
                        refresh: false,
                        resync: true,
                        casToken: 'tok-foreign-carryover-fail',
                        expectedSeatsSha: 'deadbeef0000',
                        changedKeys: ['divergeCount'],
                      });
                      injectedForeignFail = true;
                    }
                    const out = await orig(body);
                    return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: 'fail' } };
                  };
                  vr4b.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'foreign-fail-extra' } });
                  vr4b = render();
                  vr4b.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 14; wi++) await tick();
                  hr4b.hooks.rpcOverride = null;
                  vr4b = render();
                  ok(injectedForeignFail
                    && vr4b.texts.some((t) => t.includes('已保存并同步'))
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 28,
                    'R8 P2-2(b)：post-write 夹带异 token ok:false 绝不压制本页续传 follow-up resync:true，divergeCount=28 正常落盘');
                } finally {
                  hr4b.hooks.onBeforeVolatile = null;
                  hr4b.hooks.rpcOverride = null;
                  Date.now = origNow4b;
                }
              }

              // (R8-6) Codex R8 P2-4：writePatch 后 readDescriptor 失败时保留 draft 不回跳旧值，且下次保存前自动刷新 desc.revision
              {
                const hr6 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '10', customExtra: 'v0' },
                );
                let liveRev = 80;
                const seenRevs = [];
                let failDescribe = false;
                mod.__test.setBridgeSnapshot(null);
                const hr6Conn = {
                  rpc: {
                    call: async (_ch, method, body) => {
                      if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                      const out = await hr6.callExec(body);
                      return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
                    },
                  },
                };
                mount({
                  get: (n) => (n === 'connection' ? hr6Conn : undefined),
                  remote: {
                    settings: {
                      describe: async () => {
                        if (failDescribe) throw new Error('describe offline');
                        return {
                          ok: true,
                          value: {
                            namespaces: [{
                              ns: 'research-dispatch',
                              revision: liveRev,
                              user: {},
                              value: { ...FULL_VALUE, ...hr6.state },
                              schema: R7_SCHEMA,
                            }],
                          },
                        };
                      },
                      update: async (_ns, patch, rev) => {
                        seenRevs.push(rev);
                        if (rev !== liveRev) throw new Error('stale revision ' + rev + ' != ' + liveRev);
                        liveRev += 1;
                        for (const [k, v] of Object.entries(patch || {})) hr6.state[k] = v;
                        hr6.listeners['loader/volatile-update']();
                        return { ok: true };
                      },
                    },
                  },
                });
                let vr6 = await settle(render());
                // Save #1：writePatch 成功（liveRev 80→81），但随后 readDescriptor 两次均失败 → draft 必须保留显示 24，绝不回跳旧值 10！
                failDescribe = true;
                vr6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '24' } });
                vr6 = render();
                vr6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                vr6 = render();
                ok(vr6.texts.some((t) => t.includes('已保存并同步'))
                  && vr6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '24'
                  && liveRev === 81,
                  'R8 P2-4(a)：writePatch 后 readDescriptor 失败时保留 draft 显示新值 24，绝不回跳旧值 10');

                // Save #2：describe 恢复后用户再改 customExtra='v1' 保存 → 自动预刷 desc.revision=81 再调 writePatch（不提交陈旧 rev=80）
                failDescribe = false;
                vr6.inputs.find((p) => p.value === 'v0').onChange({ target: { value: 'v1' } });
                vr6 = render();
                vr6.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                vr6 = render();
                ok(seenRevs.join(',') === '80,81'
                  && liveRev === 82
                  && vr6.texts.some((t) => t.includes('已保存并同步'))
                  && vr6.inputs.find((p) => p.value === 'v1')
                  && vr6.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '24',
                  'R8 P2-4(b)：needsDescRefresh 置位后下次保存自动预刷 desc.revision（81）再提交 writePatch，无陈旧 revision 失败');
              }

              // ── R9 终审 4 项回归：Codex R9 #1/#3/#5/#6 ────────────────────────────────

              // (R9-1) Codex R9 #1：多键过期守卫 {divergeCount, reviewVotes} 遭遇新 armCas(['reviewVotes']) 时按差集缩窄为 ['divergeCount']，
              //        放行 reviewVotes 同时继续拦截迟到 divergeCount 回调（cas-expired）
              {
                const h91 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                );
                const origNow91 = Date.now;
                try {
                  const t91 = origNow91();
                  Date.now = () => t91;
                  const sha91a = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h91.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r91-1', clientId: 'cid-r91-1',
                    expectedSeatsSha: sha91a, changedKeys: ['divergeCount', 'reviewVotes'],
                  });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r91' });
                  const sha91b = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  Date.now = () => t91 + 1000;
                  await h91.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r91-2', clientId: 'cid-r91-2',
                    expectedSeatsSha: sha91b, changedKeys: ['divergeCount', 'reviewVotes'],
                  });
                  // Callback #1 @ t=29s 建立多键冲突守卫 {divergeCount, reviewVotes}
                  Date.now = () => t91 + 29000;
                  h91.state.divergeCount = '21';
                  const cb91 = h91.listeners['loader/volatile-update']();
                  // t=70s 守卫过期，Tab 3 仅 armCas(['reviewVotes']) → 从守卫扣除 reviewVotes，保留 divergeCount！
                  Date.now = () => t91 + 70000;
                  const armRev91 = await h91.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r91-rev', clientId: 'cid-r91-rev',
                    expectedSeatsSha: sha91b, changedKeys: ['reviewVotes'],
                  });
                  h91.state.reviewVotes = 'codex:gpt-5';
                  const revOk91 = h91.listeners['loader/volatile-update']();
                  // 迟到的 divergeCount 回调到达 → 仍命中缩窄后的过期守卫，必须 cas-expired 保盘！
                  h91.state.divergeCount = '22';
                  const lateDiv91 = h91.listeners['loader/volatile-update']();
                  const disk91 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(cb91 && cb91.ok === false && cb91.reason === 'seats-changed'
                    && armRev91 && armRev91.casArmed === true
                    && revOk91 && revOk91.ok === true
                    && Array.isArray(disk91.lineup.review) && disk91.lineup.review.length === 1
                    && lateDiv91 && lateDiv91.ok === false && lateDiv91.reason === 'cas-expired'
                    && disk91.lineup.diverge.count === 10
                    && disk91.lineup.scout.model === 'cli-r91',
                    'R9 #1：多键过期守卫 {divergeCount,reviewVotes} 遇 reviewVotes 新 armCas 按差集缩窄，reviewVotes 放行且迟到 divergeCount 仍 cas-expired');
                } finally {
                  Date.now = origNow91;
                }
              }

              // (R9-3) Codex R9 #3：同仓库不同 seatsFile 时 snapMatchesDisplay 隐藏旧 seatsFile 的 projectLineup 与回落 divergeCount
              {
                mod.__test.setBridgeSnapshot({
                  catalog: 'codex:gpt-5;claude:claude-sonnet-4-5',
                  status: 'codex:1;claude:1',
                  version: '2.3.1',
                  defaultRepoRoot: r7RepoA,
                  repoRoot: r7RepoA,
                  seatsFile: 'dispatch/seats-a.json',
                  seatsSha: '111111111111',
                  workspaces: [],
                  projectLineup: {
                    configured: true,
                    scout: { seat: 'claude', model: 'claude-sonnet-4-5', resolvedModel: 'claude-sonnet-4-5', effort: '', embeddedEffort: '', supportsEffort: true },
                    diverge: { seat: 'codex', model: 'gpt-5', resolvedModel: 'gpt-5', effort: '', embeddedEffort: '', supportsEffort: true, count: 16, useDeadEnds: false },
                    review: [],
                    novelty: null,
                  },
                });
                mount({
                  remote: {
                    settings: {
                      describe: async () => ({
                        ok: true,
                        value: {
                          namespaces: [{
                            ns: 'research-dispatch',
                            revision: 85,
                            user: {},
                            value: {
                              ...FULL_VALUE,
                              repoRoot: r7RepoA,
                              seatsFile: 'dispatch/seats-b.json',
                              scoutCommand: 'codex',
                              scoutModel: 'gpt-5',
                              divergeCount: '',
                              divergeUseDeadEnds: '',
                            },
                            schema: REAL_SCHEMA,
                          }],
                        },
                      }),
                      update: async () => ({ ok: true }),
                    },
                  },
                });
                const v93 = await settle(render());
                const num93 = v93.inputs.find((p) => String(p.className || '').includes('rdp-in-num'));
                ok(num93 && num93.value === '10'
                  && !v93.texts.some((t) => t.includes('项目当前：')),
                  'R9 #3：同仓库 seatsFile 不匹配（seats-a.json vs seats-b.json）时 snapMatchesDisplay 隐藏旧 projectLineup 与回落 divergeCount');
                mod.__test.setBridgeSnapshot(null);
              }

              // (R9-5) Codex R9 #5：非阵容续传自动 follow-up resync 失败后，手动点击「重试同步」仍携带 clearArmedToken:true 清零 CAS
              {
                const h95 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 17, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '17', customExtra: 'init' },
                );
                h95.mountPanel();
                let v95 = await settle(render());
                const origNow95 = Date.now;
                try {
                  const t95 = origNow95();
                  Date.now = () => t95;
                  h95.hooks.onBeforeVolatile = () => { Date.now = () => t95 + 35000; };
                  v95.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                  v95 = render();
                  v95.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  h95.hooks.onBeforeVolatile = null;
                  v95 = render();

                  // Save #2 仅改 customExtra，但让自动 follow-up resync:true 首次断网失败 → 保留 retryClearArmedToken=true
                  Date.now = () => t95 + 40000;
                  let dropFirstResync = true;
                  h95.hooks.rpcOverride = async (body, orig) => {
                    if (dropFirstResync && body && body.resync === true) {
                      dropFirstResync = false;
                      return { ok: false, error: { message: 'transient resync outage' } };
                    }
                    const out = await orig(body);
                    return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: 'fail' } };
                  };
                  v95.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'after-r95' } });
                  v95 = render();
                  v95.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 14; wi++) await tick();
                  h95.hooks.rpcOverride = null;
                  v95 = render();
                  const retryBtn95 = v95.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '重试同步');
                  ok(Boolean(retryBtn95) && !retryBtn95.disabled
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 17,
                    'R9 #5 前置：非阵容续传自动 resync 瞬态失败后保留「重试同步」');

                  // 切全局状态模拟 cfgObj 不一致（让 clearArmedToken 成为清除 CAS 的必要条件），然后点击手动「重试同步」
                  h95.state.divergeCount = '11';
                  h95.seenBodies.length = 0;
                  retryBtn95.onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  v95 = render();
                  const manualResync95 = h95.seenBodies.find((b) => b && b.resync === true);
                  const shaAfter95 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  // 直接由第二标签页（新 clientId）armCas + volatile-update，验证原武装 CAS 已被 clearArmedToken 清零（绝不撞 ambiguous）
                  const armTab2_95 = await h95.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r95-tab2', clientId: 'cid-r95-tab2',
                    expectedSeatsSha: shaAfter95, changedKeys: ['divergeCount'],
                  });
                  h95.state.divergeCount = '30';
                  const tab2Sync95 = h95.listeners['loader/volatile-update']();
                  ok(Boolean(manualResync95) && manualResync95.clearArmedToken === true
                    && v95.texts.some((t) => t.includes('已保存并同步'))
                    && armTab2_95 && armTab2_95.casArmed === true
                    && tab2Sync95 && tab2Sync95.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 30,
                    'R9 #5：失败续传后的手动「重试同步」携带 clearArmedToken:true 清零武装 CAS，第二标签页随后保存无孤儿碰撞');
                } finally {
                  h95.hooks.onBeforeVolatile = null;
                  h95.hooks.rpcOverride = null;
                  Date.now = origNow95;
                }
              }

              // (R9-6) Codex R9 #6：needsDescRefresh 下 (a) 预刷 readDescriptor 仍失败时 fail-closed 不调 writePatch；
              //        (b) 预刷成功且另一标签页已修改原已提交键时，从 draft 剥离原已提交键绝不回覆盖另一标签页改动
              {
                const h96 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '10', customExtra: 'v0' },
                );
                let rev96 = 90;
                let failDesc96 = false;
                const patches96 = [];
                const revs96 = [];
                mod.__test.setBridgeSnapshot(null);
                const conn96 = {
                  rpc: {
                    call: async (_ch, method, body) => {
                      if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                      const out = await h96.callExec(body);
                      return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
                    },
                  },
                };
                mount({
                  get: (n) => (n === 'connection' ? conn96 : undefined),
                  remote: {
                    settings: {
                      describe: async () => {
                        if (failDesc96) throw new Error('describe down');
                        return {
                          ok: true,
                          value: {
                            namespaces: [{
                              ns: 'research-dispatch',
                              revision: rev96,
                              user: {},
                              value: { ...FULL_VALUE, ...h96.state },
                              schema: R7_SCHEMA,
                            }],
                          },
                        };
                      },
                      update: async (_ns, patch, rev) => {
                        patches96.push({ ...patch });
                        revs96.push(rev);
                        if (rev !== rev96) throw new Error('stale rev ' + rev);
                        rev96 += 1;
                        for (const [k, v] of Object.entries(patch || {})) h96.state[k] = v;
                        h96.listeners['loader/volatile-update']();
                        return { ok: true };
                      },
                    },
                  },
                });
                let v96 = await settle(render());
                // Save #1：提交 divergeCount='24' 成功，但 post-write readDescriptor 失败 → needsDescRefresh=true, pendingCommittedPatch={divergeCount:'24'}
                failDesc96 = true;
                v96.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '24' } });
                v96 = render();
                v96.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v96 = render();

                // (a) 保持 describe 仍故障，编辑 customExtra='v1' 并点保存 → 必须 fail-closed 中止、不调 writePatch、保草稿
                v96.inputs.find((p) => p.value === 'v0').onChange({ target: { value: 'v1' } });
                v96 = render();
                v96.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v96 = render();
                ok(revs96.length === 1
                  && v96.texts.some((t) => t.includes('无法刷新最新面板配置版本'))
                  && v96.inputs.find((p) => p.value === 'v1'),
                  'R9 #6(a)：needsDescRefresh 预刷 readDescriptor 仍失败时 fail-closed 中止，绝不用陈旧 revision 调 writePatch');

                // (b) 期间另一标签页将 divergeCount 改为 '35'（rev 91→92），随后 describe 恢复，再点保存 → 剥离原已提交的 divergeCount='24'，仅提交 { customExtra:'v1' }！
                h96.state.divergeCount = '35';
                rev96 = 92;
                failDesc96 = false;
                v96.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                for (let wi = 0; wi < 12; wi++) await tick();
                v96 = render();
                const secondPatch96 = patches96[1] || {};
                ok(revs96.join(',') === '90,92'
                  && secondPatch96.customExtra === 'v1'
                  && !Object.prototype.hasOwnProperty.call(secondPatch96, 'divergeCount')
                  && h96.state.divergeCount === '35'
                  && v96.texts.some((t) => t.includes('已保存并同步'))
                  && v96.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).value === '35',
                  'R9 #6(b)：预刷 readDescriptor 成功后从 draft 剥离原已提交键 divergeCount，绝不回覆盖另一标签页的 35');
              }

              // ── R10 第 6 轮审计 6 项修复回归：Codex #1/#2/#4/#5 + Auditor #1/#3/#5/#6 ──

              // (R10-1) Codex #5 + Auditor #5：registry.mjs 导出 expandPanelSyncKeys，且非法 onlyKeys 触盘前 fail-closed 拒写
              {
                ok(typeof regMod.expandPanelSyncKeys === 'function',
                  'R10 Codex #5 / Auditor #5：registry.mjs 正式导出 expandPanelSyncKeys 单一真源');
                const expScout = regMod.expandPanelSyncKeys(['scoutModel']);
                const expAlias = regMod.expandPanelSyncKeys(['useDeadEnds']);
                ok(expScout instanceof Set && expScout.size === 3
                  && expScout.has('scoutCommand') && expScout.has('scoutModel') && expScout.has('scoutEffort')
                  && expAlias instanceof Set && expAlias.size === 1 && expAlias.has('divergeUseDeadEnds'),
                  'R10 Codex #5：expandPanelSyncKeys 正确按阶段组扩展并映射 useDeadEnds 别名');

                fs.writeFileSync(r7SeatsA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
                const rawBeforeInv = fs.readFileSync(r7SeatsA, 'utf8');
                const shaBeforeInv = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                let allInvalidBlocked = true;
                for (const badOnlyKeys of ['divergeCount', null, 123, { divergeCount: true }]) {
                  const invRes = regMod.syncPanelLineupToSeats(
                    r7RepoA,
                    'dispatch/seats.json',
                    { scoutCommand: 'agy', divergeCount: '25' },
                    { onlyKeys: badOnlyKeys },
                  );
                  if (!(invRes && invRes.ok === false && invRes.synced === false
                    && invRes.reason === 'invalid-only-keys' && invRes.code === 'INVALID_ONLY_KEYS'
                    && invRes.file === path.resolve(r7RepoA, 'dispatch/seats.json')
                    && invRes.seatsSha === shaBeforeInv)) {
                    allInvalidBlocked = false;
                  }
                }
                const rawAfterInv = fs.readFileSync(r7SeatsA, 'utf8');
                ok(allInvalidBlocked && rawAfterInv === rawBeforeInv,
                  'R10 Codex #5：syncPanelLineupToSeats 显式传入非法 onlyKeys（字符串/null/数字/对象）在触盘加锁前 fail-closed 返回 invalid-only-keys 且磁盘零改动');

                // 省略 onlyKeys（undefined）保持全量同步向后兼容
                const omitRes = regMod.syncPanelLineupToSeats(
                  r7RepoA,
                  'dispatch/seats.json',
                  { divergeCount: '19' },
                  { onlyKeys: undefined },
                );
                ok(omitRes && omitRes.ok === true && omitRes.synced === true
                  && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 19,
                  'R10 Codex #5：省略 onlyKeys（undefined）保持全量同步向后兼容');
              }

              // (R10-2) Codex #1：新 armCas 携带 expectedValues 剪枝过期守卫后，迟到旧回调不得偷消费新保存 CAS，新回调遇 CLI 中途修改仍被拦截
              {
                const h101 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 10, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '10' },
                );
                const origNow101 = Date.now;
                try {
                  const t101 = origNow101();
                  Date.now = () => t101;
                  const sha101a = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h101.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r10-1', clientId: 'cid-r10-1',
                    expectedSeatsSha: sha101a, changedKeys: ['divergeCount'],
                    expectedValues: { divergeCount: '21' },
                  });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-conflict' });
                  const sha101b = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  Date.now = () => t101 + 1000;
                  await h101.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-r10-2', clientId: 'cid-r10-2',
                    expectedSeatsSha: sha101b, changedKeys: ['divergeCount'],
                    expectedValues: { divergeCount: '22' },
                  });
                  // 异值双标签页各自精准匹配自身 expectedValues，互不抢消费：Tab 2(sha101b, 22) 正常落盘，Tab 1(sha101a, 21) 仍被原 SHA 拦截
                  h101.state.divergeCount = '22';
                  const tab2Exact = h101.listeners['loader/volatile-update']();
                  h101.state.divergeCount = '21';
                  const tab1Stale = h101.listeners['loader/volatile-update']();
                  const diskAfterDistinct = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(tab2Exact && tab2Exact.ok === true && tab2Exact.synced === true
                    && tab1Stale && tab1Stale.ok === false && tab1Stale.reason === 'seats-changed'
                    && diskAfterDistinct.lineup.diverge.count === 22
                    && diskAfterDistinct.lineup.scout.model === 'cli-r10-conflict',
                    'R10 Codex #1(0)：同键异值双标签页按 expectedValues 精准路由各自 CAS，互不误伤且陈旧 Tab 1 仍被原 SHA 拦截');

                  // 复现 R7b(b3) 过期守卫被剪枝场景：新 Tab 3 剪枝过期守卫后，迟到旧回调不得偷消费 tok-g-3
                  const h101g = createR7Harness(
                    baseSeatsDoc('codex', 'gpt-5', 10, true),
                    baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                    { divergeCount: '10' },
                  );
                  Date.now = () => t101;
                  const sg1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h101g.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-g-1', clientId: 'cid-g-1',
                    expectedSeatsSha: sg1, changedKeys: ['divergeCount'],
                  });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-g1' });
                  const sg2 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  Date.now = () => t101 + 1000;
                  await h101g.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-g-2', clientId: 'cid-g-2',
                    expectedSeatsSha: sg2, changedKeys: ['divergeCount'],
                  });
                  // Callback #1 @ t+29s 建立过期守卫
                  Date.now = () => t101 + 29000;
                  h101g.state.divergeCount = '21';
                  const gCb1 = h101g.listeners['loader/volatile-update']();

                  // t+70s 过期守卫被 Tab 3 的新 armCas（携带 expectedValues:{divergeCount:'30'}）剪枝
                  Date.now = () => t101 + 70000;
                  const armTab3 = await h101g.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-g-3', clientId: 'cid-g-3',
                    expectedSeatsSha: sg2, changedKeys: ['divergeCount'],
                    expectedValues: { divergeCount: '30' },
                  });

                  // 迟到的 Tab 2 旧回调（divergeCount='22'）先于 Tab 3 到达 → 必须 value-mismatch fail-closed、绝不消费 tok-g-3！
                  h101g.state.divergeCount = '22';
                  const lateCb2 = h101g.listeners['loader/volatile-update']();
                  const stAfterLate = await h101g.callExec({ repoRoot: r7RepoA, refresh: false });
                  const diskAfterLate = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(gCb1 && gCb1.ok === false && gCb1.reason === 'seats-changed'
                    && armTab3 && armTab3.casArmed === true
                    && lateCb2 && lateCb2.ok === false && lateCb2.reason === 'seats-changed'
                    && stAfterLate && stAfterLate.value && stAfterLate.value.lastSyncStatus
                    && stAfterLate.value.lastSyncStatus.casToken === 'unmatched-late-callback'
                    && diskAfterLate.lineup.diverge.count === 10
                    && diskAfterLate.lineup.scout.model === 'cli-r10-g1',
                    'R10 Codex #1(a)：迟到旧回调(22)与新武装 expectedValues(30)不匹配时 fail-closed 拦截、记独立 casToken 且不写盘');

                  // 随后 CLI 中途修改 seats.json（sg2 -> sg3），Tab 3 的真实回调(30)到达 → tok-g-3 仍完好在队列中，必须命中 seats-changed 保住 CLI！
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-midflight' });
                  h101g.state.divergeCount = '30';
                  const tab3Cb = h101g.listeners['loader/volatile-update']();
                  const diskAfterTab3 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(tab3Cb && tab3Cb.ok === false && tab3Cb.reason === 'seats-changed'
                    && diskAfterTab3.lineup.diverge.count === 10
                    && diskAfterTab3.lineup.scout.model === 'cli-r10-midflight',
                    'R10 Codex #1(b)：迟到旧回调未偷消费 tok-g-3，CLI 中途修改后 Tab 3 真实回调(30)仍被原 CAS 严格拦截保住 CLI');

                  // 验证客户端 UI 正常保存阵容时自动随 armCas 携带 expectedValues，且无并发改动时正常落盘
                  Date.now = () => t101 + 80000;
                  h101g.mountPanel();
                  let v101 = await settle(render());
                  h101g.seenBodies.length = 0;
                  v101.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '33' } });
                  v101 = render();
                  v101.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  v101 = render();
                  const uiArm101 = h101g.seenBodies.find((b) => b && b.armCas === true);
                  ok(Boolean(uiArm101) && uiArm101.expectedValues && uiArm101.expectedValues.divergeCount === '33'
                    && v101.texts.some((t) => t.includes('已保存并同步'))
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 33,
                    'R10 Codex #1(c)：client.js 阵容保存自动随 armCas 透传 expectedValues，正常提交精准匹配并落盘 33');
                } finally {
                  Date.now = origNow101;
                }
              }

              // (R10-3) Codex #2：DSH_DISPATCH_ROOT 环境锁统一全入口目标解析，跨项目写/CAS/动作一律 409/fail-closed 拒绝
              {
                const prevEnvRoot102 = process.env.DSH_DISPATCH_ROOT;
                try {
                  fs.writeFileSync(r7SeatsA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
                  fs.writeFileSync(r7SeatsB, baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false), 'utf8');
                  process.env.DSH_DISPATCH_ROOT = r7RepoA;
                  const seatsABeforeEnv = fs.readFileSync(r7SeatsA, 'utf8');
                  const seatsBBeforeEnv = fs.readFileSync(r7SeatsB, 'utf8');
                  const shaAEnv = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');

                  const envRoutes = new Map();
                  const envListeners = {};
                  const envState = {
                    repoRoot: r7RepoB,
                    seatsFile: 'dispatch/seats.json',
                    scoutCommand: 'codex',
                    scoutModel: 'gpt-5',
                    divergeCount: '10',
                    divergeUseDeadEnds: 'true',
                  };
                  const envVolatile = {};
                  for (const k of Object.keys(envState)) envVolatile[k] = { get: () => envState[k] };
                  host.apply({
                    logger: () => ({ info() {}, error() {} }),
                    on: (evt, fn) => { envListeners[evt] = fn; return () => {}; },
                    inject: (deps, fn) => {
                      if (Array.isArray(deps) && deps.includes('webServer')) {
                        fn({
                          webServer: {
                            register: (route) => {
                              if (route && route.path) envRoutes.set(route.path, route.handler);
                              return () => {};
                            },
                          },
                          effect: (eff) => { eff(); },
                        });
                      }
                    },
                  }, envVolatile);

                  const callRouteWithStatus = async (routePath, body) => {
                    let status = 200;
                    let out = null;
                    await envRoutes.get(routePath)(
                      {
                        method: 'POST',
                        headers: { host: '127.0.0.1:18789' },
                        socket: { remoteAddress: '127.0.0.1' },
                        body,
                      },
                      {
                        writeHead(sc) { status = sc; },
                        end(txt) { out = JSON.parse(String(txt || '{}')); },
                      },
                    );
                    return { status, out };
                  };

                  // (a) 只读快照请求即使传入 repoB 也锁定返回 repoA
                  const readEnv = await callRouteWithStatus('/api/research-dispatch/executors', { repoRoot: r7RepoB, refresh: false });
                  ok(readEnv.status === 200 && readEnv.out && readEnv.out.ok === true
                    && path.resolve(readEnv.out.value.repoRoot) === path.resolve(r7RepoA),
                    'R10 Codex #2(a)：DSH_DISPATCH_ROOT 生效时 resolveRequestTarget 始终锁定为环境变量目录');

                  // (b) armCas / resync / disarmCas 传入不一致 repoB 一律 409 ENV_REPO_ROOT_LOCKED
                  const armEnvB = await callRouteWithStatus('/api/research-dispatch/executors', {
                    repoRoot: r7RepoB, refresh: false, armCas: true, casToken: 'tok-env-b', expectedSeatsSha: shaAEnv, changedKeys: ['divergeCount'],
                  });
                  const resyncEnvB = await callRouteWithStatus('/api/research-dispatch/executors', {
                    repoRoot: r7RepoB, refresh: false, resync: true, expectedSeatsSha: shaAEnv, changedKeys: ['divergeCount'],
                  });
                  const disarmEnvB = await callRouteWithStatus('/api/research-dispatch/executors', {
                    repoRoot: r7RepoB, refresh: false, disarmCas: true, casToken: 'tok-env-b', expectedSeatsSha: shaAEnv,
                  });
                  ok(armEnvB.status === 409 && armEnvB.out.code === 'ENV_REPO_ROOT_LOCKED' && armEnvB.out.casArmed === false
                    && resyncEnvB.status === 409 && resyncEnvB.out.code === 'ENV_REPO_ROOT_LOCKED'
                    && disarmEnvB.status === 409 && disarmEnvB.out.code === 'ENV_REPO_ROOT_LOCKED',
                    'R10 Codex #2(b)：DSH_DISPATCH_ROOT 锁定下 handleExecutors 对跨项目 armCas/resync/disarmCas 一律返回 409 ENV_REPO_ROOT_LOCKED');

                  // (c) handleDispatchAction 对跨项目 repoB 返回 409 ENV_REPO_ROOT_LOCKED
                  const actEnvB = await callRouteWithStatus('/api/research-dispatch/action', {
                    repoRoot: r7RepoB, kind: 'verdict', topic: 'demo', ideaId: 'idea_01', decision: 'go',
                  });
                  ok(actEnvB.status === 409 && actEnvB.out && actEnvB.out.ok === false && actEnvB.out.code === 'ENV_REPO_ROOT_LOCKED',
                    'R10 Codex #2(c)：DSH_DISPATCH_ROOT 锁定下 handleDispatchAction 拒绝跨项目操作并返回 409 ENV_REPO_ROOT_LOCKED');

                  // (d) syncPanelNow 遇不一致 src.repoRoot=repoB 返回 env-root-mismatch，绝不写项目 A 或项目 B
                  envState.divergeCount = '44';
                  const volEnvMismatch = envListeners['loader/volatile-update']();
                  ok(volEnvMismatch && volEnvMismatch.ok === false && volEnvMismatch.synced === false
                    && volEnvMismatch.reason === 'env-root-mismatch'
                    && fs.readFileSync(r7SeatsA, 'utf8') === seatsABeforeEnv
                    && fs.readFileSync(r7SeatsB, 'utf8') === seatsBBeforeEnv,
                    'R10 Codex #2(d)：DSH_DISPATCH_ROOT 锁定下 syncPanelNow 拒绝跨项目写穿（reason="env-root-mismatch"），项目 A 与 B 磁盘均零污染');

                  // (e) client.js 收到 409 ENV_REPO_ROOT_LOCKED 拒绝回执时优先展示服务端 preSnap.error
                  const envUiConn = {
                    rpc: {
                      call: async (_ch, method, body) => {
                        if (method !== 'research-dispatch/executors') return { ok: false, error: { message: 'unexpected' } };
                        if (body && body.armCas === true) {
                          const { out } = await callRouteWithStatus('/api/research-dispatch/executors', { ...body, repoRoot: r7RepoB });
                          return {
                            ok: false,
                            error: { code: 'research-dispatch/action-failed', message: out.error, details: { code: out.code } },
                          };
                        }
                        const { out } = await callRouteWithStatus('/api/research-dispatch/executors', body);
                        return out && out.ok ? { ok: true, value: out.value } : { ok: false, error: { message: (out && out.error) || 'fail' } };
                      },
                    },
                  };
                  let envWriteCalls = 0;
                  mod.__test.setBridgeSnapshot(null);
                  mount({
                    get: (n) => (n === 'connection' ? envUiConn : undefined),
                    remote: {
                      settings: {
                        describe: async () => ({
                          ok: true,
                          value: {
                            namespaces: [{
                              ns: 'research-dispatch',
                              revision: 95,
                              user: {},
                              value: { ...FULL_VALUE, repoRoot: r7RepoA, divergeCount: '10' },
                              schema: R7_SCHEMA,
                            }],
                          },
                        }),
                        update: async () => { envWriteCalls += 1; return { ok: true }; },
                      },
                    },
                  });
                  let vEnvUi = await settle(render());
                  vEnvUi.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '41' } });
                  vEnvUi = render();
                  vEnvUi.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 10; wi++) await tick();
                  vEnvUi = render();
                  ok(envWriteCalls === 0
                    && vEnvUi.texts.some((t) => t.includes('DSH_DISPATCH_ROOT')),
                    'R10 Codex #2(e)：client.js 在 armCas 被 409 ENV_REPO_ROOT_LOCKED 拒绝时中止写入并优先展示服务端 preSnap.error');

                  // (f) 与 DSH_DISPATCH_ROOT 一致的 repoA 正常写穿不受阻断
                  envState.repoRoot = r7RepoA;
                  envState.divergeCount = '18';
                  const volEnvMatch = envListeners['loader/volatile-update']();
                  ok(volEnvMatch && volEnvMatch.ok === true && volEnvMatch.synced === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 18
                    && fs.readFileSync(r7SeatsB, 'utf8') === seatsBBeforeEnv,
                    'R10 Codex #2(f)：与 DSH_DISPATCH_ROOT 一致的项目路径正常同步落盘');
                } finally {
                  if (prevEnvRoot102 === undefined) delete process.env.DSH_DISPATCH_ROOT;
                  else process.env.DSH_DISPATCH_ROOT = prevEnvRoot102;
                  mod.__test.setBridgeSnapshot(null);
                }
              }

              // (R10-4) Codex #4 + Auditor #3：CAS 队列容量上限 64（满员 429 CAS_QUEUE_FULL）+ 10 分钟远古孤儿 GC
              {
                fs.writeFileSync(r7SeatsA, baseSeatsDoc('codex', 'gpt-5', 10, true), 'utf8');
                const capRoutes = new Map();
                const capListeners = {};
                const capState = { repoRoot: r7RepoA, seatsFile: 'dispatch/seats.json', divergeCount: '10' };
                const capVolatile = {};
                for (const k of Object.keys(capState)) capVolatile[k] = { get: () => capState[k] };
                host.apply({
                  logger: () => ({ info() {}, error() {} }),
                  on: (evt, fn) => { capListeners[evt] = fn; return () => {}; },
                  inject: (deps, fn) => {
                    if (Array.isArray(deps) && deps.includes('webServer')) {
                      fn({
                        webServer: {
                          register: (route) => {
                            if (route && route.path) capRoutes.set(route.path, route.handler);
                            return () => {};
                          },
                        },
                        effect: (eff) => { eff(); },
                      });
                    }
                  },
                }, capVolatile);
                const callCapExec = async (body) => {
                  let status = 200;
                  let out = null;
                  await capRoutes.get('/api/research-dispatch/executors')(
                    {
                      method: 'POST',
                      headers: { host: '127.0.0.1:18789' },
                      socket: { remoteAddress: '127.0.0.1' },
                      body,
                    },
                    {
                      writeHead(sc) { status = sc; },
                      end(txt) { out = JSON.parse(String(txt || '{}')); },
                    },
                  );
                  return { status, out };
                };
                const origNow104 = Date.now;
                try {
                  const t104 = origNow104();
                  Date.now = () => t104;
                  const shaCap = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  let all64Ok = true;
                  for (let i = 0; i < 64; i++) {
                    const r = await callCapExec({
                      repoRoot: r7RepoA, refresh: false, armCas: true,
                      casToken: 'tok-cap-' + i, clientId: 'cid-cap-' + i,
                      expectedSeatsSha: shaCap, changedKeys: ['divergeCount'],
                    });
                    if (!(r.status === 200 && r.out && r.out.casArmed === true)) all64Ok = false;
                  }
                  const over65 = await callCapExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-cap-64', clientId: 'cid-cap-64',
                    expectedSeatsSha: shaCap, changedKeys: ['divergeCount'],
                  });
                  // 满员时已有 clientId 原地替换仍放行
                  const replaceSameCid = await callCapExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-cap-0-retry', clientId: 'cid-cap-0',
                    expectedSeatsSha: shaCap, changedKeys: ['divergeCount'],
                  });
                  ok(all64Ok
                    && over65.status === 429 && over65.out && over65.out.ok === false
                    && over65.out.code === 'CAS_QUEUE_FULL' && over65.out.casArmed === false
                    && replaceSameCid.status === 200 && replaceSameCid.out && replaceSameCid.out.casArmed === true,
                    'R10 Codex #4：CAS 队列达上限 64 后拒绝第 65 个新 clientId 返回 429 CAS_QUEUE_FULL，已有 clientId 替换仍放行');

                  // 超过 10 分钟（11 分钟）后远古孤儿被 GC 自动回收，新标签页 armCas 与保存均恢复正常无假冲突
                  Date.now = () => t104 + 11 * 60 * 1000;
                  const afterGcArm = await callCapExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-after-gc', clientId: 'cid-after-gc',
                    expectedSeatsSha: shaCap, changedKeys: ['divergeCount'],
                    expectedValues: { divergeCount: '37' },
                  });
                  capState.divergeCount = '37';
                  const afterGcSync = capListeners['loader/volatile-update']();
                  ok(afterGcArm.status === 200 && afterGcArm.out && afterGcArm.out.casArmed === true
                    && afterGcSync && afterGcSync.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 37,
                    'R10 Codex #4 / Auditor #3：超过 10 分钟的远古孤儿在下次 armCas 自动 GC 回收，新标签页保存零假冲突落盘 37');
                } finally {
                  Date.now = origNow104;
                }
              }

              // (R10-5) Auditor #1：resync:true + clearArmedToken:true 遇 seats-changed / stale-panel-snapshot / no-changes 均清零武装 token，绝不留孤儿
              {
                // (5a) carry-over 非阵容保存 follow-up resync(clearArmedToken:true) 遇 CLI 改动触发 seats-changed → 清零原 tok2，第二标签页无孤儿碰撞
                const h105 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 17, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '17', customExtra: 'init' },
                );
                h105.mountPanel();
                let v105 = await settle(render());
                const origNow105 = Date.now;
                try {
                  const t105 = origNow105();
                  Date.now = () => t105;
                  h105.hooks.onBeforeVolatile = () => { Date.now = () => t105 + 35000; };
                  v105.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                  v105 = render();
                  v105.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  h105.hooks.onBeforeVolatile = null;
                  v105 = render();

                  // Save #2 仅改 customExtra：armCas 武装 tok2(sha0)，writePatch 后但在 follow-up resync 前 CLI 改盘产生 sha1
                  Date.now = () => t105 + 40000;
                  h105.seenBodies.length = 0;
                  h105.hooks.onAfterVolatile = () => {
                    regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-aud1' });
                    h105.hooks.onAfterVolatile = null;
                  };
                  v105.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'aud1-extra' } });
                  v105 = render();
                  v105.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 14; wi++) await tick();
                  v105 = render();

                  const armAud1 = h105.seenBodies.find((b) => b && b.armCas === true);
                  const resyncAud1 = h105.seenBodies.find((b) => b && b.resync === true);
                  const shaAfterCliAud1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  // 第二标签页（新 clientId）持最新 sha1 直接保存 divergeCount=31 → 绝不可被残余 tok2 撞出 ambiguous 冲突！
                  const armTab2Aud1 = await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-aud1-tab2', clientId: 'cid-aud1-tab2',
                    expectedSeatsSha: shaAfterCliAud1, changedKeys: ['divergeCount'],
                  });
                  h105.state.divergeCount = '31';
                  const tab2SyncAud1 = h105.listeners['loader/volatile-update']();
                  const diskAfterAud1 = JSON.parse(fs.readFileSync(r7SeatsA, 'utf8'));
                  ok(Boolean(armAud1) && !armAud1.expectedValues
                    && Boolean(resyncAud1) && resyncAud1.clearArmedToken === true
                    && v105.texts.some((t) => t.includes('已被外部修改'))
                    && armTab2Aud1 && armTab2Aud1.casArmed === true
                    && tab2SyncAud1 && tab2SyncAud1.ok === true
                    && diskAfterAud1.lineup.diverge.count === 31
                    && diskAfterAud1.lineup.scout.model === 'cli-r10-aud1',
                    'R10 Auditor #1(a)：resync+clearArmedToken 遇 seats-changed 失败早退仍清零武装 token（且非阵容续传不传 expectedValues），第二标签页保存零孤儿冲突');

                  // (5b) resync:true + clearArmedToken:true 命中 stale-panel-snapshot 同样清零武装 token
                  Date.now = () => t105 + 45000;
                  const shaStale0 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-aud1-stale', clientId: 'cid-aud1-stale',
                    expectedSeatsSha: shaStale0, changedKeys: ['divergeCount'],
                  });
                  h105.state.repoRoot = r7RepoB;
                  const staleResync = await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, resync: true,
                    clearArmedToken: true, casToken: 'tok-aud1-stale',
                    expectedSeatsSha: shaStale0, changedKeys: ['divergeCount'],
                  });
                  // 切回 repoA + CLI 改盘 + Tab 2 持新 sha 保存，验证 tok-aud1-stale 已被清理
                  h105.state.repoRoot = r7RepoA;
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-stale-clean' });
                  const shaStale1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-aud1-stale-tab2', clientId: 'cid-aud1-stale-tab2',
                    expectedSeatsSha: shaStale1, changedKeys: ['divergeCount'],
                  });
                  h105.state.divergeCount = '32';
                  const tab2AfterStale = h105.listeners['loader/volatile-update']();
                  ok(staleResync && staleResync.value && staleResync.value.lastSyncStatus
                    && staleResync.value.lastSyncStatus.reason === 'stale-panel-snapshot'
                    && tab2AfterStale && tab2AfterStale.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 32,
                    'R10 Auditor #1(b)：resync+clearArmedToken 命中 stale-panel-snapshot 时同步清零武装 token，第二标签页保存零孤儿冲突');

                  // (5c) resync:true + clearArmedToken:true 命中 no-changes 同样清零武装 token
                  Date.now = () => t105 + 50000;
                  const shaNoop0 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-aud1-noop', clientId: 'cid-aud1-noop',
                    expectedSeatsSha: shaNoop0, changedKeys: ['divergeCount'],
                  });
                  await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, resync: true,
                    clearArmedToken: true, casToken: 'tok-aud1-noop',
                    expectedSeatsSha: shaNoop0, changedKeys: ['customExtra'],
                  });
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-noop-clean' });
                  const shaNoop1 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h105.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-aud1-noop-tab2', clientId: 'cid-aud1-noop-tab2',
                    expectedSeatsSha: shaNoop1, changedKeys: ['divergeCount'],
                  });
                  h105.state.divergeCount = '34';
                  const tab2AfterNoop = h105.listeners['loader/volatile-update']();
                  ok(tab2AfterNoop && tab2AfterNoop.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 34,
                    'R10 Auditor #1(c)：resync+clearArmedToken 命中 no-changes 时同样清零武装 token，第二标签页保存零孤儿冲突');
                } finally {
                  h105.hooks.onBeforeVolatile = null;
                  h105.hooks.onAfterVolatile = null;
                  Date.now = origNow105;
                }
              }

              // (R10-6) Auditor #6：carry-over 非阵容保存中 readDescriptor 返回前 actionSeq 递增早退必须调用 disarmCas 清零服务端 token
              {
                const h106 = createR7Harness(
                  baseSeatsDoc('codex', 'gpt-5', 17, true),
                  baseSeatsDoc('agy', 'gemini-4-carbon-high', 14, false),
                  { divergeCount: '17', customExtra: 'init' },
                );
                h106.mountPanel();
                let v106 = await settle(render());
                const origNow106 = Date.now;
                try {
                  const t106 = origNow106();
                  Date.now = () => t106;
                  h106.hooks.onBeforeVolatile = () => { Date.now = () => t106 + 35000; };
                  v106.inputs.find((p) => String(p.className || '').includes('rdp-in-num')).onChange({ target: { value: '28' } });
                  v106 = render();
                  v106.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 12; wi++) await tick();
                  h106.hooks.onBeforeVolatile = null;
                  v106 = render();

                  // Save #2 仅改 customExtra：拦截 writePatch 后的 readDescriptor 使其挂起
                  Date.now = () => t106 + 40000;
                  h106.seenBodies.length = 0;
                  let releaseReadDesc106 = null;
                  h106.hooks.customDescribe = (origDescribe) => new Promise((resolve) => {
                    releaseReadDesc106 = () => origDescribe().then(resolve);
                  });
                  v106.inputs.find((p) => p.value === 'init').onChange({ target: { value: 'aud6-extra' } });
                  v106 = render();
                  v106.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存').onClick();
                  for (let wi = 0; wi < 10; wi++) await tick();
                  const arm106 = h106.seenBodies.find((b) => b && b.armCas === true);
                  ok(Boolean(arm106) && typeof releaseReadDesc106 === 'function',
                    'R10 Auditor #6 前置：Save #2 已完成 armCas 与 writePatch，正等待 readDescriptor 返回');

                  // 在 readDescriptor 返回前发起新动作（仅切 repoRoot 到 r7RepoB，无 r7RepoA 的 armCas）以推进 tracker.actionSeq
                  h106.hooks.customDescribe = null;
                  v106 = render();
                  v106.inputs.find((p) => String(p.className || '').includes('rdp-in-path')).onChange({ target: { value: r7RepoB } });
                  v106 = render();
                  const saveBtn106Reenter = v106.buttons.find((b) => String([].concat(b.children || []).join('')).trim() === '保存中'
                    || String([].concat(b.children || []).join('')).trim() === '保存');
                  saveBtn106Reenter.onClick();
                  for (let wi = 0; wi < 6; wi++) await tick();

                  // 释放挂起的 readDescriptor → Save #2 在 L3706 因 seq !== tracker.actionSeq 早退并立即调用 disarmArmedCas()！
                  releaseReadDesc106();
                  for (let wi = 0; wi < 12; wi++) await tick();

                  const disarm106 = h106.seenBodies.find((b) => b && b.disarmCas === true && b.casToken === arm106.casToken);
                  // 验证服务端 r7RepoA 队列已零孤儿（CLI 改盘后第二标签页保存无冲突）
                  h106.state.repoRoot = r7RepoA;
                  regMod.updateLineup(r7RepoA, { scout: 'claude:cli-r10-aud6' });
                  const shaAfterAud6 = regMod.computeSeatsSha(r7RepoA, 'dispatch/seats.json');
                  await h106.callExec({
                    repoRoot: r7RepoA, refresh: false, armCas: true,
                    casToken: 'tok-aud6-tab2', clientId: 'cid-aud6-tab2',
                    expectedSeatsSha: shaAfterAud6, changedKeys: ['divergeCount'],
                  });
                  h106.state.divergeCount = '36';
                  const tab2SyncAud6 = h106.listeners['loader/volatile-update']();
                  ok(Boolean(disarm106)
                    && tab2SyncAud6 && tab2SyncAud6.ok === true
                    && JSON.parse(fs.readFileSync(r7SeatsA, 'utf8')).lineup.diverge.count === 36,
                    'R10 Auditor #6：readDescriptor 返回前 actionSeq 递增触发早退时立即发送 disarmCas 清零原 token，服务端零孤儿');
                } finally {
                  h106.hooks.onBeforeVolatile = null;
                  h106.hooks.customDescribe = null;
                  Date.now = origNow106;
                }
              }
            } finally {
              if (prevWsText === null) {
                try { fs.rmSync(r7WsFile, { force: true }); } catch {}
              } else {
                fs.writeFileSync(r7WsFile, prevWsText, 'utf8');
              }
              mod.__test.resetLiveCatalog();
              mod.__test.setConnection(null);
              mod.__test.setBridgeSnapshot(null);
            }
          }
        }
      }

      // P1-8：双窗口并发裁决 CAS 校验（expectedVerdictSha 防覆盖同 brief 下另一窗口刚写入的人类裁决）
      {
        const telMod = await import(new URL('../lib/telemetry.mjs', import.meta.url).href);
        const casRepo = path.join(tmp, 'repo-verdict-cas');
        fs.mkdirSync(path.join(casRepo, 'ideas', 'cas-topic', 'briefs'), { recursive: true });
        fs.writeFileSync(
          path.join(casRepo, 'ideas', 'cas-topic', 'briefs', 'idea_cas.md'),
          '<!-- meta role=brief idea=idea_cas anchor=none -->\n### Baseline\nAcc 80%\n### Idea\n**ID**: idea_cas\n',
          'utf8',
        );
        const snap0 = telMod.buildSwarmSnapshot(casRepo, { topic: 'cas-topic', focusIdeaId: 'idea_cas' });
        const item0 = snap0.ideas.find((it) => it.ideaId === 'idea_cas');
        ok(item0 && item0.verdictSha === '', 'P1-8：尚未落盘裁决时快照 verdictSha 为空串');

        // 窗口 A 以 expectedVerdictSha='' 写入 KILL 裁决 → 成功
        const winA = telMod.writeHumanVerdict(casRepo, {
          topic: 'cas-topic',
          ideaId: 'idea_cas',
          decision: 'kill',
          note: '窗口 A 否决原因',
          expectedBriefSha: item0.sha,
          requireBriefSha: true,
          expectedVerdictSha: '',
        });
        ok(winA.ok === true && typeof winA.verdictSha === 'string' && winA.verdictSha.length === 12,
          'P1-8：窗口 A 首次写裁决成功并返回 12 位 verdictSha');

        // 窗口 B 仍持有旧快照（同 briefSha，旧 expectedVerdictSha=''）尝试写 GO → 必须 409 VERDICT_CHANGED 拦截，保留窗口 A 裁决
        const winB = telMod.writeHumanVerdict(casRepo, {
          topic: 'cas-topic',
          ideaId: 'idea_cas',
          decision: 'go',
          note: '窗口 B 陈旧覆盖',
          expectedBriefSha: item0.sha,
          requireBriefSha: true,
          expectedVerdictSha: '',
        });
        ok(winB.ok === false && winB.statusCode === 409 && winB.code === 'VERDICT_CHANGED' && winB.currentVerdictSha === winA.verdictSha,
          'P1-8：窗口 B 持旧 verdictSha 并发提交必须被 409 VERDICT_CHANGED 拦截');
        const diskAfterB = fs.readFileSync(path.join(casRepo, 'ideas', 'cas-topic', 'verdict-idea_cas.md'), 'utf8');
        ok(diskAfterB.includes('决定: kill') && diskAfterB.includes('窗口 A 否决原因'),
          'P1-8：冲突拦截后磁盘保留窗口 A 原裁决不被覆盖');

        // 窗口 B 刷新拿到最新 verdictSha 后再次提交 → 成功更新
        const snap1 = telMod.buildSwarmSnapshot(casRepo, { topic: 'cas-topic', focusIdeaId: 'idea_cas' });
        const item1 = snap1.ideas.find((it) => it.ideaId === 'idea_cas');
        ok(item1 && item1.verdictSha === winA.verdictSha, 'P1-8：刷新快照后返回最新 verdictSha');
        const winBRetry = telMod.writeHumanVerdict(casRepo, {
          topic: 'cas-topic',
          ideaId: 'idea_cas',
          decision: 'revise',
          note: '核对窗口 A 意见后改为修订',
          expectedBriefSha: item1.sha,
          requireBriefSha: true,
          expectedVerdictSha: item1.verdictSha,
        });
        ok(winBRetry.ok === true && winBRetry.verdictSha !== winA.verdictSha,
          'P1-8：刷新持最新 verdictSha 提交后成功落盘更新');

        // SwarmStudio 在 409 VERDICT_CHANGED 失败返回新 snapshot 时，必须立刻更新 localSnap（不等 5s 轮询）并点亮草稿冲突保护
        const freshConflictSnap = telMod.buildSwarmSnapshot(casRepo, { topic: 'cas-topic', focusIdeaId: 'idea_cas' });
        const staleInitialSnap = JSON.parse(JSON.stringify(snap0));
        const conflictConn = {
          rpc: {
            call: async (_ch, method) => {
              if (method === 'research-dispatch/swarm-state') {
                return { ok: true, value: staleInitialSnap };
              }
              if (method === 'research-dispatch/action') {
                return {
                  ok: false,
                  error: {
                    code: 'research-dispatch/action-failed',
                    message: '裁决文件已被其它窗口修改',
                    details: {
                      code: 'VERDICT_CHANGED',
                      snapshot: freshConflictSnap,
                    },
                  },
                };
              }
              return { ok: false, error: { message: 'unexpected' } };
            },
          },
        };
        mod.__test.resetSwarmSnapshot();
        mod.__test.setConnection(conflictConn);
        try {
          hookState.length = 0;
          const renderSwarmCas = () => {
            hookCursor = 0;
            pendingEffects = [];
            const tree = mod.__test.SwarmStudio({ repoRoot: casRepo, embedded: true });
            const texts = [];
            const buttons = [];
            const textareas = [];
            (function walk(n) {
              if (n === null || n === undefined || n === false || n === true) return;
              if (typeof n === 'string' || typeof n === 'number') { texts.push(String(n)); return; }
              if (Array.isArray(n)) { n.forEach(walk); return; }
              if (!n || typeof n !== 'object') return;
              if (typeof n.type === 'function') { walk(n.type(n.props)); return; }
              if (n.type === 'button') buttons.push(n.props);
              if (n.type === 'textarea') textareas.push(n.props);
              if (n.props) walk(n.props.children);
            })(tree);
            return { texts, buttons, textareas, effects: pendingEffects };
          };
          let swView = renderSwarmCas();
          for (const fn of swView.effects) { try { fn(); } catch {} }
          for (let wi = 0; wi < 6; wi++) await tick();
          swView = renderSwarmCas();
          // 编辑裁决备注绑定旧草稿锚点（verdictSha=''），再提交触发 409 VERDICT_CHANGED
          const ta = swView.textareas[0];
          if (ta && ta.onChange) ta.onChange({ target: { value: '窗口 B 的草稿意见' } });
          swView = renderSwarmCas();
          const goButton=swView.buttons.find(b=>String(b.className||'').includes('rdp-vbtn-go'));
          goButton.onClick();
          swView=renderSwarmCas();
          const submitBtn = swView.buttons.find((b) => String([].concat(b.children || []).join('')).includes('确认 GO'));
          if (submitBtn && submitBtn.onClick) submitBtn.onClick();
          for (let wi = 0; wi < 8; wi++) await tick();
          swView = renderSwarmCas();
          ok(swView.texts.some((t) => t.includes('裁决文件已被其它窗口修改'))
            && swView.texts.some((t) => t.includes('确认绑定当前版本'))
            && swView.texts.some((t) => t === 'REVISE'),
            'P1-8：SwarmStudio 收到 409 VERDICT_CHANGED 后立刻以 err.snapshot 刷新 localSnap、显示最新裁决并触发草稿冲突保护');
        } finally {
          mod.__test.setConnection(null);
          mod.__test.resetSwarmSnapshot();
        }
      }

      mod.__test.resetSwarmSnapshot();
    }
  }

  if (prevDiag === undefined) delete process.env.RESEARCH_DISPATCH_DIAG; else process.env.RESEARCH_DISPATCH_DIAG = prevDiag;
  if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome;
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n' + (fail.length ? '失守 ' + fail.length + ' 条' : '全部 ' + ops + ' 条断言通过'));
process.exitCode = fail.length === 0 ? 0 : 1;
