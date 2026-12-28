// 第 5A 批离线自检：真实 DSH 0.1.6-alpha.1 设置 seam 形状 fixture + 仓内真实插件入口。
// 运行：node plugin/research-dispatch/test/settings-host.selftest.mjs（零联网，全部读写落在 mktemp）。
import { boundHost } from './tools/bound-host.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-settings-host-'));
const fixture = path.join(tmp, 'fixture');
process.env.DSH_HOME = path.join(tmp, 'dsh-home');
delete process.env.DSH_DISPATCH_ROOT;
const plugin = boundHost(await import(pathToFileURL(path.join(SRC, 'lib', 'index.js')).href + '?settings-host-selftest=1'));
const { createDomain } = await import(pathToFileURL(path.join(SRC, 'src', 'client', 'domain.js')).href);

let checks = 0, fails = 0;
const ok = (m) => { checks++; console.log('  ✓ ' + m); };
const bad = (m) => { checks++; fails++; console.log('  ✗ ' + m); };
const t = (name, fn) => { try { fn(); ok(name); } catch (e) { bad(name + ' —— ' + e.message); } };
const ta = async (name, fn) => { try { await fn(); ok(name); } catch (e) { bad(name + ' —— ' + e.message); } };
const NS = 'research-dispatch';
const seats = {
  version: 2,
  default_backends: ['codex', 'claude'],
  lineup: {
    scout: { seat: 'codex', model: '' },
    diverge: { seat: 'codex', model: '', count: 10, use_dead_ends: true },
    review: [{ seat: 'codex', model: '' }, { seat: 'claude', model: '' }],
    novelty: { seat: 'claude', model: '' },
  },
  seats: [
    { id: 'codex', kind: 'cli', command: 'codex', argv: ['exec'], enabled: true, model_override: 'handwritten-5a-sentinel' },
    { id: 'claude', kind: 'cli', command: 'claude', argv: ['-p', '{payload}'], enabled: false },
  ],
};
const makeFixture = (name) => {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, 'dispatch'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dispatch', 'seats.json'), JSON.stringify(seats, null, 2) + '\n');
  return root;
};
const fixtureA = makeFixture('fixture-a');
const seatsPath = path.join(fixtureA, 'dispatch', 'seats.json');
const readSeats = () => JSON.parse(fs.readFileSync(seatsPath, 'utf8'));
const rawSeats = () => fs.readFileSync(seatsPath, 'utf8');

