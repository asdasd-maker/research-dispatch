// 第 4D 批主题释放确定性验收：读取构建产物 lib/client.js 的 __test.themeRuntime，不依赖浏览器。
// 覆盖：detach/重复 attach 清理宿主监听、过期回调隔离、theme 服务不可用时的 DOM/媒体查询回退清理与重挂重新取样。
let reg = null;
const mediaListeners = new Set();
const mediaHistory = [];
const media = {
  matches: false,
  addEventListener(ev, fn) { if (ev === 'change') { mediaListeners.add(fn); mediaHistory.push(fn); } },
  removeEventListener(ev, fn) { if (ev === 'change') mediaListeners.delete(fn); },
};
const observers = new Set();
class FakeMutationObserver {
  constructor(cb) { this.cb = cb; this.active = false; }
  observe() { this.active = true; observers.add(this); }
  disconnect() { this.active = false; observers.delete(this); }
}
globalThis.MutationObserver = FakeMutationObserver;
const bodyAttrs = new Set();
const htmlEl = { style: { colorScheme: '' } };
const fakeDocument = { body: { hasAttribute: (name) => bodyAttrs.has(name) }, documentElement: htmlEl };
const fakeWindow = {
  __ModuleLoader__: { load(r) { reg = r; } },
  matchMedia: () => media,
};
const fakeReact = {
  createElement(type, props, ...children) { return { type, props: { ...(props || {}), children: children.length ? children : (props || {}).children } }; },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
  useEffect() {},
  useSyncExternalStore(_s, get) { return get(); },
};
globalThis.window = fakeWindow;
globalThis.document = fakeDocument;
await import(new URL('../lib/client.js', import.meta.url).href);
const mod = reg.factory((id) => (id === 'react' ? fakeReact : (() => { throw new Error('unexpected require: ' + id); })()));
const rt = mod.__test.themeRuntime;
let ops = 0; const failed = [];
const ok = (cond, msg) => { ops += 1; console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failed.push(msg); };

function makeHost(scheme, { withTheme = true, throwOnProperty = false, throwOnGet = false } = {}) {
  const handlers = new Set();
  const offCalls = [];
  const ctx = {
    on(ev, fn) {
      if (ev !== 'theme/change') return () => {};
      handlers.add(fn);
      return () => { if (handlers.delete(fn)) offCalls.push(ev); };
    },
  };
  if (withTheme) {
    Object.defineProperty(ctx, 'theme', {
      configurable: true,
      get() {
        if (throwOnProperty) throw new Error('cannot get property "theme" without inject');
        return { getTheme() { if (throwOnGet) throw new Error('theme service not ready'); return { active: { colorScheme: scheme } }; } };
      },
    });
  }
  return {
    ctx, handlers, offCalls,
    emit(next) { scheme = next; for (const fn of Array.from(handlers)) fn({ active: { colorScheme: next } }); },
  };
}

let notices = 0;
const unsubscribe = rt.subscribe(() => { notices += 1; });
const sameState = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 1) attach → 记录回调 → detach → 旧回调触发：清理已调用，订阅者与状态均不变。
rt.attachContext(null); rt.setOverride(null); rt.detachContext();
const hostA = makeHost('dark');
notices = 0;
rt.attachContext(hostA.ctx);
const staleA = Array.from(hostA.handlers)[0];
ok(rt.getState().effectiveScheme === 'dark' && hostA.handlers.size === 1 && typeof staleA === 'function',
  '宿主 A 自动主题初始化：effectiveScheme=dark，登记 1 个 theme/change 回调');
const beforeDetach = rt.getState(); const noticesBeforeDetach = notices;
rt.detachContext();
ok(hostA.handlers.size === 0 && hostA.offCalls.length === 1,
  'detachContext 调用 ctx.on 返回的 off（1 次）并移除宿主监听');
hostA.emit('light'); staleA({ active: { colorScheme: 'light' } });
ok(sameState(rt.getState(), beforeDetach) && notices === noticesBeforeDetach && rt.getState().effectiveScheme === 'dark',
  'detach 后旧宿主回调（宿主派发与手工触发过期引用）均不通知订阅者、不改 hostScheme/effectiveScheme');

// 2) attach A → attach B：A 的监听与过期回调失效，只接受 B。
const hostA2 = makeHost('dark');
const hostB = makeHost('light');
rt.attachContext(hostA2.ctx);
const staleA2 = Array.from(hostA2.handlers)[0];
notices = 0;
rt.attachContext(hostB.ctx);
ok(hostA2.handlers.size === 0 && hostA2.offCalls.length === 1 && hostB.handlers.size === 1,
  'attach A→attach B：先释放 A（off 1 次），仅保留 B 的 1 个监听');
const noticesAfterB = notices;
staleA2({ active: { colorScheme: 'dark' } }); hostA2.emit('dark');
ok(rt.getState().effectiveScheme === 'light' && notices === noticesAfterB,
  'attach B 后旧 A 的过期回调与事件派发均不改变状态或触发通知');
hostB.emit('dark');
ok(rt.getState().hostScheme === 'dark' && rt.getState().effectiveScheme === 'dark' && notices === noticesAfterB + 1,
  '只有 B 的 theme/change 生效：hostScheme/effectiveScheme 切到 dark，恰好通知 1 次');
