// run.mjs（派工层）的自检：票数守卫、零票、DRY 绿灯、锚点检查器的 rc 分类、卡归属、
// 入口用法、座位 tag、on_missing、陈旧锁。
//
//   node plugin/research-dispatch/test/run.selftest.mjs
//
// 三条硬约束与 flow.selftest 同款：零联网、零模型、不碰工作树（夹具全在系统临时目录）。
//
// 为什么走真入口（node bin/dispatch.mjs run <brief>）而不是 import run()：run() 会
// process.chdir()、会往 process.env 里写东西，进程内跑一遍就把后面所有用例的环境弄脏了；
// 而且这些判据的对外承诺本来就是"退出码 + 终端文案"，只有真起进程才验得到。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');                 // plugin/research-dispatch
const REPO = path.resolve(SRC, '..', '..');           // 仓库根
const BIN = path.join(SRC, 'bin', 'dispatch.mjs');
const RUNMJS = path.join(SRC, 'lib', 'run.mjs');
const REAL_ANCHOR = path.join(REPO, 'dispatch', 'anchor_check.sh');
// 包外（npm 安装后）仓库里没有 dispatch/ 这一层。§5 验的是「run.mjs 怎么把检查器的
// 退出码与原文翻译成派工结论」，不是检查器本身，所以拿不到真脚本时用一个等价桩：
// 同样的退出码、同样风格的一句原话。有真脚本时仍然用真的（monorepo 里保持真集成）。
const REAL_ANCHOR_SRC = fs.existsSync(REAL_ANCHOR) ? fs.readFileSync(REAL_ANCHOR, 'utf8') : null;
function checkerStub(kind) {
  const m = {
    rc4: ['!! baselines/_fx/REPRO.md §3 的“我复现”列没有任何数值 —— 论文列有数但自己还没复现出的，不算可用锚点', 4],
    rc2: ['!! 找不到 python —— BB 一致性与 delta 对账都做不了（尺子不可用，退 2，不是锚点问题）', 2],
    rc1: ['!! baselines/_fx/REPRO.md §4 没签字 —— 未验收的基线不能当锚点', 1],
  }[kind];
  return '#!/usr/bin/env bash\nset -uo pipefail\nprintf \'%s\\n\' \'' + m[0] + '\' >&2\nexit ' + m[1] + '\n';
}

let checks = 0, fails = 0;
const ok = (m) => { checks++; console.log('  \x1b[32m✓\x1b[0m ' + m); };
const bad = (m) => { checks++; fails++; console.log('  \x1b[31m✗\x1b[0m ' + m); };
const t = (name, fn) => { try { fn(); ok(name); } catch (e) { bad(name + ' —— ' + (e && e.message)); } };
const ta = async (name, fn) => { try { await fn(); ok(name); } catch (e) { bad(name + ' —— ' + (e && e.message)); } };

// Git Bash：run.mjs 里所有外部命令（CLI 座、锚点检查器、卡校验器）都经它启动。宿主进程
// 没有 fanout.sh 替我们 export DSH_DISPATCH_BASH，所以自己解析一份 —— 复用 flow-tools 的
// 解析器，它已显式排除 system32 下那个 WSL 转发器（拿它去跑只会得到一串 UTF-16 乱码）。
const ft = await import(pathToFileURL(path.join(SRC, 'lib', 'flow-tools.mjs')).href);
const bashInfo = ft.resolveBash();
const BASH = bashInfo.ok ? bashInfo.bin : 'bash';
if (!bashInfo.ok) {
  console.log('  \x1b[33m⚠\x1b[0m 没解析到 Git Bash（' + (bashInfo.reason || '未知原因') + '）—— 依赖 bash 的用例会失败');
}

const TMP_ROOTS = [];
function tmpRoot(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'run-selftest-' + tag + '-'));
  TMP_ROOTS.push(d);
  return d;
}

function writeStub(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/usr/bin/env bash\nset -uo pipefail\n' + body + '\n', { mode: 0o755 });
}

// 夹具座位表：字段名与 dispatch/seats.json 逐字一致（这是派工层唯一读的形状）。
function apiSeat(id) {
  return {
    id, kind: 'api', enabled: true,
    python: 'python',
    script: 'dispatch/api_chat.py',          // 桩：本文件永真跑 api（缺 env 即跳过）
    base_env_var: 'FX_API_BASE',
    key_env_var: 'FX_API_KEY',
    model: { env: 'FX_API_MODEL', default: 'fx-api-model-1' },
    votes: { env: 'API_VOTES', default: 1 },
    temperature: { env: 'FX_API_TEMP', default: '0.2' },
    identity: { kind: 'api' },
  };
}

function cliSeat(id, command, extra = {}) {
  return {
    id, kind: 'cli', enabled: true, command,
    argv: ['-x', '{payload}'], payload_position: 'argv', output: 'stdout',
    identity: { kind: 'config', explicit_env: 'FX_MODEL' },
    ...extra,
  };
}

/**
 * 造一棵最小可跑的仓库树：座位表 + 角色文件 + 工单 + 两个尺子桩。
 * checker: 'ok'（默认，尺子可用）| 'real'（拷真 anchor_check.sh）| 脚本文本
 */
function mkFixture(tag, o = {}) {
  const root = tmpRoot(tag);
  const id = o.id || 'idea_01';
  fs.mkdirSync(path.join(root, 'dispatch'), { recursive: true });
  fs.mkdirSync(path.join(root, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ideas', 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ideas', 'cards'), { recursive: true });
  fs.writeFileSync(path.join(root, 'roles', 'reviewer.md'), '你是评审。只输出 YAML。\n');

  // 尺子 1：锚点检查器。默认桩退 0；F2-4 的用例换成真脚本（或真脚本 + 环境改造）。
  const checker = o.checkerBody === undefined ? 'exit 0' : o.checkerBody;
  writeStub(path.join(root, 'dispatch', 'anchor_check.sh'), checker);
  // 尺子 2：卡校验器。本文件的判据都在 run.mjs 侧，校验器一律放行（真校验器有它自己的自检）。
  writeStub(path.join(root, 'dispatch', 'fx_validator.sh'), 'exit 0');

  const cfg = {
    version: 1,
    paths: {
      cards_dir: 'ideas/cards',
      workers_dir: 'workers',
      role_file: 'roles/reviewer.md',
      anchor_checker: 'dispatch/anchor_check.sh',
      // cmd[0] 用绝对路径的 bash（不在仓库内也不是越界），cmd[1] 才是仓库内脚本。
      card_validator: [BASH, 'dispatch/fx_validator.sh'],
    },
    default_backends: o.defaultBackends || ['codex'],
    seats: o.seats || [cliSeat('codex', 'node')],
  };
  fs.writeFileSync(path.join(root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2));

  const anchor = o.anchor === undefined ? 'baselines/_fx' : o.anchor;
  const baseline = o.baseline === undefined ? 'top-1 = 76.0。\n' : o.baseline;
  const brief = path.join(root, 'ideas', 'briefs', id + '.md');
  fs.writeFileSync(brief, [
    '<!-- meta role=brief idea=' + id + ' bsha=deadbeef anchor=' + anchor + ' -->',
    '## 待评审材料（唯一输入）',
    '',
    '### Baseline',
    '',
    baseline,
    '### Idea',
    '',
    '**ID**: ' + id,
    '',
  ].join('\n'));
  return { root, id, brief, cfg };
}

// 子进程环境：密封 HOME 与设置文档，否则真机上"面板里的评审票 / 各家 CLI 配置"会混进来，
// 断言的结论就跟着这台机器变。
function childEnv(root, extra = {}) {
  const env = { ...process.env };
  for (const k of ['BACKENDS', 'DRY', 'API_VOTES', 'CALIBRATION', 'SHOW_PAYLOAD_TO', 'ALLOW_DOOMED_PLAN']) delete env[k];
  const fakeHome = path.join(root, '.fakehome');
  fs.mkdirSync(fakeHome, { recursive: true });
  Object.assign(env, {
    DSH_DISPATCH_ROOT: root,
    DSH_DISPATCH_BASH: BASH,
    DSH_DISPATCH_SETTINGS: path.join(root, 'no-such-settings.yml'),
    HOME: fakeHome,
    FX_MODEL: 'fx-model-1',
    ...extra,
  });
  for (const k of Object.keys(env)) if (env[k] === '') delete env[k];
  return env;
}

