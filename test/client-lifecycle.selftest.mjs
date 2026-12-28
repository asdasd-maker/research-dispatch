// 客户端构建产物与插件生命周期离线自检。
//   node test/client-lifecycle.selftest.mjs
// 覆盖：模块求值不挂载样式；apply 创建且只创建一个样式节点；帮助浮层监听器可解除；
// dispose 后样式、监听器、全局快照与订阅均清空；再次 apply 可重新绑定。
import assert from 'node:assert/strict';

const styles = [];
let queryCount = 0;
const documentStub = {
  querySelector(selector) {
    queryCount += 1;
    if (selector.includes('data-plugin-css')) return styles[0] || null;
    return null;
  },
  createElement(tag) {
    return {
      tagName: tag,
      dataset: {},
      textContent: '',
      remove() { const i = styles.indexOf(this); if (i >= 0) styles.splice(i, 1); },
    };
  },
  head: { appendChild(el) { styles.push(el); } },
  contains() { return true; },
};

const listeners = new Map();
const windowStub = {
  __ModuleLoader__: { load(reg) { windowStub.__reg = reg; } },
  addEventListener(type, fn, options) {
    const key = type + '|' + (options === true || (options && options.capture) ? 'capture' : 'bubble');
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(fn);
  },
  removeEventListener(type, fn, options) {
    const key = type + '|' + (options === true || (options && options.capture) ? 'capture' : 'bubble');
    const set = listeners.get(key);
    if (set) set.delete(fn);
  },
};
const listenerCount = () => Array.from(listeners.values()).reduce((n, set) => n + set.size, 0);

globalThis.window = windowStub;
globalThis.document = documentStub;
await import(new URL('../lib/client.js', import.meta.url).href + '?lifecycle=' + Date.now());
assert.equal(styles.length, 0, '模块求值阶段不创建样式节点');
assert.equal(queryCount, 0, '模块求值阶段不查询文档');
assert.equal(windowStub.__researchDispatch, undefined, '模块求值阶段不写诊断状态');
assert.equal(windowStub.__reg.id, 'research-dispatch');

const React = {
  createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } }; },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
  useEffect() {},
  useSyncExternalStore(_store, get) { return get(); },
};
const mod = windowStub.__reg.factory((id) => {
  if (id === 'react') return React;
  throw new Error('unexpected require: ' + id);
});
assert.equal(styles.length, 0, 'factory 求值阶段不创建样式节点');
assert.equal(queryCount, 0, 'factory 求值阶段不查询文档');
assert.deepEqual(mod.inject, ['slots', 'remote', 'remote.settings']);

const makeCtx = () => {
  const ctx = {
    cleanup: null,
    slots: {
      inject(_name, fn) { fn(); },
      register(def, comp) { return { def, comp }; },
    },
    effect(fn) { ctx.cleanup = fn(); },
  };
  return ctx;
};
const ctx = makeCtx();
mod.apply(ctx);
assert.equal(styles.length, 1, 'apply 后只挂载一个插件样式节点');
assert.equal(typeof ctx.cleanup, 'function', 'apply 向宿主注册销毁函数');

mod.__test.setBridgeSnapshot({ repoRoot: '/fixture' });
mod.__test.setSwarmSnapshot({ repoRoot: '/fixture', activeWorkerCount: 0 });
mod.__test.setLiveGroups([{ id: 'fixture', models: [] }]);

const tip = mod.__test.UiHelpTip('说明', '查看说明', 'top');
const pop = { style: {}, offsetWidth: 120, offsetHeight: 36 };
const wrap = {
  querySelector() { return pop; },
  getBoundingClientRect() { return { left: 80, top: 80, right: 96, bottom: 96, width: 16, height: 16 }; },
};
tip.props.onMouseEnter({ currentTarget: wrap });
assert.equal(listenerCount(), 2, '帮助浮层首次激活后绑定 scroll 与 resize');

ctx.cleanup();
assert.equal(styles.length, 0, '销毁后移除插件样式节点');
assert.equal(listenerCount(), 0, '销毁后解除帮助浮层监听器');
assert.equal(mod.__test.bridgeSnapshot(), null, '销毁后清空桥接快照');
assert.equal(mod.__test.swarmSnapshot(), null, '销毁后清空拓扑快照');
assert.equal(mod.__test.liveGroups(), null, '销毁后清空运行时模型目录');

const ctx2 = makeCtx();
mod.apply(ctx2);
ctx2.cleanup();
ctx2.cleanup();
assert.equal(styles.length, 0, '重复销毁保持幂等');
assert.equal(listenerCount(), 0, '重建后销毁仍无遗留监听器');
console.log('客户端构建与生命周期自检通过：17 条断言。');