const noticesAfterBEvent = notices;
staleA2({ active: { colorScheme: 'light' } });
ok(rt.getState().effectiveScheme === 'dark' && notices === noticesAfterBEvent,
  'B 生效后 A 的过期回调仍被代际隔离，不回写浅色');

// 3) 手动 override 跨重挂保留（不新增持久化）；重挂按新宿主重新取样。
rt.setOverride('dark');
const manualState = rt.getState();
const manualOk = manualState.override === 'dark' && manualState.hostScheme === 'dark' && manualState.effectiveScheme === 'dark';
hostB.emit('light'); rt.attachContext(hostB.ctx);
ok(manualOk && rt.getState().override === 'dark' && rt.getState().hostScheme === 'light' && rt.getState().effectiveScheme === 'dark',
  '手动 override=dark 跨 attach 保留，同时 hostScheme 从宿主重新取样为 light（effective 仍受手动优先保护）');
rt.setOverride(null);
ok(rt.getState().override === null && rt.getState().effectiveScheme === 'light',
  '切回自动后使用重挂重新取样的 hostScheme=light');

// 4) theme 服务不可用：不沿用旧 hostScheme=dark，从 DOM 重新取样；事件清理与 MutationObserver 清理完整。
bodyAttrs.clear(); htmlEl.style.colorScheme = ''; rt.setOverride(null);
const hostStale = makeHost('dark'); rt.attachContext(hostStale.ctx);
ok(rt.getState().effectiveScheme === 'dark', '回退前宿主服务有效：旧采样 dark');
rt.detachContext();
htmlEl.style.colorScheme = 'light';
const noTheme = makeHost('light', { withTheme: false });
rt.attachContext(noTheme.ctx);
const staleNoTheme = Array.from(noTheme.handlers)[0];
const observer = Array.from(observers)[0];
ok(rt.getState().hostScheme === 'light' && rt.getState().effectiveScheme === 'light' && observers.size === 1 && noTheme.handlers.size === 1,
  '重新 attach 且 getTheme 不可用：丢弃旧 dark，按当前 DOM=light 取样；已挂 theme/change off 与 DOM Observer');
notices = 0; htmlEl.style.colorScheme = 'dark'; observer.cb();
ok(rt.getState().effectiveScheme === 'dark' && notices === 1, '回退路径下 DOM color-scheme 变化会更新状态并通知 1 次');
const fallbackBeforeDetach = rt.getState(); const fallbackNotices = notices;
rt.detachContext();
ok(noTheme.handlers.size === 0 && noTheme.offCalls.length === 1 && observers.size === 0,
  '回退路径 detach：theme/change off 被调用，MutationObserver 已 disconnect');
staleNoTheme({ active: { colorScheme: 'light' } }); observer.cb();
ok(sameState(rt.getState(), fallbackBeforeDetach) && notices === fallbackNotices,
  '回退路径 detach 后的旧事件回调与旧 Observer 回调不通知、不改状态');

// 5) theme 不可用且无 DOM 树：媒体查询回退可清理、可重新取样。
rt.attachContext(null); rt.detachContext();
fakeDocument.documentElement = null; media.matches = true;
const noThemeMq = makeHost('light', { withTheme: false });
rt.attachContext(noThemeMq.ctx);
const staleMq = mediaHistory[mediaHistory.length - 1];
ok(rt.getState().hostScheme === 'dark' && rt.getState().effectiveScheme === 'dark' && mediaListeners.size === 1,
  'DOM 不可用时按当前 prefers-color-scheme(dark) 重新取样并挂 1 个媒体查询监听');
const mqBeforeDetach = rt.getState(); const mqNotices = notices;
rt.detachContext();
ok(mediaListeners.size === 0 && noThemeMq.handlers.size === 0 && noThemeMq.offCalls.length === 1,
  '媒体查询回退 detach：removeEventListener 与 theme/change off 均释放');
media.matches = false; staleMq();
ok(sameState(rt.getState(), mqBeforeDetach) && notices === mqNotices,
  '媒体查询旧回调在 detach 后不通知、不改状态');
fakeDocument.documentElement = htmlEl;

// 6) 真实 Cordis 形态：未声明注入时读取 ctx.theme 抛错；按不可用处理，渲染状态查询可用。
htmlEl.style.colorScheme = 'light'; media.matches = false; rt.setOverride(null);
const cordisLike = makeHost('dark', { throwOnProperty: true });
let guardedAttach = true; try { rt.attachContext(cordisLike.ctx); } catch { guardedAttach = false; }
let guardedState = null; try { guardedState = rt.getState(); } catch { guardedAttach = false; }
ok(guardedAttach && guardedState && guardedState.effectiveScheme === 'light' && guardedState.hostScheme === 'light' && cordisLike.handlers.size === 1 && observers.size === 1,
  'Cordis 未注入 theme 属性访问抛错被隔离：按 DOM=light 降级，getState 不抛错且仍订阅 theme/change');
rt.detachContext();
ok(cordisLike.handlers.size === 0 && observers.size === 0 && cordisLike.offCalls.length === 1,
  'Cordis 降级 attach 的 theme/change 与 DOM Observer 在 detach 全部释放');

unsubscribe(); rt.setOverride(null); rt.attachContext(null); rt.detachContext();
console.log('第 4D 批主题订阅释放自检：' + (ops - failed.length) + '/' + ops + ' 通过' + (failed.length ? '；失败：' + failed.join(' | ') : ''));
if (failed.length) process.exitCode = 1;