function runDispatch(root, args, extra = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: root, encoding: 'utf8', env: childEnv(root, extra), timeout: 120000,
  });
  return { rc: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function lockPath(root, id) {
  return path.join(root, 'ideas', 'cards', id + '.lock');
}

function firstLineOf(text, needle) {
  return String(text).split('\n').find((l) => l.includes(needle)) || '';
}

try {
  // ── 1) 入口用法（F2-6）：问用法不等于环境坏了 ─────────────────────────
  console.log('── 1) bin/dispatch.mjs 的用法与未知子命令（F2-6）');
  const fx0 = mkFixture('usage');
  t('--help → 打印用法并退 0', () => {
    const r = runDispatch(fx0.root, ['--help']);
    assert.equal(r.rc, 0, '--help 应退 0，实得 ' + r.rc);
    assert.ok(r.out.includes('用法:'), '应打印用法');
  });
  t('-h → 退 0', () => {
    const r = runDispatch(fx0.root, ['-h']);
    assert.equal(r.rc, 0, '-h 应退 0，实得 ' + r.rc);
  });
  t('无参数 → 打印用法并退 0', () => {
    const r = runDispatch(fx0.root, []);
    assert.equal(r.rc, 0, '无参数应退 0，实得 ' + r.rc);
    assert.ok(r.out.includes('run <工单>'), '应打印用法正文');
  });
  t('未知子命令 → 退 2，但文案说明是「未知子命令」不是基础设施故障', () => {
    const r = runDispatch(fx0.root, ['no-such-subcommand']);
    assert.equal(r.rc, 2, '未知子命令应退 2，实得 ' + r.rc);
    assert.ok(r.out.includes('未知子命令'), '文案要点明是命令写错');
    assert.ok(!/未预期异常/.test(r.out), '不许把用法错说成未预期异常');
  });

  // ── 2) 票数守卫（F2-1）：非法票数当场 fail-closed ────────────────────
  console.log('── 2) 票数守卫（F2-1）');
  const fx1 = mkFixture('votes', { seats: [apiSeat('api')], defaultBackends: ['api'] });
  t('API_VOTES=abc → 退 2，点名 env 名与实际值', () => {
    const r = runDispatch(fx1.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: 'abc' });
    assert.equal(r.rc, 2, '票数非法必须退 2，实得 ' + r.rc);
    assert.ok(r.out.includes('API_VOTES'), '报错要点名变量名，实得：' + r.out.slice(0, 300));
    assert.ok(r.out.includes('"abc"'), '报错要带实际值');
    assert.ok(/票数配置非法/.test(r.out), '要说清是票数配置问题');
    assert.ok(!/未预期异常/.test(r.out), '这是配置错，不是未预期异常');
  });
  t('API_VOTES=abc 时一票都不许调（计划阶段就停）', () => {
    const cards = path.join(fx1.root, 'ideas', 'cards');
    const before = fs.readdirSync(cards).length;
    runDispatch(fx1.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: 'abc' });
    assert.equal(fs.readdirSync(cards).length, before, '不该写下任何卡/manifest');
  });
  t('API_VOTES=1 行为不变：跳过未配置的 api 座，manifest 记 NO-OUTPUT(0/1)', () => {
    const r = runDispatch(fx1.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: '1' });
    assert.equal(r.rc, 2, '零产出应退 2，实得 ' + r.rc);
    assert.ok(!/票数配置非法/.test(r.out), '合法票数不该报配置错');
    const man = fs.readFileSync(path.join(fx1.root, 'ideas', 'cards', 'idea_01.manifest'), 'utf8');
    assert.ok(man.includes('status=NO-OUTPUT(0/1)'), 'manifest 应记 NO-OUTPUT(0/1)，实得：' + firstLineOf(man, 'status='));
  });
  t('API_VOTES=0 → 退 2（≤0 也是非法票数）', () => {
    const fx = mkFixture('votes-zero', { seats: [apiSeat('api')], defaultBackends: ['api'] });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: '0' });
    assert.equal(r.rc, 2, 'API_VOTES=0 应退 2，实得 ' + r.rc);
    assert.ok(/票数配置非法/.test(r.out), '要说清是票数配置问题');
  });
  t('API_VOTES=1.5 → 退 2（非整数）', () => {
    const fx = mkFixture('votes-frac', { seats: [apiSeat('api')], defaultBackends: ['api'] });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: '1.5' });
    assert.equal(r.rc, 2, 'API_VOTES=1.5 应退 2，实得 ' + r.rc);
  });

  // ── 3) 零座位计划（F2-2）：没排座位不是"没人反对" ─────────────────────
  console.log('── 3) 计划 0 票（F2-2）');
  const fx2 = mkFixture('no-seat', { defaultBackends: [] });
  t('default_backends=[] → 退 2，文案说清"没排任何座位"', () => {
    const r = runDispatch(fx2.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.equal(r.rc, 2, '计划 0 票应退 2，实得 ' + r.rc);
    assert.ok(r.out.includes('没有排任何座位'), '文案要点明没排座位，实得：' + r.out.slice(0, 250));
  });
  t('default_backends=[] → manifest 不是 OK，记 NO-OUTPUT(0/0)', () => {
    const man = fs.readFileSync(path.join(fx2.root, 'ideas', 'cards', 'idea_01.manifest'), 'utf8');
    assert.ok(!/status=OK/.test(man), 'manifest 不许写成 OK，实得：' + firstLineOf(man, 'status='));
    assert.ok(man.includes('status=NO-OUTPUT(0/0)'), '应记 NO-OUTPUT(0/0)');
    assert.ok(man.includes('votes: none'), 'votes 如实记 none');
  });

  // ── 4) DRY 预演（F2-3）：一定零票就不许给绿灯 ─────────────────────────
  console.log('── 4) DRY 预演的零票（F2-3）');
  const fx3a = mkFixture('dry-zero', { seats: [cliSeat('ghost', 'no-such-cli-xyz-42')], defaultBackends: ['ghost'] });
  t('DRY：座位表里的命令都不存在 → 退 2 且说"别去花钱"', () => {
    const r = runDispatch(fx3a.root, ['run', 'ideas/briefs/idea_01.md'], { DRY: '1' });
    assert.equal(r.rc, 2, '零票预演应退 2，实得 ' + r.rc);
    assert.ok(r.out.includes('零票'), '要点明这一轮是零票，实得：' + r.out.slice(-400));
    assert.ok(r.out.includes('别去花钱'), '要说清别去花钱');
  });
  t('DRY：命令真的在（node）→ 正常预演仍退 0', () => {
    const fx = mkFixture('dry-ok', { seats: [cliSeat('codex', 'node')], defaultBackends: ['codex'] });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { DRY: '1' });
    assert.equal(r.rc, 0, '正常预演应退 0，实得 ' + r.rc + '；输出：' + r.out.slice(-300));
    assert.ok(r.out.includes('[dry] 将写'), '应打印预演计划');
  });

  // ── 5) 锚点检查器的 rc 分类（F2-4）：2 是尺子坏了，4 是锚点/基线不可用，1 是锚点对不上 ──
  console.log('── 5) 锚点检查器的退出码分类（F2-4）');
  const REPRO_NONUM = [
    '## 3. 关键指标',
    '| metric | 论文报告 | 我复现 | 容差 | 判定 |',
    '|---|---|---|---|---|',
    '| top1 | 76.1 |  | ±0.2 | ok |',
    '## 4. 人验收签字',
    'SIGNOFF: PASS',
    '',
  ].join('\n');
  const REPRO_NOSIGN = [
    '## 3. 关键指标',
    '| metric | 论文报告 | 我复现 | 容差 | 判定 |',
    '|---|---|---|---|---|',
    '| top1 | 76.1 | 76.0 | ±0.2 | ok |',
    '## 4. 人验收签字',
    'SIGNOFF: ________',
    '',
  ].join('\n');
  function realCheckerFixture(tag, repro, checkerTransform, fallbackKind) {
    const fx = mkFixture(tag, { defaultBackends: ['codex'], seats: [cliSeat('codex', 'node')] });
    fs.mkdirSync(path.join(fx.root, 'baselines', '_fx'), { recursive: true });
    fs.writeFileSync(path.join(fx.root, 'baselines', '_fx', 'REPRO.md'), repro);
    let src = REAL_ANCHOR_SRC !== null ? REAL_ANCHOR_SRC : checkerStub(fallbackKind);
    if (checkerTransform && REAL_ANCHOR_SRC !== null) src = checkerTransform(src);
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'anchor_check.sh'), src, { mode: 0o755 });
    return fx;
  }
  t('检查器退 4（§3 无数值）→ 退 8 工单不合格，并原样引用检查器那行', () => {
    const fx = realCheckerFixture('anchor-rc4-nonum', REPRO_NONUM, null, 'rc4');
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.equal(r.rc, 8, '锚点/基线不可用应退 8，实得 ' + r.rc + '；输出：' + r.out.slice(-500));
    assert.ok(r.out.includes('没有任何数值'), '要引用检查器原文，实得：' + r.out.slice(-500));
    assert.ok(r.out.includes('检查器原话'), '要有明确的"原话"标记');
    assert.ok(r.out.includes('锚点/基线不可用'), '要说清是锚点/基线不可用，不是尺子坏了');
    assert.ok(!/自己报不可用/.test(r.out), '不许再把 rc=4 当"尺子/环境坏了"（上一轮的旧口径）');
  });
  t('检查器退 2（python 不在 PATH 的那台机器）→ 退 2，引用"找不到 python"', () => {
    const MARK = '# 尺子自身的依赖先查';
    if (REAL_ANCHOR_SRC !== null) {
      assert.ok(REAL_ANCHOR_SRC.includes(MARK), '真检查器里应有依赖检查的注释锚点');
    }
    const fx = realCheckerFixture('anchor-rc2-nopy', REPRO_NONUM, (src) => src.replace(MARK,
      'export PATH=/run-selftest-no-python   # 夹具：模拟这台机器上没有 python\n\n' + MARK), 'rc2');
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.equal(r.rc, 2, '缺依赖应退 2，实得 ' + r.rc + '；输出：' + r.out.slice(-500));
    assert.ok(r.out.includes('找不到 python'), '要引用检查器原文，实得：' + r.out.slice(-500));
    assert.ok(r.out.includes('不是锚点问题'), '检查器那句"不是锚点问题"要原样传出来');
  });
  t('检查器退 1（锚点对不上）→ 仍退 8 工单不合格', () => {
    const fx = realCheckerFixture('anchor-rc1', REPRO_NOSIGN, null, 'rc1');
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.equal(r.rc, 8, '锚点未签字应退 8，实得 ' + r.rc + '；输出：' + r.out.slice(-400));
    assert.ok(r.out.includes('锚点未通过'), '文案应仍是"锚点未通过"');
  });

  // ── 6) 卡归属（F2-5）：不属于本单的文件一个字节都不许碰 ───────────────
  console.log('── 6) 卡归属的前缀误伤（F2-5）');
  const fx5 = mkFixture('card-owner', { seats: [cliSeat('ghost', 'no-such-cli-xyz-42')], defaultBackends: ['ghost'] });
  const foreign = path.join(fx5.root, 'ideas', 'cards', 'idea_01.v2.codex.md');
  fs.writeFileSync(foreign, '<!-- meta backend=v2.codex brief=x sha=abcdef123456 model=other ts=2026-01-01T00:00:00+08:00 -->\nverdict: kill\n');
  t('只有 idea_01.v2.codex.md 时：文件原地不动', () => {
    runDispatch(fx5.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.ok(fs.existsSync(foreign), '这一单的卡被另一单搬走了（前缀误伤）');
  });
  t('不产生 stale/ 条目（另一单的卡不该被隔离）', () => {
    assert.ok(!fs.existsSync(path.join(fx5.root, 'ideas', 'cards', 'stale')), 'stale/ 不该出现');
  });
  t('也不把它当成本单的票（manifest votes: none）', () => {
    const man = fs.readFileSync(path.join(fx5.root, 'ideas', 'cards', 'idea_01.manifest'), 'utf8');
    assert.ok(man.includes('votes: none'), '实得：' + firstLineOf(man, 'votes:'));
  });

  // ── 7) api 座被跳过时的座位 tag（F2-9）────────────────────────────────
  console.log('── 7) 跳过诊断的座位名（F2-9）');
  const fx9 = mkFixture('skip-tag', { seats: [apiSeat('kimi')], defaultBackends: ['kimi'] });
  t('api 座 id 不是 "api" 时：已跳过行报的是座位名 kimi', () => {
    const r = runDispatch(fx9.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: '1' });
    assert.ok(r.out.includes('已跳过: kimi'), '诊断应点名座位，实得：' + (firstLineOf(r.out, '已跳过') || '(没有已跳过行)'));
    assert.ok(!r.out.includes('已跳过: api'), '不许再推字面量 api');
  });

  // ── 8) require_file.on_missing（F2-12）────────────────────────────────
  console.log('── 8) require_file.on_missing（F2-12）');
  const noFile = { path: 'dispatch/no-such.patch.yml', note: '找不到 {patch}' };
  t('未声明 on_missing → 按 skip 记（缺失，不是执行失败）', () => {
    const fx = mkFixture('reqfile-skip', { seats: [cliSeat('codex', 'node', { require_file: noFile })], defaultBackends: ['codex'] });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.equal(r.rc, 2, '零产出应退 2，实得 ' + r.rc);
    assert.ok(/缺失：.*codex/.test(r.out), '应记进"缺失"：' + firstLineOf(r.out, '本轮一票都没产出来'));
    assert.ok(!/执行失败: .*codex/.test(r.out), '不该记成执行失败');
  });
  t("on_missing: 'skip' → 与未声明一致", () => {
    const fx = mkFixture('reqfile-skip2', {
      seats: [cliSeat('codex', 'node', { require_file: { ...noFile, on_missing: 'skip' } })], defaultBackends: ['codex'],
    });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.ok(/缺失：.*codex/.test(r.out), '应记进"缺失"');
    assert.ok(!/执行失败: .*codex/.test(r.out), '不该记成执行失败');
  });
  t("on_missing: 'fail' → 记 FAILED（执行失败），不再算作这轮没排它", () => {
    const fx = mkFixture('reqfile-fail', {
      seats: [cliSeat('codex', 'node', { require_file: { ...noFile, on_missing: 'fail' } })], defaultBackends: ['codex'],
    });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.ok(/执行失败: .*codex/.test(r.out), '应记进执行失败，实得：' + r.out.slice(-400));
    assert.ok(r.out.includes('on_missing: fail'), '文案要点明是声明的结果');
  });

  // ── 9) 卡白名单的两条路（F2-11）──────────────────────────────────────
  console.log('── 9) 白名单：api 票序号（F2-11）');
  function apiCardFixture(tag, cardName) {
    const fx = mkFixture(tag, { seats: [apiSeat('api')], defaultBackends: ['api'] });
    const sha = crypto.createHash('sha256').update(fs.readFileSync(fx.brief)).digest('hex').slice(0, 12);
    const card = path.join(fx.root, 'ideas', 'cards', cardName);
    fs.writeFileSync(card, '<!-- meta backend=api1 brief=' + fx.brief.replace(/\\/g, '/') + ' sha=' + sha
      + ' model=fx-api-model-1 ts=2026-10-24T00:00:00+08:00 -->\nverdict: kill\n');
    return { fx, card };
  }
  t('idea_01.api1.md 被认成本单的票（api[0-9]+ 那条正则路真的在工作）', () => {
    const { fx, card } = apiCardFixture('wl-api1', 'idea_01.api1.md');
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: '1' });
    assert.equal(r.rc, 1, '本轮零产出、盘上有同指纹旧卡 → 退 1，实得 ' + r.rc + '；输出：' + r.out.slice(-300));
    assert.ok(r.out.includes('ADOPTED-ONLY(1/1)'), '该票应被承认，实得：' + firstLineOf(r.out, 'ADOPTED-ONLY'));
    assert.ok(fs.existsSync(card), '卡不该被移走');
  });
  t('idea_01.apiX.md 不被认（票序号必须真的带数字）→ 移入 rejected', () => {
    const { fx } = apiCardFixture('wl-apix', 'idea_01.apiX.md');
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { API_VOTES: '1' });
    assert.ok(r.out.includes('未知后端名 apiX'), '应报未知后端名，实得：' + r.out.slice(-300));
    assert.ok(fs.existsSync(path.join(fx.root, 'ideas', 'cards', 'rejected', 'idea_01.apiX.md.unknown-seat')),
      '伪造卡应移进 rejected 留证据');
  });

  // ── 10) 锁（F2-8）：陈旧锁要能自己认出来，活锁不许动 ─────────────────
  console.log('── 10) 锁文件（F2-8）');
  const fx8 = mkFixture('lock', { seats: [cliSeat('ghost', 'no-such-cli-xyz-42')], defaultBackends: ['ghost'] });
  t('陈旧锁（pid 已不在）→ 自动清掉并接管，不当故障', () => {
    fs.writeFileSync(lockPath(fx8.root, fx8.id), '999999 ' + new Date().toISOString() + '\n');
    const r = runDispatch(fx8.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.ok(r.out.includes('陈旧锁'), '要说清这是陈旧锁，实得：' + r.out.slice(0, 400));
    assert.ok(!fs.existsSync(lockPath(fx8.root, fx8.id)), '本轮结束后锁不该残留');
  });
  t('旧版空锁（读不出 pid 且超过宽限期）→ 也按陈旧锁清掉', () => {
    const emptyLock = lockPath(fx8.root, fx8.id);
    fs.writeFileSync(emptyLock, '');
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(emptyLock, past, past);
    const r = runDispatch(fx8.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.ok(r.out.includes('陈旧锁'), '空锁也该被认出来');
    assert.ok(!fs.existsSync(emptyLock), '不该残留');
  });
  t('活锁（pid 还活着）→ 退 2 且不删，文案带持有者信息', () => {
    const live = lockPath(fx8.root, fx8.id);
    fs.writeFileSync(live, process.pid + ' ' + new Date().toISOString() + '\n');
    const r = runDispatch(fx8.root, ['run', 'ideas/briefs/idea_01.md']);
    assert.equal(r.rc, 2, '活锁应退 2，实得 ' + r.rc);
    assert.ok(r.out.includes('同一单已有派工在跑'), '要报"已有派工在跑"');
    assert.ok(r.out.includes('pid ' + process.pid), '要带持有者 pid，实得：' + firstLineOf(r.out, '持有者'));
    assert.ok(fs.existsSync(live), '活锁绝不能被删');
    fs.rmSync(live, { force: true });
  });
  t('SIGINT 处理器清锁：子进程退出后锁不残留', () => {
    const fx = mkFixture('sigint', { seats: [cliSeat('ghost', 'no-such-cli-xyz-42')], defaultBackends: ['ghost'] });
    const wrapper = path.join(fx.root, 'sig-child.mjs');
    fs.writeFileSync(wrapper, [
      'import { run } from ' + JSON.stringify(pathToFileURL(RUNMJS).href) + ';',
      'const mode = process.env.RUN_SELFTEST_SIG_MODE || "emit";',
      'await run({ root: process.cwd(), briefArg: "ideas/briefs/idea_01.md" });',
      // 此刻 run() 已返回，但锁要等 process 退出才删 —— 正好是信号进来那一刻的现场。
      'if (mode === "os") process.kill(process.pid, "SIGINT"); else process.emit("SIGINT");',
      'setTimeout(() => { console.error("SIGINT 没有被处理"); process.exit(7); }, 3000);',
    ].join('\n'));
    const r = spawnSync(process.execPath, [wrapper], {
      cwd: fx.root, encoding: 'utf8', env: childEnv(fx.root, { RUN_SELFTEST_SIG_MODE: 'emit' }), timeout: 60000,
    });
    const out = (r.stdout || '') + (r.stderr || '');
    assert.equal(r.status, 130, 'SIGINT 处理器应以 130 退出，实得 ' + r.status + '；输出：' + out.slice(-300));
    assert.ok(out.includes('收到 SIGINT'), '处理器要留下痕迹');
    assert.ok(!fs.existsSync(lockPath(fx.root, fx.id)), '锁残留了 —— 处理器没清锁');
  });
  if (process.platform !== 'win32') {
    t('SIGINT（真信号）在 POSIX 上同样清锁', () => {
      const fx = mkFixture('sigint-os', { seats: [cliSeat('ghost', 'no-such-cli-xyz-42')], defaultBackends: ['ghost'] });
      const wrapper = path.join(fx.root, 'sig-child.mjs');
      fs.writeFileSync(wrapper, [
        'import { run } from ' + JSON.stringify(pathToFileURL(RUNMJS).href) + ';',
        'await run({ root: process.cwd(), briefArg: "ideas/briefs/idea_01.md" });',
        'process.kill(process.pid, "SIGINT");',
        'setTimeout(() => { console.error("SIGINT 没有被处理"); process.exit(7); }, 3000);',
      ].join('\n'));
      const r = spawnSync(process.execPath, [wrapper], {
        cwd: fx.root, encoding: 'utf8', env: childEnv(fx.root), timeout: 60000,
      });
      assert.ok(r.status === 130 || r.signal === 'SIGINT', '真 SIGINT 应被处理器接住，实得 status=' + r.status + ' signal=' + r.signal);
      assert.ok(!fs.existsSync(lockPath(fx.root, fx.id)), '锁残留了');
    });
  } else {
    console.log('  \x1b[33m···\x1b[0m 真 SIGINT 投递在 Windows 上不可用（Node 只做 TerminateProcess，JS 处理器不跑）→ 该格跳过，靠上面的陈旧锁用例兜底');
  }
  // ── 11) paths.role_file 指错文件 ───────────────────────────────────────
  // 座位表的 role_file 写错（或工作树里缺这份角色说明）是配置错，不是"未预期异常"。
  // 旧版在 readText 处直接 ENOENT，顶层打一整段栈 + "未预期异常"，把人支去查代码。
  // 两格：① 文件不存在 ② 路径存在但是个目录（EISDIR 那一路）—— 同一口径的两种形态。
  console.log('── 11) 座位表 paths.role_file 指错文件');
  const assertRoleFileInfra = (r, roleAbs) => {
    assert.equal(r.rc, 2, '配置指错文件应退 2（基础设施），实得 ' + r.rc);
    assert.ok(r.out.includes('role_file'), '报错要点名字段 paths.role_file，实得：' + r.out.slice(0, 400));
    assert.ok(r.out.includes(roleAbs), '报错要带解析后的绝对路径 ' + roleAbs + '，实得：' + r.out.slice(0, 400));
    assert.ok(!/未预期异常/.test(r.out), '这是配置错，不许说成未预期异常');
    assert.ok(!/^[ \t]+at /m.test(r.out), '不许打印栈，实得：' + r.out.slice(0, 400));
  };
  t('① 缺 roles/reviewer.md → 退 2，报字段/绝对路径/修法，且不打栈', () => {
    const fx = mkFixture('rolefile-missing');
    const roleAbs = path.join(fx.root, 'roles', 'reviewer.md');
    fs.rmSync(roleAbs);
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assertRoleFileInfra(r, roleAbs);
    assert.ok(r.out.includes('文件不存在'), '文案要说清"文件不存在"，实得：' + r.out.slice(0, 400));
  });
  t('② roles/reviewer.md 是个目录（EISDIR）→ 退 2，同一条可读报错，不打栈', () => {
    const fx = mkFixture('rolefile-dir');
    const roleAbs = path.join(fx.root, 'roles', 'reviewer.md');
    fs.rmSync(roleAbs);
    fs.mkdirSync(roleAbs);
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md']);
    assertRoleFileInfra(r, roleAbs);
    assert.ok(r.out.includes('不是普通文件'), '文案要说清"存在但不是普通文件"这层差异，实得：' + r.out.slice(0, 400));
  });
  // ── 12) Windows 无显式 DSH_DISPATCH_BASH 时 run.mjs 自动避开 WSL 转发器（P0-1 / GP-02）
  console.log('── 12) 未设 DSH_DISPATCH_BASH 时直跑 CLI 不撞 WSL 转发器（P0-1）');
  t('删掉 DSH_DISPATCH_BASH / RESEARCH_DISPATCH_BASH 直跑 DRY 预演仍自动解析真 bash 退 0', () => {
    const fx = mkFixture('no-bash-env', { seats: [cliSeat('codex', 'node')], defaultBackends: ['codex'] });
    const env = childEnv(fx.root, { DRY: '1' });
    delete env.DSH_DISPATCH_BASH;
    delete env.RESEARCH_DISPATCH_BASH;
    const r = spawnSync(process.execPath, [BIN, 'run', 'ideas/briefs/idea_01.md'], {
      cwd: fx.root, encoding: 'utf8', env, timeout: 120000,
    });
    const out = (r.stdout || '') + (r.stderr || '');
    assert.equal(r.status, 0, '未显式设 DSH_DISPATCH_BASH 时直跑应退 0（不许撞 System32 WSL 转发器报 rc=8/rc=2），实得 ' + r.status + '：\n' + out);
    assert.ok(out.includes('[dry] 将写'), '应顺利完成 DRY 预演');
  });

  // ── 13) v2.1.0 S0 scout / S4.5 novelty / S2 diverge 策略默认闭环 ────────
  console.log('── 13) v2.1.0 S0 scout 文献调研、S4.5 novelty 查重与 S2 diverge 阵容策略默认');
  t('scout：--dry 零成本退 0；多卡 === CARD === 切分 + 坏卡隔离 rejected + --pool 组池 + 二次去重与单卡直出退 0', () => {
    const fx = mkFixture('v21-scout');
    const scoutProbe = path.join(fx.root, 'scout-probe.json');
    const mockScout = path.join(fx.root, 'mock-scout.mjs');
    fs.writeFileSync(mockScout, [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      'const idx = process.argv.indexOf("-p");',
      'const prompt = idx >= 0 ? process.argv[idx + 1] : fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(scoutProbe) + ', JSON.stringify({',
      '  inTmp: path.resolve(process.cwd()).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()),',
      '  hasSourceRule: prompt.includes("LaTeX") && prompt.includes("HTML/Markdown"),',
      '  hasMarkerRule: prompt.includes("=== CARD:"),',
      '  hasExistingAlpha: prompt.includes("alpha-2025-rl"),',
      '}), "utf8");',
      'if (process.env.SCOUT_SINGLE === "1") {',
      '  process.stdout.write([',
      '    "```yaml",',
      '    "paper_id: gamma-2026-align",',
      '    "title: \\"Gamma Alignment via Source-First Parsing\\"",',
      '    "venue: ICML",',
      '    "code_url: https://github.com/example/gamma-align",',
      '    "abstract_zh: \\"验证单张无分隔符直接输出的 YAML 文献卡也能被自动识别并落盘。\\"",',
      '    "intro_key: \\"单篇补检时无需强制多卡分隔符也能顺畅入池。\\"",',
      '    "relevance: \\"提供第三篇独立对照基线。\\"",',
      '    "```",',
      '  ].join("\\n"));',
      '  process.exit(0);',
      '}',
      'process.stdout.write([',
      '  "=== CARD: alpha-2025-rl.md ===",',
      '  "```yaml",',
      '  "paper_id: alpha-2025-rl",',
      '  "title: \\"Alpha Verifiable Rollout Advantage\\"",',
      '  "venue: ICLR",',
      '  "code_url: https://github.com/example/alpha-rl",',
      '  "abstract_zh: \\"提出同题双段配对残差优势估计，显著降低长思维链梯度方差。\\"",',
      '  "intro_key: \\"长短回复混算组均值会引入长度偏差。\\"",',
      '  "relevance: \\"与本课题优势解耦机制直接对照。\\"",',
      '  "```",',
      '  "",',
      '  "=== CARD: card_02.md ===",',
      '  "```yaml",',
      '  "paper_id: beta-2025-kl",',
      '  "title: \\"Beta Asymmetric KL Guardrails\\"",',
      '  "venue: NeurIPS",',
      '  "code_url: none",',
      '  "abstract_zh: \\"按首段置信熵对验证段施加非对称 KL 惩罚，防止答对改错。\\"",',
      '  "intro_key: \\"无差别 KL 约束会同时压制低置信纠错探索。\\"",',
      '  "relevance: \\"提供 break 抑制率公开参考指标。\\"",',
      '  "```",',
      '  "",',
      '  "=== CARD: broken-no-venue.md ===",',
      '  "```yaml",',
      '  "paper_id: broken-no-venue",',
      '  "title: \\"Incomplete Card Missing Venue\\"",',
      '  "code_url: none",',
      '  "abstract_zh: \\"故意漏掉 venue 字段以验证自动隔离至 rejected。\\"",',
      '  "intro_key: \\"测试坏卡不会混入正式文献池。\\"",',
      '  "relevance: \\"压测 checkPaperCard 闸门。\\"",',
      '  "```",',
      '  "",',
      '  "=== SUMMARY ===",',
      '  "- Top 邻近工作：alpha-2025-rl 与 beta-2025-kl。",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('gemini', process.execPath, { argv: [mockScout, '-p', '{payload}'], identity: { kind: 'gemini', explicit_env: 'GEMINI_MODEL' } })];
    cfg.lineup = { scout: { seat: 'gemini', model: 'gemini-2.5-pro' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // 1) --dry 零成本预演退 0，不触发子进程写 probe
    const rDry = runDispatch(fx.root, ['scout', 'verifiable RL advantage', '3', '--pool', '--dry']);
    assert.equal(rDry.rc, 0, 'scout --dry 应退 0：\n' + rDry.out);
    assert.ok(rDry.out.includes('[dry] 文献调研预演通过'), rDry.out);
    assert.ok(!fs.existsSync(scoutProbe), '--dry 严禁真起模型子进程');

    // 2) 首轮含 2 好卡 + 1 坏卡 + --pool：原始记录落盘、好卡入池、坏卡进 rejected 且返回 rc=1 告警
    const r1 = runDispatch(fx.root, ['scout', 'verifiable RL advantage', '3', '--pool']);
    assert.equal(r1.rc, 1, '含坏卡隔离时 scout 应退 1 提醒核查，实得 ' + r1.rc + '：\n' + r1.out);
    const p1 = JSON.parse(fs.readFileSync(scoutProbe, 'utf8'));
    assert.equal(p1.inTmp, true, 'scout 子进程必须在 os.tmpdir() 空沙箱中运行');
    assert.equal(p1.hasSourceRule, true, 'scout 提示词必须注入 LaTeX/HTML/Markdown 源码优先规则');
    assert.equal(p1.hasMarkerRule, true, 'scout 提示词必须注入 === CARD: 分隔契约');
    assert.equal(p1.hasExistingAlpha, false);
    assert.ok(fs.existsSync(path.join(fx.root, 'papers', 'cards', 'alpha-2025-rl.md')));
    assert.ok(fs.existsSync(path.join(fx.root, 'papers', 'cards', 'beta-2025-kl.md')), '=== CARD: card_02.md === 内含合法 paper_id 时应自动对齐为 beta-2025-kl.md');
    assert.ok(fs.existsSync(path.join(fx.root, 'papers', 'cards', 'rejected', 'broken-no-venue.md')), '缺 venue 坏卡应隔离至 papers/cards/rejected/');
    assert.ok(r1.out.includes('缺字段 venue'), '隔离告警应明确指出缺失字段：\n' + r1.out);
    assert.ok(fs.existsSync(path.join(fx.root, 'papers', 'cards', '_pool.md')), '--pool 应自动组装生成 _pool.md');
    const rawScoutFiles = fs.readdirSync(path.join(fx.root, 'papers')).filter((f) => f.startsWith('scout-') && f.endsWith('.md'));
    assert.equal(rawScoutFiles.length, 1, '应写出 papers/scout-<slug>-<stamp>.md 原始记录');

    // 3) 二次补检单卡直出：自动注入已有文献卡清单防重，无坏卡时退 0 并刷新 _pool.md
    const r2 = runDispatch(fx.root, ['scout', 'source-first alignment', '1', '--pool'], { SCOUT_SINGLE: '1' });
    assert.equal(r2.rc, 0, '全合格单卡补检应退 0：\n' + r2.out);
    const p2 = JSON.parse(fs.readFileSync(scoutProbe, 'utf8'));
    assert.equal(p2.hasExistingAlpha, true, '二次调研必须把已有 alpha-2025-rl 注入去重提示');
    const poolTxt = fs.readFileSync(path.join(fx.root, 'papers', 'cards', '_pool.md'), 'utf8');
    assert.ok(poolTxt.includes('gamma-2026-align') && poolTxt.includes('alpha-2025-rl'), '刷新后的 _pool.md 应包含新旧全部 3 张合格卡');
  });

  t('novelty：支持按工单 ID 定位、推式隔离零串单、挂载 _pool.md，并通过 checkNoveltyReport 把关（合格退 0 / 违例退 1）', () => {
    const fx = mkFixture('v21-novelty');
    const topicBriefs = path.join(fx.root, 'ideas', 'exp1', 'briefs');
    fs.mkdirSync(topicBriefs, { recursive: true });
    fs.mkdirSync(path.join(fx.root, 'papers', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(topicBriefs, 'idea_01.md'), [
      '<!-- meta role=brief idea=idea_01 anchor=none -->',
      '### Baseline',
      'Acc = 78.4%',
      '### Idea',
      '**ID**: idea_01',
      '- 假设：TARGET_IDEA01_MARKER 同题配对残差门控。',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(topicBriefs, 'idea_02.md'), [
      '<!-- meta role=brief idea=idea_02 anchor=none -->',
      '### Idea',
      '**ID**: idea_02',
      '- 假设：FORBIDDEN_SIBLING_IDEA02_SECRET 绝不能泄露给 idea_01 查重 Worker。',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(fx.root, 'papers', 'cards', '_pool.md'), '<!-- meta role=pool -->\nPOOL_CONTEXT_MARKER: alpha-2025-rl\n', 'utf8');

    const novProbe = path.join(fx.root, 'novelty-probe.json');
    const mockNovelty = path.join(fx.root, 'mock-novelty.mjs');
    fs.writeFileSync(mockNovelty, [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      'const idx = process.argv.indexOf("-p");',
      'const prompt = idx >= 0 ? process.argv[idx + 1] : fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(novProbe) + ', JSON.stringify({',
      '  inTmp: path.resolve(process.cwd()).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()),',
      '  hasTarget: prompt.includes("TARGET_IDEA01_MARKER"),',
      '  leakedSibling: prompt.includes("FORBIDDEN_SIBLING_IDEA02_SECRET"),',
      '  hasPool: prompt.includes("POOL_CONTEXT_MARKER"),',
      '}), "utf8");',
      'if (process.env.NOVELTY_BAD === "1") {',
      '  const targetId = process.env.NOVELTY_IDEA_ID || "idea_01";',
      '  process.stdout.write(["```yaml", "idea_id: \\"" + targetId + "\\"", "duplication_risk: high", "closest_works: []", "polish: \\"none\\"", "note: \\"高度撞车却未列文献\\"", "confidence: 0.9", "```"].join("\\n"));',
      '  process.exit(0);',
      '}',
      'process.stdout.write([',
      '  "```yaml",',
      '  "idea_id: \\"idea_01\\"",',
      '  "duplication_risk: low",',
      '  "closest_works:",',
      '  "  - title: \\"Alpha Verifiable Rollout Advantage\\"",',
      '  "    venue: \\"ICLR\\"",',
      '  "    year: 2025",',
      '  "    url: \\"https://arxiv.org/abs/2501.00001\\"",',
      '  "    overlap: \\"同样关注同题 rollout 方差\\"",',
      '  "    difference: \\"未引入首末段非对称残差门控\\"",',
      '  "polish: \\"在实验契约中增加 alpha-2025-rl 作为离线基线对照\\"",',
      '  "note: \\"经 arXiv 与 Semantic Scholar 检索未发现同构在线训练门控机制。\\"",',
      '  "confidence: 0.86",',
      '  "```",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('claude', process.execPath, { argv: [mockNovelty, '-p', '{payload}'], identity: { kind: 'config', explicit_env: 'CLAUDE_MODEL' } })];
    cfg.lineup = { novelty: { seat: 'claude', model: 'claude-sonnet-4-5' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // --dry 退 0
    const rDry = runDispatch(fx.root, ['novelty', 'idea_01', '--topic', 'exp1', '--dry']);
    assert.equal(rDry.rc, 0, rDry.out);
    assert.ok(!fs.existsSync(novProbe));

    // 真实派工合格退 0 + 推式隔离核验
    const rOk = runDispatch(fx.root, ['novelty', 'idea_01', '--topic', 'exp1']);
    assert.equal(rOk.rc, 0, '合规查重报告应退 0：\n' + rOk.out);
    const np = JSON.parse(fs.readFileSync(novProbe, 'utf8'));
    assert.equal(np.inTmp, true, 'novelty 必须在 os.tmpdir() 空沙箱执行');
    assert.equal(np.hasTarget, true, '必须注入目标工单 idea_01');
    assert.equal(np.leakedSibling, false, '严禁将同目录其它候选 idea_02 混入查重上下文');
    assert.equal(np.hasPool, true, '存在 papers/cards/_pool.md 时应自动作为已知文献上下文挂载');
    const validOutAbs = path.join(fx.root, 'papers', 'novelty', 'idea_01.md');
    assert.ok(fs.existsSync(validOutAbs));
    const validReportRaw = fs.readFileSync(validOutAbs, 'utf8');

    // 结构违例（high 风险却 closest_works: []）→ 隔离至 papers/novelty/rejected/idea_01.md 退 1，绝不冲毁既有合格报告
    const rBad = runDispatch(fx.root, ['novelty', 'idea_01', '--topic', 'exp1'], { NOVELTY_BAD: '1', NOVELTY_IDEA_ID: 'idea_01' });
    assert.equal(rBad.rc, 1, '违例查重报告必须退 1，实得 ' + rBad.rc + '：\n' + rBad.out);
    assert.ok(rBad.out.includes('closest_works'), '报错必须指明缺失/违例字段：\n' + rBad.out);
    assert.ok(fs.existsSync(path.join(fx.root, 'papers', 'novelty', 'rejected', 'idea_01.md')), '违例查重报告必须隔离至 papers/novelty/rejected/idea_01.md');
    assert.equal(fs.readFileSync(validOutAbs, 'utf8'), validReportRaw, '正式路径 papers/novelty/idea_01.md 上的合格报告严禁被违例输出冲毁');
    assert.equal(runDispatch(fx.root, ['check-novelty', 'papers/novelty/idea_01.md']).rc, 0, '既有合格查重报告复测 check-novelty 仍须退 0');

    // 首次查重即违例（idea_02 尚无正式报告）→ 正式路径不产生废件，仅写入 rejected/idea_02.md
    const rBadFresh = runDispatch(fx.root, ['novelty', 'idea_02', '--topic', 'exp1'], { NOVELTY_BAD: '1', NOVELTY_IDEA_ID: 'idea_02' });
    assert.equal(rBadFresh.rc, 1, '首次违例查重必须退 1：\n' + rBadFresh.out);
    assert.ok(!fs.existsSync(path.join(fx.root, 'papers', 'novelty', 'idea_02.md')), '首次违例查重严禁在正式路径落盘废件');
    assert.ok(fs.existsSync(path.join(fx.root, 'papers', 'novelty', 'rejected', 'idea_02.md')), '首次违例查重应隔离至 papers/novelty/rejected/idea_02.md');
  });

  t('diverge 策略默认：未传条数与 --no-dead-ends 时自动遵守 seats.json lineup.diverge.{count, use_dead_ends}', () => {
    const fx = mkFixture('v21-div-policy');
    fs.mkdirSync(path.join(fx.root, 'papers', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(fx.root, 'papers', 'cards', '_pool.md'), '<!-- meta role=pool -->\n```yaml\npaper_id: p1\n```\n', 'utf8');
    fs.writeFileSync(path.join(fx.root, 'ideas', 'dead-ends.md'), '- DE_SHOULD_BE_SKIPPED_BY_POLICY\n', 'utf8');
    const divProbe = path.join(fx.root, 'div-policy-probe.json');
    const mockDiv = path.join(fx.root, 'mock-div-policy.mjs');
    fs.writeFileSync(mockDiv, [
      'import fs from "node:fs";',
      'const idx = process.argv.indexOf("-p");',
      'const prompt = idx >= 0 ? process.argv[idx + 1] : fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(divProbe) + ', JSON.stringify({',
      '  hasCount6: prompt.includes("产出条数：6"),',
      '  hasDeadEnds: prompt.includes("DE_SHOULD_BE_SKIPPED_BY_POLICY"),',
      '}), "utf8");',
      'process.stdout.write("### idea_01 测试条\\n- 假设：x\\n");',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('codex', process.execPath, { argv: [mockDiv, '-p', '{payload}'] })];
    cfg.lineup = { diverge: { seat: 'codex', model: 'gpt-5', count: 6, use_dead_ends: false } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const r = runDispatch(fx.root, ['diverge', '测试阵容默认条数与纯空白策略', '--no-baseline']);
    assert.equal(r.rc, 0, r.out);
    const dp = JSON.parse(fs.readFileSync(divProbe, 'utf8'));
    assert.equal(dp.hasCount6, true, '未传 [条数] 时应自动读取 lineup.diverge.count=6');
    assert.equal(dp.hasDeadEnds, false, 'lineup.diverge.use_dead_ends=false 时默认不挂载 dead-ends.md');
    const rawName = fs.readdirSync(path.join(fx.root, 'ideas')).find((f) => f.startsWith('raw-') && f.endsWith('.md'));
    const metaLine = fs.readFileSync(path.join(fx.root, 'ideas', rawName), 'utf8').split('\n')[0];
    assert.ok(metaLine.includes('requested=6'), metaLine);
    assert.ok(!metaLine.includes('dead_ends_sha='), '纯空白策略下不应写 dead_ends_sha：' + metaLine);
  });

  // ── 14) v2.3.2 DSH settings 覆写合并、NO_ADAPTER 诊断提示与非 PATH 原生可执行文件直跑 ──
  console.log('── 14) v2.3.2 DSH settings 覆写、NO_ADAPTER 提示与非 PATH 二进制直跑');
  const runMod = await import(pathToFileURL(RUNMJS).href);
  const atomicFsMod = await import(pathToFileURL(path.join(SRC, 'lib', 'atomic-fs.mjs')).href);

  t('buildDshModelOverrideFiles：保留既有 settings.yaml 的 llm-pi-ai/llm-deepseek 段，覆写 agent-default-model 并向 patch 注入 id: settings (path + watch: false)', () => {
    const tmp = tmpRoot('dsh-settings-merge');
    const fakeDshHome = path.join(tmp, 'dsh-home');
    fs.mkdirSync(fakeDshHome, { recursive: true });
    fs.writeFileSync(path.join(fakeDshHome, 'settings.yaml'), [
      'llm-pi-ai:',
      '  providers:',
      '    magpie:',
      '      api: openai-completions',
      '      models:',
      '        - id: mistral/deepseek-v4-1-flash-1017',
      'agent-default-model:',
      '  provider: dsh-opendesign-go',
      '  model: desktop-only-model',
      '  reasoningEffort: high',
      'llm-deepseek:',
      '  baseURL: https://api.deepseek.com',
      '',
    ].join('\n'), 'utf8');

    const outDir = path.join(tmp, 'ov-out');
    fs.mkdirSync(outDir, { recursive: true });
    const prevDshHome = process.env.DSH_HOME;
    const prevDshSettings = process.env.DSH_SETTINGS;
    try {
      process.env.DSH_HOME = fakeDshHome;
      delete process.env.DSH_SETTINGS;
      const ov = runMod.buildDshModelOverrideFiles(outDir, '', 'magpie/mistral/deepseek-v4-1-flash-1017', 'slot1');
      const settingsTxt = fs.readFileSync(ov.settingsFile, 'utf8');
      const patchTxt = fs.readFileSync(ov.patchFile, 'utf8');

      assert.ok(settingsTxt.includes('llm-pi-ai:'), '应完整保留现有 settings.yaml 的 llm-pi-ai 段：\n' + settingsTxt);
      assert.ok(settingsTxt.includes('llm-deepseek:'), '应完整保留现有 settings.yaml 的 llm-deepseek 段：\n' + settingsTxt);
      assert.ok(!settingsTxt.includes('dsh-opendesign-go'), '旧 agent-default-model 必须被替换为目标模型：\n' + settingsTxt);
      assert.ok(settingsTxt.includes('provider: "magpie"') && settingsTxt.includes('model: "mistral/deepseek-v4-1-flash-1017"'), settingsTxt);

      assert.ok(patchTxt.includes('- id: settings'), 'patch 必须注入 - id: settings：\n' + patchTxt);
      assert.ok(patchTxt.includes('path: ' + JSON.stringify(ov.settingsFile)), 'patch 的 settings.config.path 必须指向临时合并文件：\n' + patchTxt);
      assert.ok(patchTxt.includes('watch: false'), 'patch 的 settings.config.watch 必须为 false：\n' + patchTxt);
      assert.ok(patchTxt.includes('- id: agent-default-model'), patchTxt);
      assert.ok(patchTxt.includes('provider: "magpie"') && patchTxt.includes('model: "mistral/deepseek-v4-1-flash-1017"'), patchTxt);

      // 回归：flow-style / null / 带引号键名 + 尾部 `...` 文档结束符，绝不产生重复顶层键或落在 `...` 之后
      for (const variant of [
        'llm-pi-ai:\n  providers:\n    magpie:\n      models:\n        - id: m1\nagent-default-model: { provider: old-flow, model: old-m }\n...\n',
        'llm-pi-ai:\n  providers:\n    magpie:\n      models:\n        - id: m1\n"agent-default-model": null\n',
        'llm-pi-ai:\n  providers:\n    magpie:\n      models:\n        - id: m1\n\'agent-default-model\':\n  provider: old-quoted\n  model: old-q\n...\n',
      ]) {
        fs.writeFileSync(path.join(fakeDshHome, 'settings.yaml'), variant, 'utf8');
        const ovVar = runMod.buildDshModelOverrideFiles(outDir, '', 'magpie/m1', 'slot-var');
        const txt = fs.readFileSync(ovVar.settingsFile, 'utf8');
        const keyHits = txt.match(/^(?:agent-default-model|"agent-default-model"|'agent-default-model')\s*:/gm) || [];
        assert.equal(keyHits.length, 1, '合并后的 settings.yaml 只能有唯一一个 agent-default-model 顶层键，实得：\n' + txt);
        assert.ok(!txt.includes('old-flow') && !txt.includes('old-quoted') && !txt.includes('null'), '旧 agent-default-model 值必须完全移除：\n' + txt);
        assert.ok(!/^\.\.\.\s*$/m.test(txt), '尾部 YAML 文档结束符 `...` 必须先剥离再追加新块：\n' + txt);
        assert.ok(txt.includes('llm-pi-ai:') && txt.includes('provider: "magpie"') && txt.includes('model: "m1"'), txt);
      }
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome;
      if (prevDshSettings === undefined) delete process.env.DSH_SETTINGS; else process.env.DSH_SETTINGS = prevDshSettings;
    }
  });

  t('dsh 失败且 stderr 含 NO_ADAPTER 时：输出并落盘 headless profile 插件隔离的可执行修复提示', () => {
    const fx = mkFixture('dsh-no-adapter');
    const mockDsh = path.join(fx.root, 'mock-dsh-no-adapter.mjs');
    fs.writeFileSync(mockDsh, [
      'process.stderr.write(\'dsh: NO_ADAPTER: no adapter registered for provider "dsh-opendesign-go"\\n\');',
      'process.exit(1);',
    ].join('\n'), 'utf8');
    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.default_backends = ['dsh'];
    cfg.seats = [{
      id: 'dsh',
      kind: 'cli',
      enabled: true,
      command: process.execPath,
      argv: [mockDsh, '{payload}'],
      payload_position: 'argv',
      output: 'stdout',
      identity: { kind: 'settings', explicit_env: 'DSH_MODEL' },
    }];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { DSH_MODEL: 'dsh-opendesign-go/deepseek-v4.1-flash' });
    assert.equal(r.rc, 2, '单票失败零产出应退 2，实得 ' + r.rc);
    assert.ok(r.out.includes('headless profile 未注册 provider "dsh-opendesign-go"'), '终端输出应包含 NO_ADAPTER 根因提示：\n' + r.out);
    assert.ok(r.out.includes('dsh plugin --profile headless add'), '应给出 headless 安装命令提示：\n' + r.out);
    assert.ok(r.out.includes('llm-pi-ai') && r.out.includes('deepseek-official'), '应给出 llm-pi-ai / deepseek-official 替代提示：\n' + r.out);
    const errFile = path.join(fx.root, 'ideas', 'cards', 'idea_01.dsh.err');
    assert.ok(fs.existsSync(errFile), '失败时应保留 .err 诊断文件');
    const errTxt = fs.readFileSync(errFile, 'utf8');
    assert.ok(errTxt.includes('NO_ADAPTER') && errTxt.includes('dsh plugin --profile headless add'), '.err 文件应同时留存修复提示：\n' + errTxt);
  });

  t('非 PATH 路径解析的原生可执行文件（CODEX_BIN 脱离 PATH）可直接执行并落卡退 0（不经裸名 seat.command 撞 command not found）', () => {
    const fx = mkFixture('non-path-bin');
    const mockCodex = path.join(fx.root, 'mock-nonpath-codex.mjs');
    fs.writeFileSync(mockCodex, [
      'process.stdout.write([',
      '  "```yaml",',
      '  "idea_id: idea_01",',
      '  "verdict: go",',
      '  "scores: { novelty: 4, feasibility: 4, baseline_fit: 4, impl_cost: 4, expected_gain: 4 }",',
      '  "confidence: 0.85",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');
    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.default_backends = ['codex'];
    // seat.command 是裸名 "codex"，但剥离 PATH 后仅靠 CODEX_BIN 指向 process.execPath（含 .exe）
    cfg.seats = [cliSeat('codex', 'codex', { argv: [mockCodex, '-p', '{payload}'] })];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const emptyBinDir = path.join(fx.root, 'empty-path');
    fs.mkdirSync(emptyBinDir, { recursive: true });
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], {
      PATH: emptyBinDir,
      Path: emptyBinDir,
      CODEX_BIN: process.execPath,
      RESEARCH_DISPATCH_NO_DESKTOP_FALLBACK: '1',
    });
    assert.equal(r.rc, 0, '非 PATH 显式解析出的可执行文件应正常执行落卡退 0，实得 ' + r.rc + '：\n' + r.out);
    assert.ok(fs.existsSync(path.join(fx.root, 'ideas', 'cards', 'idea_01.codex.md')), '应成功写出评审卡');
  });

  console.log('── 15) P1-4 / P1-5 / P1-6 运行时回归：拒绝 in_repo、Git 根隔离、超时强杀与 DSH profile 一致性');
  t('P1-4：paths.sandbox_mode="in_repo" 在四阶段派工中均被硬拦截退 2', () => {
    const fx = mkFixture('reject-in-repo');
    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.paths = { ...(cfg.paths || {}), sandbox_mode: 'in_repo' };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');
    fs.mkdirSync(path.join(fx.root, 'papers', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(fx.root, 'papers', 'cards', '_pool.md'), '# Pool\n- paper1\n', 'utf8');

    const rRun = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md', '--dry']);
    assert.equal(rRun.rc, 2, 'run 启用 in_repo 必须退 2，实得 ' + rRun.rc + '：\n' + rRun.out);
    assert.ok(rRun.out.includes('in_repo') && rRun.out.includes('os.tmpdir()'), rRun.out);

    const rDiv = runDispatch(fx.root, ['diverge', '测试方向', '3', '--dry']);
    assert.equal(rDiv.rc, 2, 'diverge 启用 in_repo 必须退 2，实得 ' + rDiv.rc + '：\n' + rDiv.out);

    const rScout = runDispatch(fx.root, ['scout', '测试调研', '2', '--dry']);
    assert.equal(rScout.rc, 2, 'scout 启用 in_repo 必须退 2，实得 ' + rScout.rc + '：\n' + rScout.out);

    const rNov = runDispatch(fx.root, ['novelty', 'idea_01', '--dry']);
    assert.equal(rNov.rc, 2, 'novelty 启用 in_repo 必须退 2，实得 ' + rNov.rc + '：\n' + rNov.out);
  });

  t('P1-4：os.tmpdir() 落在子仓所属上级 Git 仓库树内部时，assertSafeTempRoot 必须拒绝派工退 2', () => {
    const parentGit = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-git-root-'));
    TMP_ROOTS.push(parentGit);
    fs.mkdirSync(path.join(parentGit, '.git'), { recursive: true });
    const subRepo = path.join(parentGit, 'sub-proj');
    const badTmp = path.join(parentGit, '.inner-tmp');
    fs.mkdirSync(path.join(subRepo, 'dispatch'), { recursive: true });
    fs.mkdirSync(path.join(subRepo, 'ideas', 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(subRepo, 'ideas', 'cards'), { recursive: true });
    fs.mkdirSync(badTmp, { recursive: true });
    fs.writeFileSync(path.join(subRepo, 'ideas', 'briefs', 'idea_01.md'), '### Baseline\nAcc 80%\n### Idea\nx\n', 'utf8');
    fs.writeFileSync(path.join(subRepo, 'dispatch', 'seats.json'), JSON.stringify({
      version: 2,
      paths: { cards_dir: 'ideas/cards', workers_dir: 'workers', require_anchor: false },
      default_backends: ['codex'],
      seats: [cliSeat('codex', process.execPath, { argv: ['-v'] })],
    }, null, 2), 'utf8');

    const r = runDispatch(subRepo, ['run', 'ideas/briefs/idea_01.md', '--dry'], {
      TMP: badTmp,
      TEMP: badTmp,
      TMPDIR: badTmp,
    });
    assert.equal(r.rc, 2, 'TMP 位于外层 Git 仓库内部时必须退 2，实得 ' + r.rc + '：\n' + r.out);
    assert.ok(r.out.includes('Git 工作树') || r.out.includes('物理隔离'), r.out);
  });

  t('P1-5：子进程超时时在带超时上限的 taskkill + SIGKILL 兜底下迅速终止不卡死', () => {
    const fx = mkFixture('win-timeout-kill');
    const slowWorker = path.join(fx.root, 'slow-worker.mjs');
    fs.writeFileSync(slowWorker, 'setInterval(() => {}, 1000);\n', 'utf8');
    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.default_backends = ['codex'];
    cfg.seats = [cliSeat('codex', process.execPath, { argv: [slowWorker] })];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const t0 = Date.now();
    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], {
      DSH_SEAT_TIMEOUT_MS: '250',
      CODEX_MODEL: 'gpt-5',
    });
    const elapsed = Date.now() - t0;
    assert.equal(r.rc, 2, '超时零有效票应退 2，实得 ' + r.rc);
    assert.ok(elapsed < 6000, '超时回收不应卡住事件循环，实耗时 ' + elapsed + 'ms');
  });

  t('P1-6：DSH_PROFILE=desktop 时，argv 含 --profile headless 的 dsh 座仍严格按 headless 解析与回退模型', () => {
    const fx = mkFixture('dsh-profile-mismatch');
    const fakeDsh = path.join(fx.root, 'fake-dsh');
    fs.mkdirSync(path.join(fakeDsh, 'profiles', 'desktop'), { recursive: true });
    fs.mkdirSync(path.join(fakeDsh, 'profiles', 'headless'), { recursive: true });
    fs.writeFileSync(path.join(fakeDsh, 'profiles', 'desktop', 'package.json'), JSON.stringify({
      dependencies: { 'dsh-deskonly-go': '1.0.0' },
    }), 'utf8');
    fs.writeFileSync(path.join(fakeDsh, 'profiles', 'headless', 'package.json'), JSON.stringify({
      dependencies: {},
    }), 'utf8');
    fs.writeFileSync(path.join(fakeDsh, 'profiles', 'headless', 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      headprov:',
      '        models:',
      '          - id: head-model',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(fakeDsh, 'settings.yaml'), [
      'agent-default-model:',
      '  provider: deskonly',
      '  model: desk-m1',
    ].join('\n'), 'utf8');

    const probeFile = path.join(fx.root, 'dsh-override-seen.txt');
    const mockDsh = path.join(fx.root, 'mock-dsh-prof.mjs');
    fs.writeFileSync(mockDsh, [
      'import fs from "node:fs";',
      'const sf = process.env.DSH_SETTINGS || "";',
      'const content = sf && fs.existsSync(sf) ? fs.readFileSync(sf, "utf8") : "";',
      'fs.writeFileSync(' + JSON.stringify(probeFile) + ', content, "utf8");',
      'process.stdout.write([',
      '  "```yaml",',
      '  "idea_id: idea_01",',
      '  "verdict: go",',
      '  "scores: { novelty: 4, feasibility: 4, baseline_fit: 4, impl_cost: 4, expected_gain: 4 }",',
      '  "confidence: 0.85",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.default_backends = ['dsh'];
    cfg.seats = [{
      id: 'dsh',
      kind: 'cli',
      enabled: true,
      command: process.execPath,
      argv: [mockDsh, '--profile', 'headless', '--patch', '{patch}', '{payload}'],
      payload_position: 'argv',
      output: 'stdout',
      identity: { kind: 'settings', explicit_env: 'DSH_MODEL' },
    }];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], {
      DSH_HOME: fakeDsh,
      DSH_PROFILE: 'desktop',
    });
    assert.equal(r.rc, 0, 'dsh 座在 DSH_PROFILE=desktop 下应自动回退至 headless 可用模型并退 0，实得 ' + r.rc + '：\n' + r.out);
    const seen = fs.readFileSync(probeFile, 'utf8');
    assert.ok(seen.includes('provider: "headprov"') && seen.includes('model: "head-model"'),
      '应生成指向 headless headprov/head-model 的覆写 settings，实得：\n' + seen);
  });

  t('P2-1：resolveCmd 在 bashBin() + 相对 PATH 条目下也必须返回绝对路径（防止 temp cwd 报 ENOENT）', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-rel-resolve-'));
    TMP_ROOTS.push(ws);
    const relDirName = '.tmp-rel-bin-check';
    const relBinAbs = path.join(ws, relDirName);
    fs.mkdirSync(relBinAbs, { recursive: true });
    const toolPath = path.join(relBinAbs, 'rdtestcli');
    fs.writeFileSync(toolPath, '#!/usr/bin/env sh\necho ok\n', { encoding: 'utf8', mode: 0o755 });

    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    const prevPathWin = process.env.Path;
    const sep = process.platform === 'win32' ? ';' : ':';
    try {
      process.chdir(ws);
      const nextPath = relDirName + sep + String(prevPath || prevPathWin || '');
      process.env.PATH = nextPath;
      if (process.platform === 'win32') process.env.Path = nextPath;
      const hit = runMod.resolveCmd('rdtestcli');
      assert.ok(hit, '应命中相对 PATH 中的 rdtestcli');
      assert.ok(path.isAbsolute(hit) || hit.startsWith('/'),
        'resolveCmd 严禁返回相对路径，实得：' + hit);
      assert.ok(!hit.startsWith(relDirName + '/') && !hit.startsWith(relDirName + '\\'),
        'resolveCmd 不得原样透出相对目录前缀，实得：' + hit);
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
      if (process.platform === 'win32') {
        if (prevPathWin === undefined) delete process.env.Path; else process.env.Path = prevPathWin;
      }
    }
  });

  // ── 15) Round-2 运行时安全与正确性回归（P1-1 / P1-2 / P1-3 / P1-9 / P2-4 / P2-8）────────
  console.log('── 15) Round-2 回归：路径越界 / 嵌套 Git / Manifest card_shas 与失效 / Scout 去重 / .ps1 / Novelty 空格与 --out');

  t('R2 P1-1：stale/、diverge ideas/<topic>、scout papers/ 指向仓外符号链接或目录联接时必须 fail-closed 退 2', () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const outside = tmpRoot('r2-p1-1-outside');

    // (a) quarantineStale: cards/stale -> outside
    const fxStale = mkFixture('r2-p1-1-stale');
    const cardsDir = path.join(fxStale.root, 'ideas', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cardsDir, 'idea_01.codex.md'),
      '<!-- meta backend=codex brief=ideas/briefs/idea_01.md sha=000000000000 model=gpt-5 ts=2026-01-01T00:00:00+00:00 -->\n```yaml\nverdict: go\n```\n',
      'utf8',
    );
    let linkedStale = false;
    try {
      fs.symlinkSync(outside, path.join(cardsDir, 'stale'), linkType);
      linkedStale = true;
    } catch { linkedStale = false; }
    if (linkedStale) {
      const rStale = runDispatch(fxStale.root, ['run', 'ideas/briefs/idea_01.md']);
      assert.equal(rStale.rc, 2, 'stale/ 越界时 run 必须退 2，实得 ' + rStale.rc + '：\n' + rStale.out);
      assert.equal(fs.readdirSync(outside).length, 0, '严禁把陈旧卡移入仓外目录');
    }

    // (b) diverge: ideas/esc-topic -> outside
    const fxDiv = mkFixture('r2-p1-1-div');
    fs.mkdirSync(path.join(fxDiv.root, 'papers', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(fxDiv.root, 'papers', 'cards', '_pool.md'), '<!-- meta role=pool -->\n```yaml\npaper_id: p1\n```\n', 'utf8');
    const cfgDiv = JSON.parse(fs.readFileSync(path.join(fxDiv.root, 'dispatch', 'seats.json'), 'utf8'));
    cfgDiv.seats = [cliSeat('codex', process.execPath, { argv: ['-e', 'console.log("### idea_01 T\\n- 假设：x")'], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })];
    cfgDiv.lineup = { diverge: { seat: 'codex', model: 'gpt-5' } };
    fs.writeFileSync(path.join(fxDiv.root, 'dispatch', 'seats.json'), JSON.stringify(cfgDiv, null, 2), 'utf8');
    let linkedDiv = false;
    try {
      fs.symlinkSync(outside, path.join(fxDiv.root, 'ideas', 'esc-topic'), linkType);
      linkedDiv = true;
    } catch { linkedDiv = false; }
    if (linkedDiv) {
      const rDiv = runDispatch(fxDiv.root, ['diverge', '测试方向', '3', '--topic', 'esc-topic']);
      assert.equal(rDiv.rc, 2, 'ideas/<topic> 越界时 diverge 必须退 2，实得 ' + rDiv.rc + '：\n' + rDiv.out);
      assert.equal(fs.readdirSync(outside).length, 0, '严禁向仓外 ideas/<topic> 写产物');
    }

    // (c) scout: papers -> outside
    const fxScout = mkFixture('r2-p1-1-scout');
    const cfgScout = JSON.parse(fs.readFileSync(path.join(fxScout.root, 'dispatch', 'seats.json'), 'utf8'));
    cfgScout.seats = [cliSeat('codex', process.execPath, { argv: ['-e', 'console.log("ok")'], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })];
    cfgScout.lineup = { scout: { seat: 'codex', model: 'gpt-5' } };
    fs.writeFileSync(path.join(fxScout.root, 'dispatch', 'seats.json'), JSON.stringify(cfgScout, null, 2), 'utf8');
    let linkedPapers = false;
    try {
      fs.symlinkSync(outside, path.join(fxScout.root, 'papers'), linkType);
      linkedPapers = true;
    } catch { linkedPapers = false; }
    if (linkedPapers) {
      const rScout = runDispatch(fxScout.root, ['scout', '测试调研', '2', '--dry']);
      assert.equal(rScout.rc, 2, 'papers/ 越界时 scout 必须退 2，实得 ' + rScout.rc + '：\n' + rScout.out);
    }
  });

  t('R2 P1-2：嵌套 Git 仓库（outer/.git + outer/inner/.git）下 TMP 落在外层 Git 树内时必须被拒绝退 2', () => {
    const outerGit = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-nested-git-'));
    TMP_ROOTS.push(outerGit);
    fs.mkdirSync(path.join(outerGit, '.git'), { recursive: true });
    const innerRepo = path.join(outerGit, 'inner-proj');
    fs.mkdirSync(path.join(innerRepo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(innerRepo, 'dispatch'), { recursive: true });
    fs.mkdirSync(path.join(innerRepo, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(innerRepo, 'ideas', 'briefs'), { recursive: true });
    fs.writeFileSync(path.join(innerRepo, 'roles', 'reviewer.md'), '# reviewer\n', 'utf8');
    fs.writeFileSync(path.join(innerRepo, 'ideas', 'briefs', 'idea_01.md'), '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Baseline\nAcc = 80.0%\n### Idea\n**ID**: idea_01\n', 'utf8');
    fs.writeFileSync(path.join(innerRepo, 'dispatch', 'seats.json'), JSON.stringify({
      version: 1,
      default_backends: ['codex'],
      paths: { role_file: 'roles/reviewer.md', cards_dir: 'ideas/cards', workers_dir: 'workers', require_anchor: false },
      seats: [cliSeat('codex', process.execPath, { argv: ['-e', 'console.log("ok")'], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })],
    }, null, 2), 'utf8');

    const badTmp = path.join(outerGit, 'tmp-in-outer-git');
    fs.mkdirSync(badTmp, { recursive: true });
    const r = runDispatch(innerRepo, ['run', 'ideas/briefs/idea_01.md'], {
      TMP: badTmp,
      TEMP: badTmp,
      TMPDIR: badTmp,
    });
    assert.equal(r.rc, 2, '嵌套 Git 仓库下 TMP 落入外层 Git 树必须退 2，实得 ' + r.rc + '：\n' + r.out);
    assert.ok(r.out.includes('Git 工作树') || r.out.includes('物理隔离'), r.out);
  });

  t('R2 P1-3：manifest 写入排序 card_shas；同工单重跑覆写首张卡前先令旧 manifest 失效（防中途失败混用两轮票）', () => {
    const fx = mkFixture('r2-p1-3-manifest');
    const cardScript = path.join(fx.root, 'emit-card.mjs');
    fs.writeFileSync(cardScript, [
      'const v = process.env.CARD_VERDICT || "go";',
      'const tag = process.env.CARD_TAG || "v1";',
      'process.stdout.write([',
      '  "独立评审摘要（" + tag + "）。",',
      '  "",',
      '  "```yaml",',
      '  "idea_id: idea_01",',
      '  "novelty:       { score: 4, reason: \\"机制清晰且与基线有明确结构差异（" + tag + "）。\\" }",',
      '  "feasibility:   { score: 4, reason: \\"实验规模可控，可在单机数小时内完成复现。\\" }",',
      '  "baseline_fit:  { score: 4, reason: \\"严格对齐既有基线评测口径与数据切分。\\" }",',
      '  "impl_cost:     { score: 4, reason: \\"改动集中在单一损失项，代码维护成本低。\\" }",',
      '  "expected_gain: { score: 4, reason: \\"预期超越两倍标准误噪声底并具统计显著性。\\" }",',
      '  "verdict: " + v,',
      '  "confidence: 0.85",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');

    const failValidator = path.join(fx.root, 'fail-second-validator.mjs');
    const callCounter = path.join(fx.root, 'val-calls.txt');
    fs.writeFileSync(failValidator, [
      'import fs from "node:fs";',
      'const f = ' + JSON.stringify(callCounter) + ';',
      'const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1;',
      'fs.writeFileSync(f, String(n), "utf8");',
      'if (process.env.ABORT_ON_SECOND === "1" && n >= 2) process.exit(127);',
      'process.exit(0);',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.paths.card_validator = [process.execPath, 'fail-second-validator.mjs'];
    cfg.default_backends = ['beta', 'alpha'];
    cfg.seats = [
      cliSeat('alpha', process.execPath, { argv: [cardScript], identity: { kind: 'config', explicit_env: 'ALPHA_MODEL' } }),
      cliSeat('beta', process.execPath, { argv: [cardScript], identity: { kind: 'config', explicit_env: 'BETA_MODEL' } }),
    ];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // Round 1: 成功出两票并落盘 card_shas（按席位名排序：alpha=... beta=...）
    const r1 = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], {
      ALPHA_MODEL: 'model-a',
      BETA_MODEL: 'model-b',
      CARD_TAG: 'round1',
    });
    assert.equal(r1.rc, 0, 'Round 1 应退 0：\n' + r1.out);
    const mfPath = path.join(fx.root, 'ideas', 'cards', 'idea_01.manifest');
    const mf1 = fs.readFileSync(mfPath, 'utf8');
    const shaNorm = (p) => crypto.createHash('sha256')
      .update(Buffer.from(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), 'utf8'))
      .digest('hex')
      .slice(0, 12);
    const alphaSha1 = shaNorm(path.join(fx.root, 'ideas', 'cards', 'idea_01.alpha.md'));
    const betaSha1 = shaNorm(path.join(fx.root, 'ideas', 'cards', 'idea_01.beta.md'));
    assert.ok(
      mf1.includes('card_shas: alpha=' + alphaSha1 + ' beta=' + betaSha1),
      'manifest 必须按席位排序写入 LF 归一化后的 card_shas，实得：\n' + mf1,
    );

    // Round 2: 同工单重跑，seat 1 (beta) 覆写新卡后 seat 2 (alpha) 遇校验器不可用(rc=127 → INFRA 退 2 不写 manifest)
    // 覆写 beta 卡之前旧 manifest 必须已失效删除，绝不残留 Round 1 的 status=OK manifest
    fs.writeFileSync(callCounter, '0', 'utf8');
    const r2 = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], {
      ALPHA_MODEL: 'model-a',
      BETA_MODEL: 'model-b',
      CARD_TAG: 'round2',
      ABORT_ON_SECOND: '1',
    });
    assert.equal(r2.rc, 2, 'Round 2 遇校验器不可用应按 INFRA 退 2，实得 ' + r2.rc + '：\n' + r2.out);
    assert.equal(fs.existsSync(mfPath), false, 'Round 2 覆写旧卡并中途失败后，旧 Round 1 manifest 必须已被作废移除');
  });

  t('R2 P1-9：scout 默认跳过既有文献卡不静默覆写，传 --force 时允许刷新；同秒原始记录互斥命名不撞车', () => {
    const fx = mkFixture('r2-p1-9-scout-dedup');
    const mockScout = path.join(fx.root, 'mock-scout-dup.mjs');
    fs.writeFileSync(mockScout, [
      'const rev = process.env.CARD_REV || "v2-new";',
      'process.stdout.write([',
      '  "=== CARD: alpha-2025-rl.md ===",',
      '  "```yaml",',
      '  "paper_id: alpha-2025-rl",',
      '  "title: \\"Alpha Paper (" + rev + ")\\"",',
      '  "venue: ICLR",',
      '  "code_url: none",',
      '  "abstract_zh: \\"这是修订版本 " + rev + " 的中文摘要内容。\\"",',
      '  "intro_key: \\"核心切入点说明（" + rev + "）。\\"",',
      '  "relevance: \\"与课题直接关联（" + rev + "）。\\"",',
      '  "```",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');
    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('codex', process.execPath, { argv: [mockScout], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })];
    cfg.lineup = { scout: { seat: 'codex', model: 'gpt-5' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const cardsDir = path.join(fx.root, 'papers', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    const existingCard = path.join(cardsDir, 'alpha-2025-rl.md');
    const curatedBody = '<!-- meta role=scout -->\n```yaml\npaper_id: alpha-2025-rl\ntitle: "HAND_CURATED_ORIGINAL"\nvenue: ICLR\ncode_url: none\nabstract_zh: "人工精修原文。"\nintro_key: "人工核验切入点。"\nrelevance: "人工核验关联。"\n```\n';
    fs.writeFileSync(existingCard, curatedBody, 'utf8');

    // 不传 --force：保留原卡不被覆盖且退出码 0
    const rSkip = runDispatch(fx.root, ['scout', 'rl advantage', '1'], { CARD_REV: 'v2-overwrite-attempt' });
    assert.equal(rSkip.rc, 0, '仅命中既有重复卡时应干净跳过退 0，实得 ' + rSkip.rc + '：\n' + rSkip.out);
    assert.equal(fs.readFileSync(existingCard, 'utf8'), curatedBody, '默认 scout 绝不得静默覆写已有文献卡');
    assert.ok(rSkip.out.includes('跳过防覆盖') || rSkip.out.includes('跳过已存在'), rSkip.out);

    // 显式传 --force：允许刷新覆盖
    const rForce = runDispatch(fx.root, ['scout', 'rl advantage', '1', '--force'], { CARD_REV: 'v3-refreshed' });
    assert.equal(rForce.rc, 0, 'scout --force 刷新既有卡应退 0：\n' + rForce.out);
    assert.ok(fs.readFileSync(existingCard, 'utf8').includes('v3-refreshed'), '--force 应成功刷新文献卡');
    const rawFiles = fs.readdirSync(path.join(fx.root, 'papers')).filter((f) => f.startsWith('scout-') && f.endsWith('.md'));
    assert.ok(rawFiles.length >= 2, '两次快速 scout 应互斥分配 2 份独立原始记录文件：' + JSON.stringify(rawFiles));
  });

  t('R2 P2-8：novelty 含空格 brief= 路径二次复跑自归属通过、telemetry 保留带空格 brief/status，且 --out 保持真实 idea_id', () => {
    const fx = mkFixture('r2-p2-8-novelty');
    const spacedBriefDir = path.join(fx.root, 'ideas', 'my spaced topic', 'briefs');
    fs.mkdirSync(spacedBriefDir, { recursive: true });
    const spacedBriefAbs = path.join(spacedBriefDir, 'idea_07.md');
    fs.writeFileSync(spacedBriefAbs, [
      '<!-- meta role=brief idea=idea_07 anchor=none -->',
      '### Baseline',
      'Acc = 78.4%',
      '### Idea',
      '**ID**: idea_07',
      '- 假设：测试带空格路径与自定义 --out 的查重归属。',
    ].join('\n'), 'utf8');

    const promptCapture = path.join(fx.root, 'captured-novelty-prompt.txt');
    const mockNov = path.join(fx.root, 'mock-nov-r2.mjs');
    fs.writeFileSync(mockNov, [
      'import fs from "node:fs";',
      'const idx = process.argv.indexOf("-p");',
      'const prompt = idx >= 0 ? process.argv[idx + 1] : fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(promptCapture) + ', prompt, "utf8");',
      'process.stdout.write([',
      '  "```yaml",',
      '  "idea_id: \\"idea_07\\"",',
      '  "duplication_risk: low",',
      '  "closest_works: []",',
      '  "note: \\"经 arXiv 与 Semantic Scholar 检索未发现直接前人工作。\\"",',
      '  "confidence: 0.85",',
      '  "```",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('claude', process.execPath, { argv: [mockNov, '-p', '{payload}'], identity: { kind: 'config', explicit_env: 'CLAUDE_MODEL' } })];
    cfg.lineup = { novelty: { seat: 'claude', model: 'claude-sonnet-4-5' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // (a) 带空格 brief 路径连续跑两次（默认输出与显式 --out）：第二次必须识别为同一 brief 放行覆盖，且 --out 不覆盖 idea_id
    const r1 = runDispatch(fx.root, ['novelty', 'ideas/my spaced topic/briefs/idea_07.md', '--out', 'papers/novelty/custom-check-v2.md']);
    assert.equal(r1.rc, 0, '带空格路径 + 自定义 --out 首次查重应退 0：\n' + r1.out);
    const seenPrompt = fs.readFileSync(promptCapture, 'utf8');
    assert.ok(seenPrompt.includes('idea_id: "idea_07"') && !seenPrompt.includes('custom-check-v2'),
      '--out 自定义文件名不得覆盖 prompt 中的真实 idea_id');
    const outCustom = path.join(fx.root, 'papers', 'novelty', 'custom-check-v2.md');
    const outCustomHead = fs.readFileSync(outCustom, 'utf8').split(/\r?\n/, 1)[0];
    assert.ok(outCustomHead.includes('brief=ideas/my spaced topic/briefs/idea_07.md'), 'metaHead 应保留完整带空格 brief=');

    const r2 = runDispatch(fx.root, ['novelty', 'ideas/my spaced topic/briefs/idea_07.md', '--out', 'papers/novelty/custom-check-v2.md']);
    assert.equal(r2.rc, 0, '同带空格 brief 复跑 --out 必须识别 brief= 归属并放行覆盖：\n' + r2.out);

    // (b) 默认路径落盘后，telemetry.buildSwarmSnapshot 也必须识别带空格 brief= 与带空格 status=OK(single-vote ...)
    const rDef = runDispatch(fx.root, ['novelty', 'ideas/my spaced topic/briefs/idea_07.md']);
    assert.equal(rDef.rc, 0, '带空格 brief 写入默认路径应退 0：\n' + rDef.out);
    const spacedCardsDir = path.join(fx.root, 'ideas', 'my spaced topic', 'cards');
    fs.mkdirSync(spacedCardsDir, { recursive: true });
    fs.writeFileSync(
      path.join(spacedCardsDir, 'idea_07.manifest'),
      '<!-- manifest schema=2 2026-11-24T01:00:00+08:00 brief=ideas/my spaced topic/briefs/idea_07.md sha=1234567890ab status=OK(single-vote claude) -->\nvotes: claude\n',
      'utf8',
    );
    const telMod = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import { buildSwarmSnapshot } from ' + JSON.stringify(pathToFileURL(path.join(SRC, 'lib', 'telemetry.mjs')).href) + ';'
          + 'const snap = buildSwarmSnapshot(' + JSON.stringify(fx.root) + ', { topic: "my spaced topic", focusIdeaId: "idea_07" });'
          + 'const it = snap.ideas.find((x) => x.ideaId === "idea_07");'
          + 'const graphText = JSON.stringify(snap.graph || {});'
          + 'console.log(JSON.stringify({ hasNov: Boolean(it && it.hasNovelty), risk: it?.noveltyRisk || "", hasStatus: graphText.includes("OK(single-vote claude)") }));',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(telMod.status, 0, telMod.stderr);
    const parsedTel = JSON.parse(telMod.stdout.trim());
    assert.equal(parsedTel.hasNov, true, 'telemetry 必须匹配带空格 brief= 的查重报告：' + telMod.stdout);
    assert.equal(parsedTel.risk, 'low');
    assert.equal(parsedTel.hasStatus, true, 'telemetry 必须完整保留带空格的 manifest status（OK(single-vote claude)）：' + telMod.stdout);
  });

  if (process.platform === 'win32') {
    t('R2 P2-4：Windows 显式 .ps1 入口优先走兄弟 .cmd，无兄弟时自动通过 powershell.exe -File 执行出票', () => {
      const fx = mkFixture('r2-p2-4-ps1');
      const binDir = path.join(fx.root, 'ps1 tools');
      fs.mkdirSync(binDir, { recursive: true });

      // (a) 独立 .ps1（无兄弟 .cmd/.exe）→ 自动经 powershell.exe -File 执行
      const soloPs1 = path.join(binDir, 'solo-reviewer.ps1');
      fs.writeFileSync(soloPs1, '\uFEFF' + [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        "Write-Output 'PowerShell independent review summary.'",
        "Write-Output ''",
        "Write-Output '```yaml'",
        "Write-Output 'idea_id: idea_01'",
        "Write-Output 'novelty:       { score: 4, reason: \"Independent mechanism distinct from baseline design.\" }'",
        "Write-Output 'feasibility:   { score: 4, reason: \"Can be implemented on existing codebase in hours.\" }'",
        "Write-Output 'baseline_fit:  { score: 4, reason: \"Strictly matches the baseline evaluation protocol.\" }'",
        "Write-Output 'impl_cost:     { score: 4, reason: \"Small localized edit that is easy to ablate.\" }'",
        "Write-Output 'expected_gain: { score: 4, reason: \"Expected improvement exceeds the 2-sigma noise floor.\" }'",
        "Write-Output 'verdict: go'",
        "Write-Output 'confidence: 0.8'",
        "Write-Output '```'",
      ].join('\r\n'), 'utf8');

      // (b) 带兄弟 .cmd 的 .ps1（模拟 npm shim）→ 优先走兄弟 .cmd
      const shimPs1 = path.join(binDir, 'npm-shim.ps1');
      const shimCmd = path.join(binDir, 'npm-shim.cmd');
      const shimMarker = path.join(fx.root, 'shim-ran-cmd.txt');
      fs.writeFileSync(shimPs1, 'exit 99\r\n', 'utf8');
      fs.writeFileSync(shimCmd, [
        '@echo off',
        'echo CMD_OK > "' + shimMarker + '"',
        '"' + process.execPath + '" -e "console.log([\'兄弟 cmd 评审卡。\',\'\',\'```yaml\',\'idea_id: idea_01\',\'novelty: { score: 4, reason: \\"机制独立清晰且区别于基线。\\" }\',\'feasibility: { score: 4, reason: \\"实现路径完整且算力需求低。\\" }\',\'baseline_fit: { score: 4, reason: \\"严格沿用基线数据集与口径。\\" }\',\'impl_cost: { score: 4, reason: \\"改动轻量易于复现回滚。\\" }\',\'expected_gain: { score: 4, reason: \\"预期超越两倍标准误噪声底。\\" }\',\'verdict: go\',\'confidence: 0.82\',\'```\' ].join(\'\\n\'))"',
      ].join('\r\n'), 'utf8');

      const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
      cfg.default_backends = ['solo', 'shim'];
      cfg.seats = [
        cliSeat('solo', soloPs1, { argv: [], identity: { kind: 'config', explicit_env: 'SOLO_MODEL' } }),
        cliSeat('shim', shimPs1, { argv: [], identity: { kind: 'config', explicit_env: 'SHIM_MODEL' } }),
      ];
      fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

      const r = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], {
        SOLO_MODEL: 'ps1-model-a',
        SHIM_MODEL: 'cmd-model-b',
      });
      assert.equal(r.rc, 0, 'Windows .ps1 独立执行与兄弟 .cmd 切换均须成功退 0：\n' + r.out);
      assert.ok(fs.existsSync(shimMarker), '含兄弟 .cmd 的 .ps1 入口应优先执行兄弟 .cmd 而非 .ps1');
      assert.ok(fs.existsSync(path.join(fx.root, 'ideas', 'cards', 'idea_01.solo.md')), '独立 .ps1 应通过 powershell.exe 落卡');
      assert.ok(fs.existsSync(path.join(fx.root, 'ideas', 'cards', 'idea_01.shim.md')), '兄弟 .cmd 应正常落卡');

      // (c) 裸名 .ps1 经 PATH 解析（即使 Git Bash 在 PATH 中）：resolveCmd 必须返回原生 Windows 路径而非 MSYS2 /c/... 或 /tmp/...，并能命中兄弟 .cmd
      const prevPath = process.env.PATH;
      const prevPathWin = process.env.Path;
      try {
        const nextPath = binDir + ';' + String(prevPath || prevPathWin || '');
        process.env.PATH = nextPath;
        process.env.Path = nextPath;
        const bareHit = runMod.resolveCmd('npm-shim.ps1');
        assert.equal(bareHit, path.resolve(shimPs1), 'resolveCmd("npm-shim.ps1") 必须返回原生 Windows 绝对路径而非 MSYS2 路径，实得：' + bareHit);
      } finally {
        if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
        if (prevPathWin === undefined) delete process.env.Path; else process.env.Path = prevPathWin;
      }

      // 端到端验证裸名 npm-shim.ps1 在 PATH 中且 Git Bash 可用时仍自动切至兄弟 .cmd 成功出票
      const fxBare = mkFixture('r2-p2-4-ps1-bare');
      const bareMarker = path.join(fxBare.root, 'bare-shim-ran-cmd.txt');
      const bareBinDir = path.join(fxBare.root, 'bare ps1 bin');
      fs.mkdirSync(bareBinDir, { recursive: true });
      fs.writeFileSync(path.join(bareBinDir, 'bare-shim.ps1'), 'exit 99\r\n', 'utf8');
      fs.writeFileSync(path.join(bareBinDir, 'bare-shim.cmd'), [
        '@echo off',
        'echo BARE_CMD_OK > "' + bareMarker + '"',
        '"' + process.execPath + '" -e "console.log([\'裸名 ps1 切兄弟 cmd 评审卡。\',\'\',\'```yaml\',\'idea_id: idea_01\',\'novelty: { score: 4, reason: \\"机制独立清晰且区别于基线。\\" }\',\'feasibility: { score: 4, reason: \\"实现路径完整且算力需求低。\\" }\',\'baseline_fit: { score: 4, reason: \\"严格沿用基线数据集与口径。\\" }\',\'impl_cost: { score: 4, reason: \\"改动轻量易于复现回滚。\\" }\',\'expected_gain: { score: 4, reason: \\"预期超越两倍标准误噪声底。\\" }\',\'verdict: go\',\'confidence: 0.84\',\'```\' ].join(\'\\n\'))"',
      ].join('\r\n'), 'utf8');
      const cfgBare = JSON.parse(fs.readFileSync(path.join(fxBare.root, 'dispatch', 'seats.json'), 'utf8'));
      cfgBare.default_backends = ['bareshim'];
      cfgBare.seats = [cliSeat('bareshim', 'bare-shim.ps1', { argv: [], identity: { kind: 'config', explicit_env: 'BARE_SHIM_MODEL' } })];
      fs.writeFileSync(path.join(fxBare.root, 'dispatch', 'seats.json'), JSON.stringify(cfgBare, null, 2), 'utf8');
      const rBare = runDispatch(fxBare.root, ['run', 'ideas/briefs/idea_01.md'], {
        BARE_SHIM_MODEL: 'bare-cmd-model',
        PATH: bareBinDir + ';' + String(process.env.PATH || process.env.Path || ''),
        Path: bareBinDir + ';' + String(process.env.PATH || process.env.Path || ''),
      });
      assert.equal(rBare.rc, 0, 'PATH 中裸名 .ps1（存在 Git Bash 时）必须解析原生路径并切兄弟 .cmd 退 0：\n' + rBare.out);
      assert.ok(fs.existsSync(bareMarker), '裸名 .ps1 必须命中兄弟 .cmd 执行');
    });
  }

  // ── 16) Round-3 运行时回归（P1-2 校验前置不毁好卡与好 manifest / P2-1 schema=3 / P2-2 writeFileExclusive）──
  console.log('── 16) Round-3 回归：P1-2 暂存先验保原卡原 manifest / P2-1 manifest schema=3 / P2-2 writeFileExclusive 原子互斥');

  t('R3 P1-2 & P2-1：重跑产出坏卡(rc=1)或首座校验器不可用(rc=2)时，必须保留原有合法卡与 schema=3 manifest 不被毁写', () => {
    const fx = mkFixture('r3-p1-2-preserve');
    const cardScript = path.join(fx.root, 'emit-toggle-card.mjs');
    fs.writeFileSync(cardScript, [
      'if (process.env.BAD_CARD === "1") {',
      '  process.stdout.write("broken card without yaml block\\n");',
      '  process.exit(0);',
      '}',
      'process.stdout.write([',
      '  "独立评审摘要（valid-round1）。",',
      '  "",',
      '  "```yaml",',
      '  "idea_id: idea_01",',
      '  "novelty:       { score: 4, reason: \\"机制清晰且与基线有明确结构差异。\\" }",',
      '  "feasibility:   { score: 4, reason: \\"实验规模可控，可在单机数小时内完成复现。\\" }",',
      '  "baseline_fit:  { score: 5, reason: \\"严格对齐既有基线评测口径与数据切分。\\" }",',
      '  "impl_cost:     { score: 4, reason: \\"改动集中在单一损失项，代码维护成本低。\\" }",',
      '  "expected_gain: { score: 4, reason: \\"预期超越两倍标准误噪声底并具统计显著性。\\" }",',
      '  "verdict: go",',
      '  "confidence: 0.88",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');

    const toggleValidator = path.join(fx.root, 'toggle-validator.mjs');
    fs.writeFileSync(toggleValidator, [
      'import fs from "node:fs";',
      'if (process.env.VAL_INFRA === "1") process.exit(127);',
      'const txt = fs.readFileSync(process.argv[2], "utf8");',
      'process.exit(txt.includes("verdict: go") ? 0 : 1);',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.paths.card_validator = [process.execPath, 'toggle-validator.mjs'];
    cfg.default_backends = ['codex'];
    cfg.seats = [cliSeat('codex', process.execPath, { argv: [cardScript], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // Round 1: 成功落盘，并验证 P2-1 manifest 使用 schema=3 + card_shas:
    const r1 = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { CODEX_MODEL: 'gpt-5' });
    assert.equal(r1.rc, 0, 'Round 1 正常出票应退 0：\n' + r1.out);
    const cardPath = path.join(fx.root, 'ideas', 'cards', 'idea_01.codex.md');
    const mfPath = path.join(fx.root, 'ideas', 'cards', 'idea_01.manifest');
    const validCardBefore = fs.readFileSync(cardPath, 'utf8');
    const validMfBefore = fs.readFileSync(mfPath, 'utf8');
    assert.ok(validMfBefore.includes('<!-- manifest schema=3 '), 'P2-1：新写入的 manifest 必须标记 schema=3，实得：\n' + validMfBefore);
    assert.ok(/^card_shas:\s+codex=[0-9a-f]{12}$/m.test(validMfBefore), 'P2-1：schema=3 manifest 必须包含完整 card_shas:，实得：\n' + validMfBefore);

    // Round 2a: 重跑产出不合格坏卡（rc=1）→ 坏卡隔离进 rejected/idea_01.codex.md.rejected，原卡与原 OK manifest 纹丝不动
    const r2Bad = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { CODEX_MODEL: 'gpt-5', BAD_CARD: '1' });
    assert.equal(r2Bad.rc, 1, '坏卡重跑应退 1，实得 ' + r2Bad.rc + '：\n' + r2Bad.out);
    assert.equal(fs.readFileSync(cardPath, 'utf8'), validCardBefore, 'P1-2：坏卡重跑绝不得覆盖原有合法评审卡');
    assert.equal(fs.readFileSync(mfPath, 'utf8'), validMfBefore, 'P1-2：坏卡重跑绝不得删除或降级原有合法 manifest');
    const rejPath = path.join(fx.root, 'ideas', 'cards', 'rejected', 'idea_01.codex.md.rejected');
    assert.ok(fs.existsSync(rejPath), 'P1-2：坏卡候选应按原命名规范隔离至 rejected/idea_01.codex.md.rejected');
    assert.ok(fs.readFileSync(rejPath, 'utf8').includes('broken card without yaml block'), 'rejected 文件应保存本次坏卡内容');
    const strayCards = fs.readdirSync(path.join(fx.root, 'ideas', 'cards')).filter((f) => f.includes('.stage') || f.endsWith('.tmp'));
    assert.equal(strayCards.length, 0, 'cards/ 下不得残留暂存临时文件：' + JSON.stringify(strayCards));

    // Round 2b: 重跑遇到首座校验器不可用（rc=127 → INFRA 退 2）→ 原卡与原 manifest 同样完整保留
    const r2Infra = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { CODEX_MODEL: 'gpt-5', VAL_INFRA: '1' });
    assert.equal(r2Infra.rc, 2, '校验器不可用应退 2，实得 ' + r2Infra.rc + '：\n' + r2Infra.out);
    assert.equal(fs.readFileSync(cardPath, 'utf8'), validCardBefore, 'P1-2：首座校验器不可用时原合法卡必须完好保留');
    assert.equal(fs.readFileSync(mfPath, 'utf8'), validMfBefore, 'P1-2：首座校验器不可用时原合法 manifest 必须完好保留');

    // Round 2c（Verifier #61 1b）：磁盘上是缺 card_shas: 的篡改 schema=3 manifest 时，坏卡重跑绝不得保留该损坏 manifest
    const corruptS3Mf = validMfBefore.replace(/^card_shas:.*(?:\r?\n)?/m, '');
    assert.ok(corruptS3Mf.includes('schema=3') && !corruptS3Mf.includes('card_shas:'), '前置：构造缺 card_shas 的 schema=3 manifest');
    fs.writeFileSync(mfPath, corruptS3Mf, 'utf8');
    const r2Corrupt = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { CODEX_MODEL: 'gpt-5', BAD_CARD: '1' });
    assert.equal(r2Corrupt.rc, 1, '损坏 schema=3 manifest 下坏卡重跑应退 1，实得 ' + r2Corrupt.rc + '：\n' + r2Corrupt.out);
    const mfAfterCorrupt = fs.readFileSync(mfPath, 'utf8');
    assert.ok(!/status=OK(?:\([^)]*\))?\s*-->/.test(mfAfterCorrupt) && /^card_shas:\s+codex=[0-9a-f]{12}$/m.test(mfAfterCorrupt),
      'Verifier #61 1b：不得保留缺 card_shas 的篡改 schema=3 manifest，实得：\n' + mfAfterCorrupt);

    // Round 2d（Verifier #61 1a）：同模型采纳票触发 VOID(collapse ...) 时，即便 PRODUCED=[] 也绝不得保留旧 OK manifest
    const fxCol = mkFixture('r3-p1-2-void-collapse');
    const colScript = path.join(fxCol.root, 'emit-col.mjs');
    fs.writeFileSync(colScript, [
      'if (process.env.BAD_CARD === "1") { process.stdout.write("bad\\n"); process.exit(0); }',
      'process.stdout.write([',
      '  "独立评审摘要。", "", "```yaml", "idea_id: idea_01",',
      '  "novelty: { score: 4, reason: \\"ok\\" }", "feasibility: { score: 4, reason: \\"ok\\" }",',
      '  "baseline_fit: { score: 4, reason: \\"ok\\" }", "impl_cost: { score: 4, reason: \\"ok\\" }",',
      '  "expected_gain: { score: 4, reason: \\"ok\\" }", "verdict: go", "confidence: 0.85", "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');
    const colVal = path.join(fxCol.root, 'col-val.mjs');
    fs.writeFileSync(colVal, 'import fs from "node:fs"; process.exit(fs.readFileSync(process.argv[2], "utf8").includes("verdict: go") ? 0 : 1);\n', 'utf8');
    const colCfg = JSON.parse(fs.readFileSync(path.join(fxCol.root, 'dispatch', 'seats.json'), 'utf8'));
    colCfg.paths.card_validator = [process.execPath, 'col-val.mjs'];
    colCfg.default_backends = ['sa', 'sb'];
    colCfg.seats = [
      cliSeat('sa', process.execPath, { argv: [colScript], identity: { kind: 'config', explicit_env: 'SA_MODEL' } }),
      cliSeat('sb', process.execPath, { argv: [colScript], identity: { kind: 'config', explicit_env: 'SB_MODEL' } }),
    ];
    fs.writeFileSync(path.join(fxCol.root, 'dispatch', 'seats.json'), JSON.stringify(colCfg, null, 2), 'utf8');
    const rCol1 = runDispatch(fxCol.root, ['run', 'ideas/briefs/idea_01.md'], { SA_MODEL: 'gpt-5', SB_MODEL: 'gpt-5' });
    assert.equal(rCol1.rc, 0, '同模型默认首轮应退 0：\n' + rCol1.out);
    const colMfPath = path.join(fxCol.root, 'ideas', 'cards', 'idea_01.manifest');
    assert.ok(fs.readFileSync(colMfPath, 'utf8').includes('status=OK -->'), '首轮应落盘 status=OK');
    const rCol2 = runDispatch(fxCol.root, ['run', 'ideas/briefs/idea_01.md'], {
      SA_MODEL: 'gpt-5',
      SB_MODEL: 'gpt-5',
      REQUIRE_UNIQUE_MODELS: '1',
      ALLOW_DOOMED_PLAN: '1',
      BAD_CARD: '1',
    });
    assert.equal(rCol2.rc, 3, '开启 REQUIRE_UNIQUE_MODELS=1 触发采纳票塌缩应退 3，实得 ' + rCol2.rc + '：\n' + rCol2.out);
    const colMf2 = fs.readFileSync(colMfPath, 'utf8');
    assert.ok(colMf2.includes('status=VOID(collapse 1<2)'), 'Verifier #61 1a：塌缩 VOID 绝不得保留旧 status=OK manifest，实得：\n' + colMf2);

    // Round 2e（Verifier #61 1c）：目标 card 路径为非法目录/符号链接时，emit 必须先校验 assertDestRegularOrAbsent，不得提前删掉既有 manifest
    const fxUnsafe = mkFixture('r3-p1-2-unsafe-card');
    const unVal = path.join(fxUnsafe.root, 'un-val.mjs');
    const unCnt = path.join(fxUnsafe.root, 'un-cnt.txt');
    fs.writeFileSync(unVal, [
      'import fs from "node:fs";',
      'const f = ' + JSON.stringify(unCnt) + ';',
      'const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1;',
      'fs.writeFileSync(f, String(n), "utf8");',
      'process.exit(n >= 2 ? 127 : 0);',
    ].join('\n'), 'utf8');
    const unCfg = JSON.parse(fs.readFileSync(path.join(fxUnsafe.root, 'dispatch', 'seats.json'), 'utf8'));
    unCfg.paths.card_validator = [process.execPath, 'un-val.mjs'];
    unCfg.default_backends = ['sa', 'sb'];
    unCfg.seats = [
      cliSeat('sa', process.execPath, { argv: [colScript], identity: { kind: 'config', explicit_env: 'SA_MODEL' } }),
      cliSeat('sb', process.execPath, { argv: [colScript], identity: { kind: 'config', explicit_env: 'SB_MODEL' } }),
    ];
    fs.writeFileSync(path.join(fxUnsafe.root, 'dispatch', 'seats.json'), JSON.stringify(unCfg, null, 2), 'utf8');
    const unMf = path.join(fxUnsafe.root, 'ideas', 'cards', 'idea_01.manifest');
    fs.writeFileSync(unMf, '<!-- manifest schema=3 2026-11-24T00:00:00+08:00 brief=b sha=111111111111 status=OK -->\nvotes: sa\ncard_shas: sa=aaaaaaaaaaaa\n', 'utf8');
    fs.mkdirSync(path.join(fxUnsafe.root, 'ideas', 'cards', 'idea_01.sa.md'), { recursive: true });
    const rUn = runDispatch(fxUnsafe.root, ['run', 'ideas/briefs/idea_01.md'], { SA_MODEL: 'm1', SB_MODEL: 'm2' });
    assert.equal(rUn.rc, 2, '次座遇校验器不可用应退 2，实得 ' + rUn.rc + '：\n' + rUn.out);
    assert.ok(fs.existsSync(unMf), 'Verifier #61 1c：目标 card 为目录被拒绝时，emit 绝不得提前删除既有 manifest');
  });

  t('R3 P2-2：atomic-fs.writeFileExclusive 原子独占发布、遇 EEXIST 绝不覆写且拒绝符号链接', () => {
    const ws = tmpRoot('r3-p2-2-exclusive');
    const target = path.join(ws, 'paper-card.md');
    const res1 = atomicFsMod.writeFileExclusive(target, 'ORIGINAL_CONTENT\n');
    assert.deepEqual(res1, { written: true, existed: false }, '首次独占写入应返回 { written: true, existed: false }');
    assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL_CONTENT\n');

    // 二次写入同目标必须原子命中 EEXIST 返回 existed: true，绝不覆盖原内容且不遗留 .tmp
    const res2 = atomicFsMod.writeFileExclusive(target, 'CLOBBER_ATTEMPT\n');
    assert.deepEqual(res2, { written: false, existed: true }, '目标已存在时应返回 { written: false, existed: true }');
    assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL_CONTENT\n', 'EEXIST 绝不得覆写既有内容');
    const leftoverTmps = fs.readdirSync(ws).filter((f) => f.endsWith('.tmp'));
    assert.equal(leftoverTmps.length, 0, 'writeFileExclusive 结束后不得残留 .tmp 文件：' + JSON.stringify(leftoverTmps));

    // 目标为目录时必须抛错拒绝
    const dirTarget = path.join(ws, 'a-dir');
    fs.mkdirSync(dirTarget);
    assert.throws(() => atomicFsMod.writeFileExclusive(dirTarget, 'x'), /非普通文件|符号链接/);

    // 目标为符号链接时必须抛错拒绝且不改写指向目标
    const realOutside = path.join(ws, 'real-target.txt');
    const linkDest = path.join(ws, 'sym-dest.md');
    fs.writeFileSync(realOutside, 'SAFE_TARGET', 'utf8');
    let madeSym = false;
    try {
      fs.symlinkSync(realOutside, linkDest, 'file');
      madeSym = true;
    } catch { madeSym = false; }
    if (madeSym) {
      assert.throws(() => atomicFsMod.writeFileExclusive(linkDest, 'OVERWRITE'), /符号链接|非普通文件/);
      assert.equal(fs.readFileSync(realOutside, 'utf8'), 'SAFE_TARGET', '符号链接指向文件严禁被改动');
    }
  });

  // ── 17) Round-4 运行时回归（P1-2 writeAtomic 失败保 manifest / P2-1 wx 回退清理半成品 / P2-3 novelty --out 跨 ID 拦截）──
  console.log('── 17) Round-4 回归：P1-2 writeAtomic 失败保旧卡旧 manifest / P2-1 wx 回退清理 / P2-3 novelty --out 跨 ID 拦截');

  t('R4 P1-2：重跑时 writeAtomic(card) 抛错（如 Windows 文件占用 EBUSY）绝不得提前删除既有合法 manifest', () => {
    const fx = mkFixture('r4-p1-2-write-fail');
    const cardScript = path.join(fx.root, 'emit-r4-card.mjs');
    fs.writeFileSync(cardScript, [
      'const tag = process.env.CARD_TAG || "round1";',
      'process.stdout.write([',
      '  "独立评审摘要（" + tag + "）。",',
      '  "",',
      '  "```yaml",',
      '  "idea_id: idea_01",',
      '  "novelty:       { score: 4, reason: \\"机制清晰且与基线有明确结构差异（" + tag + "）。\\" }",',
      '  "feasibility:   { score: 4, reason: \\"实验规模可控，可在单机数小时内完成复现。\\" }",',
      '  "baseline_fit:  { score: 5, reason: \\"严格对齐既有基线评测口径与数据切分。\\" }",',
      '  "impl_cost:     { score: 4, reason: \\"改动集中在单一损失项，代码维护成本低。\\" }",',
      '  "expected_gain: { score: 4, reason: \\"预期超越两倍标准误噪声底并具统计显著性。\\" }",',
      '  "verdict: go",',
      '  "confidence: 0.88",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.default_backends = ['codex'];
    cfg.seats = [cliSeat('codex', process.execPath, { argv: [cardScript], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })];
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const r1 = runDispatch(fx.root, ['run', 'ideas/briefs/idea_01.md'], { CODEX_MODEL: 'gpt-5', CARD_TAG: 'round1' });
    assert.equal(r1.rc, 0, 'Round 1 正常出票应退 0：\n' + r1.out);
    const cardPath = path.join(fx.root, 'ideas', 'cards', 'idea_01.codex.md');
    const mfPath = path.join(fx.root, 'ideas', 'cards', 'idea_01.manifest');
    const cardBefore = fs.readFileSync(cardPath, 'utf8');
    const mfBefore = fs.readFileSync(mfPath, 'utf8');

    // 在隔离子进程中拦截 fs.renameSync 模拟目标卡写入 EBUSY 失败，验证旧卡与既有合法 manifest 均完整保留
    const probe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          'import { run } from ' + JSON.stringify(pathToFileURL(RUNMJS).href) + ';',
          'const targetCard = path.resolve(' + JSON.stringify(cardPath) + ');',
          'const origRename = fs.renameSync;',
          'fs.renameSync = (src, dest) => {',
          '  if (path.resolve(String(dest)) === targetCard) {',
          '    const e = new Error("EBUSY: resource busy or locked");',
          '    e.code = "EBUSY";',
          '    throw e;',
          '  }',
          '  return origRename.call(fs, src, dest);',
          '};',
          'let caughtCode = "";',
          'try {',
          '  await run({ root: ' + JSON.stringify(fx.root) + ', briefArg: "ideas/briefs/idea_01.md", noExitCode: true, captureOnly: true });',
          '} catch (err) {',
          '  caughtCode = String((err && err.code) || (err && err.message) || err);',
          '} finally {',
          '  fs.renameSync = origRename;',
          '}',
          'console.log(JSON.stringify({ caughtCode }));',
        ].join('\n'),
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, CODEX_MODEL: 'gpt-5', CARD_TAG: 'round2-blocked' },
      },
    );
    assert.equal(probe.status, 0, '隔离子进程应捕获预期异常并正常报告：' + probe.stderr);
    const parsed = JSON.parse(probe.stdout.trim());
    assert.equal(parsed.caughtCode, 'EBUSY', 'writeAtomic(card) 应抛出模拟的 EBUSY 错误');
    assert.equal(fs.readFileSync(cardPath, 'utf8'), cardBefore, 'R4 P1-2：writeAtomic 失败后旧卡必须完好保留');
    assert.ok(fs.existsSync(mfPath), 'R4 P1-2：writeAtomic 失败后既有合法 manifest 严禁被提前删除');
    assert.equal(fs.readFileSync(mfPath, 'utf8'), mfBefore, 'R4 P1-2：既有合法 manifest 内容必须保持不变');
    const strayTmps = fs.readdirSync(path.join(fx.root, 'ideas', 'cards')).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    assert.equal(strayTmps.length, 0, '失败清理后 cards/ 下不得残留 .tmp 或 .lock：' + JSON.stringify(strayTmps));
  });

  t('R4 P2-1：writeFileExclusive 在 wx 回退路径建文件后写盘失败时必须清理半成品文件且保留 EEXIST 语义', () => {
    const ws = tmpRoot('r4-p2-1-wx-cleanup');
    const targetFail = path.join(ws, 'partial-fail.md');
    const targetOk = path.join(ws, 'wx-ok.md');
    const targetExist = path.join(ws, 'wx-exist.md');
    fs.writeFileSync(targetExist, 'EXISTING_SAFE\n', 'utf8');

    const origLink = fs.linkSync;
    const origWriteFile = fs.writeFileSync;
    let failWriteOnFd = false;
    fs.linkSync = (src, dest) => {
      if (path.dirname(path.resolve(String(dest))) === path.resolve(ws)) {
        const e = new Error('EXDEV: cross-device link not permitted');
        e.code = 'EXDEV';
        throw e;
      }
      return origLink.call(fs, src, dest);
    };
    fs.writeFileSync = (fileOrFd, data, options) => {
      if (failWriteOnFd && typeof fileOrFd === 'number') {
        // 先写入部分字节模拟写到一半磁盘满（ENOSPC）
        origWriteFile.call(fs, fileOrFd, Buffer.from('TRUNCATED_HALF'));
        const e = new Error('ENOSPC: no space left on device');
        e.code = 'ENOSPC';
        throw e;
      }
      return origWriteFile.call(fs, fileOrFd, data, options);
    };

    try {
      // (a) wx 建文件后写入抛 ENOSPC → 必须关闭句柄、删除半成品文件并向外抛错
      failWriteOnFd = true;
      assert.throws(
        () => atomicFsMod.writeFileExclusive(targetFail, 'FULL_CONTENT_SHOULD_NOT_TRUNCATE\n'),
        (err) => Boolean(err && err.code === 'ENOSPC'),
        'wx 回退写入失败应向上抛出原错 ENOSPC',
      );
      assert.equal(fs.existsSync(targetFail), false, 'R4 P2-1：wx 回退建文件后写盘失败必须清理半成品目标文件');

      // (b) wx 回退遇已存在文件 → openSync(wx) 命中 EEXIST，返回 existed:true 且绝不破坏原文件
      failWriteOnFd = false;
      const exRes = atomicFsMod.writeFileExclusive(targetExist, 'CLOBBER\n');
      assert.deepEqual(exRes, { written: false, existed: true }, 'wx 回退命中已存在文件应返回 { written: false, existed: true }');
      assert.equal(fs.readFileSync(targetExist, 'utf8'), 'EXISTING_SAFE\n', 'wx 回退命中 EEXIST 绝不得改写原文件');

      // (c) wx 回退正常写盘成功
      const okRes = atomicFsMod.writeFileExclusive(targetOk, 'CLEAN_WX_WRITE\n');
      assert.deepEqual(okRes, { written: true, existed: false }, 'wx 回退正常写盘应返回 { written: true, existed: false }');
      assert.equal(fs.readFileSync(targetOk, 'utf8'), 'CLEAN_WX_WRITE\n');

      const leftovers = fs.readdirSync(ws).filter((f) => f.endsWith('.tmp'));
      assert.equal(leftovers.length, 0, 'wx 回退结束后不得残留 .tmp：' + JSON.stringify(leftovers));
    } finally {
      fs.linkSync = origLink;
      fs.writeFileSync = origWriteFile;
    }
  });

  t('R4 P2-3：runNovelty 显式 --out 指向另一 idea_* ID 时在起 Worker 前退 2 拦截，非 idea_* 自定义文件名仍正常放行', () => {
    const fx = mkFixture('r4-p2-3-novelty-out');
    const workerMarker = path.join(fx.root, 'worker-spawned.txt');
    const mockNov = path.join(fx.root, 'mock-nov-r4.mjs');
    fs.writeFileSync(mockNov, [
      'import fs from "node:fs";',
      'fs.writeFileSync(' + JSON.stringify(workerMarker) + ', "SPAWNED", "utf8");',
      'process.stdout.write([',
      '  "```yaml",',
      '  "idea_id: \\"idea_01\\"",',
      '  "duplication_risk: low",',
      '  "closest_works: []",',
      '  "note: \\"经 arXiv 与 Semantic Scholar 检索未发现直接前人工作。\\"",',
      '  "confidence: 0.85",',
      '  "```",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('claude', process.execPath, { argv: [mockNov], identity: { kind: 'config', explicit_env: 'CLAUDE_MODEL' } })];
    cfg.lineup = { novelty: { seat: 'claude', model: 'claude-sonnet-4-5' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // (a) --out papers/novelty/idea_02.md（与 idea_01 冲突）→ 起 Worker 前 fail-closed 退 2
    const rBad = runDispatch(fx.root, ['novelty', 'ideas/briefs/idea_01.md', '--out', 'papers/novelty/idea_02.md']);
    assert.equal(rBad.rc, 2, 'R4 P2-3：--out idea_02.md 用于 idea_01 必须退 2，实得 ' + rBad.rc + '：\n' + rBad.out);
    assert.ok(rBad.out.includes('idea_02') && rBad.out.includes('idea_01'), '诊断应指明冲突文件名与工单 ID：\n' + rBad.out);
    assert.equal(fs.existsSync(workerMarker), false, 'R4 P2-3：跨 ID --out 必须在启动任何 Worker 前拦截');
    assert.equal(fs.existsSync(path.join(fx.root, 'papers', 'novelty', 'idea_02.md')), false, '不得生成错位目标文件');

    // (b) --out papers/novelty/novelty-idea_02.md 同样拦截退 2
    const rBadPrefixed = runDispatch(fx.root, ['novelty', 'ideas/briefs/idea_01.md', '--out', 'papers/novelty/novelty-idea_02.md']);
    assert.equal(rBadPrefixed.rc, 2, 'R4 P2-3：--out novelty-idea_02.md 用于 idea_01 同样必须退 2，实得 ' + rBadPrefixed.rc + '：\n' + rBadPrefixed.out);
    assert.equal(fs.existsSync(workerMarker), false, 'R4 P2-3：novelty-idea_02.md 拦截同样不得启动 Worker');

    // (c) --out papers/novelty/custom-report.md（非 idea_* 自定义名）正常执行落盘，且独立 check-novelty 亦退 0
    const rOk = runDispatch(fx.root, ['novelty', 'ideas/briefs/idea_01.md', '--out', 'papers/novelty/custom-report.md']);
    assert.equal(rOk.rc, 0, 'R4 P2-3：非 idea_* 自定义文件名 --out custom-report.md 应正常放行退 0：\n' + rOk.out);
    assert.equal(fs.existsSync(workerMarker), true, '合法 --out 应正常启动 Worker 产出报告');
    const customOut = path.join(fx.root, 'papers', 'novelty', 'custom-report.md');
    assert.ok(fs.existsSync(customOut), '应生成 papers/novelty/custom-report.md');
    const rChk = runDispatch(fx.root, ['check-novelty', 'papers/novelty/custom-report.md']);
    assert.equal(rChk.rc, 0, '独立 check-novelty 校验 custom-report.md 应退 0：\n' + rChk.out);
  });

  // ── 18) Round-5 回归（P2-1 scout 落盘与 assemblePaperPool 共享 .cards.lock 串行化，--pool 零自死锁）──
  console.log('── 18) Round-5 回归：P2-1 scout 落盘与 pool 共享目录锁 .cards.lock 串行化且 --pool 零自死锁');

  await ta('R5 P2-1：持有 .cards.lock 时并发 assemblePaperPool 等待而非隔离空卡（dry 无锁放行），解锁后顺利入池；runScout({ pool: true }) 退 0 零自死锁', async () => {
    const wfMod = await import(pathToFileURL(path.join(SRC, 'lib', 'workflow.mjs')).href);
    const fileLockMod = await import(pathToFileURL(path.join(SRC, 'lib', 'file-lock.mjs')).href);

    const fx = mkFixture('r5-p2-1-cards-lock');
    const cardsDir = path.join(fx.root, 'papers', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    const cardsLock = path.join(cardsDir, '.cards.lock');
    const inprogCard = path.join(cardsDir, 'r5-inprog-2026.md');
    const fullCardText = [
      '<!-- meta role=scout seat=gemini model=gemini-2.5-pro ts=2026-11-24T00:00:00+08:00 -->',
      '```yaml',
      'paper_id: r5-inprog-2026',
      'title: "Serialized Card Publication Under Shared Directory Lock"',
      'venue: ICLR',
      'code_url: none',
      'abstract_zh: "验证在共享目录锁保护下，并发组池不会把正在写入中的空卡误判隔离进 rejected。"',
      'intro_key: "避免 wx 回退路径短暂暴露空文件被并发 pool 提前扫走。"',
      'relevance: "直接回归测试 Round-5 P2-1 修复闭环。"',
      '```',
      '',
    ].join('\n');

    // (1) 父进程持有 .cards.lock 并先创建 0 字节半成品卡，验证并发 assemblePaperPool 等待而不隔离，dry 模式无锁放行
    const acq = fileLockMod.acquireExclusiveLock(cardsLock);
    assert.equal(acq.ok, true, '前置：父进程获取 .cards.lock 应成功');
    let released = false;
    const releaseHold = () => {
      if (released) return;
      released = true;
      fileLockMod.releaseExclusiveLock(cardsLock, acq.nonce);
    };
    try {
      fs.writeFileSync(inprogCard, '', 'utf8');

      const poolChild = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          [
            'import { assemblePaperPool } from ' + JSON.stringify(pathToFileURL(path.join(SRC, 'lib', 'workflow.mjs')).href) + ';',
            'process.stdout.write("READY\\n");',
            'const res = assemblePaperPool(' + JSON.stringify(fx.root) + ', { cardsDir: "papers/cards", outFile: "papers/cards/_pool.md", dry: false });',
            'process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");',
          ].join('\n'),
        ],
        { cwd: fx.root, env: childEnv(fx.root), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let childOut = '';
      let childErr = '';
      let childExited = false;
      let readyResolve;
      const readyPromise = new Promise((resolve) => { readyResolve = resolve; });
      const exitPromise = new Promise((resolve) => {
        poolChild.on('close', (code) => {
          childExited = true;
          resolve(code);
        });
      });
      poolChild.stdout.setEncoding('utf8');
      poolChild.stderr.setEncoding('utf8');
      poolChild.stdout.on('data', (chunk) => {
        childOut += chunk;
        if (childOut.includes('READY\n')) readyResolve();
      });
      poolChild.stderr.on('data', (chunk) => { childErr += chunk; });

      await Promise.race([
        readyPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('并发 pool 子进程启动超时：' + childErr)), 10000)),
      ]);
      // 持续持锁 250ms，确认子进程真正阻塞等待 .cards.lock 且绝不隔离正在写入中的空卡
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(childExited, false, 'R5 P2-1：持有 .cards.lock 期间并发 assemblePaperPool 必须阻塞等待，不得提前结束');
      assert.equal(fs.existsSync(path.join(cardsDir, 'rejected')), false, 'R5 P2-1：持有 .cards.lock 期间绝不得将未写完空卡隔离至 rejected/');

      // dry: true 必须保持纯只读无锁：持锁期间立即可返回且不动 rejected/
      const dryRes = wfMod.assemblePaperPool(fx.root, { cardsDir: 'papers/cards', outFile: 'papers/cards/_pool.md', dry: true });
      assert.equal(dryRes.rc, 1, 'dry 模式读到空卡应立即返回 rc=1（不阻塞、不走锁超时 rc=2），实得：' + JSON.stringify(dryRes));
      assert.equal(fs.existsSync(path.join(cardsDir, 'rejected')), false, 'dry 模式绝不得创建 rejected/ 或移动文件');

      // 写完完整卡正文后释放 .cards.lock，并发 pool 应立即接手并将该卡干净入池
      fs.writeFileSync(inprogCard, fullCardText, 'utf8');
      releaseHold();

      const poolExitCode = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('释放 .cards.lock 后并发 pool 子进程未在预期内完成')), 10000)),
      ]);
      assert.equal(poolExitCode, 0, '并发 pool 子进程应退 0，stderr=' + childErr);
      const resLine = childOut.split(/\r?\n/).find((l) => l.startsWith('RESULT:'));
      assert.ok(resLine, '并发 pool 子进程应输出 RESULT JSON，实得：' + childOut);
      const poolRes = JSON.parse(resLine.slice('RESULT:'.length));
      assert.equal(poolRes.ok, true, '解锁后 assemblePaperPool 应完整验收该卡，实得：' + JSON.stringify(poolRes));
      assert.equal(poolRes.rc, 0);
      assert.equal(poolRes.validCount, 1);
      assert.equal(poolRes.rejectedCount, 0);
      assert.equal(fs.existsSync(inprogCard), true, '合格卡必须留在 papers/cards/');
      assert.equal(fs.existsSync(path.join(cardsDir, 'rejected')), false, '合格卡绝不得被隔离至 rejected/');
      const poolTxt1 = fs.readFileSync(path.join(cardsDir, '_pool.md'), 'utf8');
      assert.ok(poolTxt1.includes('r5-inprog-2026'), '_pool.md 应包含解锁后写完的文献卡');
      assert.equal(fs.existsSync(cardsLock), false, 'assemblePaperPool 完成后不得残留 .cards.lock');
    } finally {
      releaseHold();
    }

    // (2) runScout(..., { pool: true }) 退 0（零自死锁），且 runScout 落盘段自身同样遵守 .cards.lock 串行化
    const mockScout = path.join(fx.root, 'mock-r5-scout.mjs');
    fs.writeFileSync(mockScout, [
      'import fs from "node:fs";',
      'const slug = process.env.R5_CARD_SLUG || "r5-scout-pool-2026";',
      'process.stdout.write([',
      '  "=== CARD: " + slug + ".md ===",',
      '  "```yaml",',
      '  "paper_id: " + slug,',
      '  "title: \\"Scout Pool Zero Self-Deadlock Verification\\"",',
      '  "venue: NeurIPS",',
      '  "code_url: https://github.com/example/r5-scout-lock",',
      '  "abstract_zh: \\"验证 runScout 写卡完成后先释放目录锁，再调用 assemblePaperPool 绝不自死锁。\\"",',
      '  "intro_key: \\"锁粒度严格限定在落盘循环内，避免与 --pool 嵌套重入死锁。\\"",',
      '  "relevance: \\"回归覆盖 Round-5 P2-1 死锁守卫。\\"",',
      '  "```",',
      '].join("\\n") + "\\n");',
      'if (process.env.R5_WORKER_DONE_FLAG) {',
      '  fs.writeFileSync(process.env.R5_WORKER_DONE_FLAG, "DONE", "utf8");',
      '}',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('gemini', process.execPath, { argv: [mockScout, '-p', '{payload}'], identity: { kind: 'gemini', explicit_env: 'GEMINI_MODEL' } })];
    cfg.lineup = { scout: { seat: 'gemini', model: 'gemini-2.5-pro' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // (2a) 直接调用 runScout({ ..., pool: true }) 验证零自死锁且退出码 0
    const scoutRc = await runMod.runScout({
      root: fx.root,
      query: 'shared card directory lock',
      count: 1,
      pool: true,
      noExitCode: true,
      captureOnly: true,
    });
    assert.equal(scoutRc, 0, 'R5 P2-1：runScout(..., { pool: true }) 必须退 0（零自死锁），实得 ' + scoutRc);
    assert.ok(fs.existsSync(path.join(cardsDir, 'r5-scout-pool-2026.md')), 'runScout 应成功落盘 r5-scout-pool-2026.md');
    const poolTxt2 = fs.readFileSync(path.join(cardsDir, '_pool.md'), 'utf8');
    assert.ok(poolTxt2.includes('r5-inprog-2026') && poolTxt2.includes('r5-scout-pool-2026'), '刷新后的 _pool.md 应含新旧两张卡');
    assert.equal(fs.existsSync(cardsLock), false, 'runScout({ pool: true }) 结束后不得残留 .cards.lock');

    // (2b) 持锁期间验证 CLI scout --pool 落盘也会等待 .cards.lock，解锁后正常落盘并入池退 0
    const workerDoneFlag = path.join(fx.root, 'r5-worker-done.flag');
    const waitedCard = path.join(cardsDir, 'r5-scout-waited-2026.md');
    const acq2 = fileLockMod.acquireExclusiveLock(cardsLock);
    assert.equal(acq2.ok, true, '前置：第二次获取 .cards.lock 应成功');
    let released2 = false;
    const releaseHold2 = () => {
      if (released2) return;
      released2 = true;
      fileLockMod.releaseExclusiveLock(cardsLock, acq2.nonce);
    };
    try {
      const scoutChild = spawn(
        process.execPath,
        [BIN, 'scout', 'wait for cards lock', '1', '--pool'],
        {
          cwd: fx.root,
          env: childEnv(fx.root, { R5_CARD_SLUG: 'r5-scout-waited-2026', R5_WORKER_DONE_FLAG: workerDoneFlag }),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let sOut = '';
      let sExited = false;
      scoutChild.stdout.setEncoding('utf8');
      scoutChild.stderr.setEncoding('utf8');
      scoutChild.stdout.on('data', (d) => { sOut += d; });
      scoutChild.stderr.on('data', (d) => { sOut += d; });
      const sExitPromise = new Promise((resolve) => {
        scoutChild.on('close', (code) => {
          sExited = true;
          resolve(code);
        });
      });

      const waitDeadline = Date.now() + 10000;
      while (!fs.existsSync(workerDoneFlag) && !sExited && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(fs.existsSync(workerDoneFlag), true, 'mock scout 子进程应完成调研产出，输出：' + sOut);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(fs.existsSync(waitedCard), false, 'R5 P2-1：持有 .cards.lock 期间 runScout 不得提前写卡落盘');
      assert.equal(sExited, false, 'R5 P2-1：持有 .cards.lock 期间 scout 进程必须等待锁释放');

      releaseHold2();
      const sExitCode = await Promise.race([
        sExitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('解锁后 scout --pool 未完成：' + sOut)), 15000)),
      ]);
      assert.equal(sExitCode, 0, '解锁后 scout --pool 应退 0：\n' + sOut);
      assert.equal(fs.existsSync(waitedCard), true, '解锁后应落盘 r5-scout-waited-2026.md');
      const poolTxt3 = fs.readFileSync(path.join(cardsDir, '_pool.md'), 'utf8');
      assert.ok(poolTxt3.includes('r5-scout-waited-2026'), '_pool.md 应收录解锁后发布的文献卡');
      assert.equal(fs.existsSync(cardsLock), false, 'scout --pool 结束后不得残留 .cards.lock');
    } finally {
      releaseHold2();
    }
  });

  // ── 19) Round-6 回归（P2-3 scout 去重禁跟随仓外软链 / P2-4 scout --pool 保留 rc=2/3 与遥测 / cardsDir='.'）──
  console.log('── 19) Round-6 回归：P2-3 scout 去重禁读仓外软链 / P2-4 scout --pool 保留基础设施 rc=2/3 与遥测 / cardsDir="."');

  await ta('R6 P2-3 & Auditor P2-2：papers/cards/ 含指向仓外文件的软链时 runScout --dry 提示词绝不泄露仓外 title，且 cardsDir="." 保持相对路径 "."', async () => {
    const fx = mkFixture('r6-p2-3-scout-symlink');
    const outsideDir = tmpRoot('r6-p2-3-outside');
    const secretFile = path.join(outsideDir, 'secret-outside.md');
    fs.writeFileSync(secretFile, [
      '```yaml',
      'paper_id: secret-outside',
      'title: "SECRET_OUTSIDE_TITLE"',
      'venue: ICLR',
      '```',
      '',
    ].join('\n'), 'utf8');

    const cardsDir = path.join(fx.root, 'papers', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    fs.writeFileSync(path.join(cardsDir, 'visible-in-repo.md'), [
      '```yaml',
      'paper_id: visible-in-repo',
      'title: "VISIBLE_IN_REPO_TITLE"',
      'venue: NeurIPS',
      '```',
      '',
    ].join('\n'), 'utf8');

    const probePayloadFile = path.join(fx.root, 'scout-probe-payload.txt');
    const mockScoutProbe = path.join(fx.root, 'mock-r6-p2-3-scout.mjs');
    fs.writeFileSync(mockScoutProbe, [
      'import fs from "node:fs";',
      'const payload = fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(probePayloadFile) + ', payload, "utf8");',
      'process.stdout.write([',
      '  "=== CARD: visible-in-repo.md ===",',
      '  "```yaml",',
      '  "paper_id: visible-in-repo",',
      '  "title: \\"VISIBLE_IN_REPO_TITLE\\"",',
      '  "venue: NeurIPS",',
      '  "code_url: none",',
      '  "abstract_zh: \\"校验仓外软链标题不被注入 scout 提示词。\\"",',
      '  "intro_key: \\"仅扫描仓内普通文献卡文件。\\"",',
      '  "relevance: \\"回归测试 R6 P2-3。\\"",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('codex', process.execPath, { payload_position: 'stdin', argv: [mockScoutProbe], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } })];
    cfg.lineup = { scout: { seat: 'codex', model: 'gpt-5' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const captureScoutPayload = async (extraOpts = {}) => {
      try { fs.unlinkSync(probePayloadFile); } catch { /* ignore */ }
      const outLines = [];
      const rc = await runMod.runScout({
        root: fx.root,
        query: 'symlink leak regression',
        count: 1,
        dry: false,
        noExitCode: true,
        captureOnly: true,
        onOutput: (line) => outLines.push(line),
        ...extraOpts,
      });
      const capturedPayload = fs.existsSync(probePayloadFile) ? fs.readFileSync(probePayloadFile, 'utf8') : '';
      return { rc, payload: capturedPayload, output: outLines.join('\n') };
    };

    const linkCard = path.join(cardsDir, 'outside-link.md');
    let createdFileSymlink = false;
    try {
      fs.symlinkSync(secretFile, linkCard, 'file');
      createdFileSymlink = true;
    } catch { createdFileSymlink = false; }

    if (createdFileSymlink) {
      const rLink = await captureScoutPayload();
      assert.equal(rLink.rc, 0, 'R6 P2-3：runScout 遇仓外软链应安全忽略并退 0，实得 ' + rLink.rc);
      assert.ok(rLink.payload.includes('VISIBLE_IN_REPO_TITLE'), '合法仓内卡标题应正常注入去重提示词');
      assert.ok(!rLink.payload.includes('SECRET_OUTSIDE_TITLE'), 'R6 P2-3：runScout 提示词严禁泄露仓外软链目标的 SECRET_OUTSIDE_TITLE');
      fs.unlinkSync(linkCard);
    } else {
      // 无 file symlink 权限时（如非提权 Windows）：确定性同时验证 (a) Dirent 软链被跳过，(b) 即使 Dirent 伪装为文件但 realpath 越界也会被 readFileInsideRoot 拦截
      const fakeRegularEscape = path.join(cardsDir, 'escaped-realpath.md');
      fs.writeFileSync(fakeRegularEscape, 'title: "SECRET_OUTSIDE_TITLE"\n', 'utf8');
      const origReaddirSync = fs.readdirSync;
      const origRealpathSync = fs.realpathSync;
      try {
        fs.readdirSync = (p, opts) => {
          const res = origReaddirSync.call(fs, p, opts);
          if (path.resolve(String(p)) === path.resolve(cardsDir) && opts && opts.withFileTypes) {
            res.push({
              name: 'symlink-entry.md',
              isFile: () => false,
              isSymbolicLink: () => true,
            });
          }
          return res;
        };
        fs.realpathSync = (p, ...rest) => {
          if (path.resolve(String(p)) === path.resolve(fakeRegularEscape)) {
            return origRealpathSync.call(fs, secretFile, ...rest);
          }
          return origRealpathSync.call(fs, p, ...rest);
        };
        const rSim = await captureScoutPayload();
        assert.equal(rSim.rc, 0, 'R6 P2-3（确定性）：runScout 应退 0');
        assert.ok(rSim.payload.includes('VISIBLE_IN_REPO_TITLE'), '合法仓内卡应保留在提示词中');
        assert.ok(!rSim.payload.includes('SECRET_OUTSIDE_TITLE'), 'R6 P2-3（确定性）：软链 Dirent 与 realpath 越界文件均不得泄露 SECRET_OUTSIDE_TITLE');
        assert.ok(!rSim.payload.includes('symlink-entry'), 'R6 P2-3（确定性）：非普通文件 Dirent 必须被跳过');
      } finally {
        fs.readdirSync = origReaddirSync;
        fs.realpathSync = origRealpathSync;
        try { fs.unlinkSync(fakeRegularEscape); } catch { /* ignore */ }
      }
    }

    // Auditor P2-2：cardsDir 指向仓库根 "." 时，cardsRel 保持 "." 而非误回退 "papers/cards"
    const dotOutLines = [];
    const rDotRc = await runMod.runScout({
      root: fx.root,
      query: 'cardsDir dot regression',
      count: 1,
      cardsDir: '.',
      dry: true,
      noExitCode: true,
      captureOnly: true,
      onOutput: (line) => dotOutLines.push(line),
    });
    const rDotOutput = dotOutLines.join('\n');
    assert.equal(rDotRc, 0, 'Auditor P2-2：cardsDir="." 时 runScout --dry 应退 0');
    assert.ok(rDotOutput.includes('cards=.'), 'Auditor P2-2：cardsDir="." 时日志应展示 cards=. 而非 papers/cards，实得：\n' + rDotOutput);
  });

  await ta('R6 P2-4：runScout({ assemblePool: true }) 在拼池遇 rc=2（非法锁路径/锁超时）或 rc=3（基础设施写盘失败）时保留退出码并写入失败遥测；pool rc=1 文案与遥测准确', async () => {
    const fileLockMod = await import(pathToFileURL(path.join(SRC, 'lib', 'file-lock.mjs')).href);
    const fx = mkFixture('r6-p2-4-scout-pool-rc');
    const cardsDir = path.join(fx.root, 'papers', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });

    const mockScout = path.join(fx.root, 'mock-r6-scout.mjs');
    fs.writeFileSync(mockScout, [
      'const slug = process.env.R6_SLUG || "r6-card-a";',
      'process.stdout.write([',
      '  "=== CARD: " + slug + ".md ===",',
      '  "```yaml",',
      '  "paper_id: " + slug,',
      '  "title: \\"Round 6 Scout Pool Exit Code Preservation\\"",',
      '  "venue: ICLR",',
      '  "code_url: none",',
      '  "abstract_zh: \\"验证 scout --pool 在拼池阶段出现基础设施故障时完整保留 rc=2/3 并准确落盘遥测。\\"",',
      '  "intro_key: \\"区分内容降级 rc=1 与基础设施/锁超时 rc=2/3。\\"",',
      '  "relevance: \\"回归测试 Round-6 P2-4。\\"",',
      '  "```",',
      '].join("\\n") + "\\n");',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('gemini', process.execPath, { argv: [mockScout, '-p', '{payload}'], identity: { kind: 'gemini', explicit_env: 'GEMINI_MODEL' } })];
    cfg.lineup = { scout: { seat: 'gemini', model: 'gemini-2.5-pro' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const readLatestRun = () => {
      const telPath = path.join(fx.root, '.research-dispatch', 'telemetry.json');
      assert.equal(fs.existsSync(telPath), true, '应已生成 .research-dispatch/telemetry.json');
      const ledger = JSON.parse(fs.readFileSync(telPath, 'utf8'));
      assert.ok(Array.isArray(ledger.runs) && ledger.runs.length > 0, 'telemetry.json 应含运行记录');
      return ledger.runs[0];
    };

    // (1) outFile 指向 papers/cards/.cards.lock → 保留 rc=2（不降格为 rc=1），遥测记录 failed + rc=2 + 原因
    const prevSlug = process.env.R6_SLUG;
    try {
      process.env.R6_SLUG = 'r6-bad-out-card';
      const out1 = [];
      const rcBadOut = await runMod.runScout({
        root: fx.root,
        query: 'pool bad outFile rc2',
        count: 1,
        assemblePool: true,
        outFile: 'papers/cards/.cards.lock',
        noExitCode: true,
        captureOnly: true,
        onOutput: (line) => out1.push(line),
      });
      assert.equal(rcBadOut, 2, 'R6 P2-4：outFile=.cards.lock 必须保留 rc=2（绝不降格为 rc=1），实得 ' + rcBadOut);
      const out1Str = out1.join('\n');
      assert.ok(out1Str.includes('pool rc=2') && out1Str.includes('outFile 不能指向文献卡目录锁或其辅助文件'), out1Str);
      const run1 = readLatestRun();
      assert.equal(run1.status, 'failed', 'R6 P2-4：遥测 status 应为 failed');
      assert.equal(run1.rc, 2, 'R6 P2-4：遥测 rc 应为 2');
      assert.equal(run1.outputRel, 'papers/cards');
      assert.ok(run1.note.includes('pool failed (rc=2)') && run1.note.includes('.cards.lock'), 'R6 P2-4：遥测 note 应包含失败阶段与原因，实得：' + run1.note);

      // (2) 拼池阶段遭遇 .cards.lock 被占用导致 ELOCKTIMEOUT → 保留 rc=2 且遥测记录 failed + rc=2 + 超时原因
      process.env.R6_SLUG = 'r6-lock-timeout-card';
      const cardsLockAbs = path.join(cardsDir, '.cards.lock');
      let heldLock = null;
      let armedGrab = true;
      const origUnlinkSync = fs.unlinkSync;
      fs.unlinkSync = (p) => {
        origUnlinkSync.call(fs, p);
        if (armedGrab && path.resolve(String(p)) === path.resolve(cardsLockAbs)) {
          armedGrab = false;
          heldLock = fileLockMod.acquireExclusiveLock(cardsLockAbs, { timeoutMs: 200 });
        }
      };
      const out2 = [];
      let rcLockTimeout;
      try {
        rcLockTimeout = await runMod.runScout({
          root: fx.root,
          query: 'pool lock timeout rc2',
          count: 1,
          assemblePool: true,
          noExitCode: true,
          captureOnly: true,
          onOutput: (line) => out2.push(line),
        });
      } finally {
        fs.unlinkSync = origUnlinkSync;
        if (heldLock && heldLock.ok) {
          fileLockMod.releaseExclusiveLock(cardsLockAbs, heldLock.nonce);
        }
      }
      assert.equal(rcLockTimeout, 2, 'R6 P2-4：拼池阶段锁超时必须保留 rc=2（绝不降格为 rc=1），实得 ' + rcLockTimeout);
      const run2 = readLatestRun();
      assert.equal(run2.status, 'failed');
      assert.equal(run2.rc, 2);
      assert.ok(run2.note.includes('pool failed (rc=2)') && run2.note.includes('获取文献卡目录锁失败'), 'R6 P2-4：锁超时遥测 note 应记录失败原因，实得：' + run2.note);

      // (3) 拼池阶段：已存在目录目标在写前即被 Codex #3 拦截退 2；父路径为普通文件触发真实写盘基础设施异常 rc=3 并完整保留退出码与遥测
      process.env.R6_SLUG = 'r6-dir-rc2-card';
      const dirCollisionOut = path.join(fx.root, 'papers', 'pool-out-is-dir');
      fs.mkdirSync(dirCollisionOut, { recursive: true });
      const out3Dir = [];
      const rcDir2 = await runMod.runScout({
        root: fx.root,
        query: 'pool out dir rc2',
        count: 1,
        assemblePool: true,
        outFile: 'papers/pool-out-is-dir',
        noExitCode: true,
        captureOnly: true,
        onOutput: (line) => out3Dir.push(line),
      });
      assert.equal(rcDir2, 2, 'Codex #3：outFile 指向已存在目录必须前置拒写并保留 rc=2，实得 ' + rcDir2);
      const run3Dir = readLatestRun();
      assert.equal(run3Dir.status, 'failed');
      assert.equal(run3Dir.rc, 2);

      process.env.R6_SLUG = 'r6-infra-rc3-card';
      const fileParentOut = path.join(fx.root, 'papers', 'pool-parent-is-file');
      fs.writeFileSync(fileParentOut, 'not a dir\n', 'utf8');
      const out3 = [];
      const rcInfra3 = await runMod.runScout({
        root: fx.root,
        query: 'pool infra rc3',
        count: 1,
        assemblePool: true,
        outFile: 'papers/pool-parent-is-file/_pool.md',
        noExitCode: true,
        captureOnly: true,
        onOutput: (line) => out3.push(line),
      });
      assert.equal(rcInfra3, 3, 'R6 P2-4：拼池基础设施写盘异常必须保留 rc=3（绝不降格为 rc=1），实得 ' + rcInfra3);
      const run3 = readLatestRun();
      assert.equal(run3.status, 'failed');
      assert.equal(run3.rc, 3);
      assert.ok(run3.note.includes('pool failed (rc=3)'), 'R6 P2-4：rc=3 遥测 note 应包含失败阶段与原因，实得：' + run3.note);

      // (4) poolRc === 1（既有坏卡在拼池阶段被隔离，本轮 scout 本身 0 坏卡）→ 退 1 且输出/遥测明确体现 pool rc=1，不误导为“隔离不合格 0 张”
      process.env.R6_SLUG = 'r6-pool-rc1-card';
      fs.writeFileSync(path.join(cardsDir, 'preexisting-bad.md'), 'broken card\n', 'utf8');
      const out4 = [];
      const rcPool1 = await runMod.runScout({
        root: fx.root,
        query: 'pool rc1 message clarity',
        count: 1,
        assemblePool: true,
        noExitCode: true,
        captureOnly: true,
        onOutput: (line) => out4.push(line),
      });
      assert.equal(rcPool1, 1, 'R6 P2-4：拼池隔离既有坏卡应退 1');
      const out4Str = out4.join('\n');
      assert.ok(out4Str.includes('pool rc=1'), 'R6 P2-4：poolRc=1 输出应明确提示 pool rc=1：\n' + out4Str);
      assert.ok(!out4Str.includes('隔离不合格 0 张'), 'R6 P2-4：不得输出误导性的“隔离不合格 0 张”：\n' + out4Str);
      const run4 = readLatestRun();
      assert.equal(run4.status, 'partial');
      assert.equal(run4.rc, 1);
      assert.ok(run4.note.includes('pool rc=1'), 'R6 P2-4：poolRc=1 遥测 note 应包含 pool rc=1，实得：' + run4.note);
    } finally {
      if (prevSlug === undefined) delete process.env.R6_SLUG;
      else process.env.R6_SLUG = prevSlug;
    }
  });

  // ── 20) Round-7 回归（Codex P2-5：scout / diverge / novelty --dry 纯内存预演，零临时目录与零写盘，同时保持缺 CLI 退 2）──
  console.log('── 20) Round-7 回归：Codex P2-5 scout / diverge / novelty --dry 零临时目录创建与零 payload 写盘');

  t('Codex P2-5：scout / diverge / novelty --dry 不创建 rd-scout-* / rd-diverge-* / rd-novelty-* 临时目录或 payload 文件，且缺 CLI 仍退 2', () => {
    const fx = mkFixture('r7-codex-p2-5-dry-zero-tmp');
    const watchedTmp = tmpRoot('r7-watched-empty-tmp');
    const nonexistentTmp = path.join(watchedTmp, 'never-created-subdir');

    fs.mkdirSync(path.join(fx.root, 'papers', 'cards'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.root, 'papers', 'cards', '_pool.md'),
      '<!-- _pool assembled by research-dispatch · valid=1/1 -->\n\n```yaml\npaper_id: p-dry\ntitle: "Dry Pool Paper"\n```\n',
      'utf8',
    );
    fs.mkdirSync(path.join(fx.root, 'ideas', 'dry-topic', 'briefs'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.root, 'ideas', 'dry-topic', 'briefs', 'idea_01.md'),
      '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Baseline\nAcc 80%\n### Idea\n**ID**: idea_01\n**一句话**: 干跑零落盘测试\n',
      'utf8',
    );

    const writeSeats = (cmdPath) => {
      const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
      cfg.seats = [
        cliSeat('codex', cmdPath, { argv: ['-e', 'console.log("ok")', '{payload}'], identity: { kind: 'config', explicit_env: 'CODEX_MODEL' } }),
      ];
      cfg.lineup = {
        scout: { seat: 'codex', model: 'gpt-5' },
        diverge: { seat: 'codex', model: 'gpt-5', count: 3, use_dead_ends: false },
        novelty: { seat: 'codex', model: 'gpt-5' },
      };
      fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');
    };

    const cmds = [
      ['scout', 'dry zero tmp test', '2', '--dry'],
      ['diverge', 'dry zero tmp dir', '3', '--topic', 'dry-topic', '--no-baseline', '--dry'],
      ['novelty', 'idea_01', '--topic', 'dry-topic', '--dry'],
    ];

    // (1) CLI 存在 + TMP 指向受监控空目录 / 不存在目录 → 全部退 0，且零临时目录与零文件创建
    writeSeats(process.execPath);
    for (const tmpTarget of [watchedTmp, nonexistentTmp]) {
      const envOverride = { TMP: tmpTarget, TEMP: tmpTarget, TMPDIR: tmpTarget };
      for (const argv of cmds) {
        const r = runDispatch(fx.root, argv, envOverride);
        assert.equal(r.rc, 0, 'Codex P2-5：' + argv[0] + ' --dry 在 CLI 存在时应退 0（tmp=' + tmpTarget + '），实得 ' + r.rc + '：\n' + r.out);
        assert.deepEqual(fs.readdirSync(watchedTmp), [], 'Codex P2-5：' + argv[0] + ' --dry 不得在 TMP 下创建任何目录或文件');
        assert.equal(fs.existsSync(nonexistentTmp), false, 'Codex P2-5：' + argv[0] + ' --dry 不得创建不存在的 TMP 目录');
      }
    }

    // (2) Design Contract #5：目标 CLI 缺失时，--dry 仍须退 2，且同样不得创建任何临时目录/文件
    writeSeats('definitely-missing-cli-r7-p2-5-99999');
    const missEnv = { TMP: nonexistentTmp, TEMP: nonexistentTmp, TMPDIR: nonexistentTmp };
    for (const argv of cmds) {
      const rMiss = runDispatch(fx.root, argv, missEnv);
      assert.equal(rMiss.rc, 2, 'Codex P2-5 & Contract #5：' + argv[0] + ' --dry 在 CLI 缺失时仍须退 2，实得 ' + rMiss.rc + '：\n' + rMiss.out);
      assert.deepEqual(fs.readdirSync(watchedTmp), [], 'Codex P2-5：缺 CLI 退 2 时同样不得在 TMP 下创建任何文件/目录');
      assert.equal(fs.existsSync(nonexistentTmp), false, 'Codex P2-5：缺 CLI 退 2 时不得创建不存在的 TMP 目录');
    }
  });

  // ── 21) Round-8 回归（Auditor #4：normalizeCardSlug 剥离前导/尾随点号，与 assemblePaperPool 口径完全对齐）──
  console.log('── 21) Round-8 回归：Auditor #4 normalizeCardSlug 剥离前导/尾随点号与 assemblePaperPool 收录口径对齐');

  await ta('Auditor #4：splitScoutOutputCards 剥离 .net-2025.md / .cards.lock.md 前导点号；runScout({ assemblePool: true }) 杜绝点文件落盘且合法卡完整入池', async () => {
    const mkYamlCard = (pid, title) => [
      '```yaml',
      'paper_id: ' + pid,
      'title: "' + title + '"',
      'venue: ICLR',
      'code_url: none',
      'abstract_zh: "用于验证文献卡前导点号规范化后落盘文件名绝不以点开头，并与组池过滤器完全一致。"',
      'intro_key: "避免隐藏点文件或 .cards.lock.md 混入文献卡目录导致静默丢卡或撞锁。"',
      'relevance: "直接回归验证 Round-6 Auditor #4 修复。"',
      '```',
    ].join('\n');

    // (1) splitScoutOutputCards 直接验证前导/尾随点号与 _POOL 规范化
    const splitDot = runMod.splitScoutOutputCards([
      '=== CARD: .net-2025.md ===',
      mkYamlCard('.net-2025', 'Dot Prefixed Paper'),
      '',
      '=== CARD: .cards.lock.md ===',
      mkYamlCard('.cards.lock', 'Lock Lookalike Card'),
      '',
      '=== CARD: ._POOL.md ===',
      mkYamlCard('._POOL', 'Pool Lookalike Card'),
      '',
      '=== CARD: ...md ===',
      mkYamlCard('...', 'Only Dots Card'),
    ].join('\n'));
    assert.equal(splitDot.length, 4);
    assert.equal(splitDot[0].slug, 'net-2025', 'Auditor #4：.net-2025.md / paper_id: .net-2025 必须剥离前导点号得 net-2025');
    assert.equal(splitDot[1].slug, 'cards.lock', 'Auditor #4：.cards.lock.md 必须剥离前导点号得 cards.lock');
    assert.equal(splitDot[2].slug, 'scout-card-3', 'Auditor #4：._POOL.md 剥离前导点后命中大小写无关 _pool 保留名应回退 scout-card-3');
    assert.equal(splitDot[3].slug, 'scout-card-4', 'Auditor #4：纯点号 ...md 应回退 scout-card-4');
    assert.ok(splitDot.every((c) => !c.slug.startsWith('.')), 'Auditor #4：切卡 slug 绝不得以 . 开头');

    // 无 === CARD: === 标记时（直接提取 paper_id 回退 normalizeCardSlug）同样剥离前导点号
    const splitNoMarker = runMod.splitScoutOutputCards(mkYamlCard('.net-2025', 'Bare Fenced Dot Paper'));
    assert.equal(splitNoMarker.length, 1);
    assert.equal(splitNoMarker[0].slug, 'net-2025', 'Auditor #4：无 CARD 标记的 paper_id: .net-2025 同样必须剥离前导点号');

    // (2) 端到端 runScout({ assemblePool: true }) 验证：
    const fx = mkFixture('r8-auditor4-dot-slug');
    const mockDotScout = path.join(fx.root, 'mock-r8-dot-scout.mjs');
    fs.writeFileSync(mockDotScout, [
      'import fs from "node:fs";',
      'const payloadPath = process.env.R8_SCOUT_OUTPUT_FILE;',
      'process.stdout.write(fs.readFileSync(payloadPath, "utf8"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'dispatch', 'seats.json'), 'utf8'));
    cfg.seats = [cliSeat('gemini', process.execPath, { argv: [mockDotScout, '-p', '{payload}'], identity: { kind: 'gemini', explicit_env: 'GEMINI_MODEL' } })];
    cfg.lineup = { scout: { seat: 'gemini', model: 'gemini-2.5-pro' } };
    fs.writeFileSync(path.join(fx.root, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const prevOutEnv = process.env.R8_SCOUT_OUTPUT_FILE;
    try {
      // (2a) CARD 标题带前导点（.net-2025.md 与 .cards.lock.md），卡内 paper_id 合法（net-2025 与 cards.lock）→ rc=0 落盘并完整入池
      const okPayloadPath = path.join(fx.root, 'r8-ok-out.md');
      fs.writeFileSync(okPayloadPath, [
        '=== CARD: .net-2025.md ===',
        mkYamlCard('net-2025', 'Normalized Net 2025 Paper'),
        '',
        '=== CARD: .cards.lock.md ===',
        mkYamlCard('cards.lock', 'Normalized Cards Lock Title Paper'),
        '',
      ].join('\n'), 'utf8');
      process.env.R8_SCOUT_OUTPUT_FILE = okPayloadPath;
      const rcOk = await runMod.runScout({
        root: fx.root,
        query: 'dot slug valid pool test',
        count: 2,
        cardsDir: 'papers/cards-ok',
        assemblePool: true,
        noExitCode: true,
        captureOnly: true,
      });
      assert.equal(rcOk, 0, 'Auditor #4：前导点 CARD 标题配规范 paper_id 经 runScout({ assemblePool: true }) 必须退 0，实得 ' + rcOk);
      const okCardsDir = path.join(fx.root, 'papers', 'cards-ok');
      const okNames = fs.readdirSync(okCardsDir);
      assert.ok(okNames.includes('net-2025.md') && okNames.includes('cards.lock.md'), '合格卡应以无前导点文件名落盘：' + JSON.stringify(okNames));
      assert.ok(!okNames.some((n) => n.startsWith('.')), '文献卡目录绝不得残留点文件：' + JSON.stringify(okNames));
      const okPoolTxt = fs.readFileSync(path.join(okCardsDir, '_pool.md'), 'utf8');
      assert.ok(okPoolTxt.includes('paper_id: net-2025') && okPoolTxt.includes('paper_id: cards.lock'), '_pool.md 必须完整收录两张卡');

      // (2b) 卡内 paper_id 自身带前导点（.net-2025 / .cards.lock）→ 不再骗过 checkPaperCard 落盘点文件，而是规范化为非点名隔离至 rejected/，不触发 pool rc=2
      const dotPidPayloadPath = path.join(fx.root, 'r8-dot-pid-out.md');
      fs.writeFileSync(dotPidPayloadPath, [
        '=== CARD: .net-2025.md ===',
        mkYamlCard('.net-2025', 'Leading Dot Paper ID'),
        '',
        '=== CARD: .cards.lock.md ===',
        mkYamlCard('.cards.lock', 'Leading Dot Lock Paper ID'),
        '',
        '=== CARD: clean-2025.md ===',
        mkYamlCard('clean-2025', 'Clean Companion Paper'),
        '',
      ].join('\n'), 'utf8');
      process.env.R8_SCOUT_OUTPUT_FILE = dotPidPayloadPath;
      const rcMixed = await runMod.runScout({
        root: fx.root,
        query: 'dot paper_id quarantine test',
        count: 3,
        cardsDir: 'papers/cards-mixed',
        assemblePool: true,
        noExitCode: true,
        captureOnly: true,
      });
      assert.equal(rcMixed, 1, 'Auditor #4：非法前导点 paper_id 应被隔离（整体退 1 而非写入点文件或触发 pool rc=2），实得 ' + rcMixed);
      const mixCardsDir = path.join(fx.root, 'papers', 'cards-mixed');
      const mixNames = fs.readdirSync(mixCardsDir);
      assert.ok(!mixNames.some((n) => n.startsWith('.')), 'Auditor #4：papers/cards-mixed 下绝不得落地 .net-2025.md 或 .cards.lock.md：' + JSON.stringify(mixNames));
      assert.ok(mixNames.includes('clean-2025.md'), '同批合格卡必须正常落盘');
      const mixRejNames = fs.readdirSync(path.join(mixCardsDir, 'rejected'));
      assert.ok(mixRejNames.includes('net-2025.md') && mixRejNames.includes('cards.lock.md'), '隔离件应使用无前导点文件名：' + JSON.stringify(mixRejNames));
      const mixPoolTxt = fs.readFileSync(path.join(mixCardsDir, '_pool.md'), 'utf8');
      assert.ok(mixPoolTxt.includes('paper_id: clean-2025'), '同批合格卡必须完整收录进 _pool.md');
    } finally {
      if (prevOutEnv === undefined) delete process.env.R8_SCOUT_OUTPUT_FILE;
      else process.env.R8_SCOUT_OUTPUT_FILE = prevOutEnv;
    }
  });
} finally {
  for (const d of TMP_ROOTS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } }
}

console.log();
if (fails > 0) { console.log('✗ ' + fails + '/' + checks + ' 条断言失守 —— 派工层不可信'); process.exit(1); }
console.log('全部 ' + checks + ' 条断言通过（派工层 run.mjs，零联网零模型，工作树未动）');