// 离线复刻真实 SettingsProvider（@deepseek-ai/dsh-settings 0.1.6-alpha.1，而不是旧版 on_missing 神谕）：
// - register 绑在调用方 fiber effect 上；installSection 的 setSource 在 attach / detach 时切换，watch 只在 commit 后触发。
// - 解析值必须可 structuredClone；schema.toJSON() 为 uid + refs；describe 返回 ns/schema/value/revision/base/user/applies。
// - update / mutate 先校验并持久化，再递增 revision、通知 watcher，最后同步 emit settings/updated。
function makeHost({ withSettings = true } = {}) {
  const host = { withSettings, bus: new Map(), registrations: new Map(), document: {}, logs: [], tools: null };
  const emit = (event, ...args) => { for (const fn of [...(host.bus.get(event) || [])]) fn(...args); };
  host.emit = emit;
  host.listenerCount = (event) => (host.bus.get(event) || new Set()).size;
  const resolve = (schema, base, raw) => {
    const merged = { ...(base ? structuredClone(base) : {}), ...(raw ? structuredClone(raw) : {}) };
    const candidate = schema(merged);
    const plain = structuredClone(candidate); // 真实宿主 register/describe 都会克隆；带 get() 的包装器会在此抛 DataCloneError
    const freeze = (v) => { if (v && typeof v === 'object') { for (const x of Object.values(v)) freeze(x); Object.freeze(v); } return v; };
    return freeze(plain);
  };
  class FakeSettings {
    constructor(scope) { this.scope = scope; }
    register(ns, schema, options = {}) {
      if (!/^[a-z][a-z0-9-]*$/.test(ns)) throw new TypeError('settings namespace "' + ns + '" must match namespace grammar');
      if (host.registrations.has(ns)) throw new Error('settings namespace "' + ns + '" is already registered');
      const base = options.base === undefined ? undefined : structuredClone(options.base);
      const reg = { ns, schema, base, resolved: resolve(schema, base, host.document[ns]), revision: 0, watchers: new Set() };
      this.scope.effect(() => { host.registrations.set(ns, reg); return () => host.registrations.delete(ns); }, 'settings.register(' + ns + ')');
      const svc = this;
      return {
        get: () => reg.resolved,
        watch: (callback) => { const watcher = { callback, active: true }; reg.watchers.add(watcher); return () => { watcher.active = false; reg.watchers.delete(watcher); }; },
        update: (patch) => svc.update(ns, patch),
        replace: (section) => svc.replace(ns, section),
      };
    }
    installSection(owner, ns, schema, entry, hooks) {
      const scope = this.register(ns, schema, { base: entry });
      hooks.setSource(() => scope.get());
      this.scope.effect(() => () => {
        if (owner.fiber.state === 4 || owner.fiber.state === 5) return;
        hooks.setSource(() => entry);
        hooks.onChange();
      }, 'settings.installSection(' + ns + ')');
      hooks.onChange();
      scope.watch(() => { if (!(owner.fiber.state === 4 || owner.fiber.state === 5)) hooks.onChange(); });
    }
    get(ns) { return host.registrations.get(ns)?.resolved; }
    describe(options = {}) {
      return [...host.registrations.values()].map((reg) => {
        const user = host.document[reg.ns] === undefined ? undefined : structuredClone(host.document[reg.ns]);
        return {
          ns: reg.ns, schema: reg.schema.toJSON(), value: structuredClone(reg.resolved), revision: reg.revision,
          ...(reg.base === undefined ? {} : { base: structuredClone(reg.base) }),
          ...(user === undefined ? {} : { user }), applies: 'live',
          ...(options.redactSecrets === true ? { secrets: [] } : {}),
        };
      });
    }
    async _commit(ns, mode, input, expectedRevision) {
      const reg = host.registrations.get(ns);
      if (!reg) throw new Error('settings namespace "' + ns + '" is not registered');
      if (expectedRevision !== undefined && expectedRevision !== reg.revision) {
        const err = new Error('settings namespace "' + ns + '" changed since it was read (expected revision ' + expectedRevision + ', now ' + reg.revision + ')');
        err.name = 'SettingsConflictError'; err.code = 'SETTINGS_CONFLICT'; err.expected = expectedRevision; err.actual = reg.revision; throw err;
      }
      const cur = host.document[ns];
      let section;
      if (mode === 'mutate') {
        if (!Array.isArray(input)) throw new TypeError('settings mutate must be an array of path ops');
        section = cur ? structuredClone(cur) : {};
        for (const op of input) {
          if (!op || (op.op !== 'set' && op.op !== 'unset') || !Array.isArray(op.path) || op.path.length !== 1) throw new TypeError('invalid settings mutate op');
          if (op.op === 'set') section[op.path[0]] = structuredClone(op.value); else delete section[op.path[0]];
        }
      } else {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('settings update must be a plain object');
        section = { ...(cur ? structuredClone(cur) : {}), ...structuredClone(input) };
      }
      const next = resolve(reg.schema, reg.base, section); // 失败发生在持久化/commit 前
      host.document[ns] = section;
      if (JSON.stringify(cur) !== JSON.stringify(section)) reg.revision += 1;
      const prev = reg.resolved;
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        reg.resolved = next;
        for (const watcher of [...reg.watchers]) if (watcher.active) watcher.callback(next, prev);
        emit('settings/updated', ns, next, prev, 'update');
      }
      return { ns, revision: reg.revision, value: next };
    }
    update(ns, patch, expectedRevision) { return this._commit(ns, 'merge', patch, expectedRevision); }
    replace(ns, section, expectedRevision) { return this._commit(ns, 'replace', section, expectedRevision); }
    mutate(ns, ops, expectedRevision) { return this._commit(ns, 'mutate', ops, expectedRevision); }
  }
  class FakeScope {
    constructor(parent = null) {
      this.parent = parent; this.host = host; this.fiber = { state: 1 }; this.children = new Set(); this.cleanups = []; this.disposeCallbacks = [];
      this.settings = null; this.disposed = false; this.logger = () => ({ info: (m) => host.logs.push(['info', String(m)]), error: (m) => host.logs.push(['error', String(m)]) });
      if (parent) parent.children.add(this);
    }
    root() { let cur = this; while (cur.parent) cur = cur.parent; return cur; }
    get(name) { if (name === 'settings') return this.settings; if (name === 'tools') return this.root().tools; return null; }
    effect(fn) { if (this.disposed) throw new Error('scope disposed'); const off = fn(); if (typeof off === 'function') this.cleanups.push(off); return off; }
    on(event, fn) {
      if (event === 'dispose') { const rec = () => fn(); this.disposeCallbacks.push(rec); return () => { const i = this.disposeCallbacks.indexOf(rec); if (i >= 0) this.disposeCallbacks.splice(i, 1); }; }
      const listeners = host.bus.get(event) || new Set(); host.bus.set(event, listeners); listeners.add(fn);
      const off = () => listeners.delete(fn); this.effect(() => off); return off;
    }
    inject(deps, cb) {
      const child = new FakeScope(this);
      child.tools = this.root().tools;
      if (deps.includes('settings') && host.withSettings) child.settings = new FakeSettings(child);
      const available = deps.every((d) => (d === 'settings' ? Boolean(child.settings) : d === 'tools' ? Boolean(child.tools) : false));
      if (available) cb(child);
      return child;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true; this.fiber.state = 5;
      for (const child of [...this.children].reverse()) child.dispose();
      for (const cb of [...this.disposeCallbacks].reverse()) { try { cb(); } catch { /* 测试记录由断言判断 */ } }
      for (const off of [...this.cleanups].reverse()) { try { off(); } catch { /* 二次解除必须幂等 */ } }
      this.fiber.state = 4;
      if (this.parent) this.parent.children.delete(this);
    }
  }
  host.mount = () => { const ctx = new FakeScope(null); if (!host.tools) { const registered = []; host.tools = { registered, register: (d) => { registered.push(d); return () => { const i = registered.indexOf(d); if (i >= 0) registered.splice(i, 1); }; } }; } ctx.tools = host.tools; return ctx; };
  host.api = new FakeSettings(null);
  return host;
}

try {
  console.log('── 1) 当前 DSH 线形与 Config 同源');
  t('宿主注册 schema 与 Config 字段/默认值一致，解析值可 structuredClone，toJSON 为 uid+refs', () => {
    const raw = plugin.Config({ repoRoot: fixtureA });
    const value = plugin.SETTINGS_CONFIG_SCHEMA({ repoRoot: fixtureA });
    const keys = Object.keys(raw);
    assert.equal(keys.length, 18); assert.equal(plugin.SETTINGS_NAMESPACE, NS);
    assert.deepEqual(Object.keys(value), keys);
    assert.equal(value.repoRoot, fixtureA); assert.equal(value.seatsFile, 'dispatch/seats.json');
    assert.equal(plugin.plainValue(raw.seatsFile), 'dispatch/seats.json');
    for (const k of keys) assert.equal(typeof value[k], 'string', k + ' 必须为纯字符串');
    assert.doesNotThrow(() => structuredClone(value));
    const json = plugin.SETTINGS_CONFIG_SCHEMA.toJSON(); const root = json.refs[json.uid];
    assert.equal(root.type, 'object'); assert.equal(Object.keys(root.dict).length, 18); assert.equal(root.dict.repoRoot !== undefined, true);
    assert.ok(json.refs[root.dict.seatsFile].meta.pattern);
    assert.throws(() => plugin.SETTINGS_CONFIG_SCHEMA({ seatsFile: '../outside.json' }), /expect string to match regexp/);
  });
  t('真实 uid/refs 描述符由既有 domain 读取全部字段；旧 schema.properties 描述符仍可用', () => {
    const diag = {}; const domain = createDomain({ diag, bridge: {}, notifyWatchers() {}, lifecycle: { token: () => 0, current: () => true } });
    const modern = { ns: NS, revision: 0, value: plugin.SETTINGS_CONFIG_SCHEMA({ repoRoot: fixtureA }), schema: plugin.SETTINGS_CONFIG_SCHEMA.toJSON() };
    const modernFields = domain.fieldsOf(modern);
    assert.equal(modernFields.length, 18); assert.ok(modernFields.some((f) => f.key === 'divergeCount' && f.title === '单轮默认条数' && f.default === ''));
    assert.equal(diag.fieldSource, 'schema.refs');
    const legacy = { ns: NS, revision: 3, value: { divergeCount: '7' }, schema: { type: 'object', properties: { divergeCount: { description: 'legacy-description', default: '10' } } } };
    const legacyFields = domain.fieldsOf(legacy);
    assert.equal(legacyFields.length, 1); assert.equal(legacyFields[0].key, 'divergeCount'); assert.equal(legacyFields[0].description, 'legacy-description');
  });
  console.log('── 2) 可选服务缺失 / 注册回退');
  t('无 settings 服务的最小 host mock 仍装载并注册向导工具，无注册错误', () => {
    const host = makeHost({ withSettings: false }); const ctx = host.mount();
    assert.doesNotThrow(() => plugin.apply(ctx, plugin.Config({ repoRoot: fixtureA })));
    assert.equal(host.registrations.size, 0); assert.equal(host.listenerCount('settings/updated'), 0);
    assert.ok(host.tools.registered.some((d) => d.name === 'research_dispatch'));
    assert.equal(host.logs.some(([, m]) => m.includes('设置命名空间注册失败')), false);
    assert.doesNotThrow(() => ctx.dispose()); assert.equal(host.tools.registered.length, 0);
  });
  console.log('── 3) 真实设置流：注册 → describe → update/mutate 持久化与 seats 同步');
  const host = makeHost({ withSettings: true }); const ctx = host.mount(); const initialRaw = rawSeats();
  plugin.apply(ctx, plugin.Config({ repoRoot: fixtureA }));
  t('成功注册后 describe 出现 research-dispatch，含 18 字段 value、uid/refs schema、revision 与 user 层', () => {
    assert.equal(host.registrations.size, 1); assert.equal(host.listenerCount('settings/updated'), 1);
    const list = host.api.describe({ redactSecrets: true }); const d = list.find((x) => x.ns === NS);
    assert.ok(d); assert.equal(list.length, 1); assert.equal(d.revision, 0); assert.equal(d.applies, 'live'); assert.deepEqual(d.secrets, []);
    assert.equal(d.value.repoRoot, fixtureA); assert.equal(typeof d.value.divergeCount, 'string'); assert.equal(d.value.divergeCount, '');
    assert.equal(Object.keys(d.value).length, 18); assert.equal(typeof d.schema.uid, 'number'); assert.equal(Object.keys(d.schema.refs[d.schema.uid].dict).length, 18);
    assert.equal(d.base.repoRoot, fixtureA); assert.equal(d.user, undefined);
    assert.equal(rawSeats(), initialRaw, '挂载本身不得回放旧面板配置覆盖 seats.json');
  });
  await ta('settings.update 校验后落用户层并递增 revision，触发一次既有 lineup 写穿且不改手写字段', async () => {
    await host.api.update(NS, { divergeCount: '12' }, 0);
    const d = host.api.describe({ redactSecrets: true }).find((x) => x.ns === NS);
    assert.equal(d.revision, 1); assert.equal(d.value.divergeCount, '12'); assert.deepEqual(d.user, { divergeCount: '12' }); assert.equal(d.base.divergeCount, '');
    assert.deepEqual(host.document[NS], { divergeCount: '12' });
    const after = readSeats(); assert.equal(after.lineup.diverge.count, 12); assert.equal(after.lineup.diverge.use_dead_ends, true);
    assert.equal(after.seats.find((s) => s.id === 'codex').model_override, 'handwritten-5a-sentinel');
  });
  await ta('settings.mutate 路径 set 同样持久化/触发同步并保留非目标字段、手写 model_override', async () => {
    await host.api.mutate(NS, [{ op: 'set', path: ['divergeCount'], value: '14' }, { op: 'set', path: ['divergeUseDeadEnds'], value: 'false' }], 1);
    const d = host.api.describe({ redactSecrets: true }).find((x) => x.ns === NS);
    assert.equal(d.revision, 2); assert.equal(d.value.divergeCount, '14'); assert.equal(d.value.divergeUseDeadEnds, 'false');
    assert.deepEqual(host.document[NS], { divergeCount: '14', divergeUseDeadEnds: 'false' });
    const after = readSeats(); assert.equal(after.lineup.diverge.count, 14); assert.equal(after.lineup.diverge.use_dead_ends, false);
    assert.equal(after.seats.find((s) => s.id === 'codex').model_override, 'handwritten-5a-sentinel');
  });
  await ta('非法 schema 输入与过期 revision 均拒绝，不写用户层、不改 revision、不触发 seats 同步', async () => {
    const beforeRaw = rawSeats();
    await assert.rejects(() => host.api.update(NS, { seatsFile: '../outside.json' }, 2), /expect string to match regexp/);
    assert.equal(host.listenerCount('settings/updated'), 1); assert.equal(host.api.describe().find((x) => x.ns === NS).revision, 2);
    assert.equal(rawSeats(), beforeRaw);
    let conflict = null; try { await host.api.update(NS, { divergeCount: '16' }, 1); } catch (e) { conflict = e; }
    assert.ok(conflict); assert.equal(conflict.code, 'SETTINGS_CONFLICT'); assert.equal(conflict.expected, 1); assert.equal(conflict.actual, 2);
    const d = host.api.describe().find((x) => x.ns === NS); assert.equal(d.value.divergeCount, '14'); assert.equal(d.revision, 2);
    assert.equal(rawSeats(), beforeRaw);
  });
  console.log('── 4) dispose / 重复 apply / 热重载的单实例生命周期');
  t('宿主 scope dispose 注销命名空间、移除 settings/updated 监听，重复 apply 不覆盖首实例', () => {
    assert.equal(host.registrations.size, 1); const firstReg = host.registrations.get(NS); assert.equal(host.listenerCount('settings/updated'), 1);
    assert.doesNotThrow(() => plugin.apply(ctx, plugin.Config({ repoRoot: fixtureA })));
    assert.equal(host.registrations.size, 1); assert.equal(host.registrations.get(NS), firstReg, '重复 apply 失败必须保留首实例，不能覆盖或产生第二份注册');
    assert.equal(host.listenerCount('settings/updated'), 1);
    ctx.dispose();
    assert.equal(host.registrations.size, 0); assert.equal(host.listenerCount('settings/updated'), 0);
  });
  t('热重载新 apply 只注册一次，旧实例重复 dispose 不影响新注册', () => {
    const ctx1 = host.mount(); plugin.apply(ctx1, plugin.Config({ repoRoot: fixtureA }));
    assert.equal(host.registrations.size, 1); const regOld = host.registrations.get(NS); assert.ok(regOld);
    assert.equal(host.listenerCount('settings/updated'), 1);
    ctx1.dispose(); assert.equal(host.registrations.size, 0); assert.equal(host.listenerCount('settings/updated'), 0);
    const ctx2 = host.mount(); plugin.apply(ctx2, plugin.Config({ repoRoot: fixtureA }));
    assert.equal(host.registrations.size, 1); const regNew = host.registrations.get(NS); assert.ok(regNew && regNew !== regOld);
    assert.equal(host.listenerCount('settings/updated'), 1);
    const d = host.api.describe().find((x) => x.ns === NS);
    assert.equal(d.value.divergeCount, '14'); assert.equal(d.user.divergeCount, '14'); assert.equal(d.revision, 0, '新注册按真实宿主从 revision 0 起算');
    ctx1.dispose(); assert.equal(host.registrations.get(NS), regNew); assert.equal(host.listenerCount('settings/updated'), 1);
    ctx2.dispose(); assert.equal(host.registrations.size, 0); assert.equal(host.listenerCount('settings/updated'), 0);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('\nDSH 设置命名空间离线自检：' + checks + ' 项，通过 ' + (checks - fails) + '，失败 ' + fails);
if (fails > 0) process.exit(1);
