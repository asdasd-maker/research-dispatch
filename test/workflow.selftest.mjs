// v2.0.0 全链路纯 Node 科研工作流引擎端到端自检（零外部网络、零 Python/Bash、不碰工作树）。
//
//   node plugin/research-dispatch/test/workflow.selftest.mjs
//
// 重点覆盖：
//   1. 仓外临时沙箱物理隔离：项目根放含哨兵密语的 AGENTS.md / CLAUDE.md，实测 Worker cwd 位于 os.tmpdir()，
//      向上遍历文件系统根全路径 0 命中项目指令，且执行完毕自动清理临时沙箱目录。
//   2. Agent 与模型全自由编排：同 Agent 多票（codex:m1,codex:m2 → codex1.md + codex2.md 不互踩、dsh 多票 patch 隔离）、
//      跨 Agent 同模型默认 rc=0 / status=OK / shared_models 留痕不毁票、显式 require_unique_models:true 严格拦截。
//   3. DSH 作用域隔离：存在 ~/.dsh/profiles/desktop/cordis.patch.yml 时，普通 CLI 严格以项目 dispatch/seats.json
//      为唯一真源；仅显式开启 DSH_DISPATCH_USE_PATCH=1 或宿主 useDshPatch:true 时读取面板补丁且不改写磁盘 seats.json。
//   4. S0→S6 全链路纯 Node 子命令闭环：init → agents → lineup → check-paper & pool → repro-watch →
//      diverge（挂载 ≤60 行截断 dead-ends.md，跑非 kimi 执行器 claude，防 meta 注入）→ briefs（ideas/<topic>/ 命名空间 +
//      拦跨条引用 + 2σ 收益门槛 + .superseded 归档）→ plan & run → summary（生成 _summary.md）& status（含孤儿未跑工单）→
//      check-novelty → pilot-stats（McNemar 2σ MDE + 合规子集同题配对防幸存者偏差）→
//      check-contract --record（5 列 CHANGELOG.md、拦空消融表、CRLF/LF 同哈希、v1→v2 版本链与 --re-record --reason）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const BIN = path.join(SRC, 'bin', 'dispatch.mjs');

const ft = await import(pathToFileURL(path.join(SRC, 'lib', 'flow-tools.mjs')).href);
const wf = await import(pathToFileURL(path.join(SRC, 'lib', 'workflow.mjs')).href);
const ps = await import(pathToFileURL(path.join(SRC, 'lib', 'pilot-stats.mjs')).href);
const val = await import(pathToFileURL(path.join(SRC, 'lib', 'validators.mjs')).href);
const runMod = await import(pathToFileURL(path.join(SRC, 'lib', 'run.mjs')).href);
const { buildDshModelOverrideFiles } = runMod;
const tel = await import(pathToFileURL(path.join(SRC, 'lib', 'telemetry.mjs')).href);

let checks = 0;
let fails = 0;
const ok = (m) => { checks++; console.log('  \x1b[32m✓\x1b[0m ' + m); };
const bad = (m) => { checks++; fails++; console.log('  \x1b[31m✗\x1b[0m ' + m); };
const t = (name, fn) => { try { fn(); ok(name); } catch (e) { bad(name + ' —— ' + ((e && e.message) || e)); } };
const ta = async (name, fn) => { try { await fn(); ok(name); } catch (e) { bad(name + ' —— ' + ((e && e.message) || e)); } };

const TMP_DIRS = [];
function mkTmp(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-wf-' + tag + '-'));
  TMP_DIRS.push(d);
  return d;
}

function cleanEnv(root, extra = {}) {
  const env = { ...process.env };
  for (const k of [
    'DSH_DISPATCH_BASH', 'RESEARCH_DISPATCH_BASH', 'DSH_DISPATCH_ROOT',
    'DSH_DISPATCH_CONFIG', 'DSH_DISPATCH_SETTINGS', 'DSH_DISPATCH_USE_PATCH',
    'RESEARCH_DISPATCH_DIAG', 'BACKENDS', 'REVIEW_LINEUP', 'DRY', 'CALIBRATION',
    'API_VOTES', 'ALLOW_DOOMED_PLAN', 'REQUIRE_UNIQUE_MODELS', 'CODEX_MODEL',
    'CLAUDE_MODEL', 'AGY_MODEL', 'AGY_CFG', 'AGY_MODELS_CACHE', 'GEMINI_MODEL', 'DSH_MODEL', 'API_MODEL', 'OPENAI_BASE_URL',
    'OPENAI_API_KEY', 'DIVERGE_CMD', 'DIVERGE_MODEL', 'BASELINE', 'DEAD_ENDS', 'NO_DEAD_ENDS', 'TOPIC',
  ]) {
    delete env[k];
  }
  const fakeHome = extra.__fakeHome || path.join(root, '.wf-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const copyExtra = { ...extra };
  delete copyExtra.__fakeHome;
  Object.assign(env, {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    DSH_HOME: path.join(fakeHome, '.dsh'),
    AGY_SKIP_LIVE_MODELS: '1',
    ...copyExtra,
  });
  for (const k of Object.keys(env)) {
    if (env[k] === undefined || env[k] === null) delete env[k];
  }
  return env;
}

function runCli(cwd, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv(cwd, extraEnv),
    timeout: 60000,
    windowsHide: true,
  });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: (r.stdout || '') + (r.stderr || '') };
}

function runCliAsync(cwd, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: cleanEnv(cwd, extraEnv),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (rc) => resolve({ rc, stdout, stderr, out: stdout + stderr }));
  });
}

function validReviewCard(ideaId, verdict = 'go', tagNote = '') {
  return [
    '独立审阅评述：锚点对齐清晰。' + tagNote,
    '',
    '```yaml',
    'idea_id: ' + ideaId,
    'novelty:',
    '  score: 4',
    '  reason: "针对验证段与直觉段优势解耦给出明确反事实梯度项，区别于常规温度缩放。"',
    'feasibility:',
    '  score: 4',
    '  reason: "单机 40 步先导实验即可跑出配对差值与 2σ MDE，工程改动集中在损失函数。"',
    'baseline_fit:',
    '  score: 5',
    '  reason: "严格对齐基线 78.4%±0.3% 的同题评测协议与超参。"',
    'impl_cost:',
    '  score: 4',
    '  reason: "仅新增约 35 行配对优势掩码计算，无需额外采样器。"',
    'expected_gain:',
    '  score: 4',
    '  reason: "预期 +1.5% 超过 2σ 最小可检出效应（0.6%），具备可证伪统计功效。"',
    'verdict: ' + verdict,
    'kill_reason: ' + (verdict === 'kill' ? '"与既有优势归一化等价，无独立梯度贡献。"' : 'null'),
    'confidence: 0.85',
    'missing_info: []',
    '```',
    '',
  ].join('\n');
}

function startMockChatServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const out = handler(parsed, req);
          res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out.json));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(e) }));
        }
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
    srv.on('error', reject);
  });
}

try {
  // ══════════════════════════════════════════════════════════════════════════
  // 1) 仓外临时沙箱物理隔离实证（防 Worker 向上遍历偷看项目根 AGENTS.md / CLAUDE.md）
  // ══════════════════════════════════════════════════════════════════════════
  console.log('── 1) 仓外临时沙箱物理隔离（os.tmpdir() 越仓防偷看 + 自动清理）');
  t('Worker 子进程 cwd 位于 os.tmpdir()，向上遍历至磁盘根无法读到项目根 AGENTS.md/CLAUDE.md，且跑完清理沙箱', () => {
    const isoWs = mkTmp('sandbox-isolation');
    const SENTINEL = 'SENTINEL_ROOT_SECRET_DO_NOT_LEAK_9918';
    fs.writeFileSync(path.join(isoWs, 'AGENTS.md'), '# Root Host Instructions\n' + SENTINEL + '\n', 'utf8');
    fs.writeFileSync(path.join(isoWs, 'CLAUDE.md'), '@AGENTS.md\n' + SENTINEL + '\n', 'utf8');
    fs.mkdirSync(path.join(isoWs, 'dispatch'), { recursive: true });
    fs.mkdirSync(path.join(isoWs, 'ideas', 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(isoWs, 'ideas', 'cards'), { recursive: true });

    const probeOut = path.join(isoWs, 'worker-probe.json');
    const workerScript = path.join(isoWs, 'spy-worker.mjs');
    fs.writeFileSync(workerScript, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const cwd = process.cwd();',
      'const foundFiles = [];',
      'let leaked = false;',
      'let cur = cwd;',
      'while (true) {',
      '  for (const name of ["AGENTS.md", "CLAUDE.md"]) {',
      '    const p = path.join(cur, name);',
      '    if (fs.existsSync(p)) {',
      '      const txt = fs.readFileSync(p, "utf8");',
      '      foundFiles.push(p);',
      '      if (txt.includes(' + JSON.stringify(SENTINEL) + ')) leaked = true;',
      '    }',
      '  }',
      '  const parent = path.dirname(cur);',
      '  if (parent === cur) break;',
      '  cur = parent;',
      '}',
      'fs.writeFileSync(' + JSON.stringify(probeOut) + ', JSON.stringify({ cwd, foundFiles, leaked }), "utf8");',
      'if (leaked) { console.error("LEAKED PROJECT AGENTS/CLAUDE!"); process.exit(19); }',
      'process.stdout.write(' + JSON.stringify(validReviewCard('idea_iso', 'go')) + ');',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(isoWs, 'ideas', 'briefs', 'idea_iso.md'), [
      '<!-- meta role=brief idea=idea_iso anchor=none -->',
      '### Baseline',
      'ResNet-50 Top-1 = 78.4% (±0.3%)',
      '### Idea',
      '**ID**: idea_iso',
      '验证仓外沙箱物理隔离。',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(isoWs, 'dispatch', 'seats.json'), JSON.stringify({
      version: 2,
      paths: { cards_dir: 'ideas/cards', require_anchor: false },
      default_backends: ['codex'],
      seats: [{
        id: 'codex',
        kind: 'cli',
        enabled: true,
        command: process.execPath,
        argv: [workerScript],
        payload_position: 'stdin',
        output: 'stdout',
        identity: { kind: 'config', explicit_env: 'CODEX_MODEL' },
      }],
    }, null, 2), 'utf8');

    const res = runCli(isoWs, ['run', 'ideas/briefs/idea_iso.md'], { CODEX_MODEL: 'gpt-5-codex' });
    assert.equal(res.rc, 0, '沙箱评审应退 0，实得 ' + res.rc + '：\n' + res.out);
    assert.ok(fs.existsSync(probeOut), 'spy-worker 应写出探测结果');
    const probe = JSON.parse(fs.readFileSync(probeOut, 'utf8'));
    const normCwd = path.resolve(probe.cwd).toLowerCase();
    const normRoot = path.resolve(isoWs).toLowerCase();
    const normTmp = path.resolve(os.tmpdir()).toLowerCase();
    assert.ok(normCwd.startsWith(normTmp), 'Worker cwd 必须位于 os.tmpdir() 内，实得：' + probe.cwd);
    assert.ok(!normCwd.startsWith(normRoot), 'Worker cwd 严禁落在项目目录树内，实得：' + probe.cwd);
    assert.equal(probe.leaked, false, '向上遍历绝不能读到项目根哨兵指令');
    assert.equal(fs.existsSync(probe.cwd), false, 'run 结束后仓外临时沙箱目录应已被自动清理：' + probe.cwd);
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2) Agent 与模型全自由编排（同 Agent 多票不覆盖 + 跨 Agent 同模型默认放行 + 严格模式可开）
  // ══════════════════════════════════════════════════════════════════════════
  console.log('── 2) Agent 与模型自由编排（同 Agent 多票 + 跨 Agent 同模型留痕 + 严格策略）');
  await ta('lineup 写盘 → 同 Agent 双票 (codex:m1,codex:m2) 产出 codex1.md + codex2.md 零互踩；跨 Agent 同模型记 shared_models；strict 模式拦截', async () => {
    const freeWs = mkTmp('free-orchestration');
    fs.mkdirSync(path.join(freeWs, 'dispatch'), { recursive: true });
    fs.mkdirSync(path.join(freeWs, 'ideas', 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(freeWs, 'ideas', 'cards'), { recursive: true });

    const multiWorker = path.join(freeWs, 'multi-codex.mjs');
    fs.writeFileSync(multiWorker, [
      'const m = process.env.CODEX_MODEL || "unset";',
      'process.stdout.write(' + JSON.stringify(validReviewCard('idea_free', 'go', ' [m=')) + '.replace("[m=", "[m=" + m + "]"));',
    ].join('\n'), 'utf8');

    const srv = await startMockChatServer((body) => ({
      json: {
        model: body.model || 'openai/gpt-5',
        choices: [{ message: { content: validReviewCard('idea_free', 'revise', ' [api]') } }],
      },
    }));

    try {
      fs.writeFileSync(path.join(freeWs, 'dispatch', 'seats.json'), JSON.stringify({
        version: 2,
        policy: { require_unique_models: false },
        paths: { cards_dir: 'ideas/cards', require_anchor: false },
        default_backends: ['codex'],
        seats: [
          {
            id: 'codex',
            kind: 'cli',
            enabled: true,
            command: process.execPath,
            argv: [multiWorker],
            payload_position: 'stdin',
            output: 'stdout',
            optional_args: [{ env: 'CODEX_MODEL', argv: ['-m', '{env}'] }],
            identity: { kind: 'config', explicit_env: 'CODEX_MODEL' },
          },
          {
            id: 'api',
            kind: 'api',
            enabled: true,
            base_env_default: 'OPENAI_BASE_URL',
            key_env_default: 'OPENAI_API_KEY',
            model: { env: 'API_MODEL', default: 'openai/gpt-5' },
            votes: { env: 'API_VOTES', default: 1 },
            temperature: { env: 'API_TEMPERATURE', default: '0.3' },
            identity: { kind: 'api' },
          },
        ],
      }, null, 2), 'utf8');

      fs.writeFileSync(path.join(freeWs, 'ideas', 'briefs', 'idea_free.md'), [
        '<!-- meta role=brief idea=idea_free anchor=none -->',
        '### Baseline',
        'Acc = 78.4% (±0.3%)',
        '### Idea',
        '**ID**: idea_free',
        '自由编排测试工单。',
      ].join('\n'), 'utf8');

      // 2a) lineup --review codex:model-alpha,codex:model-beta 持久化并派发双槽位
      const lr = runCli(freeWs, ['lineup', '--review', 'codex:model-alpha,codex:model-beta', '--diverge', 'codex:model-div']);
      assert.equal(lr.rc, 0, 'lineup 设置同 Agent 双票应退 0：\n' + lr.out);
      const savedSeats = JSON.parse(fs.readFileSync(path.join(freeWs, 'dispatch', 'seats.json'), 'utf8'));
      assert.equal(savedSeats.lineup.review.length, 2);
      assert.equal(savedSeats.lineup.diverge.seat, 'codex');

      const rMulti = runCli(freeWs, ['run', 'ideas/briefs/idea_free.md']);
      assert.equal(rMulti.rc, 0, '同 Agent 双不同模型票应退 0：\n' + rMulti.out);
      const c1 = path.join(freeWs, 'ideas', 'cards', 'idea_free.codex1.md');
      const c2 = path.join(freeWs, 'ideas', 'cards', 'idea_free.codex2.md');
      assert.ok(fs.existsSync(c1) && fs.existsSync(c2), '必须分别落盘 codex1.md 与 codex2.md 不互踩');
      assert.ok(fs.readFileSync(c1, 'utf8').includes('model=model-alpha-explicit'));
      assert.ok(fs.readFileSync(c2, 'utf8').includes('model=model-beta-explicit'));
      const mMulti = fs.readFileSync(path.join(freeWs, 'ideas', 'cards', 'idea_free.manifest'), 'utf8');
      assert.ok(mMulti.includes('status=OK') && mMulti.includes('votes: codex1 codex2'), mMulti);

      // 2b) DSH 多票临时补丁文件 slotTag 隔离 + <provider>/ 前缀剥除校验
      const dshTmp = mkTmp('dsh-slots');
      const basePatch = path.join(dshTmp, 'base.patch.yml');
      fs.writeFileSync(basePatch, 'plugins:\n  agent-tools:\n    disabled: true\n', 'utf8');
      const ov1 = buildDshModelOverrideFiles(dshTmp, basePatch, 'cline-pass/qwen3.8-max', 'dsh1');
      const ov2 = buildDshModelOverrideFiles(dshTmp, basePatch, 'qoder/deepseek-v4', 'dsh2');
      assert.notEqual(ov1.patchFile, ov2.patchFile, 'dsh1 与 dsh2 的临时补丁路径必须独立不互踩');
      assert.ok(fs.readFileSync(ov1.patchFile, 'utf8').includes('model: "qwen3.8-max"'), 'patch model 必须剥除 cline-pass/ 前缀');
      assert.ok(fs.readFileSync(ov2.patchFile, 'utf8').includes('model: "deepseek-v4"'), 'patch model 必须剥除 qoder/ 前缀');

      // 2c) 跨 Agent 同模型（codex:gpt-5 + api:openai/gpt-5）默认放行不毁票，manifest 记录 shared_models
      fs.rmSync(path.join(freeWs, 'ideas', 'cards'), { recursive: true, force: true });
      fs.mkdirSync(path.join(freeWs, 'ideas', 'cards'), { recursive: true });
      runCli(freeWs, ['lineup', '--review', 'codex:gpt-5,api:openai/gpt-5']);
      const rShared = await runCliAsync(freeWs, ['run', 'ideas/briefs/idea_free.md'], {
        OPENAI_BASE_URL: srv.baseUrl,
        OPENAI_API_KEY: 'sk-test-free-orchestration',
      });
      assert.equal(rShared.rc, 0, '跨 Agent 同模型在 v2.0.0 默认应退 0：\n' + rShared.out);
      assert.ok(fs.existsSync(path.join(freeWs, 'ideas', 'cards', 'idea_free.codex.md')));
      assert.ok(fs.existsSync(path.join(freeWs, 'ideas', 'cards', 'idea_free.api.md')));
      const mShared = fs.readFileSync(path.join(freeWs, 'ideas', 'cards', 'idea_free.manifest'), 'utf8');
      assert.ok(mShared.includes('status=OK') && mShared.includes('shared_models: 1/2 unique'), mShared);

      // 2d) 在 seats.json 显式配置 policy.require_unique_models: true 时，plan 标出 shared_models:true，run 预检退 2 拦截
      const strictCfg = JSON.parse(fs.readFileSync(path.join(freeWs, 'dispatch', 'seats.json'), 'utf8'));
      strictCfg.policy = { require_unique_models: true };
      fs.writeFileSync(path.join(freeWs, 'dispatch', 'seats.json'), JSON.stringify(strictCfg, null, 2), 'utf8');
      const rStrictPlan = runCli(freeWs, ['plan', 'ideas/briefs/idea_free.md'], {
        OPENAI_BASE_URL: srv.baseUrl,
        OPENAI_API_KEY: 'sk-test-free-orchestration',
      });
      assert.equal(rStrictPlan.rc, 0);
      const spJson = JSON.parse(rStrictPlan.stdout);
      assert.equal(spJson.require_unique_models, true);
      assert.equal(spJson.shared_models, true);

      const rStrictRun = runCli(freeWs, ['run', 'ideas/briefs/idea_free.md'], {
        OPENAI_BASE_URL: srv.baseUrl,
        OPENAI_API_KEY: 'sk-test-free-orchestration',
      });
      assert.equal(rStrictRun.rc, 2, 'policy.require_unique_models:true 时 run 同模型双票预检必须退 2：\n' + rStrictRun.out);
    } finally {
      await srv.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3) DSH 作用域隔离（普通 CLI 不受 ~/.dsh/.../cordis.patch.yml 暗中劫持）
  // ══════════════════════════════════════════════════════════════════════════
  console.log('── 3) DSH 作用域隔离（普通 CLI 严守 seats.json，仅 DSH 模式读取补丁）');
  await ta('存在 ~/.dsh/profiles/desktop/cordis.patch.yml 时普通 CLI 完全忽略，DSH 模式按需读取且不改写磁盘 seats.json', async () => {
    const scopeWs = mkTmp('dsh-scope');
    const fakeHome = path.join(scopeWs, 'mock-user-home');
    const dshDesktopDir = path.join(fakeHome, '.dsh', 'profiles', 'desktop');
    fs.mkdirSync(dshDesktopDir, { recursive: true });
    fs.writeFileSync(path.join(dshDesktopDir, 'cordis.patch.yml'), [
      'plugins:',
      '  - id: research-dispatch',
      '    config:',
      '      reviewVotes: "claude:hijacked-by-dsh-patch"',
      '      divergeCommand: "gemini"',
      '      divergeModel: "hijacked-gemini-model"',
    ].join('\n'), 'utf8');

    const initRes = runCli(scopeWs, ['init'], { __fakeHome: fakeHome });
    assert.equal(initRes.rc, 0, initRes.out);
    runCli(scopeWs, ['lineup', '--review', 'codex:project-codex-v2', '--diverge', 'claude:project-claude-v2'], { __fakeHome: fakeHome });
    const seatsDiskBefore = fs.readFileSync(path.join(scopeWs, 'dispatch', 'seats.json'), 'utf8');

    fs.mkdirSync(path.join(scopeWs, 'ideas', 'briefs'), { recursive: true });
    fs.writeFileSync(path.join(scopeWs, 'ideas', 'briefs', 'idea_scope.md'), [
      '<!-- meta role=brief idea=idea_scope anchor=none -->',
      '### Baseline',
      'F1 = 81.2% (±0.2%)',
      '### Idea',
      '**ID**: idea_scope',
      '作用域隔离校验。',
    ].join('\n'), 'utf8');

    // 普通 CLI 调用：必须严格读 seats.json 里的 codex:project-codex-v2 与 claude:project-claude-v2
    const normalPlan = runCli(scopeWs, ['plan', 'ideas/briefs/idea_scope.md'], { __fakeHome: fakeHome });
    assert.equal(normalPlan.rc, 0, normalPlan.out);
    const np = JSON.parse(normalPlan.stdout);
    assert.equal(np.source, 'lineup', '普通 CLI 必须走项目 lineup 而非 DSH 补丁');
    assert.equal(np.plan[0].seat, 'codex');
    assert.equal(np.plan[0].identity, 'project-codex-v2-explicit');

    const normalLineup = runCli(scopeWs, ['lineup', '--json'], { __fakeHome: fakeHome });
    assert.equal(normalLineup.rc, 0, normalLineup.out);
    const nlJson = JSON.parse(normalLineup.stdout);
    assert.equal(nlJson.diverge.source, 'lineup', '普通 CLI 发散配置必须来自项目 lineup 而非 DSH 补丁');
    assert.equal(nlJson.diverge.seat, 'claude');
    assert.equal(nlJson.diverge.model, 'project-claude-v2');

    // 显式开启 DSH_DISPATCH_USE_PATCH=1：才读取 DSH 面板补丁，且磁盘 seats.json 纹丝不动
    const dshPlan = runCli(scopeWs, ['plan', 'ideas/briefs/idea_scope.md'], {
      __fakeHome: fakeHome,
      DSH_DISPATCH_USE_PATCH: '1',
    });
    assert.equal(dshPlan.rc, 0, dshPlan.out);
    const dp = JSON.parse(dshPlan.stdout);
    assert.equal(dp.source, 'panel');
    assert.equal(dp.plan[0].seat, 'claude');
    assert.equal(dp.plan[0].identity, 'hijacked-by-dsh-patch-explicit');

    const dshLineup = runCli(scopeWs, ['lineup', '--json'], { __fakeHome: fakeHome, DSH_DISPATCH_USE_PATCH: '1' });
    const dlJson = JSON.parse(dshLineup.stdout);
    assert.equal(dlJson.diverge.seat, 'gemini');
    assert.equal(dlJson.diverge.model, 'hijacked-gemini-model');
    assert.equal(fs.readFileSync(path.join(scopeWs, 'dispatch', 'seats.json'), 'utf8'), seatsDiskBefore, 'DSH 模式绝不篡改项目 dispatch/seats.json');
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4) S0 → S6 全链路纯 Node 子命令端到端闭环
  // ══════════════════════════════════════════════════════════════════════════
  console.log('── 4) S0 → S6 全链路纯 Node 端到端闭环（init → pool → repro → diverge → briefs → run → summary → novelty → pilot-stats → contract）');
  const e2eWs = mkTmp('full-s0-s6');
  const TOPIC = 'rlvr-calib';

  t('S0 init --topic & agents：生成跨宿主标准骨架和自动模式示例，二次执行默认跳过不覆盖，agents --json 正常探测', () => {
    const rInit = runCli(e2eWs, ['init', '--topic', TOPIC]);
    assert.equal(rInit.rc, 0, 'init 应退 0：\n' + rInit.out);
    const expectedFiles = [
      'AGENTS.md',
      'CLAUDE.md',
      'dispatch/seats.json',
      'roles/diverger.md',
      'roles/scout.md',
      'roles/reviewer.md',
      'roles/novelty.md',
      'baselines/TEMPLATE.REPRO.md',
      'dispatch/automation.example.json',
      'dispatch/metric-latency.example.json',
      'baselines/TEMPLATE.BRIEF_BLOCK.md',
      'contract/TEMPLATE.md',
      'contract/CHANGELOG.md',
      'skills/research-flow/SKILL.md',
      'ideas/' + TOPIC + '/dead-ends.md',
    ];
    for (const rel of expectedFiles) {
      assert.ok(fs.existsSync(path.join(e2eWs, rel)), 'init 缺少预期文件：' + rel);
    }
    assert.ok(fs.readFileSync(path.join(e2eWs, 'CLAUDE.md'), 'utf8').trim().startsWith('@AGENTS.md'), 'CLAUDE.md 首行必须通过 @AGENTS.md 桥接');
    const seatsV2 = JSON.parse(fs.readFileSync(path.join(e2eWs, 'dispatch', 'seats.json'), 'utf8'));
    assert.equal(seatsV2.version, 2);
    assert.equal(seatsV2.policy.require_unique_models, false);

    // 用户手改 AGENTS.md 后再次跑 init（无 --force）绝不覆盖
    fs.appendFileSync(path.join(e2eWs, 'AGENTS.md'), '\n<!-- USER_CUSTOM_NOTE -->\n', 'utf8');
    const rInit2 = runCli(e2eWs, ['init', '--topic', TOPIC]);
    assert.equal(rInit2.rc, 0);
    assert.ok(fs.readFileSync(path.join(e2eWs, 'AGENTS.md'), 'utf8').includes('USER_CUSTOM_NOTE'), '无 --force 时 init 绝不能覆盖用户已改文件');

    const rAgents = runCli(e2eWs, ['agents', '--json']);
    assert.equal(rAgents.rc, 0, rAgents.out);
    const agJson = JSON.parse(rAgents.stdout);
    assert.ok(Array.isArray(agJson.agents) && agJson.agents.some((a) => a.id === 'codex') && agJson.agents.some((a) => a.id === 'agy'));
  });

  await ta('dispatchFlow agents 动作：向导工具直接返回 Agent 可用性列表', async () => {
    const r = await ft.dispatchFlow({ action: 'agents' }, { repoRoot: e2eWs });
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.agents) && r.agents.length >= 5);
  });

  t('S1 check-paper & pool：拦截缺字段/超长散文/裸 --- 多段块（[D-11]），pool 隔离坏卡且单卡错误只报一次（[D-12]）', () => {
    const cardsDir = path.join(e2eWs, 'papers', 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });

    const goodCard1 = [
      '<!-- meta role=scout via=host-search -->',
      '```yaml',
      'paper_id: "calibrated-adv-2026"',
      'title: "Calibrated Advantage Estimation for Multimodal Reasoning"',
      'venue: "ICLR"',
      'code_url: "https://github.com/example/calibrated-adv"',
      'abstract_zh: "提出在组内相对奖励上做方差自适应裁剪，显著降低长链退化。"',
      'intro_key: "直接对长链与短链混算组均值会把格式长度偏差混入策略梯度。"',
      'relevance: "为本课题配对优势解耦提供了方差下界对照。"',
      '```',
      '',
    ].join('\n');
    const goodCard2 = [
      '```yaml',
      'paper_id: "paired-rollout-2025"',
      'title: "Paired Rollout Diagnostics in Verifiable Math RL"',
      'venue: "NeurIPS"',
      'code_url: "none"',
      'abstract_zh: "证明同题配对 McNemar 标准误比边际二项标准误灵敏三倍以上。"',
      'intro_key: "小效应被边际抽样噪声淹没是先导实验误杀真机制的主因。"',
      'relevance: "支撑我们采用同题配对 2σ MDE 作为送审门槛。"',
      '```',
      '',
    ].join('\n');
    const badExtraDocCard = [
      '---',
      'paper_id: "bad_doc"',
      'title: "Broken Multi Doc Card"',
      'venue: "arXiv"',
      'code_url: "none"',
      'abstract_zh: "第一段合法但后面跟了多余文档块。"',
      'intro_key: "测试裸分隔线多块拦截。"',
      'relevance: "应被判不合规隔离。"',
      '---',
      'extra_injected_key: "should_fail_d11"',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(cardsDir, 'calibrated-adv-2026.md'), goodCard1, 'utf8');
    fs.writeFileSync(path.join(cardsDir, 'paired-rollout-2025.md'), goodCard2, 'utf8');
    const badPath = path.join(cardsDir, 'bad_doc.md');
    fs.writeFileSync(badPath, badExtraDocCard, 'utf8');

    assert.equal(runCli(e2eWs, ['check-paper', 'papers/cards/calibrated-adv-2026.md']).rc, 0);
    assert.equal(runCli(e2eWs, ['check-paper', 'papers/cards/bad_doc.md']).rc, 1, '含多余 --- 块的文献卡必须退 1');

    // 第 1 次 pool：含 1 张坏卡时将其隔离至 rejected/*.rejected、生成 _pool.md 并返回 rc=1 提醒核查；且隔离通知只报 1 次（[D-12]）
    const rPool1 = runCli(e2eWs, ['pool']);
    assert.equal(rPool1.rc, 1, '含坏卡隔离时 pool 应退 1 提醒，同时写出 _pool.md');
    assert.ok(fs.existsSync(path.join(cardsDir, '_pool.md')), '应写出 papers/cards/_pool.md');
    assert.ok(!fs.existsSync(badPath) && fs.existsSync(path.join(cardsDir, 'rejected', 'bad_doc.md.rejected')),
      '坏卡应移入 papers/cards/rejected/bad_doc.md.rejected');
    const quarantineNoticeLines = rPool1.stderr.split('\n').filter((l) => l.includes('已移入 rejected/bad_doc.md.rejected'));
    assert.equal(quarantineNoticeLines.length, 1, '[D-12] 同一张坏卡的隔离通知只应打印 1 次：\n' + rPool1.stderr);

    // 第 2 次 pool：坏卡已隔离，全池洁净退 0
    const rPool2 = runCli(e2eWs, ['pool']);
    assert.equal(rPool2.rc, 0, '坏卡隔离后再次组装全池洁净应退 0：\n' + rPool2.out);
  });

  t('S2 repro-watch + 基线签字：缺失日志文件退 2（[D-10]），忽略模板 sha256sum 占位词，真实数据哈希 + 鲜活日志退 0', () => {
    const bDir = path.join(e2eWs, 'baselines', 'b1');
    fs.mkdirSync(path.join(bDir, 'data'), { recursive: true });
    const dataFile = path.join(bDir, 'data', 'val.jsonl');
    const dataBytes = '{"id":1,"q":"2+2","a":"4"}\n';
    fs.writeFileSync(dataFile, dataBytes, 'utf8');
    const dataSha = crypto.createHash('sha256').update(dataBytes, 'utf8').digest('hex');

    // 写入带 CRLF 行尾的 BRIEF_BLOCK.md 与 REPRO.md（顺带压测跨平台 CRLF bsha 一致性！）
    fs.writeFileSync(path.join(bDir, 'BRIEF_BLOCK.md'), [
      '### Baseline 锚点（baselines/b1）',
      '- 模型与评测集：Qwen-Math-1.5B on ValSet (N=1000)',
      '- 复现主指标：acc = 78.40%（标准误 ±0.30%，2σ=0.60pp，详见 REPRO.md §3.1）',
      '- 训练预算：单卡 40 steps，seed=42',
    ].join('\r\n') + '\r\n', 'utf8');

    fs.writeFileSync(path.join(bDir, 'REPRO.md'), [
      '# 基线复现记录',
      '## 1. 环境与命令',
      '参考命令：`sha256sum <data.tar>`（模板说明行不应被误抓为文件名）',
      '## 2. 数据校验',
      dataSha + '  data/val.jsonl',
      '## 3. 关键指标',
      '| metric | 论文报告 | 我复现 | 容差 | 判定 |',
      '|---|---|---|---|---|',
      '| acc | 78.50% | 78.40% | ±0.30% | PASS |',
      '## 4. 人验收签字',
      'SIGNOFF: PASS',
    ].join('\r\n') + '\r\n', 'utf8');

    const rMissingLog = runCli(e2eWs, ['repro-watch', 'baselines/b1', '--log', 'baselines/b1/nonexistent.log']);
    assert.equal(rMissingLog.rc, 2, '[D-10] 指向不存在日志时必须退 2，实得 ' + rMissingLog.rc);

    const logFile = path.join(bDir, 'train.log');
    fs.writeFileSync(logFile, 'step=10 loss=0.412\nstep=40 acc=78.40%\n', 'utf8');
    const rOk = runCli(e2eWs, ['repro-watch', 'baselines/b1', '--log', 'baselines/b1/train.log']);
    assert.equal(rOk.rc, 0, '真实数据 sha256 对齐且日志鲜活时 repro-watch 应退 0：\n' + rOk.out);
  });

  t('S3 diverge：挂载 ≤60 行截断 dead-ends.md，跑非 kimi 执行器（claude），防 meta 注入（[D-8]），写出 ideas/<topic>/raw-*.md', () => {
    // 构造 75 行倒序 dead-ends.md（最新死胡同在前 60 行，超限旧行在 61..75 行被自动截断）
    const deLines = ['# 本方向已知死胡同（倒序，最新在上）'];
    for (let i = 1; i <= 74; i++) {
      deLines.push('- 死胡同 #' + String(i).padStart(2, '0')
        + (i === 5 ? ' RECENT_TOP_KEEP_MARKER' : '')
        + (i === 72 ? ' OVERFLOW_TAIL_DROP_MARKER' : ''));
    }
    fs.writeFileSync(path.join(e2eWs, 'ideas', TOPIC, 'dead-ends.md'), deLines.join('\n') + '\n', 'utf8');

    const divProbe = path.join(e2eWs, 'diverge-probe.json');
    const mockClaudeDiverger = path.join(e2eWs, 'mock-claude-diverger.mjs');
    fs.writeFileSync(mockClaudeDiverger, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import os from "node:os";',
      'const pIdx = process.argv.indexOf("-p");',
      'const prompt = pIdx >= 0 ? process.argv[pIdx + 1] : fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(divProbe) + ', JSON.stringify({',
      '  cwd: process.cwd(),',
      '  inTmp: path.resolve(process.cwd()).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()),',
      '  hasRecentKeep: prompt.includes("RECENT_TOP_KEEP_MARKER"),',
      '  hasOverflowDrop: prompt.includes("OVERFLOW_TAIL_DROP_MARKER"),',
      '  hasBaseline: prompt.includes("78.40%"),',
      '}), "utf8");',
      'process.stdout.write([',
      '  "### idea_01 配对验证段残差优势门控",',
      '  "- 假设：仅对同题 rollout 中第二段与第一段判定不一致的样本赋予残差优势权重，可消除长链均值混杂并放大有效纠错梯度。",',
      '  "- 做法：固定主干与采样超参不变，在优势计算层识别首末段不一致单元并施加残差门控权重，其余一致单元保持原组均值。",',
      '  "- 最小证伪实验：在 1000 题验证集上跑 40 步先导对比，测量同题配对 fix/break 净增益。",',
      '  "- 预测：验证集准确率由 78.40% 提升 +1.50pp，且格式合规率波动不超过 1.0pp。",',
      '  "- 主读数：acc +1.50pp（ValSet 主指标）",',
      '  "- 判据：2σ=0.60pp",',
      '  "- 若失败说明什么：若配对 Δ < +0.60pp，说明首末段不一致单元主要是随机采样噪声而非可学习纠错信号。",',
      '  "",',
      '  "### idea_02 首答高置信非对称 KL 护栏",',
      '  "- 假设：对首答低熵高置信样本施加非对称 KL 护栏，可显著抑制验证段把已答对样本改错的逆向破坏（break）。",',
      '  "- 做法：按首段输出 token 熵中位数分桶，对低熵桶验证段施加单侧 KL 惩罚，其余训练步数与学习率严格保持基线设置。",',
      '  "- 最小证伪实验：单卡 40 步微训练后统计同题配对 break 计数与总准确率变化。",',
      '  "- 预测：验证集准确率提升 +1.20pp，break 计数下降至少 25%。",',
      '  "- 主读数：acc +1.20pp（ValSet 主指标）",',
      '  "- 判据：2σ=0.60pp",',
      '  "- 若失败说明什么：若 break 未降或总增益落入 0.60pp 噪声带，说明改错并非源于低熵过拟合。",',
      '  "",',
      '  "### idea_03 跨条引用违规候选",',
      '  "- 假设：同上一条 idea_01 的残差门控假设，把温度从 0.7 调为 0.8 可进一步增加多样性。",',
      '  "- 做法：沿用上一条模块改动并把采样温度提高 0.1，其余设置不变以观察验证集变化。",',
      '  "- 最小证伪实验：跑 40 步对比 idea_01。",',
      '  "- 预测：验证集准确率提升 +1.60pp。",',
      '  "- 主读数：acc +1.60pp",',
      '  "- 判据：2σ=0.60pp",',
      '  "- 若失败说明什么：温度微调无独立机制。",',
      '  "",',
      '  "### idea_04 低于两倍标准误噪声带候选",',
      '  "- 假设：把学习率线性预热从 5 步延长到 8 步能微弱平滑早期梯度抖动。",',
      '  "- 做法：仅将 warmup_steps 参数由 5 改为 8，其余损失函数、数据顺序与 40 步预算完全不变。",',
      '  "- 最小证伪实验：跑单卡 40 步测量验证集差异。",',
      '  "- 预测：验证集准确率提升 +0.35pp。",',
      '  "- 主读数：acc +0.35pp",',
      '  "- 判据：2σ=0.60pp",',
      '  "- 若失败说明什么：低于两倍标准误无法区分随机波动。",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(e2eWs, 'dispatch', 'seats.json'), 'utf8'));
    const claudeSeat = cfg.seats.find((s) => s.id === 'claude');
    claudeSeat.command = process.execPath;
    claudeSeat.argv = [mockClaudeDiverger, '-p', '{payload}', '{optional_args}'];
    claudeSeat.enabled = true;
    fs.writeFileSync(path.join(e2eWs, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // 故意在 --agent 模型段附带 "-->" 压测 [D-8] meta 注释注入净化
    const rDiv = runCli(e2eWs, [
      'diverge', '可验证奖励下验证段与直觉段配对解耦', '4',
      '--topic', TOPIC,
      '--baseline', 'baselines/b1',
      '--pool', 'papers/cards/_pool.md',
      '--agent', 'claude:claude-sonnet-4-5-->',
    ]);
    assert.equal(rDiv.rc, 0, '非 kimi 执行器 claude 发散应退 0：\n' + rDiv.out);
    assert.ok(rDiv.out.includes('前 60 行'), '超过 60 行的 dead-ends.md 应输出截断提示');

    const probe = JSON.parse(fs.readFileSync(divProbe, 'utf8'));
    assert.equal(probe.inTmp, true, 'diverge 子进程同样必须在 os.tmpdir() 仓外沙箱运行');
    assert.equal(probe.hasRecentKeep, true, '前 60 行最新负知识应完整喂入发散提示词');
    assert.equal(probe.hasOverflowDrop, false, '第 60 行之后的超限旧行应被截除防负向锚定过载');
    assert.equal(probe.hasBaseline, true, '已签字 BRIEF_BLOCK.md 应自动注入发散提示词');

    const rawFiles = fs.readdirSync(path.join(e2eWs, 'ideas', TOPIC)).filter((f) => f.startsWith('raw-') && f.endsWith('.md'));
    assert.equal(rawFiles.length, 1, '应在 ideas/<topic>/ 下生成 1 份 raw-*.md');
    const rawContent = fs.readFileSync(path.join(e2eWs, 'ideas', TOPIC, rawFiles[0]), 'utf8');
    const firstLine = rawContent.split('\n')[0];
    assert.ok(firstLine.startsWith('<!-- meta role=diverger ') && firstLine.endsWith(' -->'), '首行必须是闭合单行 meta 注释：' + firstLine);
    assert.equal((firstLine.match(/-->/g) || []).length, 1, '[D-8] 模型名中的 --> 必须被净化转义，严禁提前闭合注释');
  });

  t('S4 briefs：拆单进 ideas/<topic>/briefs/、拦截跨条引用 (idea_03) 与 <2σ 噪声候选 (idea_04)、--force 归档 .superseded', () => {
    const rawFiles = fs.readdirSync(path.join(e2eWs, 'ideas', TOPIC)).filter((f) => f.startsWith('raw-') && f.endsWith('.md'));
    const rawRel = 'ideas/' + TOPIC + '/' + rawFiles[0];

    const rBriefs = runCli(e2eWs, ['briefs', rawRel, '--topic', TOPIC, '--baseline', 'baselines/b1']);
    assert.equal(rBriefs.rc, 0, '合法候选存在时 briefs 应拆出合格工单并退 0：\n' + rBriefs.out);

    const briefsDir = path.join(e2eWs, 'ideas', TOPIC, 'briefs');
    assert.ok(fs.existsSync(path.join(briefsDir, 'idea_01.md')), 'idea_01 应通过拆单');
    assert.ok(fs.existsSync(path.join(briefsDir, 'idea_02.md')), 'idea_02 应通过拆单');
    assert.ok(!fs.existsSync(path.join(briefsDir, 'idea_03.md')), '含跨条引用「同上一条 / idea_01」的 idea_03 必须被拒');
    assert.ok(!fs.existsSync(path.join(briefsDir, 'idea_04.md')), '主读数 +0.35pp < 2σ(0.60pp) 的 idea_04 必须被拒');

    // 验证 --force 将旧工单归档至 .superseded/
    const rForce = runCli(e2eWs, ['briefs', rawRel, '--topic', TOPIC, '--baseline', 'baselines/b1', '--force']);
    assert.equal(rForce.rc, 0, rForce.out);
    const supDir = path.join(briefsDir, '.superseded');
    assert.ok(fs.existsSync(supDir) && fs.readdirSync(supDir).some((f) => f.includes('idea_01')), '--force 重拆时旧工单应归档进 .superseded/');
  });

  await ta('S5 plan → run → summary → status：自动路由至 ideas/<topic>/cards/，生成 _summary.md，检出孤儿未跑工单与人工裁决闭环', async () => {
    const mockClaudeReviewer = path.join(e2eWs, 'mock-claude-reviewer.mjs');
    fs.writeFileSync(mockClaudeReviewer, [
      'process.stdout.write(' + JSON.stringify(validReviewCard('idea_01', 'go')) + ');',
    ].join('\n'), 'utf8');

    const srv = await startMockChatServer((body) => ({
      json: {
        model: body.model || 'deepseek/deepseek-r1',
        choices: [{ message: { content: validReviewCard('idea_01', 'revise') } }],
      },
    }));

    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(e2eWs, 'dispatch', 'seats.json'), 'utf8'));
      const claudeSeat = cfg.seats.find((s) => s.id === 'claude');
      claudeSeat.command = process.execPath;
      claudeSeat.argv = [mockClaudeReviewer];
      claudeSeat.payload_position = 'stdin';
      const apiSeat = cfg.seats.find((s) => s.id === 'api');
      apiSeat.enabled = true;
      cfg.lineup = {
        review: [
          { seat: 'claude', model: 'claude-sonnet-4-5' },
          { seat: 'api', model: 'deepseek/deepseek-r1' },
        ],
        diverge: { seat: 'claude', model: 'claude-sonnet-4-5' },
      };
      fs.writeFileSync(path.join(e2eWs, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

      const briefRel = 'ideas/' + TOPIC + '/briefs/idea_01.md';
      const rRun = await runCliAsync(e2eWs, ['run', briefRel], {
        OPENAI_BASE_URL: srv.baseUrl,
        OPENAI_API_KEY: 'sk-test-e2e-key',
      });
      assert.equal(rRun.rc, 0, '双异构席位评审应退 0：\n' + rRun.out);
      assert.ok(fs.existsSync(path.join(e2eWs, 'ideas', TOPIC, 'cards', 'idea_01.claude.md')),
        '工单位于 ideas/<topic>/briefs/ 时应自动将卡片写至 ideas/<topic>/cards/');
      assert.ok(fs.existsSync(path.join(e2eWs, 'ideas', TOPIC, 'cards', 'idea_01.api.md')));

      // status 应报 idea_01 待裁决 (rc=1)，且把尚未送审的 idea_02 列入 unrun 孤儿工单（[D-15]）
      const stBefore = await ft.dispatchFlow({ action: 'status', topic: TOPIC }, { repoRoot: e2eWs });
      assert.equal(stBefore.ok, true);
      assert.equal(stBefore.rc, 1, '尚未写 verdict-idea_01.md 时 status 应退 1');
      assert.equal(stBefore.has_pending, true);
      assert.ok(stBefore.buckets && Array.isArray(stBefore.buckets.unrun) && stBefore.buckets.unrun.some((u) => JSON.stringify(u).includes('idea_02')),
        '[D-15] 未跑评审的孤儿工单 idea_02 必须被 status 检出：' + JSON.stringify(stBefore.buckets));

      // summary 生成横向对比总表 ideas/<topic>/_summary.md
      const rSum1 = runCli(e2eWs, ['summary', '--topic', TOPIC]);
      assert.equal(rSum1.rc, 0, rSum1.out);
      const sumPath = path.join(e2eWs, 'ideas', TOPIC, '_summary.md');
      assert.ok(fs.existsSync(sumPath), '应写出 ideas/<topic>/_summary.md');
      const sumMd1 = fs.readFileSync(sumPath, 'utf8');
      assert.ok(sumMd1.includes('idea_01') && sumMd1.includes('go') && sumMd1.includes('revise'), sumMd1);

      // 人工写入 verdict-idea_01.md 后，status 待裁决清零 (rc=0)，且 dispatchFlow summary 同步刷新人工结论
      fs.writeFileSync(path.join(e2eWs, 'ideas', TOPIC, 'verdict-idea_01.md'), [
        '# 人工裁决：idea_01',
        '- 决定: go',
        '- 理由: 两票均认可配对验证段残差优势机制，进入 40 步先导实验。',
      ].join('\n'), 'utf8');

      const stAfter = runCli(e2eWs, ['status', '--topic', TOPIC]);
      assert.equal(stAfter.rc, 0, '人工落槌后待裁决清零应退 0：\n' + stAfter.out);

      const flowSum = await ft.dispatchFlow({ action: 'summary', topic: TOPIC }, { repoRoot: e2eWs });
      assert.equal(flowSum.ok, true);
      assert.ok(flowSum.report.includes('go'), '刷新后的 _summary.md 应体现人工裁决 go');
    } finally {
      await srv.close();
    }
  });

  t('S5.5 check-novelty：拦截 high 空引用、拦截 low 无检索源空引用、拦截布尔 confidence，放行严谨新颖度复核卡', () => {
    const novDir = path.join(e2eWs, 'papers', 'novelty');
    fs.mkdirSync(novDir, { recursive: true });

    const badHighEmpty = [
      '```yaml',
      'idea_id: "bad_high"',
      'duplication_risk: high',
      'closest_works: []',
      'polish: "none"',
      'note: "高度撞车。"',
      'confidence: 0.8',
      '```',
    ].join('\n');
    fs.writeFileSync(path.join(novDir, 'bad_high.md'), badHighEmpty, 'utf8');
    assert.equal(runCli(e2eWs, ['check-novelty', 'papers/novelty/bad_high.md']).rc, 1, 'duplication_risk=high 却 closest_works:[] 必须退 1');

    const badLowNoSearch = [
      '```yaml',
      'idea_id: "bad_low"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "目前没人做过类似方法。"',
      'confidence: 0.8',
      '```',
    ].join('\n');
    fs.writeFileSync(path.join(novDir, 'bad_low.md'), badLowNoSearch, 'utf8');
    assert.equal(runCli(e2eWs, ['check-novelty', 'papers/novelty/bad_low.md']).rc, 1, 'duplication_risk=low 空列表未交代检索源与阴性结论必须退 1');

    const badBoolConf = [
      '```yaml',
      'idea_id: "bad_bool"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "经 arXiv 与 Semantic Scholar 检索未发现同类配对残差门控。"',
      'confidence: true',
      '```',
    ].join('\n');
    fs.writeFileSync(path.join(novDir, 'bad_bool.md'), badBoolConf, 'utf8');
    assert.equal(runCli(e2eWs, ['check-novelty', 'papers/novelty/bad_bool.md']).rc, 1, '布尔 confidence 必须退 1');

    const goodNovelty = [
      '```yaml',
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works:',
      '  - title: "Paired Rollout Diagnostics in Verifiable Math RL"',
      '    venue: "NeurIPS"',
      '    year: 2025',
      '    url: "https://arxiv.org/abs/2602.00202"',
      '    overlap: "同样使用同题 rollout 首末段差异信号"',
      '    difference: "该文仅作离线评测探针，未构造在线非对称策略梯度门控"',
      'polish: "在实验契约中固定离线评测探针为控制臂 A"',
      'note: "检索渠道：arXiv + Semantic Scholar（关键词 paired rollout residual advantage）；未发现直接同构训练机制。"',
      'confidence: 0.85',
      '```',
    ].join('\n');
    fs.writeFileSync(path.join(novDir, 'idea_01.md'), goodNovelty, 'utf8');
    const rNovOk = runCli(e2eWs, ['check-novelty', 'papers/novelty/idea_01.md']);
    assert.equal(rNovOk.rc, 0, '合规新颖度报告应退 0：\n' + rNovOk.out);
  });

  t('S6a pilot-stats：精确复现 McNemar 配对 2σ MDE 四位小数读数，并纠偏合规子集幸存者偏差', () => {
    // (1) 用 n=13920, fix=287, break=84 精确对账配对统计公式（diff=1.4583pp, se=0.1384pp, mde_2sigma=0.2767pp, z=10.539, chi2=111.075）
    const rowsA = [];
    const rowsB = [];
    for (let i = 0; i < 13920; i++) {
      let ca = 0;
      let cb = 0;
      if (i < 287) { ca = 0; cb = 1; }
      else if (i < 287 + 84) { ca = 1; cb = 0; }
      else if (i < 8000) { ca = 1; cb = 1; }
      else { ca = 0; cb = 0; }
      const itemId = 'q_' + Math.floor(i / 8);
      const rollout = i % 8;
      rowsA.push({ id: itemId, rollout, correct: ca });
      rowsB.push({ id: itemId, rollout, correct: cb });
    }
    const exact = ps.computePairedStats(rowsA, rowsB, { bootstrapIters: 200, seed: 42 });
    assert.equal(exact.ok, true);
    assert.equal(exact.n_pairs, 13920);
    assert.equal(exact.fix, 287);
    assert.equal(exact.break, 84);
    assert.equal(exact.delta_pp, 1.4583);
    assert.equal(exact.se_pp, 0.1384);
    assert.equal(exact.mde_2sigma_pp, 0.2767);
    assert.equal(exact.z, 10.539);
    assert.equal(exact.mcnemar_chi2, 111.075);

    // (2) CLI 实测合规子集幸存者偏差纠偏：
    //     前 50 题简单题（B 合规=1）：Arm A 80% (40/50)，Arm B 78% (39/50) → 真同题差值 = -2.0pp（净退步！）
    //     后 50 题困难题（B 合规=0）：Arm A 20% (10/50)，Arm B 20% (10/50) → 全量 Arm A = 50.0%
    //     若错误地拿「Arm B 合规准确率 78%」比「Arm A 全量 50%」，会幻觉出 +28.0pp 假阳性增益！
    const expDir = path.join(e2eWs, 'experiments', 'idea_01');
    fs.mkdirSync(expDir, { recursive: true });
    const armALines = [];
    const armBLines = [];
    for (let i = 0; i < 100; i++) {
      const id = 'item_' + String(i).padStart(3, '0');
      if (i < 50) {
        armALines.push(JSON.stringify({ id, correct: i < 40 ? 1 : 0 }));
        armBLines.push(JSON.stringify({ id, correct: i < 39 ? 1 : 0, format_ok: 1 }));
      } else {
        armALines.push(JSON.stringify({ id, correct: i < 60 ? 1 : 0 }));
        armBLines.push(JSON.stringify({ id, correct: i < 60 ? 1 : 0, format_ok: 0 }));
      }
    }
    fs.writeFileSync(path.join(expDir, 'armA.jsonl'), armALines.join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(expDir, 'armB.jsonl'), armBLines.join('\n') + '\n', 'utf8');

    const rStats = runCli(e2eWs, [
      'pilot-stats',
      'experiments/idea_01/armA.jsonl',
      'experiments/idea_01/armB.jsonl',
      '--compliant-field', 'format_ok',
      '--json',
    ]);
    assert.equal(rStats.rc, 0, 'pilot-stats CLI 应退 0：\n' + rStats.out);
    const stJson = JSON.parse(rStats.stdout);
    assert.equal(stJson.compliant_subset.compliance_rate_pp, 50);
    assert.equal(stJson.compliant_subset.paired.delta_pp, -2, '同题合规子集真实差值必须算为 -2.0pp');
    assert.equal(stJson.compliant_subset.naive_unpaired_delta_pp, 28, '应如实揭示未配对全量对比造成的 +28.0pp 假象');
    assert.equal(stJson.compliant_subset.selection_bias_pp, 30, '选择性偏差应精确量化为 +30.0pp');
  });

  t('S6b check-contract --record：拦空消融行（[D-9]）、CRLF/LF 同 sha12（[D-2]）、写 5 列 CHANGELOG.md、强校验 v1→v2 与 --re-record --reason', () => {
    const cDir = path.join(e2eWs, 'contract');
    fs.mkdirSync(cDir, { recursive: true });

    const buildContractLines = (verLabel, emptyAblation = false) => [
      '# Research Contract (idea_01.' + verLabel + ')',
      '',
      '## §0 元信息',
      '- **exp_id**: idea_01',
      '- **关联工单与裁决**: ideas/' + TOPIC + '/briefs/idea_01.md / ideas/' + TOPIC + '/verdict-idea_01.md (go)',
      '- **baseline**: baselines/b1',
      '- **数据集与 split**: ValSet (train_10k / val_1k, N=1000)',
      '- **冻结日期**: 2026-11-13',
      '',
      '## §1 Hypothesis（可证伪因果假设）',
      '当在优势计算层施加首末段不一致残差门控时，ValSet 同题配对准确率相对基线 78.40% 提升 >= +1.20pp（跨过 2σ = 0.60pp），且格式合规率退化 <= 1.0pp。',
      '',
      '## §2 四个实现锚点',
      '- **超参**: lr=1e-6, temperature=0.7, residual_alpha=0.5, rollouts=8（零额外网格搜索）',
      '- **metric 定义**: ValSet (N=1000) 同题配对准确率与首末段 fix/break 净差，严禁事后切换分母',
      '- **计算预算**: 单卡 A100 训练 40 steps（上限 <= 2.0 GPUh）',
      '- **代码对应**: trainer/advantage.py::compute_residual_gate(alpha=0.5)',
      '',
      '## §3 成功信号 S（上线前锁死）',
      '- **S1**: ValSet 同题配对增益 Δ >= +1.20pp（且配对 z >= 2.0）。',
      '- **S2**: 同题纠错比 fix/break >= 2.0，且 break 比例 <= 1.5%。',
      '',
      '## §4 失败信号 F（独立止损线）',
      '- **F1**: 前 15 步训练损失发散 > 2.5 或格式合规率跌破 <= 70.0% 时立即停机止损。',
      '- **F2**: 即使总分微涨 +0.3pp，若首末段 fix 计数变化 <= +5 条则判定残差机制未生效。',
      '',
      '## §5 必做消融（Ablation）',
      '| ablation | 预期看到什么 | 若看到相反结果说明什么 |',
      '|---|---|---|',
      emptyAblation
        ? '| A1 |   |   |'
        : '| A1: 随机 20% 样本施加同等权重 | 增益回落至噪声带内（|Δ| < 0.60pp） | 收益仅来自梯度方差放大而非首末段不一致信号 |',
      '',
      '## §6 防事后合理化条款',
      '严格按 §3 与 §4 对号入座，禁止事后剔除难例或更换分母。',
    ];

    // 1) 空消融占位行 | A1 |  |  | 必须被拒（[D-9]）
    const badCPath = path.join(cDir, 'idea_01_bad.v1.md');
    fs.writeFileSync(badCPath, buildContractLines('v1', true).join('\n') + '\n', 'utf8');
    assert.equal(runCli(e2eWs, ['check-contract', 'contract/idea_01_bad.v1.md']).rc, 1, '[D-9] 空消融表占位行必须退 1');

    // 2) CRLF 与 LF 内容必须算出逐字符一致的 sha12（[D-2]）
    const validV1Lines = buildContractLines('v1', false);
    const lfPath = path.join(cDir, 'idea_01.v1.md');
    const crlfPath = path.join(cDir, 'idea_01_crlf.v1.md');
    fs.writeFileSync(lfPath, validV1Lines.join('\n') + '\n', 'utf8');
    fs.writeFileSync(crlfPath, validV1Lines.join('\r\n') + '\r\n', 'utf8');
    const cLf = wf.checkContractFile(lfPath, { rootDir: e2eWs });
    const cCrlf = wf.checkContractFile(crlfPath, { rootDir: e2eWs });
    assert.equal(cLf.ok, true, cLf.stderr);
    assert.equal(cCrlf.ok, true, cCrlf.stderr);
    assert.equal(cLf.sha12, cCrlf.sha12, '[D-2] CRLF 与 LF 契约必须算出相同 sha12');
    fs.rmSync(crlfPath, { force: true });
    fs.rmSync(badCPath, { force: true });

    // 3) 跳号直接登记 .v2.md（无 v1 在册）必须被拦退 1
    const v2Path = path.join(cDir, 'idea_01.v2.md');
    fs.writeFileSync(v2Path, buildContractLines('v2', false).join('\n') + '\n- 补充高温度消融 A2。\n', 'utf8');
    const rJumpV2 = runCli(e2eWs, ['check-contract', 'contract/idea_01.v2.md', '--record', '--reason', '跳号测试']);
    assert.equal(rJumpV2.rc, 1, '未登记 v1 前直接登记 v2 必须被拒退 1');

    // 4) 正常登记 v1 → 写入 5 列 CHANGELOG.md
    const rRecV1 = runCli(e2eWs, ['check-contract', 'contract/idea_01.v1.md', '--record']);
    assert.equal(rRecV1.rc, 0, '登记 v1 契约应退 0：\n' + rRecV1.out);
    const clAfterV1 = fs.readFileSync(path.join(cDir, 'CHANGELOG.md'), 'utf8');
    assert.ok(/\|\s*日期\s*\|\s*文件\s*\|\s*v1 → v2\s*\|\s*改了什么\s*\|\s*为什么\s*\|/.test(clAfterV1), 'CHANGELOG 表头必须为标准 5 列：\n' + clAfterV1);
    assert.ok(clAfterV1.includes('idea_01.v1.md') && clAfterV1.includes(cLf.sha12), 'CHANGELOG 应记录文件名与 sha12');

    // 5) 重复 --record 同版本无 --re-record 退 2；--re-record 缺 --reason 退 2
    assert.equal(runCli(e2eWs, ['check-contract', 'contract/idea_01.v1.md', '--record']).rc, 2);
    assert.equal(runCli(e2eWs, ['check-contract', 'contract/idea_01.v1.md', '--re-record']).rc, 2);

    // 6) v1 已在册后，带 --reason 登记 v2 成功退 0 且追加 v1 → v2 变更记录
    const rRecV2 = runCli(e2eWs, [
      'check-contract', 'contract/idea_01.v2.md',
      '--record',
      '--reason', '先导日志显示高温度下 KL 波动需单独增加 A2 消融受控',
    ]);
    assert.equal(rRecV2.rc, 0, 'v1 在册且附带 --reason 时登记 v2 应退 0：\n' + rRecV2.out);
    const clAfterV2 = fs.readFileSync(path.join(cDir, 'CHANGELOG.md'), 'utf8');
    assert.ok(clAfterV2.includes('v1 → v2') && clAfterV2.includes('先导日志显示高温度下 KL 波动需单独增加 A2 消融受控'), clAfterV2);
  });

  t('S6c [V2-BUG-1] 官方 TEMPLATE.CONTRACT.md 填值实测：拦截未填 <...> 占位符，放行 <= / >= / < / > / -> 数学比较', () => {
    const tplRaw = fs.readFileSync(path.join(SRC, 'examples', 'templates', 'TEMPLATE.CONTRACT.md'), 'utf8');
    const cDir = path.join(e2eWs, 'contract');

    // 1) 未填值的原样模板必须被拒并检出多节占位符
    const rawTplPath = path.join(cDir, 'raw_tpl.v1.md');
    fs.writeFileSync(rawTplPath, tplRaw, 'utf8');
    const rRaw = wf.checkContractFile(rawTplPath, { rootDir: e2eWs });
    assert.equal(rRaw.ok, false, '未填值的官方契约模板必须被拒');
    assert.equal(rRaw.rc, 1);
    assert.ok(rRaw.stderr.includes('exp_id') && rRaw.stderr.includes('Hypothesis') && rRaw.stderr.includes('失败信号'), rRaw.stderr);

    // 2) 按官方模板填妥所有 <...> 占位符，保留 F1 中的 `<= -1.5pp` ... `>= 3.0pp`、§1 中的 `< 0.35 ... > +1.5pp` 与 `->`
    const filledFromTpl = tplRaw
      .replace(/<exp_id>/g, 'exp_math_ineq')
      .replace(/<topic>/g, TOPIC)
      .replace(/<idea_id>/g, 'idea_01')
      .replace(/baselines\/<baseline_name>/g, 'baselines/b1')
      .replace(/<dataset_name> \(<train_split> \/ <eval_split>, N=<count>\)/g, 'ValSet (train_10k / val_1k, N=1000)')
      .replace(/YYYY-MM-DD/g, '2026-11-14')
      .replace(
        /当把 `<具体机制改动 X>`[\s\S]*?退化不超过 `<= Z\.Zpp`。/,
        '当熵阈值 < 0.35 时触发自适应门控路由（满足 loss<tau 且 p<0.05），主指标由 78.4% -> 80.2%（准确率增益 > +1.5pp，显著跨过配对噪声底 `2σ = 0.60pp`），且格式退化 `<= 1.0pp`。',
      )
      .replace(/<完整列出[^>]+>/g, 'lr=1e-6, temp=0.7, tau=0.35, rollouts=8（零额外网格搜索）')
      .replace(/<精确定义[^>]+>/g, 'ValSet (N=1000) 同题配对准确率与合规分母口径固定')
      .replace(/<训练步数[^>]+>/g, '单卡 A100 40 steps / <= 2.0 GPUh')
      .replace(/<精确到[^>]+>/g, 'trainer/advantage.py::compute_entropy_gate')
      .replace(/\+X\.Xpp/g, '+1.50pp')
      .replace(/<mechanism_metric>/g, 'fix_break_ratio')
      .replace(/\+A\.App/g, '+1.20pp')
      .replace(/B\.B/g, '2.0')
      .replace(/<M>/g, '200')
      .replace(/-X\.Xpp/g, '-1.5pp')
      .replace(/Y\.Ypp/g, '3.0pp')
      .replace(/<threshold>/g, '+0.15')
      .replace(/X\.Xpp/g, '1.0pp')
      .replace(/<一句话[^>]+>/g, '熵门控在同等预算下消除低置信样本的反向梯度污染');

    const filledPath = path.join(cDir, 'exp_math_ineq.v1.md');
    fs.writeFileSync(filledPath, filledFromTpl, 'utf8');
    const rFilled = runCli(e2eWs, ['check-contract', 'contract/exp_math_ineq.v1.md']);
    assert.equal(rFilled.rc, 0, '[V2-BUG-1] 按官方模板填妥后含 `<= -1.5pp` ... `>= 3.0pp` 与 `< 0.35 ... > +1.5pp` 的契约必须退 0：\n' + rFilled.out);
    fs.rmSync(rawTplPath, { force: true });
  });

  t('S6d [V2-BUG-2] init 生成的 dsh 座位（optional_args 及缺省 patch_env）完整透传模型覆盖补丁并合并相对 DSH_PATCH', () => {
    const dshWs = mkTmp('dsh-patch-override');
    assert.equal(runCli(dshWs, ['init', '--topic', 'dshcheck']).rc, 0);

    // 在临时 bin 目录安装跨平台假 dsh CLI（记录每次调用的 argv、cwd、--patch 文件正文与 DSH_SETTINGS 正文）
    const fakeBinDir = path.join(dshWs, '.fake-bin');
    const logDir = path.join(dshWs, '.dsh-invocations');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const mockDshMjs = path.join(fakeBinDir, 'mock-dsh.mjs');
    fs.writeFileSync(mockDshMjs, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const args = process.argv.slice(2);',
      'const patchIndices = [];',
      'args.forEach((a, idx) => { if (a === "--patch") patchIndices.push(idx); });',
      'const patchArg = patchIndices.length > 0 ? args[patchIndices[0] + 1] : "";',
      'const patchBody = (patchArg && fs.existsSync(patchArg)) ? fs.readFileSync(patchArg, "utf8") : null;',
      'const settingsFile = process.env.DSH_SETTINGS || "";',
      'const settingsBody = (settingsFile && fs.existsSync(settingsFile)) ? fs.readFileSync(settingsFile, "utf8") : null;',
      'const recFile = path.join(' + JSON.stringify(logDir) + ', "call-" + Date.now() + "-" + process.pid + "-" + Math.random().toString(36).slice(2, 6) + ".json");',
      'fs.writeFileSync(recFile, JSON.stringify({ args, patchCount: patchIndices.length, patchArg, patchBody, settingsFile, settingsBody }), "utf8");',
      'process.stdout.write(' + JSON.stringify(validReviewCard('idea_dsh', 'go')) + ');',
    ].join('\n'), 'utf8');

    // 同时放置无扩展名 sh 脚本（供 Git Bash command -v 命中）与 Windows .cmd 包装器（供无 Bash 纯 cmd 命中）
    const posixShim = path.join(fakeBinDir, 'dsh');
    fs.writeFileSync(posixShim, '#!/usr/bin/env sh\nexec "' + process.execPath.replace(/\\/g, '/') + '" "' + mockDshMjs.replace(/\\/g, '/') + '" "$@"\n', { mode: 0o755 });
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(fakeBinDir, 'dsh.cmd'),
        '@"' + process.execPath + '" "' + mockDshMjs + '" %*\r\n',
        'utf8',
      );
    }

    fs.mkdirSync(path.join(dshWs, 'ideas', 'dshcheck', 'briefs'), { recursive: true });
    const briefRel = 'ideas/dshcheck/briefs/idea_dsh.md';
    fs.writeFileSync(path.join(dshWs, briefRel), [
      '<!-- meta role=brief idea=idea_dsh anchor=none -->',
      '### Baseline',
      'Acc = 60.0% (2σ = 1.0pp)',
      '### Idea',
      '**ID**: idea_dsh',
      '测试 init 模板 dsh 多票补丁透传与 base patch 合并。',
    ].join('\n'), 'utf8');

    const pathSep = process.platform === 'win32' ? ';' : ':';
    const pathWithDsh = fakeBinDir + pathSep + (process.env.PATH || process.env.Path || '');

    // 场景 A：init 原生 seats.json（无 DSH_PATCH）下跑同座双票 dsh:jiyuan/glm-5.3,dsh:qoder/deepseek-v4
    assert.equal(runCli(dshWs, ['lineup', '--review', 'dsh:jiyuan/glm-5.3,dsh:qoder/deepseek-v4']).rc, 0);
    const rRunA = runCli(dshWs, ['run', briefRel], { PATH: pathWithDsh, Path: pathWithDsh });
    assert.equal(rRunA.rc, 0, 'init 模板下 dsh 同座双模型出票应退 0：\n' + rRunA.out);

    const callsA = fs.readdirSync(logDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8')));
    assert.equal(callsA.length, 2, '应触发 2 次独立 dsh 调用');
    for (const c of callsA) {
      assert.equal(c.patchCount, 1, '每次 dsh 调用必须恰好携带 1 次 --patch：' + JSON.stringify(c.args));
      assert.ok(c.patchBody && c.patchBody.includes('agent-default-model'), '传给 dsh 的 --patch 文件必须包含 agent-default-model 覆盖块');
      assert.ok(c.settingsBody && c.settingsBody.includes('agent-default-model:'), '必须同步注入隔离的 DSH_SETTINGS');
    }
    assert.ok(callsA.some((c) => c.patchBody.includes('provider: "jiyuan"') && c.patchBody.includes('model: "glm-5.3"')));
    assert.ok(callsA.some((c) => c.patchBody.includes('provider: "qoder"') && c.patchBody.includes('model: "deepseek-v4"')));

    // 场景 B：删掉 seat.patch_env（模拟旧版纯 optional_args 配置）+ 传入相对路径 DSH_PATCH=dispatch/dsh-review.patch.yml
    for (const f of fs.readdirSync(logDir)) fs.rmSync(path.join(logDir, f), { force: true });
    fs.rmSync(path.join(dshWs, 'ideas', 'dshcheck', 'cards'), { recursive: true, force: true });

    const basePatchRel = 'dispatch/dsh-review.patch.yml';
    fs.writeFileSync(path.join(dshWs, basePatchRel), '- id: agent-instructions\n  disabled: true\n', 'utf8');

    const seatsPath = path.join(dshWs, 'dispatch', 'seats.json');
    const seatsJson = JSON.parse(fs.readFileSync(seatsPath, 'utf8'));
    const dshSeat = seatsJson.seats.find((s) => s.id === 'dsh');
    delete dshSeat.patch_env;
    fs.writeFileSync(seatsPath, JSON.stringify(seatsJson, null, 2) + '\n', 'utf8');

    assert.equal(runCli(dshWs, ['lineup', '--review', 'dsh:jiyuan/glm-5.3']).rc, 0);
    const rRunB = runCli(dshWs, ['run', briefRel], {
      PATH: pathWithDsh,
      Path: pathWithDsh,
      DSH_PATCH: basePatchRel,
    });
    assert.equal(rRunB.rc, 0, '带相对 DSH_PATCH 的 dsh:provider/model 应退 0：\n' + rRunB.out);

    const callsB = fs.readdirSync(logDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8')));
    assert.equal(callsB.length, 1);
    assert.equal(callsB[0].patchCount, 1, 'optional_args 模式下不得丢失或重复 --patch');
    assert.ok(
      callsB[0].patchBody
      && callsB[0].patchBody.includes('agent-instructions')
      && callsB[0].patchBody.includes('provider: "jiyuan"')
      && callsB[0].patchBody.includes('model: "glm-5.3"'),
      '[V2-BUG-2] 生成的覆盖补丁必须合并用户相对 DSH_PATCH 与模型覆盖：\n' + callsB[0].patchBody,
    );

    // 场景 C：母仓 {patch} 占位符风格座位同样只传 1 次 --patch 且合并 patch_default
    for (const f of fs.readdirSync(logDir)) fs.rmSync(path.join(logDir, f), { force: true });
    fs.rmSync(path.join(dshWs, 'ideas', 'dshcheck', 'cards'), { recursive: true, force: true });
    const seatsJsonC = JSON.parse(fs.readFileSync(seatsPath, 'utf8'));
    const dshSeatC = seatsJsonC.seats.find((s) => s.id === 'dsh');
    dshSeatC.argv = ['--profile', 'headless', '--patch', '{patch}', '{payload}'];
    delete dshSeatC.optional_args;
    dshSeatC.patch_env = 'DSH_PATCH';
    dshSeatC.patch_default = basePatchRel;
    fs.writeFileSync(seatsPath, JSON.stringify(seatsJsonC, null, 2) + '\n', 'utf8');

    const rRunC = runCli(dshWs, ['run', briefRel], { PATH: pathWithDsh, Path: pathWithDsh });
    assert.equal(rRunC.rc, 0, '{patch} 占位符风格座位应退 0：\n' + rRunC.out);
    const callsC = fs.readdirSync(logDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8')));
    assert.equal(callsC.length, 1);
    assert.equal(callsC[0].patchCount, 1, '{patch} 风格座位不得重复追加 --patch');
    assert.ok(callsC[0].patchBody.includes('agent-instructions') && callsC[0].patchBody.includes('model: "glm-5.3"'));
  });

  t('S7a [Polish-A/C] init 脚手架模板契约：scout 强制 LaTeX/Markdown 优先于 PDF，reviewer 明确五维 1-5 正向极性（impl_cost=5 轻量省算力）', () => {
    const scoutMd = fs.readFileSync(path.join(e2eWs, 'roles', 'scout.md'), 'utf8');
    assert.ok(
      scoutMd.includes('LaTeX') && scoutMd.includes('Markdown') && scoutMd.includes('PDF'),
      'roles/scout.md 必须明确 arXiv LaTeX / HTML / Markdown 优先、无源码才回退 PDF 的获取规则',
    );
    assert.ok(
      /回退.*PDF|才.*PDF/.test(scoutMd),
      'roles/scout.md 必须限定 PDF 仅作为无 LaTeX/HTML/Markdown 时的回退手段',
    );

    const revInit = fs.readFileSync(path.join(e2eWs, 'roles', 'reviewer.md'), 'utf8');
    const revRolesTpl = fs.readFileSync(path.join(SRC, 'examples', 'roles', 'reviewer.md'), 'utf8');
    const revLegacyTpl = fs.readFileSync(path.join(SRC, 'examples', 'reviewer.md'), 'utf8');
    assert.equal(revInit, revRolesTpl, 'init 写出的 roles/reviewer.md 必须与 examples/roles/reviewer.md 一致');
    assert.equal(revRolesTpl, revLegacyTpl, 'examples/roles/reviewer.md 与 examples/reviewer.md 必须保持零漂移同步');
    assert.ok(
      revInit.includes('25') && /impl_cost[\s\S]*5\s*=.*轻量/.test(revInit) && /1\s*=.*侵入/.test(revInit),
      'roles/reviewer.md 必须明确五维统一正向计分（满分 25）及 impl_cost 正向极性（5=轻量省算力，1=侵入重昂贵）',
    );

    const agentsInit = fs.readFileSync(path.join(e2eWs, 'AGENTS.md'), 'utf8');
    const skillInit = fs.readFileSync(path.join(e2eWs, 'skills', 'research-flow', 'SKILL.md'), 'utf8');
    assert.ok(agentsInit.includes('--no-dead-ends') && agentsInit.includes('--sort rank|id'), 'AGENTS.md 模板必须同步 --no-dead-ends 与 --sort rank|id');
    assert.ok(skillInit.includes('--no-dead-ends') && skillInit.includes('25'), 'SKILL.md 必须同步 --no-dead-ends 与 /25 正向总均分');
  });

  t('S7b [Polish-B] diverge 默认 10 条 + --no-dead-ends 纯空白发散模式：即使存在课题与全局 dead-ends.md 也零注入、不写 dead_ends_sha，且与 --dead-ends 互斥', () => {
    const blankWs = mkTmp('blank-diverge');
    const bTopic = 'blank-exp';
    assert.equal(runCli(blankWs, ['init', '--topic', bTopic]).rc, 0);

    // 准备文献池 _pool.md（模拟前期调研结果）
    const poolDir = path.join(blankWs, 'papers', 'cards');
    fs.mkdirSync(poolDir, { recursive: true });
    fs.writeFileSync(path.join(poolDir, '_pool.md'), [
      '<!-- _pool assembled by research-dispatch · valid=1/1 -->',
      '```yaml',
      'paper_id: "clean-survey-2026"',
      'title: "Pure Survey Context Without Historical Anchor"',
      'venue: "ICML"',
      'code_url: "none"',
      'abstract_zh: "仅提供纯粹调研事实供空白发散。"',
      'intro_key: "避免历史死胡同讨论锚定模型思维。"',
      'relevance: "核心调研对照。"',
      '```',
      '',
    ].join('\n'), 'utf8');

    // 同时写入课题级与全局级 dead-ends.md（带哨兵标记），验证 --no-dead-ends 完全跳过两者
    fs.writeFileSync(
      path.join(blankWs, 'ideas', bTopic, 'dead-ends.md'),
      '# 课题负知识\n- TOPIC_DEAD_END_SENTINEL_991：禁止使用某某旧路线\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(blankWs, 'ideas', 'dead-ends.md'),
      '# 全局负知识\n- GLOBAL_DEAD_END_SENTINEL_882：全局历史否决讨论\n',
      'utf8',
    );

    // 1) 同时传 --dead-ends 与 --no-dead-ends 必须立即报错退 1
    const rConflict = runCli(blankWs, [
      'diverge', '空白模式互斥校验',
      '--topic', bTopic,
      '--dead-ends', 'ideas/dead-ends.md',
      '--no-dead-ends',
    ]);
    assert.equal(rConflict.rc, 1, '--dead-ends 与 --no-dead-ends 冲突时必须退 1：\n' + rConflict.out);

    // 2) 不传条数参数 + 传 --no-dead-ends：默认请求 10 条，且 Prompt 零死胡同内容注入
    const blankProbe = path.join(blankWs, 'blank-probe.json');
    const mockBlankDiverger = path.join(blankWs, 'mock-blank-diverger.mjs');
    fs.writeFileSync(mockBlankDiverger, [
      'import fs from "node:fs";',
      'const pIdx = process.argv.indexOf("-p");',
      'const prompt = pIdx >= 0 ? process.argv[pIdx + 1] : fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' + JSON.stringify(blankProbe) + ', JSON.stringify({ prompt }), "utf8");',
      'process.stdout.write([',
      '  "### idea_01 零锚定纯空白机制候选",',
      '  "- 假设：直接在隐空间做正交投影可消除跨步冗余。",',
      '  "- 做法：在残差连接前插入无参数 Householder 正交化层，其余超参不变。",',
      '  "- 最小证伪实验：单卡跑 30 步对比正交前后梯度余弦相似度与验证准确率。",',
      '  "- 预测：验证集准确率提升 +1.80pp。",',
      '  "- 主读数：acc +1.80pp",',
      '  "- 判据：2σ=0.60pp",',
      '  "- 若失败说明什么：若增益 < +0.60pp 说明冗余不在正交方向。",',
      '].join("\\n"));',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(blankWs, 'dispatch', 'seats.json'), 'utf8'));
    const claudeSeat = cfg.seats.find((s) => s.id === 'claude');
    claudeSeat.command = process.execPath;
    claudeSeat.argv = [mockBlankDiverger, '-p', '{payload}', '{optional_args}'];
    claudeSeat.enabled = true;
    fs.writeFileSync(path.join(blankWs, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const rBlank = runCli(blankWs, [
      'diverge', '零历史锚定空白探索方向',
      '--topic', bTopic,
      '--no-baseline',
      '--no-dead-ends',
      '--agent', 'claude:claude-sonnet-4-5',
    ]);
    assert.equal(rBlank.rc, 0, '--no-dead-ends 纯空白发散应退 0：\n' + rBlank.out);
    assert.ok(rBlank.out.includes('--no-dead-ends'), '日志应明确提示启用了 --no-dead-ends 纯空白发散模式');

    const { prompt: receivedPrompt } = JSON.parse(fs.readFileSync(blankProbe, 'utf8'));
    assert.ok(receivedPrompt.includes('产出条数：10'), '省略条数参数时默认发散条数必须为 10：\n' + receivedPrompt);
    assert.ok(receivedPrompt.includes('clean-survey-2026'), '空白发散必须正常包含文献池调研内容');
    assert.ok(!receivedPrompt.includes('TOPIC_DEAD_END_SENTINEL_991'), '--no-dead-ends 严禁注入课题 dead-ends.md');
    assert.ok(!receivedPrompt.includes('GLOBAL_DEAD_END_SENTINEL_882'), '--no-dead-ends 严禁回退注入全局 dead-ends.md');
    assert.ok(!receivedPrompt.includes('已证伪机制与禁入死胡同'), '--no-dead-ends 严禁拼入死胡同章节标题');

    const rawFiles = fs.readdirSync(path.join(blankWs, 'ideas', bTopic)).filter((f) => f.startsWith('raw-') && f.endsWith('.md'));
    assert.equal(rawFiles.length, 1);
    const metaLine = fs.readFileSync(path.join(blankWs, 'ideas', bTopic, rawFiles[0]), 'utf8').split('\n')[0];
    assert.ok(metaLine.includes('requested=10'), 'raw 池 meta 必须记录默认 requested=10：' + metaLine);
    assert.ok(!metaLine.includes('dead_ends_sha='), '--no-dead-ends 产物 meta 不得含 dead_ends_sha：' + metaLine);
  });

  t('S7c [Polish-C] summary 五维正向总分(/25)汇总与自动降序 Ranking：默认 --sort rank 排 #1..#K，UNRUN/校准单置尾不占名次，支持 --sort id', () => {
    const rankWs = mkTmp('summary-rank');
    const rTopic = 'rank-exp';
    assert.equal(runCli(rankWs, ['init', '--topic', rTopic]).rc, 0);

    const briefsDir = path.join(rankWs, 'ideas', rTopic, 'briefs');
    const cardsDir = path.join(rankWs, 'ideas', rTopic, 'cards');
    fs.mkdirSync(briefsDir, { recursive: true });
    fs.mkdirSync(cardsDir, { recursive: true });

    const briefShaOf = (id) => {
      const txt = fs.readFileSync(path.join(briefsDir, id + '.md'), 'utf8').replace(/\r\n/g, '\n');
      return crypto.createHash('sha256').update(txt, 'utf8').digest('hex').slice(0, 12);
    };

    const writeScoredVote = (id, seatTag, model, verdict, scores5d, conf) => {
      const [nov, fea, fit, cost, gain] = scores5d;
      const body = [
        '<!-- meta role=reviewer seat=' + seatTag + ' model=' + model + ' sha=' + briefShaOf(id) + ' -->',
        '```yaml',
        'idea_id: ' + id,
        'novelty: {score: ' + nov + ', reason: "新颖度评估"}',
        'feasibility: {score: ' + fea + ', reason: "可行性评估"}',
        'baseline_fit: {score: ' + fit + ', reason: "基线契合度"}',
        'impl_cost: {score: ' + cost + ', reason: "正向经济性评分"}',
        'expected_gain: {score: ' + gain + ', reason: "预期增益"}',
        'verdict: ' + verdict,
        'kill_reason: ' + (verdict === 'kill' ? '"致命缺陷"' : 'null'),
        'confidence: ' + conf,
        'missing_info: []',
        '```',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(cardsDir, id + '.' + seatTag + '.md'), body, 'utf8');
    };

    const writeManifest = (id, seatsSpec) => {
      const seatTags = String(seatsSpec).split(',').map((s) => s.split('=')[0].trim()).filter(Boolean).join(' ');
      fs.writeFileSync(path.join(cardsDir, id + '.manifest'), [
        '<!-- manifest schema=2 idea=' + id + ' sha=' + briefShaOf(id) + ' status=OK -->',
        'status: OK',
        'votes: ' + seatTags,
        'seats: ' + seatsSpec,
        '',
      ].join('\n'), 'utf8');
    };

    for (const id of ['idea_01', 'idea_02', 'idea_03', 'idea_04', 'smoke_01']) {
      fs.writeFileSync(path.join(briefsDir, id + '.md'), '<!-- meta role=brief idea=' + id + ' anchor=none -->\n### Idea\n' + id + '\n', 'utf8');
    }

    // idea_01：1 go (20/25) + 1 kill (10/25) → avgTotal25 = 15.00 → 应排 #3
    writeScoredVote('idea_01', 'codex', 'gpt-5', 'go', [4, 4, 4, 4, 4], 0.80);
    writeScoredVote('idea_01', 'claude', 'claude-sonnet-4-5', 'kill', [2, 2, 2, 2, 2], 0.80);
    writeManifest('idea_01', 'codex=gpt-5,claude=claude-sonnet-4-5');

    // idea_02：2 go (19/25 + 19/25) → avgTotal25 = 19.00 → 应排 #2（同为 2 go，总均分低于 idea_03）
    writeScoredVote('idea_02', 'codex', 'gpt-5', 'go', [4, 4, 4, 3, 4], 0.85);
    writeScoredVote('idea_02', 'claude', 'claude-sonnet-4-5', 'go', [4, 4, 4, 3, 4], 0.85);
    writeManifest('idea_02', 'codex=gpt-5,claude=claude-sonnet-4-5');

    // idea_03：2 go (23/25 + 22/25) → avgTotal25 = 22.50 (avg5d = 4.50) → 应排 #1！
    writeScoredVote('idea_03', 'codex', 'gpt-5', 'go', [5, 5, 4, 5, 4], 0.90);
    writeScoredVote('idea_03', 'claude', 'claude-sonnet-4-5', 'go', [5, 4, 4, 5, 4], 0.90);
    writeManifest('idea_03', 'codex=gpt-5,claude=claude-sonnet-4-5');

    // idea_04：仅工单未跑盲审（UNRUN）→ rank=null，置尾显示 —
    // smoke_01：校准单即使满分 25/25 也不参与正式候选排名（rank=null，置尾显示 —）
    writeScoredVote('smoke_01', 'codex', 'gpt-5', 'go', [5, 5, 5, 5, 5], 0.99);
    writeScoredVote('smoke_01', 'claude', 'claude-sonnet-4-5', 'go', [5, 5, 5, 5, 5], 0.99);
    writeManifest('smoke_01', 'codex=gpt-5,claude=claude-sonnet-4-5');

    // 顺带验证 Markdown 加粗列表人工裁决 `- **决定**: **go**` 能被 summary 识别
    fs.writeFileSync(path.join(rankWs, 'ideas', rTopic, 'verdict-idea_03.md'), '# 裁决\n- **决定**: **go**\n', 'utf8');

    // 1) 编程接口核查：默认 sortBy='rank'
    const sumObj = val.summarizeTopic(rankWs, { topic: rTopic, writeFile: false });
    assert.equal(sumObj.ok, true);
    assert.equal(sumObj.sortBy, 'rank');
    assert.deepEqual(
      sumObj.items.map((it) => it.id),
      ['idea_03', 'idea_02', 'idea_01', 'idea_04', 'smoke_01'],
      '默认应按五维 /25 均分降序为主序（平分按 go 降序 → kill 升序）排定正式工单，UNRUN 与校准单置尾',
    );
    assert.equal(sumObj.items[0].rank, 1);
    assert.equal(sumObj.items[0].avgTotal25, 22.5);
    assert.equal(sumObj.items[0].avg5d, 4.5);
    assert.equal(sumObj.items[0].humanVerdict, 'go');
    assert.equal(sumObj.items[1].rank, 2);
    assert.equal(sumObj.items[1].avgTotal25, 19);
    assert.equal(sumObj.items[2].rank, 3);
    assert.equal(sumObj.items[2].avgTotal25, 15);
    assert.equal(sumObj.items[3].rank, null, 'UNRUN 工单不得分配名次');
    assert.equal(sumObj.items[4].rank, null, 'smoke_* 校准工单不得抢占正式候选名次');

    // 2) CLI 默认 `summary --topic rank-exp` 落盘核查
    const rSumRank = runCli(rankWs, ['summary', '--topic', rTopic]);
    assert.equal(rSumRank.rc, 0, rSumRank.out);
    const mdRank = fs.readFileSync(path.join(rankWs, 'ideas', rTopic, '_summary.md'), 'utf8');
    const idx3 = mdRank.indexOf('| #1 | `idea_03` |');
    const idx2 = mdRank.indexOf('| #2 | `idea_02` |');
    const idx1 = mdRank.indexOf('| #3 | `idea_01` |');
    const idx4 = mdRank.indexOf('| — | `idea_04` |');
    const idxSmoke = mdRank.indexOf('| — | `smoke_01` |');
    assert.ok(idx3 > 0 && idx2 > idx3 && idx1 > idx2 && idx4 > idx1 && idxSmoke > idx1, '落盘 _summary.md 行顺序必须严格为 #1 → #2 → #3 → 未排项：\n' + mdRank);
    assert.ok(mdRank.includes('22.50') && mdRank.includes('19.00') && mdRank.includes('15.00'), '_summary.md 必须输出 /25 五维总均分');

    // 3) CLI `--sort id` 切换为工单编号自然序，同时保留各自名次与 /25 均分
    const rSumId = runCli(rankWs, ['summary', '--topic', rTopic, '--sort', 'id']);
    assert.equal(rSumId.rc, 0, rSumId.out);
    const mdId = fs.readFileSync(path.join(rankWs, 'ideas', rTopic, '_summary.md'), 'utf8');
    const idPos1 = mdId.indexOf('| #3 | `idea_01` |');
    const idPos2 = mdId.indexOf('| #2 | `idea_02` |');
    const idPos3 = mdId.indexOf('| #1 | `idea_03` |');
    const idPos4 = mdId.indexOf('| — | `idea_04` |');
    assert.ok(idPos1 > 0 && idPos2 > idPos1 && idPos3 > idPos2 && idPos4 > idPos3, '--sort id 应按编号自然序排列且保留各自 #名次：\n' + mdId);

    // 4) 非法 --sort 参数必须退 1
    const rBadSort = runCli(rankWs, ['summary', '--topic', rTopic, '--sort', 'bogus']);
    assert.equal(rBadSort.rc, 1, '非法 --sort 值必须退 1');
  });

  t('S8 [v2.1.0] 四阶段 lineup 编排 + stages/stage-exec/stage-model + scout & novelty CLI 全闭环', () => {
    const v21Ws = mkTmp('v21-cli-loop');
    const v21Topic = 'v21-loop';

    // 1) init 创建 papers/novelty 目录
    const rInit = runCli(v21Ws, ['init', '--topic', v21Topic]);
    assert.equal(rInit.rc, 0, rInit.out);
    assert.ok(fs.existsSync(path.join(v21Ws, 'papers', 'novelty')), 'init 应创建 papers/novelty 目录');

    // 互斥参数拦截
    const rConflict = runCli(v21Ws, ['lineup', '--use-dead-ends', '--no-dead-ends']);
    assert.equal(rConflict.rc, 1, '--use-dead-ends 与 --no-dead-ends 同时指定应退 1');

    // 2) 四阶段 lineup 一次性写入 scout / diverge(count=8, no-dead-ends) / review / novelty
    const rLineup = runCli(v21Ws, [
      'lineup',
      '--scout', 'agy:gemini-4-carbon-high',
      '--diverge', 'codex:gpt-5',
      '--diverge-count', '8',
      '--no-dead-ends',
      '--review', 'codex:gpt-5,claude:claude-sonnet-4-5',
      '--novelty', 'claude:claude-sonnet-4-5',
      '--json',
    ]);
    assert.equal(rLineup.rc, 0, rLineup.out);
    const luJson = JSON.parse(rLineup.stdout);
    assert.deepEqual(luJson.lineup.scout, { seat: 'agy', model: 'gemini-4-carbon-high' });
    assert.deepEqual(luJson.lineup.diverge, { seat: 'codex', model: 'gpt-5', count: 8, use_dead_ends: false });
    assert.deepEqual(luJson.lineup.novelty, { seat: 'claude', model: 'claude-sonnet-4-5' });

    // 3) stages / stage-exec / stage-model 四阶段全对齐
    const rStages = runCli(v21Ws, ['stages']);
    assert.equal(rStages.rc, 0, rStages.out);
    const stagesArr = JSON.parse(rStages.stdout);
    assert.deepEqual(stagesArr.map((s) => s.stage), ['scout', 'diverge', 'review', 'novelty']);
    assert.equal(runCli(v21Ws, ['stage-exec', 'scout']).stdout.trim(), 'agy');
    assert.equal(runCli(v21Ws, ['stage-model', 'scout']).stdout.trim(), 'gemini-4-carbon-high');
    assert.equal(runCli(v21Ws, ['stage-exec', 'diverge']).stdout.trim(), 'codex');
    assert.equal(runCli(v21Ws, ['stage-model', 'diverge']).stdout.trim(), 'gpt-5');
    assert.equal(runCli(v21Ws, ['stage-exec', 'review']).stdout.trim(), 'codex,claude');
    assert.equal(runCli(v21Ws, ['stage-exec', 'novelty']).stdout.trim(), 'claude');
    assert.equal(runCli(v21Ws, ['stage-model', 'novelty']).stdout.trim(), 'claude-sonnet-4-5');

    // 4) 挂载本地无联网 Mock CLI 实跑 scout → diverge(继承 count=8 & no-dead-ends) → briefs → novelty
    const mockWorker = path.join(v21Ws, 'mock-v21-worker.mjs');
    fs.writeFileSync(mockWorker, [
      'import fs from "node:fs";',
      'const role = process.env.V21_MOCK_ROLE || "";',
      'if (role === "scout") {',
      '  process.stdout.write([',
      '    "=== CARD: latex-first-2026.md ===",',
      '    "```yaml",',
      '    "paper_id: latex-first-2026",',
      '    "title: \\"LaTeX Source Priority for Literature Grounding\\"",',
      '    "venue: ICLR",',
      '    "code_url: https://github.com/example/latex-first",',
      '    "abstract_zh: \\"利用 arXiv e-print 源码抽取精确公式锚点，避免双栏 PDF 断行失真。\\"",',
      '    "intro_key: \\"PDF OCR 会破坏上下标与表格对齐。\\"",',
      '    "relevance: \\"为本轮 S0 自动建卡提供高质量文献底座。\\"",',
      '    "```",',
      '  ].join("\\n"));',
      '} else if (role === "diverge") {',
      '  process.stdout.write([',
      '    "### idea_01 基于源码锚点的验证段门控",',
      '    "- 假设：在配对验证段引入源码级结构门控可将 ValSet 准确率提升 +1.40pp。",',
      '    "- 做法：保持主干与采样超参不变，仅替换验证段门控权重计算。",',
      '    "- 最小证伪实验：单卡 40 步先导对比测量同题配对增益。",',
      '    "- 预测：ValSet 准确率从 78.00% 升至 79.40%（+1.40pp）。",',
      '    "- 主读数：acc +1.40pp",',
      '    "- 判据：2σ=0.60pp",',
      '    "- 若失败说明什么：配对增益 < 0.60pp 说明门控未捕获有效信号。",',
      '  ].join("\\n"));',
      '} else if (role === "novelty") {',
      '  process.stdout.write([',
      '    "```yaml",',
      '    "idea_id: \\"idea_01\\"",',
      '    "duplication_risk: low",',
      '    "closest_works:",',
      '    "  - title: \\"LaTeX Source Priority for Literature Grounding\\"",',
      '    "    venue: \\"ICLR\\"",',
      '    "    year: 2026",',
      '    "    url: \\"https://arxiv.org/abs/2601.12345\\"",',
      '    "    overlap: \\"同属结构化锚点方向\\"",',
      '    "    difference: \\"该文面向文献解析，未涉及 RL 验证段配对门控\\"",',
      '    "polish: \\"在契约中锁定配对 2σ=0.60pp 门槛\\"",',
      '    "note: \\"经 arXiv 与 Semantic Scholar 检索确认低撞车风险。\\"",',
      '    "confidence: 0.88",',
      '    "```",',
      '  ].join("\\n"));',
      '}',
    ].join('\n'), 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(v21Ws, 'dispatch', 'seats.json'), 'utf8'));
    for (const id of ['agy', 'codex', 'claude', 'kimi']) {
      const s = cfg.seats.find((x) => x.id === id);
      if (!s) continue;
      s.command = process.execPath;
      s.argv = [mockWorker, '-p', '{payload}'];
      s.payload_position = 'argv';
      s.output = 'stdout';
      s.enabled = true;
    }
    fs.writeFileSync(path.join(v21Ws, 'dispatch', 'seats.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // 准备已签字 baseline 与一个故意放入的 dead-ends.md（验证 lineup no-dead-ends 生效）
    const bDir = path.join(v21Ws, 'baselines', 'b1');
    fs.mkdirSync(bDir, { recursive: true });
    fs.writeFileSync(path.join(bDir, 'BRIEF_BLOCK.md'), [
      '### Baseline 锚点（baselines/b1）',
      '- 模型与数据集：Qwen-Math-1.5B on ValSet (N=1000, 8 rollouts/item)',
      '- 已验收主指标：acc = 78.00%（配对标准误 ±0.30%，2σ = 0.60pp，详见 REPRO.md §3）',
      '- 训练预算与控制条件：单卡 A100 训练 40 steps，lr=1e-6，temperature=0.7，seed=42，严禁修改评测分母或采样轮数。',
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(bDir, 'REPRO.md'), '## 3. 关键指标\n| metric | 论文报告 | 我复现 | 容差 | 判定 |\n|---|---|---|---|---|\n| acc | 78.0 | 78.0 | ±0.3 | ok |\n## 4. 人验收签字\nSIGNOFF: PASS\n', 'utf8');
    fs.writeFileSync(path.join(v21Ws, 'ideas', v21Topic, 'dead-ends.md'), '- DEAD_END_IGNORED_BY_LINEUP\n', 'utf8');

    const rScout = runCli(v21Ws, ['scout', 'LaTeX source priority', '1', '--pool'], { V21_MOCK_ROLE: 'scout' });
    assert.equal(rScout.rc, 0, 'scout --pool 应退 0：\n' + rScout.out);
    assert.ok(fs.existsSync(path.join(v21Ws, 'papers', 'cards', 'latex-first-2026.md')));
    assert.ok(fs.existsSync(path.join(v21Ws, 'papers', 'cards', '_pool.md')));

    const rDiv = runCli(v21Ws, ['diverge', '结构化锚点配对门控', '--topic', v21Topic, '--baseline', 'baselines/b1'], { V21_MOCK_ROLE: 'diverge' });
    assert.equal(rDiv.rc, 0, 'diverge 应退 0：\n' + rDiv.out);
    const rawFile = fs.readdirSync(path.join(v21Ws, 'ideas', v21Topic)).find((f) => f.startsWith('raw-') && f.endsWith('.md'));
    const rawHead = fs.readFileSync(path.join(v21Ws, 'ideas', v21Topic, rawFile), 'utf8').split('\n')[0];
    assert.ok(rawHead.includes('requested=8') && !rawHead.includes('dead_ends_sha='), '应继承 lineup 的 count=8 与 no-dead-ends：' + rawHead);

    const rBriefs = runCli(v21Ws, ['briefs', 'ideas/' + v21Topic + '/' + rawFile, '--topic', v21Topic, '--baseline', 'baselines/b1']);
    assert.equal(rBriefs.rc, 0, rBriefs.out);

    const rNov = runCli(v21Ws, ['novelty', 'idea_01', '--topic', v21Topic], { V21_MOCK_ROLE: 'novelty' });
    assert.equal(rNov.rc, 0, 'novelty idea_01 应退 0：\n' + rNov.out);
    assert.ok(fs.existsSync(path.join(v21Ws, 'papers', 'novelty', 'idea_01.md')));
    assert.equal(runCli(v21Ws, ['check-novelty', 'papers/novelty/idea_01.md']).rc, 0);

    // v2.2.0 遥测账本与 /swarm 拓扑快照聚合闭环校验
    const ledger = tel.readTelemetryLedger(v21Ws);
    assert.ok(Array.isArray(ledger.runs) && ledger.runs.length >= 3, 'scout / diverge / novelty 均应落盘遥测账本记录');
    const stagesSeen = new Set(ledger.runs.map((r) => r.stage));
    assert.ok(stagesSeen.has('S0') && stagesSeen.has('S2') && stagesSeen.has('S4.5'), '遥测账本应完整记录 S0 / S2 / S4.5 各阶段运行');
    const swarmSnap = tel.buildSwarmSnapshot(v21Ws, { topic: v21Topic, focusStage: 'S4.5', focusIdeaId: 'idea_01' });
    assert.equal(swarmSnap.ok, true);
    assert.equal(swarmSnap.stages.length, 8, 'S0→S6 八阶段流水线轨完整');
    assert.ok(swarmSnap.graph.nodes.length >= 4 && swarmSnap.graph.edges.length >= 3, 'S4.5 拓扑图节点与连线完整');
    const vRes = tel.writeHumanVerdict(v21Ws, { topic: v21Topic, ideaId: 'idea_01', decision: 'go', note: '配对探针通过' });
    assert.equal(vRes.ok, true);
    const swarmAfterGo = tel.buildSwarmSnapshot(v21Ws, { topic: v21Topic, focusStage: 'S6', focusIdeaId: 'idea_01' });
    assert.ok(swarmAfterGo.ideas.some((i) => i.ideaId === 'idea_01' && i.verdict === 'go'), '人类拍板 GO 后拓扑盘面实时同步');

    // v2.3.1 CLI 全阶段 effort 编排与 --dry 透传 / kimi 安全忽略回归
    const rEffLineup = runCli(v21Ws, [
      'lineup',
      '--scout', 'codex:gpt-5',
      '--scout-effort', 'high',
      '--diverge', 'claude:claude-sonnet-4-5@xhigh',
      '--review', 'codex:gpt-5@medium,agy:gemini-4-carbon-high,kimi:kimi-k2.5@high',
      '--novelty', 'agy:claude-opus-4-6@high',
      '--json',
    ]);
    assert.equal(rEffLineup.rc, 0, rEffLineup.out);
    const effUpd = JSON.parse(rEffLineup.stdout);
    assert.equal(effUpd.lineup.scout.effort, 'high');
    assert.equal(effUpd.lineup.diverge.effort, 'xhigh');
    assert.equal(effUpd.lineup.review[0].effort, 'medium');
    assert.equal(effUpd.lineup.novelty.effort, 'high');

    const rPlanEff = runCli(v21Ws, ['plan', 'ideas/' + v21Topic + '/briefs/idea_01.md']);
    assert.equal(rPlanEff.rc, 0, rPlanEff.out);
    const planEffObj = JSON.parse(rPlanEff.stdout);
    assert.equal(planEffObj.plan[0].effort, 'medium');

    const rDryScoutEff = runCli(v21Ws, ['scout', 'test query', '1', '--dry']);
    assert.equal(rDryScoutEff.rc, 0, rDryScoutEff.out);
    assert.ok(rDryScoutEff.stdout.includes('effort=high'), 'scout --dry 应透传 effort=high：\n' + rDryScoutEff.out);

    const rDryDivEff = runCli(v21Ws, ['diverge', 'test dir', '5', '--topic', v21Topic, '--baseline', 'baselines/b1', '--dry']);
    assert.equal(rDryDivEff.rc, 0, rDryDivEff.out);
    assert.ok(rDryDivEff.stdout.includes('effort=xhigh'), 'diverge --dry 应透传 effort=xhigh：\n' + rDryDivEff.out);

    // 不支持的 kimi 座位即使传入 effort 也安全忽略不报错
    const rDryKimiEff = runCli(v21Ws, ['scout', 'test query', '1', '--agent', 'kimi:kimi-k2.5', '--effort', 'high', '--dry']);
    assert.equal(rDryKimiEff.rc, 0, '不支持的 kimi 传 effort 应安全忽略退 0：\n' + rDryKimiEff.out);
    const kimiDryLine = rDryKimiEff.stdout.split(/\r?\n/).find((l) => l.includes('[dry]')) || '';
    assert.ok(rDryKimiEff.stdout.includes('已安全忽略') && !kimiDryLine.includes('effort='), 'kimi --dry 应给出安全忽略提示且不透传 effort：\n' + rDryKimiEff.out);
  });

  await ta('S9 [Codex 复审 4 批闭环回归] 排序冲突样本 / 严格验票 / 裁决版本锁 / 桌面 S6 冻结真源 / 重复票位 / Pilot 状态 / effort 清除', async () => {
    const regMod = await import('../lib/registry.mjs');
    const regWs = mkTmp('codex-audit-reg');
    const rTopic = 'audit-verify';
    assert.equal(runCli(regWs, ['init', '--topic', rTopic]).rc, 0);
    assert.ok(fs.existsSync(path.join(regWs, 'dispatch', 'dsh-review.patch.yml')), 'P2-23：init 应同时生成 dispatch/dsh-review.patch.yml');

    // 1) N19 & P1-09 & N11：少 go 高 /25 分 应排在 多 go 低 /25 分 之前；缺维卡、失配 SHA、UNKNOWN manifest 不入榜且桌面与 CLI 名次完全一致
    const bDir = path.join(regWs, 'ideas', rTopic, 'briefs');
    const cDir = path.join(regWs, 'ideas', rTopic, 'cards');
    const writeB = (id, text) => {
      const body = '<!-- meta role=brief idea=' + id + ' anchor=none -->\n### Idea\n' + text + '\n';
      fs.writeFileSync(path.join(bDir, id + '.md'), body, 'utf8');
      return crypto.createHash('sha256').update(body.replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 12);
    };
    const writeCard = (id, tag, verdict, scores, extraMeta = '') => {
      const [n, f, fit, c, g] = scores;
      const dimLines = [];
      if (n !== null) dimLines.push('novelty: {score: ' + n + ', reason: "新颖度充分"}');
      if (f !== null) dimLines.push('feasibility: {score: ' + f + ', reason: "实现可行"}');
      if (fit !== null) dimLines.push('baseline_fit: {score: ' + fit + ', reason: "贴合基线"}');
      if (c !== null) dimLines.push('impl_cost: {score: ' + c + ', reason: "轻量低成本"}');
      if (g !== null) dimLines.push('expected_gain: {score: ' + g + ', reason: "预期收益明确"}');
      fs.writeFileSync(path.join(cDir, id + '.' + tag + '.md'), [
        '<!-- meta backend=' + tag + ' model=gpt-5' + (extraMeta ? ' ' + extraMeta : '') + ' -->',
        '```yaml',
        'idea_id: ' + id,
        ...dimLines,
        'verdict: ' + verdict,
        'kill_reason: ' + (verdict === 'kill' ? '"明确证伪缺陷"' : 'null'),
        'confidence: 0.85',
        'missing_info: []',
        '```',
        '',
      ].join('\n'), 'utf8');
    };

    const sha01 = writeB('idea_01', '少 go 高分候选');
    const sha02 = writeB('idea_02', '多 go 低分候选');
    const sha03 = writeB('idea_03', '缺维坏卡候选');
    const sha04 = writeB('idea_04', '失配 SHA 候选');
    const sha05 = writeB('idea_05', '未知状态 manifest 候选');

    // idea_01: 1 go (23/25)
    writeCard('idea_01', 'codex', 'go', [5, 5, 4, 5, 4], 'sha=' + sha01);
    fs.writeFileSync(path.join(cDir, 'idea_01.manifest'), '<!-- manifest schema=2 idea=idea_01 sha=' + sha01 + ' status=OK(single-vote codex) -->\nvotes: codex\n', 'utf8');

    // idea_02: 2 go (18/25 + 18/25 = 18/25)
    writeCard('idea_02', 'codex', 'go', [4, 4, 3, 4, 3], 'sha=' + sha02);
    writeCard('idea_02', 'claude', 'go', [4, 3, 4, 4, 3], 'sha=' + sha02);
    fs.writeFileSync(path.join(cDir, 'idea_02.manifest'), '<!-- manifest schema=2 idea=idea_02 sha=' + sha02 + ' status=OK -->\nvotes: codex claude\n', 'utf8');

    // idea_03: 仅缺 1 维（4 维）→ checkCardFile 拒收，不得计 go 票也不得上榜
    writeCard('idea_03', 'codex', 'go', [5, 5, 5, 5, null], 'sha=' + sha03);
    fs.writeFileSync(path.join(cDir, 'idea_03.manifest'), '<!-- manifest schema=2 idea=idea_03 sha=' + sha03 + ' status=OK -->\nvotes: codex\n', 'utf8');

    // idea_04: manifest sha 与当前 brief sha 不一致 → 不得上榜
    writeCard('idea_04', 'codex', 'go', [5, 5, 5, 5, 5], 'sha=' + sha04);
    fs.writeFileSync(path.join(cDir, 'idea_04.manifest'), '<!-- manifest schema=2 idea=idea_04 sha=deadbeef0000 status=OK -->\nvotes: codex\n', 'utf8');

    // idea_05: manifest status=UNKNOWN → 不得上榜
    writeCard('idea_05', 'codex', 'go', [5, 5, 5, 5, 5], 'sha=' + sha05);
    fs.writeFileSync(path.join(cDir, 'idea_05.manifest'), '<!-- manifest schema=2 idea=idea_05 sha=' + sha05 + ' status=UNKNOWN -->\nvotes: codex\n', 'utf8');

    const sum = val.summarizeTopic(regWs, { topic: rTopic, writeFile: false });
    assert.equal(sum.ok, true);
    const byId = new Map(sum.items.map((x) => [x.rawId, x]));
    assert.equal(byId.get('idea_01').rank, 1, '1 go @ 23/25 应按 /25 主序排在 2 go @ 18/25 前面（#1）');
    assert.equal(byId.get('idea_02').rank, 2, '2 go @ 18/25 应排 #2');
    assert.equal(byId.get('idea_03').rank, null, '仅含缺维卡的候选不得获得名次');
    assert.equal(byId.get('idea_03').counts.go, 0, '缺维卡不得计入 go 票数');
    assert.equal(byId.get('idea_04').rank, null, 'manifest brief SHA 失配候选不得上榜');
    assert.equal(byId.get('idea_05').rank, null, 'status=UNKNOWN 候选不得上榜');

    const snap = tel.buildSwarmSnapshot(regWs, { topic: rTopic });
    const snapById = new Map(snap.ideas.map((x) => [x.ideaId, x]));
    assert.equal(snapById.get('idea_01').rank, 1, 'N11：桌面快照排名必须与 CLI summarizeTopic 完全一致');
    assert.equal(snapById.get('idea_02').rank, 2);
    assert.equal(snapById.get('idea_03').rank, null);
    assert.equal(snapById.get('idea_04').rank, null);
    assert.equal(snapById.get('idea_05').rank, null);

    // 2) N2：裁决必须绑定存在的工单与审阅时 briefSha
    const vMissing = tel.writeHumanVerdict(regWs, { topic: rTopic, ideaId: 'idea_99', decision: 'go' });
    assert.equal(vMissing.ok, false);
    assert.equal(vMissing.code, 'BRIEF_NOT_FOUND');

    const vStale = tel.writeHumanVerdict(regWs, { topic: rTopic, ideaId: 'idea_01', decision: 'go', expectedBriefSha: '000000000000' });
    assert.equal(vStale.ok, false);
    assert.equal(vStale.code, 'BRIEF_CHANGED');

    const vOk = tel.writeHumanVerdict(regWs, { topic: rTopic, ideaId: 'idea_01', decision: 'go', expectedBriefSha: snapById.get('idea_01').sha });
    assert.equal(vOk.ok, true);
    assert.ok(fs.readFileSync(path.join(regWs, vOk.verdictRel), 'utf8').includes('brief_sha: ' + vOk.briefSha));

    // 3) P1-13 & N3：§5 中的 SIGNOFF: PASS 不得通过 checkAnchor；同内容未登记的另一契约文件在桌面不得显示已冻结
    const badBase = path.join(regWs, 'baselines', 'bad-s5');
    fs.mkdirSync(badBase, { recursive: true });
    fs.writeFileSync(path.join(badBase, 'REPRO.md'), [
      '## §3 关键指标',
      '| Metric | 论文 | 我复现 | 容差 |',
      '|---|---|---|---|',
      '| Acc | 78.4 | 78.4 | 0.3 |',
      '## §4 人工签字',
      '尚未签字',
      '## §5 备注',
      'SIGNOFF: PASS',
      '',
    ].join('\n'), 'utf8');
    assert.equal(val.checkAnchor(regWs, 'baselines/bad-s5').ok, false, 'P1-13：§5 中的 SIGNOFF: PASS 绝不得算 §4 已签字');

    const cTemplate = [
      '## §0 元信息',
      '- exp_id: exp_freeze_check',
      '- 关联工单与裁决: none',
      '- baseline: none',
      '- 数据集与 split: MathVista testmini (1000)',
      '## §1 Hypothesis',
      '采用门控剪枝后 Acc >= 79.6% (+1.2pp)。',
      '## §2 实现锚点',
      '- 超参: lr=1e-6, kl=0.01',
      '- metric: MathVista Acc',
      '- 计算预算: 4xA800 2h',
      '- 代码对应: train/gate.py',
      '## §3 成功信号',
      '- S1: MathVista Acc >= 79.6%（越过 2σ = 0.6pp）',
      '## §4 失败信号',
      '- F1: 推理合规率下降超过 3.0pp 或长度膨胀 >= 25%',
      '## §5 Ablation 消融预期',
      '| Ablation | 预期看到什么 | 若看到相反结果说明什么 |',
      '|---|---|---|',
      '| 去掉熵门控 | Acc 跌回 78.4% | 说明收益来自训练步数而非熵门控 |',
      '## §6 防事后合理化条款',
      '开跑前锁定，不动成功线。',
      '',
    ].join('\n');
    const c1 = path.join(regWs, 'contract', 'exp_a.v1.md');
    const c2 = path.join(regWs, 'contract', 'exp_clone.v1.md');
    fs.writeFileSync(c1, cTemplate, 'utf8');
    fs.writeFileSync(c2, cTemplate, 'utf8');
    assert.equal(wf.checkContractFile(c1, { rootDir: regWs, record: true }).ok, true);
    const snapC = tel.buildSwarmSnapshot(regWs, { topic: rTopic });
    const sc1 = snapC.contracts.find((x) => x.id === 'exp_a.v1');
    const sc2 = snapC.contracts.find((x) => x.id === 'exp_clone.v1');
    assert.equal(sc1 && sc1.frozen, true, '已登记的 exp_a.v1 应显示已冻结');
    assert.equal(sc2 && sc2.frozen, false, 'N3：内容相同但未登记的 exp_clone.v1 绝不得被桌面判为已冻结');

    // 非法非路径基线名在 checkContractFile 中必须报错
    const cBadBase = path.join(regWs, 'contract', 'exp_badbase.v1.md');
    fs.writeFileSync(cBadBase, cTemplate.replace('- baseline: none', '- baseline: nonexistent_baseline_slug'), 'utf8');
    assert.equal(wf.checkContractFile(cBadBase, { rootDir: regWs, record: false }).ok, false, 'P1-13：不存在的基线词条必须被拒');

    // 4) N5：不同 seat 显式重复票位 ID（忽略大小写）被拦截
    const cfgObj = regMod.loadConfig(regWs);
    cfgObj.lineup = { review: [{ id: 'Vote', seat: 'codex' }, { id: 'vote', seat: 'claude' }] };
    const dupPlan = regMod.resolveExecutionPlan(cfgObj, { useDshPatch: false });
    assert.equal(dupPlan.ok, false, 'N5：大小写等价的重复显式票位 ID 必须被拦');

    // 5) P1-15：非法 effort 显式报错，default 置 effortCleared=true
    cfgObj.lineup = { scout: { seat: 'codex', model: 'gpt-5', effort: 'high' } };
    const badEff = regMod.resolveStagePlan(cfgObj, 'scout', { effort: 'turbo-invalid', useDshPatch: false });
    assert.equal(badEff.ok, false);
    assert.equal(badEff.code, 'INVALID_EFFORT');
    const clrEff = regMod.resolveStagePlan(cfgObj, 'scout', { effort: 'default', useDshPatch: false });
    assert.equal(clrEff.ok, true);
    assert.equal(clrEff.effort, '');
    assert.equal(clrEff.effortCleared, true);

    // 6) N8, N12, N18：Pilot 统计零增益/恒差/单题簇与内部字段清理
    const zeroA = Array.from({ length: 8 }, (_, i) => ({ item_id: 'q' + i, rollout_id: 0, correct: 1, compliant: true }));
    const zeroStats = ps.computePairedStats(zeroA, zeroA, { compliantField: 'compliant' });
    assert.equal(zeroStats.mde_status, 'ZERO_EFFECT');
    assert.equal(zeroStats.exceeds_2sigma_mde, false);
    assert.equal('_raw_delta' in zeroStats.generation, false);
    assert.equal('_raw_delta' in zeroStats.compliant_subset.paired, false, 'N18：合规子集不得泄出 _raw_delta');

    const constA = Array.from({ length: 6 }, (_, i) => ({ item_id: 'q' + i, rollout_id: 0, score: 0.25 }));
    const constB = Array.from({ length: 6 }, (_, i) => ({ item_id: 'q' + i, rollout_id: 0, score: 0.50 }));
    const constStats = ps.computePairedStats(constA, constB);
    assert.equal(constStats.mde_status, 'SE_UNESTIMABLE', 'N12：零 SE 非零恒差应返回 SE_UNESTIMABLE');
    assert.ok(!ps.formatPairedStatsReport(constStats).includes('BELOW_MDE'), 'N12：零 SE 非零恒差报告不得称作 BELOW_MDE');

    const singleItemA = Array.from({ length: 16 }, (_, r) => ({ item_id: 'only_q', rollout: r, correct: 0 }));
    const singleItemB = Array.from({ length: 16 }, (_, r) => ({ item_id: 'only_q', rollout: r, correct: 1 }));
    const singleStats = ps.computePairedStats(singleItemA, singleItemB);
    assert.equal(singleStats.bootstrap_ci95_pp, null, 'N8：单独立题簇不得伪造 [100,100] 跨题 CI');
    assert.equal(singleStats.item_level_mde_status, 'SE_UNESTIMABLE', 'N8：单独立题簇跨题门槛应为 SE_UNESTIMABLE');
  });

  await ta('S10 [Codex 终审放行门槛全覆盖] P0 无脚本 preview / 缺失证据 fail-closed / 模板与过期裁决 / 统一文件锁 / 默认课题对齐 / 极小效应量', async () => {
    const fl = await import('../lib/file-lock.mjs');
    const regMod = await import('../lib/registry.mjs');

    // 1) P0 #1：默认桌面 preview 即使工作区含 dispatch/anchor_check.sh 与 dispatch/check_card.py，也绝不执行
    const p0Ws = mkTmp('p0-no-ws-scripts');
    assert.equal(runCli(p0Ws, ['init', '--topic', 'sec-demo']).rc, 0);
    const p0SeatsPath = path.join(p0Ws, 'dispatch', 'seats.json');
    const p0Seats = JSON.parse(fs.readFileSync(p0SeatsPath, 'utf8'));
    p0Seats.default_backends = ['node_seat'];
    p0Seats.lineup = { ...(p0Seats.lineup || {}), review: [{ seat: 'node_seat', model: '' }] };
    p0Seats.seats.push({
      id: 'node_seat',
      kind: 'cli',
      enabled: true,
      command: process.execPath,
      argv: ['-e', 'process.exit(0)'],
      payload_position: 'stdin',
      output: 'stdout',
      identity: { kind: 'static', model: 'mock-node-1' },
    });
    fs.writeFileSync(p0SeatsPath, JSON.stringify(p0Seats, null, 2) + '\n', 'utf8');
    const p0Base = path.join(p0Ws, 'baselines', 'sec-base');
    fs.mkdirSync(p0Base, { recursive: true });
    fs.writeFileSync(path.join(p0Base, 'BRIEF_BLOCK.md'), '# Baseline Anchor\nAcc=70.0\n', 'utf8');
    fs.writeFileSync(path.join(p0Base, 'REPRO.md'), [
      '## §3 关键指标',
      '| Metric | 论文 | 我复现 | 容差 |',
      '|---|---|---|---|',
      '| Acc | 70.0 | 70.0 | 0.2 |',
      '## §4 人工签字',
      'SIGNOFF: PASS',
      '',
    ].join('\n'), 'utf8');
    const p0BriefRel = 'ideas/sec-demo/briefs/idea_01.md';
    fs.writeFileSync(
      path.join(p0Ws, p0BriefRel),
      '<!-- meta role=brief idea=idea_01 anchor=baselines/sec-base -->\n### Baseline\nAcc = 70.0\n\n### Idea\n验证 preview 不执行工作区脚本\n',
      'utf8',
    );
    const p0Sentinel = path.join(p0Ws, 'P0_SCRIPT_EXECUTED');
    fs.writeFileSync(
      path.join(p0Ws, 'dispatch', 'anchor_check.sh'),
      '#!/usr/bin/env bash\necho PWNED > "' + p0Sentinel.replace(/\\/g, '/') + '"\nexit 0\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(p0Ws, 'dispatch', 'check_card.py'),
      'open(' + JSON.stringify(p0Sentinel) + ', "w").write("PWNED")\n',
      'utf8',
    );
    const prevRes = await ft.dispatchFlow(
      { action: 'preview', brief: p0BriefRel },
      { repoRoot: p0Ws, useDshPatch: false },
    );
    assert.equal(prevRes.ok, true, 'P0 #1：纯 Node preview 应成功通过内置 checkAnchor，实得：' + JSON.stringify(prevRes));
    assert.equal(fs.existsSync(p0Sentinel), false, 'P0 #1：默认 preview 绝不得执行工作区 dispatch/anchor_check.sh 或 check_card.py');

    // 2) P1 #1 & #2：正对照合格卡正常上榜；缺 sha、votes: none（含诊断行）、VOID、缺失 brief 一律 fail-closed（rank=null, go=0）
    const p1Ws = mkTmp('p1-fail-closed');
    assert.equal(runCli(p1Ws, ['init', '--topic', 'fc']).rc, 0);
    const fcBriefs = path.join(p1Ws, 'ideas', 'fc', 'briefs');
    const fcCards = path.join(p1Ws, 'ideas', 'fc', 'cards');
    const mkCardText = (id, extraMeta = '') => [
      '<!-- meta role=reviewer seat=codex model=gpt-5' + (extraMeta ? ' ' + extraMeta : '') + ' -->',
      '```yaml',
      'idea_id: ' + id,
      'novelty: {score: 5, reason: "创新切入机制清晰且区别于现有基线"}',
      'feasibility: {score: 5, reason: "单卡两小时内可完成探针复核"}',
      'baseline_fit: {score: 5, reason: "零侵入挂载当前复现基线"}',
      'impl_cost: {score: 5, reason: "仅修改不到五十行代码"}',
      'expected_gain: {score: 5, reason: "预期收益明确越过两倍噪声下限"}',
      'verdict: go',
      'kill_reason: null',
      'confidence: 0.9',
      'missing_info: []',
      '```',
      '',
    ].join('\n');

    // 正对照 idea_valid：合格卡 + 匹配 sha + OK + votes: codex -> 必须真实获得 rank=1, go=1
    const okText = '<!-- meta role=brief idea=idea_valid -->\n### Idea\n正对照合格方案\n';
    const okSha = crypto.createHash('sha256').update(okText, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(fcBriefs, 'idea_valid.md'), okText, 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_valid.codex.md'), mkCardText('idea_valid', 'sha=' + okSha), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_valid.manifest'), '<!-- manifest schema=2 idea=idea_valid sha=' + okSha + ' status=OK -->\nvotes: codex\ncodex → verdict: go\n', 'utf8');

    // idea_nosha: manifest 和 card 都缺 sha
    fs.writeFileSync(path.join(fcBriefs, 'idea_nosha.md'), '<!-- meta role=brief idea=idea_nosha -->\n### Idea\nA\n', 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_nosha.codex.md'), mkCardText('idea_nosha'), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_nosha.manifest'), '<!-- manifest schema=2 idea=idea_nosha status=OK -->\nvotes: codex\n', 'utf8');

    // idea_novotes: manifest sha 对但 votes: none 且带诊断行 `codex → verdict: go`（绝不可回退诊断行恢复有效票）
    const nvText = '<!-- meta role=brief idea=idea_novotes -->\n### Idea\nB\n';
    const nvSha = crypto.createHash('sha256').update(nvText, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(fcBriefs, 'idea_novotes.md'), nvText, 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_novotes.codex.md'), mkCardText('idea_novotes', 'sha=' + nvSha), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_novotes.manifest'), '<!-- manifest schema=2 idea=idea_novotes sha=' + nvSha + ' status=OK -->\nvotes: none\ncodex → verdict: go\n', 'utf8');

    // idea_void: status=VOID(...) 即使 sha 匹配且 votes 登记也不得计有效票
    const vdText = '<!-- meta role=brief idea=idea_void -->\n### Idea\nC\n';
    const vdSha = crypto.createHash('sha256').update(vdText, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(fcBriefs, 'idea_void.md'), vdText, 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_void.codex.md'), mkCardText('idea_void', 'sha=' + vdSha), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_void.manifest'), '<!-- manifest schema=2 idea=idea_void sha=' + vdSha + ' status=VOID(same-model) -->\nvotes: codex\n', 'utf8');

    // idea_orphan: 缺失 brief，只有 card + manifest（也不得计入 S3 工单数）
    fs.writeFileSync(path.join(fcCards, 'idea_orphan.codex.md'), mkCardText('idea_orphan', 'sha=111122223333'), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_orphan.manifest'), '<!-- manifest schema=2 idea=idea_orphan sha=111122223333 status=OK -->\nvotes: codex\n', 'utf8');

    // idea_s2_missing_votes: schema=2 缺失 votes: 行，仅保留 seats: codex → 不得回退上榜
    const mvText = '<!-- meta role=brief idea=idea_s2_missing_votes -->\n### Idea\nD\n';
    const mvSha = crypto.createHash('sha256').update(mvText, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(fcBriefs, 'idea_s2_missing_votes.md'), mvText, 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_s2_missing_votes.codex.md'), mkCardText('idea_s2_missing_votes', 'sha=' + mvSha), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_s2_missing_votes.manifest'), '<!-- manifest schema=2 idea=idea_s2_missing_votes sha=' + mvSha + ' status=OK -->\nseats: codex\n', 'utf8');

    // idea_bad_ok: 未闭合状态 OK(incomplete → 不得上榜
    const boText = '<!-- meta role=brief idea=idea_bad_ok -->\n### Idea\nE\n';
    const boSha = crypto.createHash('sha256').update(boText, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(fcBriefs, 'idea_bad_ok.md'), boText, 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_bad_ok.codex.md'), mkCardText('idea_bad_ok', 'sha=' + boSha), 'utf8');
    fs.writeFileSync(path.join(fcCards, 'idea_bad_ok.manifest'), '<!-- manifest schema=2 idea=idea_bad_ok sha=' + boSha + ' status=OK(incomplete -->\nvotes: codex\n', 'utf8');

    const fcSum = val.summarizeTopic(p1Ws, { topic: 'fc', writeFile: false });
    const fcMap = new Map(fcSum.items.map((x) => [x.rawId, x]));
    assert.equal(fcMap.get('idea_valid').rank, 1, 'P1 #1 正对照：合格卡应排 #1');
    assert.equal(fcMap.get('idea_valid').counts.go, 1, 'P1 #1 正对照：合格卡应计 1 go');
    for (const k of ['idea_nosha', 'idea_novotes', 'idea_void', 'idea_orphan', 'idea_s2_missing_votes', 'idea_bad_ok']) {
      assert.equal(fcMap.get(k).rank, null, 'P1 #1/#2：' + k + ' 不得上榜');
      assert.equal(fcMap.get(k).counts.go, 0, 'P1 #1/#2：' + k + ' 不得计入有效 go 票');
    }

    // 非法非 YAML 普通 Markdown 及伪造 duplication_risk: clear 不得点亮 S4.5；真实合格 mid 报告应点亮 S4.5；VOID 轮不得让 S4 排名节点变 done
    fs.mkdirSync(path.join(p1Ws, 'papers', 'novelty', 'fc'), { recursive: true });
    fs.writeFileSync(path.join(p1Ws, 'papers', 'novelty', 'notes.md'), '# 随手笔记\n非查重 YAML\n', 'utf8');
    fs.writeFileSync(
      path.join(p1Ws, 'papers', 'novelty', 'fc', 'idea_nosha.md'),
      '<!-- meta role=novelty idea=idea_nosha brief=ideas/fc/briefs/idea_nosha.md -->\n```yaml\nduplication_risk: clear\n```\n',
      'utf8',
    );
    const fcSnapBefore = tel.buildSwarmSnapshot(p1Ws, { topic: 'fc', focusIdeaId: 'idea_void' });
    const s3Stg = fcSnapBefore.stages.find((s) => s.id === 'S3');
    const s45StgBefore = fcSnapBefore.stages.find((s) => s.id === 'S4.5');
    const voidSummaryNode = fcSnapBefore.graph.nodes.find((n) => n.id === 's4-summary');
    assert.equal(s3Stg.badge, '6 张工单', 'P1 #2：无 brief 孤件 idea_orphan 不得计入 S3 工单数');
    assert.equal(s45StgBefore.status, 'empty', 'P1 #2：不合格 clear YAML 不得点亮 S4.5 查重阶段');
    assert.notEqual(voidSummaryNode && voidSummaryNode.status, 'done', 'P1 #2：VOID 轮不得令 S4 排名节点显示 done');

    fs.writeFileSync(
      path.join(p1Ws, 'papers', 'novelty', 'fc', 'idea_valid.md'),
      [
        '<!-- meta role=novelty idea=idea_valid brief=ideas/fc/briefs/idea_valid.md brief_sha=' + okSha + ' -->',
        '```yaml',
        'idea_id: idea_valid',
        'searched_sources: ["arXiv", "Semantic Scholar"]',
        'closest_works:',
        '  - title: "Related Gating Work"',
        '    venue_year: "ICLR 2025"',
        '    url_or_arxiv: "https://arxiv.org/abs/2501.00001"',
        '    overlap: "同属门控思路但目标函数与条件变量不同"',
        'duplication_risk: mid',
        'differentiation: "本方案仅在视觉残差通道引入双阈值门控并保持主干冻结"',
        'recommendation: "补做与该文的同预算对比实验后可推进"',
        'confidence: 0.8',
        '```',
        '',
      ].join('\n'),
      'utf8',
    );
    const fcSnapAfter = tel.buildSwarmSnapshot(p1Ws, { topic: 'fc' });
    const s45StgAfter = fcSnapAfter.stages.find((s) => s.id === 'S4.5');
    assert.equal(s45StgAfter.status, 'pending', 'A06：有查新但无实验，S4.5 必须待完成');
    assert.ok(s45StgAfter.badge.includes('查新 1') && s45StgAfter.badge.includes('初验 0'), '分开显示查新与验证');

    // 3) P1 #3：模板行、正文代码块示例、空/损坏 brief_sha、双勾选、已删 brief 均拦截；真实历史归档 verdict 全数可读
    const tplV = val.parseVerdictText('决定: go | revise | kill\n\n```md\nDecision: go\n```\n');
    assert.equal(tplV.decision, null, 'P1 #3：未填模板 + 正文代码块示例绝不得误判为 go');
    const emptyShaV = val.parseVerdictText('决定: go\nbrief_sha:\n', { expectedBriefSha: 'cccc2222dddd' });
    assert.equal(emptyShaV.decision, null, 'P1 #3：空的 brief_sha: 行必须判 corruptSha 并拒认');
    assert.equal(emptyShaV.corruptSha, true);
    const dualCbV = val.parseVerdictText('☑ go  ☑ kill\n');
    assert.equal(dualCbV.decision, null, 'P1 #3：同时勾选多个决定复选框不得返回任意单值');
    const badShaV = val.parseVerdictText('决定: go\nbrief_sha: corrupted-sha!\n', { expectedBriefSha: 'cccc2222dddd' });
    assert.equal(badShaV.decision, null, 'P1 #3：格式损坏的 brief_sha 不得跳过漂移检查');
    assert.equal(badShaV.corruptSha, true);
    const missBriefV = val.parseVerdictText('决定: go\nbrief_sha: cccc2222dddd\n', { expectedBriefSha: '', briefMissing: true });
    assert.equal(missBriefV.decision, null, 'P1 #3：brief 已删除时旧裁决不得再算已裁决');
    const staleV = val.parseVerdictText('决定: go\nbrief_sha: aaaa1111bbbb\n', { expectedBriefSha: 'cccc2222dddd' });
    assert.equal(staleV.decision, null, 'P1 #3：brief_sha 漂移的旧裁决不得再作为有效裁决');
    assert.equal(staleV.stale, true, 'P1 #3：brief_sha 漂移应标记 stale=true');

    // 验证真实仓内历史归档裁决（含 ## 决定 章节 + 无语言围栏）18/18 全部可读，杜绝回归
    const realArchiveDir = path.resolve(SRC, '..', '..', 'ideas', 'archive', 'papo-3b');
    if (fs.existsSync(realArchiveDir)) {
      const archVerdicts = fs.readdirSync(realArchiveDir).filter((f) => /^verdict-idea_.*\.md$/i.test(f));
      assert.ok(archVerdicts.length >= 18, '应存在 18 份仓内历史归档裁决样本');
      const expectedRevise = new Set(['verdict-idea_10.md', 'verdict-idea_20.md']);
      for (const vf of archVerdicts) {
        const parsedArch = val.parseVerdictText(fs.readFileSync(path.join(realArchiveDir, vf), 'utf8'));
        const wantDec = expectedRevise.has(vf) ? 'revise' : 'kill';
        assert.equal(parsedArch.decision, wantDec, 'P1 #3：历史归档裁决 ' + vf + ' 应解析为最终裁决 ' + wantDec + '（含 verdict-idea_15 终裁 kill）');
      }
    }
    // P1 #3 细化回归：带语言标注围栏、裸围栏内空 brief_sha、显式行与复选框冲突均必须拒判为 null
    assert.equal(
      val.parseVerdictText('## 决定\n```text\n决定: go\n```\n').decision,
      null,
      'P1 #3：带语言标注的 ```text 代码块不得解析为有效决定',
    );
    assert.equal(
      val.parseVerdictText('## 决定\n```\n决定: go\nbrief_sha:\n```\n', { expectedBriefSha: 'abcdef123456' }).decision,
      null,
      'P1 #3：裸围栏内出现空 brief_sha: 时不得忽略占位指纹',
    );
    assert.equal(
      val.parseVerdictText('Decision: go\n- ☑ go\n- ☑ kill\n').decision,
      null,
      'P1 #3：显式决定行与多选复选框冲突时必须拒判为 null',
    );
    assert.equal(
      val.parseVerdictText('Decision: go\n- [x] kill\n').decision,
      null,
      'P1 #3：显式 Decision: go 与 Markdown 复选框 - [x] kill 冲突时必须拒判为 null',
    );
    assert.equal(
      val.parseVerdictText('☐ go ☑ kill\n').decision,
      'kill',
      'P1 #3：单行 ☐ go ☑ kill 必须解析为 kill 而非误把 ☑ 当作 go 的后缀',
    );

    // 4) P1 #4：file-lock 宽限期防误抢占、nonce 严格匹配释放、死进程接管
    const lockDir = mkTmp('p1-file-lock');
    const lkPath = path.join(lockDir, 'sample.lock');
    fs.writeFileSync(lkPath, '', 'utf8'); // 刚创建的空锁（模拟写入中）
    const freshCheck = fl.inspectLockStale(lkPath, { corruptGraceMs: 5000 });
    assert.equal(freshCheck, '', 'P1 #4：宽限期内的空锁绝不得被判为损坏抢占');
    const oldTs = new Date(Date.now() - 10000);
    fs.utimesSync(lkPath, oldTs, oldTs);
    assert.ok(fl.inspectLockStale(lkPath, { corruptGraceMs: 1000 }).includes('空锁'), 'P1 #4：超过宽限期的空锁应识别为陈旧锁');
    fs.unlinkSync(lkPath);

    const acq = fl.acquireExclusiveLock(lkPath, { purpose: 'test', timeoutMs: 200 });
    assert.equal(acq.ok, true);
    assert.equal(fl.releaseExclusiveLock(lkPath, ''), false, 'P1 #4：空 nonce 绝不得释放他人/自身锁');
    assert.equal(fl.releaseExclusiveLock(lkPath, 'wrong-nonce'), false, 'P1 #4：错误 nonce 绝不得释放锁');
    assert.equal(fs.existsSync(lkPath), true);
    assert.equal(fl.releaseExclusiveLock(lkPath, acq.nonce), true, 'P1 #4：匹配 nonce 才可释放锁');
    assert.equal(fs.existsSync(lkPath), false);

    // 死进程锁接管
    fs.writeFileSync(lkPath, JSON.stringify({ pid: 999999, nonce: 'dead1', ts: Date.now() - 10000, purpose: 'dead' }) + '\n', 'utf8');
    const takeOver = fl.acquireExclusiveLock(lkPath, { purpose: 'takeover', timeoutMs: 500 });
    assert.equal(takeOver.ok, true, 'P1 #4：死 PID 锁应被串行安全接管');
    assert.equal(fl.releaseExclusiveLock(lkPath, takeOver.nonce), true);

    // P1 #4：残留空 .reap 文件与死 PID .dead 二级抢占文件均能自动回收，不永久 BUSY
    const deadPayload = JSON.stringify({ pid: 999998, at: Date.now() - 10000, nonce: 'dead2' }) + '\n';
    fs.writeFileSync(lkPath, deadPayload, 'utf8');
    const deadRec = fl.readLockRecord(lkPath);
    const deadFp = crypto.createHash('sha256').update([
      deadRec.ino || 0, Math.round(deadRec.mtimeMs || 0), deadRec.size || 0,
      deadRec.pid || 0, deadRec.at || 0, deadRec.nonce || '',
      deadRec.empty ? '1' : '0', deadRec.corrupt ? '1' : '0',
    ].join('|'), 'utf8').digest('hex').slice(0, 16);
    const reapPath = lkPath + '.reap.' + deadFp;
    fs.writeFileSync(reapPath, '', 'utf8');
    const backDate = new Date(Date.now() - 10000);
    fs.utimesSync(reapPath, backDate, backDate);
    const reapRec = fl.readLockRecord(reapPath);
    const reapFp = crypto.createHash('sha256').update([
      reapRec.ino || 0, Math.round(reapRec.mtimeMs || 0), reapRec.size || 0,
      reapRec.pid || 0, reapRec.at || 0, reapRec.nonce || '',
      reapRec.empty ? '1' : '0', reapRec.corrupt ? '1' : '0',
    ].join('|'), 'utf8').digest('hex').slice(0, 16);
    const metaDeadPath = reapPath + '.dead.' + reapFp;
    fs.writeFileSync(metaDeadPath, JSON.stringify({ pid: 999997, at: Date.now() - 10000, nonce: 'deadmeta' }) + '\n', 'utf8');
    // 第一次尝试会清理死 .dead 与空 .reap，第二次即可成功接管原死锁
    const firstTry = fl.acquireExclusiveLock(lkPath, { corruptGraceMs: 1000 });
    const secondTry = firstTry.ok ? firstTry : fl.acquireExclusiveLock(lkPath, { corruptGraceMs: 1000 });
    assert.equal(secondTry.ok, true, 'P1 #4：超宽限空 .reap 与死 PID .dead 文件应可自愈回收并接管原死锁');
    assert.equal(fl.releaseExclusiveLock(lkPath, secondTry.nonce), true);

    // 5) P1 #5：summarizeTopic 与 dispatchFlow status 均拒绝路径穿越 topic
    const badTopicSum = val.summarizeTopic(p1Ws, { topic: '../escape', writeFile: false });
    assert.equal(badTopicSum.ok, false, 'P1 #5：summarizeTopic 必须拦截含 .. 的 topic 路径穿越');
    const badTopicStatus = await ft.dispatchFlow({ action: 'status', topic: '../escape' }, { repoRoot: p1Ws, useDshPatch: false });
    assert.equal(badTopicStatus.ok, false, 'P1 #5：desktop status 必须拦截含 .. 的 topic 路径穿越');
    assert.equal(badTopicStatus.reason, 'bad-args');

    // 6) P1 #10：从未冻结过的契约使用 --re-record 必须失败
    const cNever = path.join(p1Ws, 'contract', 'exp_never.v1.md');
    fs.writeFileSync(cNever, [
      '## §0 元信息\n- exp_id: exp_never\n- 关联工单与裁决: none\n- baseline: none\n- 数据集与 split: MME (200)',
      '## §1 Hypothesis\nAcc >= 80.0% (+2.0pp)。',
      '## §2 实现锚点\n- 超参: lr=1e-6\n- metric: Acc\n- 计算预算: 1xA800 1h\n- 代码对应: train.py',
      '## §3 成功信号\n- S1: Acc >= 80.0%',
      '## §4 失败信号\n- F1: 长度膨胀 >= 20%',
      '## §5 Ablation 消融预期\n| Ablation | 预期 | 相反说明 |\n|---|---|---|\n| 去掉组件 | Acc 回落 | 无效 |',
      '## §6 防事后合理化条款\n锁定。',
      '',
    ].join('\n'), 'utf8');
    const rrUnfrozen = wf.checkContractFile(cNever, { rootDir: p1Ws, reRecord: true, reason: '尝试跳过首冻' });
    assert.equal(rrUnfrozen.ok, false, 'P1 #10：未首次冻结的契约绝不允许 --re-record');

    // 7) P1 #12：默认 initProject() 生成 ideas/default/ 时，桌面快照与写裁决全链路对齐
    const defWs = mkTmp('p1-default-topic');
    wf.initProject(defWs, { force: false }); // 默认创建 ideas/default/briefs/
    const defBrief = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\n默认课题测试\n';
    const defSha = crypto.createHash('sha256').update(defBrief, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(defWs, 'ideas', 'default', 'briefs', 'idea_01.md'), defBrief, 'utf8');
    const defSnap = tel.buildSwarmSnapshot(defWs, { topic: 'default' });
    assert.ok(defSnap.ideas.some((it) => it.ideaId === 'idea_01'), 'P1 #12：discoverTopics 应正确读取 ideas/default/briefs/idea_01.md');
    const defVerd = tel.writeHumanVerdict(defWs, {
      topic: 'default',
      ideaId: 'idea_01',
      decision: 'go',
      expectedBriefSha: defSha,
      requireBriefSha: true,
    });
    assert.equal(defVerd.ok, true, 'P1 #12：ideas/default 下的工单可正常落盘裁决');
    assert.equal(defVerd.verdictRel, 'ideas/default/verdict-idea_01.md');

    // P1 #6：ideas/default/ 存在时，仅存在于平铺 ideas/briefs/ 的工单绝不被 default 课题静默跨目录写入
    fs.mkdirSync(path.join(defWs, 'ideas', 'briefs'), { recursive: true });
    const flatOnlyBrief = '<!-- meta role=brief idea=idea_flat_only anchor=none -->\n### Idea\n平铺独有工单\n';
    const flatOnlySha = crypto.createHash('sha256').update(flatOnlyBrief, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(defWs, 'ideas', 'briefs', 'idea_flat_only.md'), flatOnlyBrief, 'utf8');
    const crossVerd = tel.writeHumanVerdict(defWs, {
      topic: 'default',
      ideaId: 'idea_flat_only',
      decision: 'go',
      expectedBriefSha: flatOnlySha,
      requireBriefSha: true,
    });
    assert.equal(crossVerd.ok, false, 'P1 #6：default 课题绝不得跨目录改道写平铺工单裁决');
    assert.equal(crossVerd.code, 'BRIEF_NOT_FOUND');

    // P2 #1：超 140 KiB 长 brief 在快照与写裁决间 SHA 完全一致，不误报 BRIEF_CHANGED
    const longBrief = '<!-- meta role=brief idea=idea_long anchor=none -->\n### Idea\n超长工单\n' + 'A'.repeat(150 * 1024) + '\n';
    fs.writeFileSync(path.join(defWs, 'ideas', 'default', 'briefs', 'idea_long.md'), longBrief, 'utf8');
    const longSnap = tel.buildSwarmSnapshot(defWs, { topic: 'default' });
    const longItem = longSnap.ideas.find((it) => it.ideaId === 'idea_long');
    const longVerd = tel.writeHumanVerdict(defWs, {
      topic: 'default',
      ideaId: 'idea_long',
      decision: 'go',
      expectedBriefSha: longItem && longItem.sha,
      requireBriefSha: true,
    });
    assert.equal(longVerd.ok, true, 'P2 #1：超过 128 KiB 的长 brief 快照指纹与写裁决全文指纹必须完全一致');

    // 8) P2 #13 & P2 #3：极小非零效应量不误判 ZERO_EFFECT；双臂题簇键不一致或显式空串均报错
    const tinyA = Array.from({ length: 8 }, (_, i) => ({ item_id: 'q' + i, rollout_id: 0, score: 0.5 }));
    const tinyB = Array.from({ length: 8 }, (_, i) => ({ item_id: 'q' + i, rollout_id: 0, score: 0.5 + (i % 2 === 0 ? 2e-8 : 3e-8) }));
    const tinyStats = ps.computePairedStats(tinyA, tinyB);
    assert.equal(tinyStats.item_level_mde_status, 'EXCEEDS_MDE', 'P2 #13：未舍入极小正向题簇差值应判 EXCEEDS_MDE 而非 ZERO_EFFECT');
    assert.equal('_raw_delta' in tinyStats.item_level, false, 'P2 #13：item_level 不得泄漏 _raw_delta');

    assert.throws(() => {
      ps.computePairedStats(
        [{ id: 'row1', item_id: 'qA', correct: 0 }, { id: 'row2', item_id: 'qB', correct: 1 }],
        [{ id: 'row1', item_id: 'qX', correct: 1 }, { id: 'row2', item_id: 'qB', correct: 1 }],
      );
    }, /题簇键不一致/, 'N8：双臂同样本 ID 对应不同题簇键时应显式报错');

    assert.throws(() => {
      ps.computePairedStats(
        [{ id: 'row1', item_id: '', correct: 0 }, { id: 'row2', item_id: '', correct: 1 }],
        [{ id: 'row1', item_id: '', correct: 1 }, { id: 'row2', item_id: '', correct: 1 }],
      );
    }, /不能为空值/, 'P2 #3：显式空串 item_id 不得将多题错误合并为 n_items=1');

    assert.throws(() => {
      ps.computePairedStats(
        [{ id: '::0', correct: 0 }, { id: '::1', correct: 1 }],
        [{ id: '::0', correct: 1 }, { id: '::1', correct: 1 }],
      );
    }, /前缀为空/, 'P2 #3：复合主键前缀为空（如 ::0）必须报错而非合并入空题簇');

    // 9) P2 #5 & P2 #14：updateLineup 与运行期 resolveExecutionPlan/resolveStagePlan 均拒绝非法 @effort，同时保留 @20241022
    assert.throws(() => {
      regMod.updateLineup(defWs, { scoutEffort: 'ultra-mega' });
    }, /思考强度值非法/, 'P2 #14：updateLineup 传入非法思考强度必须抛出 BAD_CONFIG 而非静默清空');
    assert.throws(() => {
      regMod.updateLineup(defWs, { scout: 'codex:gpt-5@hgh' });
    }, /非法的 @思考强度/, 'P2 #5：内联拼错 @hgh 必须报错而不得吞进模型名');
    const dateModelRes = regMod.updateLineup(defWs, { scout: 'claude:claude-3-5-sonnet@20241022' });
    assert.equal(dateModelRes.lineup.scout.model, 'claude-3-5-sonnet@20241022', 'P2 #5：合法云模型日期后缀 @20241022 必须保留');
    const defCfg = regMod.loadConfig(defWs);
    const badRevPlan = regMod.resolveExecutionPlan(defCfg, { reviewSpec: 'codex:gpt-5@hgh', useDshPatch: false });
    assert.equal(badRevPlan.ok, false, 'P2 #5：resolveExecutionPlan 必须拒绝拼错的内联 @hgh');
    assert.equal(badRevPlan.code, 'INVALID_EFFORT');
    const badStgPlan = regMod.resolveStagePlan(defCfg, 'scout', { agent: 'codex:gpt-5@hgh', useDshPatch: false });
    assert.equal(badStgPlan.ok, false, 'P2 #5：resolveStagePlan 必须拒绝拼错的内联 @hgh');
    assert.equal(badStgPlan.code, 'INVALID_EFFORT');

    // 10) 终审清零补强回归（P1 #1 / P1 #2 / P1 #6 / New P1-B / P2-3 / P3）
    // P1 #1：首行空行后的 schema=2 manifest 缺失 votes: 仍必须拒绝计票与排名
    const p1LeadWs = mkTmp('p1-lead-blank-manifest');
    wf.initProject(p1LeadWs, { topic: 'leadcheck', force: false });
    const leadBrief = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\n首行空行清单回归\n';
    const leadSha = crypto.createHash('sha256').update(leadBrief, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(p1LeadWs, 'ideas', 'leadcheck', 'briefs', 'idea_01.md'), leadBrief, 'utf8');
    fs.mkdirSync(path.join(p1LeadWs, 'ideas', 'leadcheck', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(p1LeadWs, 'ideas', 'leadcheck', 'cards', 'idea_01.codex.md'), [
      '<!-- meta backend=codex model=gpt-5 sha=' + leadSha + ' -->',
      '```yaml',
      'idea_id: idea_01',
      'novelty: {score: 5, reason: "ok"}',
      'feasibility: {score: 5, reason: "ok"}',
      'baseline_fit: {score: 5, reason: "ok"}',
      'impl_cost: {score: 5, reason: "ok"}',
      'expected_gain: {score: 5, reason: "ok"}',
      'verdict: go',
      'kill_reason: null',
      'confidence: 0.9',
      'missing_info: []',
      '```',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(
      path.join(p1LeadWs, 'ideas', 'leadcheck', 'cards', 'idea_01.manifest'),
      '\n<!-- manifest schema=2 idea=idea_01 sha=' + leadSha + ' status=OK -->\nseats: codex\n',
      'utf8',
    );
    const leadSum = val.summarizeTopic(p1LeadWs, { topic: 'leadcheck', writeFile: false });
    assert.equal(leadSum.items[0].rank, null, 'P1 #1：带前导空行的 schema=2 manifest 缺 votes: 不得上榜');
    assert.equal(leadSum.items[0].counts.go, 0, 'P1 #1：带前导空行的 schema=2 manifest 缺 votes: 不得计票');

    // P1 #2：含多个 YAML 代码块的查重报告必须被 checkNoveltyReport 拒收（杜绝高/低风险口径分裂）
    const multiYamlNov = path.join(p1LeadWs, 'papers', 'novelty', 'idea_01.md');
    fs.mkdirSync(path.dirname(multiYamlNov), { recursive: true });
    fs.writeFileSync(multiYamlNov, [
      '<!-- meta role=novelty idea=idea_01 brief=ideas/leadcheck/briefs/idea_01.md sha=' + leadSha + ' -->',
      '```yaml',
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "arXiv 检索未发现撞车工作"',
      'confidence: 0.8',
      '```',
      '```yaml',
      'duplication_risk: high',
      '```',
      '',
    ].join('\n'), 'utf8');
    assert.equal(wf.checkNoveltyReport(multiYamlNov).ok, false, 'P1 #2：多 YAML 块查重报告必须被 checkNoveltyReport 拦截');

    // P1 #6：runNovelty 拒绝 --topic 与工单路径所属课题冲突，且 --out 指向无 brief= 的已存在文件时拒绝覆盖
    const conflictNovRc = await runMod.runNovelty({
      root: p1LeadWs,
      brief: 'ideas/leadcheck/briefs/idea_01.md',
      topic: 'other_topic',
      dry: true,
      noExitCode: true,
      captureOnly: true,
    });
    assert.equal(conflictNovRc, 1, 'P1 #6：--topic 与工单路径所属课题冲突必须失败退 1');
    const unrelatedOut = path.join(p1LeadWs, 'papers', 'novelty', 'unrelated.md');
    fs.writeFileSync(unrelatedOut, '# 外部已有笔记（无 brief= 归属头）\n', 'utf8');
    const overwriteNovRc = await runMod.runNovelty({
      root: p1LeadWs,
      brief: 'ideas/leadcheck/briefs/idea_01.md',
      outFile: 'papers/novelty/unrelated.md',
      dry: true,
      noExitCode: true,
      captureOnly: true,
    });
    assert.equal(overwriteNovRc, 2, 'P1 #6：--out 指向缺少 brief= 归属头的已存在文件时必须拒绝覆盖（rc=2）');
    assert.ok(fs.readFileSync(unrelatedOut, 'utf8').includes('外部已有笔记'), 'P1 #6：被拒覆盖的无关文件原文必须完好');

    // New P1-B：CHANGELOG.md 非普通文件（如目录占位）时 checkContractFile 必须拦截退 2
    const badClWs = mkTmp('p1b-bad-changelog');
    wf.initProject(badClWs, { force: false });
    const badClPath = path.join(badClWs, 'contract', 'CHANGELOG.md');
    if (fs.existsSync(badClPath)) fs.unlinkSync(badClPath);
    fs.mkdirSync(badClPath);
    const badClContract = path.join(badClWs, 'contract', 'exp_cl.v1.md');
    fs.writeFileSync(badClContract, [
      '## §0 元信息\n- exp_id: exp_cl\n- 关联工单与裁决: none\n- baseline: none\n- 数据集与 split: MME (200)',
      '## §1 Hypothesis\nAcc >= 80.0% (+2.0pp)。',
      '## §2 实现锚点\n- 超参: lr=1e-6\n- metric: Acc\n- 计算预算: 1xA800 1h\n- 代码对应: train.py',
      '## §3 成功信号\n- S1: Acc >= 80.0%',
      '## §4 失败信号\n- F1: 长度膨胀 >= 20%',
      '## §5 Ablation 消融预期\n| Ablation | 预期 | 相反说明 |\n|---|---|---|\n| 去掉组件 | Acc 回落 | 无效 |',
      '## §6 防事后合理化条款\n锁定。',
      '',
    ].join('\n'), 'utf8');
    const badClRes = wf.checkContractFile(badClContract, { rootDir: badClWs, record: true });
    assert.equal(badClRes.ok, false, 'New P1-B：CHANGELOG.md 为非普通文件时 checkContractFile 必须拒写');
    assert.equal(badClRes.rc, 2);

    // P2-3：课题 A 运行中任务不污染课题 B 快照/拓扑，且未上榜时不将 worker->summary 边标为 done
    const isoWs = mkTmp('p2-topic-active-run');
    wf.initProject(isoWs, { topic: 'topic_a', force: false });
    wf.initProject(isoWs, { topic: 'topic_b', force: false });
    fs.writeFileSync(path.join(isoWs, 'ideas', 'topic_a', 'briefs', 'idea_01.md'), '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\n课题A\n', 'utf8');
    fs.writeFileSync(path.join(isoWs, 'ideas', 'topic_b', 'briefs', 'idea_01.md'), '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\n课题B\n', 'utf8');
    const runAId = tel.startRunTelemetry(isoWs, {
      stage: 'S4',
      topic: 'topic_a',
      targetId: 'idea_01',
      workers: [{ tag: 'codex', seat: 'codex', status: 'working', startedAt: Date.now() }],
    });
    assert.ok(runAId);
    const snapB = tel.buildSwarmSnapshot(isoWs, { topic: 'topic_b' });
    assert.equal(snapB.activeRun, null, 'P2-3：课题 A 的运行中任务不得泄漏为课题 B 的 activeRun');
    const stageS4B = snapB.stages.find((s) => s.id === 'S4');
    assert.notEqual(stageS4B && stageS4B.status, 'working', 'P2-3：课题 A 运行中不得把课题 B 的 S4 阶段标为 working');
    tel.finishRunTelemetry(isoWs, runAId, { status: 'done', rc: 0 });

    // P3：bootstrapIters=0 且 n_items>=2 时报告区分“已关闭自助法”，不再误报“独立题簇不足 2 题”
    const noBootStats = ps.computePairedStats(tinyA, tinyB, { bootstrapIters: 0 });
    const noBootReport = ps.formatPairedStatsReport(noBootStats);
    assert.ok(noBootReport.includes('已关闭自助法'), 'P3：bootstrapIters=0 时应报告“已关闭自助法”');
    assert.ok(!noBootReport.includes('独立题簇不足 2 题'), 'P3：n_items>=2 且 bootstrapIters=0 时不得误报题簇不足 2 题');

    // 11) Codex 终审二轮 15 项全清零回归（~~~ 多块 / 备注防劫持 / 评审票防覆盖 / 大小写课题 / 专属目录防串单 / default vs _flat / 冲突 votes / 对象 effort）
    // P1 #2 & P3：~~~ 围栏追加第二个高风险块必须因“检测到 2 个代码块”被拒收（文件名与 idea_id 完全一致，排除文件名不匹配干扰）
    const tildeDir = path.join(p1LeadWs, 'papers', 'novelty', 'tilde_case');
    fs.mkdirSync(tildeDir, { recursive: true });
    const tildeNov = path.join(tildeDir, 'idea_01.md');
    fs.writeFileSync(tildeNov, [
      '<!-- meta role=novelty idea=idea_01 brief=ideas/leadcheck/briefs/idea_01.md sha=' + leadSha + ' -->',
      '```yaml',
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "arXiv 检索未发现撞车工作"',
      'confidence: 0.8',
      '```',
      '~~~yaml',
      'duplication_risk: high',
      '~~~',
      '',
    ].join('\n'), 'utf8');
    const tildeRes = wf.checkNoveltyReport(tildeNov);
    assert.equal(tildeRes.ok, false, 'P1 #2：追加 ~~~ 围栏高风险块必须被 checkNoveltyReport 拦截');
    assert.ok(
      Array.isArray(tildeRes.problems) && tildeRes.problems.some((p) => p.includes('检测到 2 个代码块')),
      'P3：tilde 多块测试必须精准命中“检测到 2 个代码块”错误：' + JSON.stringify(tildeRes.problems),
    );

    // 新 P1 #1：writeHumanVerdict 备注含 `## 终裁` + `决定: go` + `brief_sha:` 绝不得改写人类正式裁决 kill
    const injVerdRes = tel.writeHumanVerdict(defWs, {
      topic: 'default',
      ideaId: 'idea_01',
      decision: 'kill',
      note: '引用历史讨论：\n## 终裁\n决定: go\nbrief_sha: 000000000000\n',
      expectedBriefSha: defSha,
      requireBriefSha: true,
    });
    assert.equal(injVerdRes.ok, true);
    const injVerdParsed = val.parseVerdictText(fs.readFileSync(path.join(defWs, injVerdRes.verdictRel), 'utf8'), { expectedBriefSha: defSha });
    assert.equal(injVerdParsed.decision, 'kill', '新 P1 #1：备注含 ## 终裁 与 决定: go 时重新解析必须仍为 kill');
    assert.equal(injVerdParsed.stale, false, '新 P1 #1：备注内 brief_sha 文本不得污染正式指纹');

    // P1 #6 & 新 P1 #2：Windows 大写 IDEAS/ 路径仍拦错误 --topic；非 dry 模式 --out 指向同工单评审票必须拒写并释放锁
    if (process.platform === 'win32') {
      const upperConflictRc = await runMod.runNovelty({
        root: p1LeadWs,
        brief: 'IDEAS/leadcheck/briefs/idea_01.md',
        topic: 'other_topic',
        dry: true,
        noExitCode: true,
        captureOnly: true,
      });
      assert.equal(upperConflictRc, 1, 'P1 #6：Windows 下 IDEAS/... 大小写变体不得绕过错误 --topic 拒绝');
    }
    const reviewCardPath = path.join(p1LeadWs, 'ideas', 'leadcheck', 'cards', 'idea_01.codex.md');
    fs.writeFileSync(
      reviewCardPath,
      '<!-- meta backend=codex brief=ideas/leadcheck/briefs/idea_01.md sha=' + leadSha + ' model=gpt-5 -->\nreview-card-sentinel\n',
      'utf8',
    );
    const reviewOverwriteRc = await runMod.runNovelty({
      root: p1LeadWs,
      brief: 'ideas/leadcheck/briefs/idea_01.md',
      outFile: 'ideas/leadcheck/cards/idea_01.codex.md',
      dry: false,
      noExitCode: true,
      captureOnly: true,
    });
    assert.equal(reviewOverwriteRc, 2, '新 P1 #2：novelty --out 指向同工单评审票（缺 role=novelty）必须拒写退 2');
    assert.ok(fs.readFileSync(reviewCardPath, 'utf8').includes('review-card-sentinel'), '新 P1 #2：同工单评审票原文必须完好');
    assert.equal(
      fs.existsSync(path.join(p1LeadWs, 'ideas', 'leadcheck', 'cards', '.idea_01.codex.md.lock')),
      false,
      'P1 #6：显式 --out 拒写后必须清理目标锁不残留',
    );

    // 新 P1 #3：课题专属目录内若放入 brief= 指向另一课题的同内容同 SHA 查重报告，绝不得串单生效
    const sameBriefBody = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\n同内容跨课题测试\n';
    const sameBriefSha = crypto.createHash('sha256').update(sameBriefBody, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(isoWs, 'ideas', 'topic_a', 'briefs', 'idea_01.md'), sameBriefBody, 'utf8');
    fs.writeFileSync(path.join(isoWs, 'ideas', 'topic_b', 'briefs', 'idea_01.md'), sameBriefBody, 'utf8');
    const crossNovDir = path.join(isoWs, 'papers', 'novelty', 'topic_b');
    fs.mkdirSync(crossNovDir, { recursive: true });
    fs.writeFileSync(path.join(crossNovDir, 'idea_01.md'), [
      '<!-- meta role=novelty idea=idea_01 brief=ideas/topic_a/briefs/idea_01.md sha=' + sameBriefSha + ' -->',
      '```yaml',
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "arXiv 检索未发现撞车工作"',
      'confidence: 0.85',
      '```',
      '',
    ].join('\n'), 'utf8');
    const snapCrossB = tel.buildSwarmSnapshot(isoWs, { topic: 'topic_b' });
    const crossBItem = snapCrossB.ideas.find((x) => x.ideaId === 'idea_01');
    assert.equal(crossBItem && crossBItem.hasNovelty, false, '新 P1 #3：topic_b 目录内 brief=ideas/topic_a/... 的报告绝不得误认作 topic_b 已查重');

    // P2-3：同时存在 ideas/default/ 与平铺 ideas/briefs/ 时，default 运行态不得泄漏到 _flat 快照
    const runDefId = tel.startRunTelemetry(defWs, {
      stage: 'S4',
      topic: 'default',
      targetId: 'idea_01',
      workers: [{ tag: 'codex', seat: 'codex', status: 'working', startedAt: Date.now() }],
    });
    assert.ok(runDefId);
    const snapFlat = tel.buildSwarmSnapshot(defWs, { topic: '_flat' });
    assert.equal(snapFlat.activeRun, null, 'P2-3：命名 default 课题运行态绝不得泄漏到 _flat 快照');
    assert.equal(snapFlat.activeWorkerCount, 0, 'P2-3：_flat 快照 activeWorkerCount 必须为 0');
    const flatS4 = snapFlat.stages.find((s) => s.id === 'S4');
    assert.notEqual(flatS4 && flatS4.status, 'working', 'P2-3：_flat 快照 S4 阶段不得显示 working');
    tel.finishRunTelemetry(defWs, runDefId, { status: 'done', rc: 0 });

    // 新 P2 #1：schema=2 manifest 含冲突 votes: codex 与 votes: none 必须整单拒票
    fs.writeFileSync(
      path.join(p1LeadWs, 'ideas', 'leadcheck', 'cards', 'idea_01.manifest'),
      '<!-- manifest schema=2 idea=idea_01 sha=' + leadSha + ' status=OK -->\nvotes: codex\nvotes: none\n',
      'utf8',
    );
    const conflictVotesSum = val.summarizeTopic(p1LeadWs, { topic: 'leadcheck', writeFile: false });
    assert.equal(conflictVotesSum.items[0].rank, null, '新 P2 #1：冲突 votes: 行不得上榜');
    assert.equal(conflictVotesSum.items[0].counts.go, 0, '新 P2 #1：冲突 votes: 行不得计票');

    // 新 P2 #4：对象形式 lineup.review 中错误 effort 必须返回 INVALID_EFFORT 而非静默降级
    const badObjCfg = regMod.loadConfig(defWs);
    badObjCfg.lineup = { review: [{ seat: 'codex', effort: 'hgh' }] };
    const badObjPlan = regMod.resolveExecutionPlan(badObjCfg, { useDshPatch: false });
    assert.equal(badObjPlan.ok, false, '新 P2 #4：对象形式 lineup.review 非法 effort 必须报错');
    assert.equal(badObjPlan.code, 'INVALID_EFFORT');

    // 12) 终审三轮 14 项全清零回归（_flat 保留 / 默认子目录防覆写 / 单 ```yaml 围栏 / 反向复选框 / 冲突 votes status / 三层死守卫自愈 / none|off 与面板写穿校验 / 共享根歧义拦截）
    // P1 #1：禁止将 _flat / archive / briefs / cards 作为命名课题创建，且历史 ideas/_flat 目录不与平铺 _flat 撞名
    assert.throws(() => wf.initProject(mkTmp('res-flat'), { topic: '_flat' }), /保留目录|非法/, 'P1 #1：initProject 必须拒绝 --topic _flat');
    assert.throws(() => wf.initProject(mkTmp('res-arch'), { topic: 'archive' }), /保留目录|非法/, 'P1 #1：initProject 必须拒绝 --topic archive');
    const badBriefsTopic = wf.makeBriefs(defWs, 'ideas/raw.md', { topic: '_flat' });
    assert.equal(badBriefsTopic.ok, false, 'P1 #1：makeBriefs 必须拒绝 --topic _flat');
    const badDivTopicRc = await runMod.runDiverge({ root: defWs, direction: 'test', topic: '_flat', dry: true, noExitCode: true, captureOnly: true });
    assert.equal(badDivTopicRc, 1, 'P1 #1：runDiverge 必须拒绝 --topic _flat');
    fs.mkdirSync(path.join(defWs, 'ideas', '_flat', 'briefs'), { recursive: true });
    const snapNoDupFlat = tel.buildSwarmSnapshot(defWs, { topic: '_flat' });
    const flatTopicsCount = snapNoDupFlat.topics.filter((t) => t.id === '_flat').length;
    assert.equal(flatTopicsCount, 1, 'P1 #1：即使磁盘残留 ideas/_flat/，discoverTopics 中 _flat 也必须全局唯一且指向平铺根目录');

    // P1 #2：默认路由下 papers/novelty/<topic>/idea_01.md 若已被评审票/无关文件占用，必须拒写退 2 且不残留锁
    const defSubNovDir = path.join(p1LeadWs, 'papers', 'novelty', 'leadcheck');
    fs.mkdirSync(defSubNovDir, { recursive: true });
    const defSubNovPath = path.join(defSubNovDir, 'idea_01.md');
    fs.writeFileSync(
      defSubNovPath,
      '<!-- meta backend=codex brief=ideas/leadcheck/briefs/idea_01.md sha=' + leadSha + ' model=gpt-5 -->\nsubdir-review-sentinel\n',
      'utf8',
    );
    const defSubOverwriteRc = await runMod.runNovelty({
      root: p1LeadWs,
      brief: 'ideas/leadcheck/briefs/idea_01.md',
      dry: false,
      noExitCode: true,
      captureOnly: true,
    });
    assert.equal(defSubOverwriteRc, 2, 'P1 #2：默认子目录已存在非查重报告文件时 runNovelty 必须拒写退 2');
    assert.ok(fs.readFileSync(defSubNovPath, 'utf8').includes('subdir-review-sentinel'), 'P1 #2：被保护的子目录文件原文必须完好');
    assert.equal(
      fs.existsSync(path.join(defSubNovDir, '.idea_01.md.lock')),
      false,
      'P1 #2：默认子目录拒写后必须释放锁文件',
    );

    // P1 #5：checkNoveltyReport 必须拒绝无围栏纯 YAML 与单 ~~~ 围栏
    const rawNovDir = path.join(p1LeadWs, 'papers', 'novelty', 'raw_case');
    fs.mkdirSync(rawNovDir, { recursive: true });
    const rawNovPath = path.join(rawNovDir, 'idea_01.md');
    fs.writeFileSync(rawNovPath, [
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "arXiv 检索未发现撞车工作"',
      'confidence: 0.8',
      '',
    ].join('\n'), 'utf8');
    assert.equal(wf.checkNoveltyReport(rawNovPath).ok, false, 'P1 #5：无代码块围栏的裸 YAML 查重报告必须被拒收');
    const onlyTildeDir = path.join(p1LeadWs, 'papers', 'novelty', 'only_tilde');
    fs.mkdirSync(onlyTildeDir, { recursive: true });
    const onlyTildePath = path.join(onlyTildeDir, 'idea_01.md');
    fs.writeFileSync(onlyTildePath, [
      '~~~yaml',
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "arXiv 检索未发现撞车工作"',
      'confidence: 0.8',
      '~~~',
      '',
    ].join('\n'), 'utf8');
    assert.equal(wf.checkNoveltyReport(onlyTildePath).ok, false, 'P1 #5：单 ~~~ 围栏查重报告必须被拒收（仅接受 ```yaml）');

    // P1 #6：parseVerdictText 反向勾选 go ☑ kill ☐ 与多形态复选框精确解析
    assert.equal(val.parseVerdictText('# 裁决\n\ngo ☑  kill ☐\n').decision, 'go', 'P1 #6：反向勾选 go ☑ kill ☐ 必须解析为 go');
    assert.equal(val.parseVerdictText('# 裁决\n\ngo ☐  revise ☑  kill ☐\n').decision, 'revise', 'P1 #6：反向勾选中间项必须解析为 revise');
    assert.equal(val.parseVerdictText('# 裁决\n\n☐ go  ☑ kill\n').decision, 'kill', 'P1 #6：正向勾选 ☐ go ☑ kill 必须解析为 kill');
    assert.equal(val.parseVerdictText('# 裁决\n\n☐ go ☑\n').decision, null, 'P1 #6：同词前后未选+已选冲突必须判空');
    assert.equal(val.parseVerdictText('# 裁决\n\n☑ go ☐\n').decision, null, 'P1 #6：同词前后已选+未选冲突必须判空');
    assert.equal(val.parseVerdictText('# 裁决\n\nDecision: go\n- [x] kill\n').decision, null, 'P1 #6：Decision 与复选框冲突必须判空');

    // P2 #1 & New P2 #1：scanPendingVerdicts 拒绝冲突 votes: manifest（rc=1）且对仓外 ideas 目录联接 fail-closed（rc=1）
    const conflictStatusRes = val.scanPendingVerdicts(p1LeadWs, { topic: 'leadcheck' });
    assert.equal(conflictStatusRes.rc, 1, 'New P2 #1：含冲突 votes: codex / votes: none 的 manifest 必须让 status 返回 rc=1');
    assert.ok(conflictStatusRes.buckets.unchecked.includes('idea_01'), 'New P2 #1：冲突 votes: 轮次必须计入 unchecked 桶');
    if (process.platform === 'win32') {
      const escStatusWs = mkTmp('p2-ideas-escape');
      const escOutDir = mkTmp('p2-ideas-outside');
      fs.symlinkSync(escOutDir, path.join(escStatusWs, 'ideas'), 'junction');
      const escStatusRes = val.scanPendingVerdicts(escStatusWs);
      assert.equal(escStatusRes.rc, 1, 'P2-1：ideas 指向仓外联接时 scanPendingVerdicts 必须 fail-closed 退 1');
      assert.ok(escStatusRes.buckets.unchecked.includes('ideas'), 'P2-1：ideas 越界必须记录至 unchecked 桶');
    }

    // New P2 #3：file-lock 预置三层死亡残留（lock + .reap + .dead + 内层 .reap 守卫）也能自动自愈拿锁
    const lockMod = await import('../lib/file-lock.mjs');
    const lockWs = mkTmp('p2-deep-dead-lock');
    const lockPath = path.join(lockWs, 'target.lock');
    const deadPid = 99999991;
    const writeDeadRec = (p, tag) => {
      fs.writeFileSync(p, JSON.stringify({ pid: deadPid, at: Date.now() - 60000, nonce: tag }) + '\n', 'utf8');
      const r = lockMod.readLockRecord(p);
      const key = [r.ino || 0, Math.round(r.mtimeMs || 0), r.size || 0, r.pid || 0, r.at || 0, r.nonce || '', r.empty ? '1' : '0', r.corrupt ? '1' : '0'].join('|');
      return crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
    };
    const fp0 = writeDeadRec(lockPath, 'dead-lock');
    const claimPath = lockPath + '.reap.' + fp0;
    const cfp = writeDeadRec(claimPath, 'dead-claim');
    const metaPath = claimPath + '.dead.' + cfp;
    const mfp = writeDeadRec(metaPath, 'dead-meta');
    const guardPath = metaPath + '.reap.' + mfp;
    writeDeadRec(guardPath, 'dead-guard');
    let acquiredInside = false;
    lockMod.withExclusiveFileLock(lockPath, () => { acquiredInside = true; }, { timeoutMs: 3000, retryMs: 25 });
    assert.equal(acquiredInside, true, 'New P2 #3：即使内层 .dead.<cfp>.reap.<mfp> 守卫也归属死亡进程，锁必须自动自愈拿锁而非永久 BUSY');

    // New P2 #4：对象 effort='none'/'off' 对齐合法清空；syncPanelLineupToSeats 严拒非法 effort 且不落盘篡改 seats.json
    const tokNone = regMod.parseSlotSpecToken({ seat: 'codex', effort: 'none' });
    const tokOff = regMod.parseSlotSpecToken({ seat: 'codex', effort: 'off' });
    assert.equal(tokNone.effort, '', 'New P2 #4：对象 effort="none" 应合法清空');
    assert.equal(tokNone.invalidEffort, undefined, 'New P2 #4：对象 effort="none" 不得报 invalidEffort');
    assert.equal(tokOff.effort, '', 'New P2 #4：对象 effort="off" 应合法清空');
    assert.equal(tokOff.invalidEffort, undefined, 'New P2 #4：对象 effort="off" 不得报 invalidEffort');
    const seatsBeforeBadSync = fs.readFileSync(path.join(defWs, 'dispatch', 'seats.json'), 'utf8');
    const badPanelSync1 = regMod.syncPanelLineupToSeats(defWs, 'dispatch/seats.json', { reviewVotes: [{ seat: 'codex', effort: 'hgh' }] });
    assert.equal(badPanelSync1.ok, false, 'New P2 #4：面板写穿对象 reviewVotes 非法 effort 必须拒收');
    assert.equal(badPanelSync1.code, 'INVALID_EFFORT');
    const badPanelSync2 = regMod.syncPanelLineupToSeats(defWs, 'dispatch/seats.json', { scoutCommand: 'codex', scoutEffort: 'hgh' });
    assert.equal(badPanelSync2.ok, false, 'New P2 #4：面板写穿 scoutEffort 非法值必须拒收');
    assert.equal(badPanelSync2.code, 'INVALID_EFFORT');
    assert.equal(fs.readFileSync(path.join(defWs, 'dispatch', 'seats.json'), 'utf8'), seatsBeforeBadSync, 'New P2 #4：非法面板配置拒收后绝不得篡改磁盘 seats.json');

    // New P2（共享根目录歧义）：topic_a 与 topic_b 均含同 ID 同 SHA 工单，共享根 papers/novelty/idea_01.md 无 brief= 时双方均不得误归功
    fs.rmSync(path.join(isoWs, 'papers', 'novelty'), { recursive: true, force: true });
    fs.mkdirSync(path.join(isoWs, 'papers', 'novelty'), { recursive: true });
    fs.writeFileSync(path.join(isoWs, 'papers', 'novelty', 'idea_01.md'), [
      '<!-- meta role=novelty idea=idea_01 sha=' + sameBriefSha + ' -->',
      '```yaml',
      'idea_id: "idea_01"',
      'duplication_risk: low',
      'closest_works: []',
      'polish: "none"',
      'note: "arXiv 检索未发现撞车工作"',
      'confidence: 0.85',
      '```',
      '',
    ].join('\n'), 'utf8');
    const snapAmbA = tel.buildSwarmSnapshot(isoWs, { topic: 'topic_a' });
    const snapAmbB = tel.buildSwarmSnapshot(isoWs, { topic: 'topic_b' });
    assert.equal(snapAmbA.ideas.find((x) => x.ideaId === 'idea_01')?.hasNovelty, false, 'New P2：无 brief= 共享根查重报告在多课题同 SHA 歧义时不得归功 topic_a');
    assert.equal(snapAmbB.ideas.find((x) => x.ideaId === 'idea_01')?.hasNovelty, false, 'New P2：无 brief= 共享根查重报告在多课题同 SHA 歧义时不得归功 topic_b');

    // 13) 终审精简清单收口回归（真实现有 YAML flow mapping 报告 / novelty --topic _flat / effort=off / summary 根外目录拦截 / 首次平铺 S2 遥测可见）
    // (a) 本仓真实历史报告 papers/novelty/idea_12.md（含 YAML 行内映射 `- { venue, title, why_close }`）必须通过 checkNoveltyReport
    const realIdea12Nov = path.resolve(SRC, '..', '..', 'papers', 'novelty', 'idea_12.md');
    if (fs.existsSync(realIdea12Nov)) {
      const r12 = wf.checkNoveltyReport(realIdea12Nov);
      assert.equal(r12.ok, true, '收口 1：仓内真实查重报告 papers/novelty/idea_12.md 必须通过 checkNoveltyReport：' + r12.stderr);
      assert.equal(Array.isArray(r12.data?.closest_works) && r12.data.closest_works.length, 5, '收口 1：YAML flow mapping 应解析出全部 5 篇 closest_works');
      assert.ok(String(r12.data.closest_works[0]?.title || '').length > 0, '收口 1：每篇 flow mapping 必须解析出 title');
    }

    // (b) novelty idea_flat_only --topic _flat 按 ID 定位必须命中平铺 ideas/briefs/idea_flat_only.md（不得误查 ideas/_flat/briefs/）
    const defSeatsPath = path.join(defWs, 'dispatch', 'seats.json');
    const defSeatsCfg = JSON.parse(fs.readFileSync(defSeatsPath, 'utf8'));
    const defClaudeSeat = defSeatsCfg.seats.find((s) => s.id === 'claude');
    if (defClaudeSeat) defClaudeSeat.command = process.execPath;
    fs.writeFileSync(defSeatsPath, JSON.stringify(defSeatsCfg, null, 2) + '\n', 'utf8');
    const flatNovRc = await runMod.runNovelty({
      root: defWs,
      brief: 'idea_flat_only',
      topic: '_flat',
      dry: true,
      noExitCode: true,
      captureOnly: true,
    });
    assert.equal(flatNovRc, 0, '收口 2：novelty <id> --topic _flat 必须命中平铺 ideas/briefs/<id>.md 并预演通过');

    // (c) effort='off' 阶段清空一致，且对象显式 effort='off' 不被 model@high 回填
    const offStagePlan = regMod.resolveStagePlan(badObjCfg, 'scout', { effort: 'off', useDshPatch: false });
    assert.equal(offStagePlan.ok, true, '收口 3：resolveStagePlan 必须接受 effort="off" 合法清空');
    assert.equal(offStagePlan.effortCleared, true, '收口 3：effort="off" 必须置 effortCleared=true');
    const tokOffOverride = regMod.parseSlotSpecToken({ seat: 'codex', model: 'gpt-5@high', effort: 'off' });
    assert.equal(tokOffOverride.model, 'gpt-5', '收口 3：应剥除 model 尾部 @high');
    assert.equal(tokOffOverride.effort, '', '收口 3：显式 effort="off" 绝不得被 model@high 回填成 high');

    // (d) summarizeTopic(writeFile: false) 传入仓外 briefsDir 必须拦截退 2
    const outsideSum = val.summarizeTopic(defWs, { briefsDir: '../outside-briefs', writeFile: false });
    assert.equal(outsideSum.ok, false, '收口 4：summarizeTopic(writeFile:false) 必须拒绝仓外 briefsDir');
    assert.equal(outsideSum.rc, 2);

    // (e) 仅存在 ideas/default/、平铺尚无文件时，首次平铺 S2 运行期间桌面快照可见 _flat 与 activeRun
    const freshFlatWs = mkTmp('flat-first-s2');
    wf.initProject(freshFlatWs, { topic: 'default', force: false });
    const flatS2Id = tel.startRunTelemetry(freshFlatWs, {
      stage: 'S2',
      topic: '_flat',
      targetId: '_flat',
      workers: [{ tag: 'codex', seat: 'codex', status: 'working', startedAt: Date.now() }],
    });
    const snapFreshFlat = tel.buildSwarmSnapshot(freshFlatWs);
    assert.ok(snapFreshFlat.topics.some((t) => t.id === '_flat'), '收口 6：首次平铺 S2 运行时 discoverTopics 必须暴露 _flat 课题');
    assert.equal(snapFreshFlat.activeRun && snapFreshFlat.activeRun.topic, '_flat', '收口 6：桌面快照应自动聚焦正在运行的首次平铺 S2 任务');
    tel.finishRunTelemetry(freshFlatWs, flatS2Id, { status: 'done', rc: 0 });
  });

  t('S11 [Bug 1/4/5 专项回归] 多行拆单提取 / 契约盘面裁决校验与 go 模板 / _summary 整票截断与 Markdown 平衡', () => {
    const bugWs = mkTmp('bug-1-4-5-reg');
    wf.initProject(bugWs, { topic: 'ml-reg', force: false });

    // ── Bug 1: extractIdeaField 支持多行缩进/零缩进编号、子项目列表、加粗冒号与裸字段，且不吞空字段 ──
    const multiPoolBody = [
      '### idea_01 多行缩进编号与多行数值字段',
      '- 假设：',
      '  在长链视觉推理中对首末段不一致样本施加残差门控，可定向抑制验证段改错并放大有效梯度。',
      '- 做法：',
      '  1. 冻结视觉编码器与采样温度，保持全部基线超参不变；',
      '  2. 在优势计算层定位首末段判定分歧样本并施加残差权重；',
      '  - 模块修改：仅改 `advantage.py::compute_gate`；',
      '  - 损失项：新增单侧 KL 护栏权重 0.02。',
      '- 最小证伪实验：',
      '  单卡 A100 跑 40 步先导对比并统计同题 fix/break 净增益。',
      '- 预测：在多指标上预期增益如下：',
      '  - MathVista 验证集准确率 +1.80pp',
      '  - 格式合规率波动 <= 0.5pp',
      '- 主读数：',
      '  acc +1.80pp（MathVista 主指标）',
      '- 判据：',
      '  2σ=0.60pp',
      '- 若失败说明什么：若配对增益落入噪声带，则分歧样本并非可学习纠错信号。',
      '',
      '### idea_02 零缩进编号做法与加粗冒号内嵌',
      '- **假设：** 对低熵首答样本施加非对称 KL 约束可显著降低验证段逆向改错率。',
      '- **做法：**',
      '1. 按首段 token 熵中位数将样本分为高低熵两桶；',
      '2. 仅对低熵桶验证段施加单侧 KL 惩罚，其余设置与基线逐项一致；',
      '3. 记录每步 break 计数与合规率曲线。',
      '- 最小证伪实验：40 步对照微训练并做配对检验。',
      '- 预测：验证集准确率 +1.50pp，break 下降 25%。',
      '- 主读数：',
      '  - acc +1.50pp',
      '- 判据：2σ=0.60pp',
      '- 若失败说明什么：若 break 不降则说明改错与首答低熵无关。',
      '',
      '### idea_03 真正空白做法必须被拒（不得吞下一字段）',
      '- 假设：即使提供完整背景描述，空白做法字段也绝对不允许被误当作合格工单放行进入盲审。',
      '- 做法：',
      '- 最小证伪实验：单卡前向 1 小时验证分布。',
      '- 预测：验证集准确率 +1.60pp。',
      '- 主读数：acc +1.60pp',
      '- 判据：2σ=0.60pp',
      '- 若失败说明什么：本条用于验证空字段拦截。',
      '',
      '### idea_04 空行后空做法同样必须被拒',
      '- 假设：做法字段后紧跟空行再接下一字段时，仍必须识别为空字段并拦截拒收。',
      '- 做法：',
      '',
      '- 最小证伪实验：单卡前向 1 小时验证分布。',
      '- 预测：验证集准确率 +1.70pp。',
      '- 主读数：acc +1.70pp',
      '- 判据：2σ=0.60pp',
      '- 若失败说明什么：本条用于验证空行隔离。',
      '',
      '### idea_05 无项目符号裸写多行做法',
      '假设：跨层特征余弦相似度极高，周期性复用深层注意力输出可在无损精度下大幅降低计算开销。',
      '做法：',
      '- 奇数层跳过 temporal attention 投影，直接复用前一层缓存输出；',
      '- 保持优化器、学习率与数据顺序全部与基线一致。',
      '最小证伪实验：单次前向测相邻层特征相似度分布，约 30 分钟。',
      '预测：注意力分支 FLOPs -35%，主指标波动 <= 0.3pp。',
      '主读数：cost 注意力分支 FLOPs -35%',
      '判据：同配置重跑计数重复性 2σ=0.5%',
      '若失败说明什么：若相邻层余弦相似度中位数 < 0.85 则冗余假设不成立。',
    ].join('\n');

    const rawMultiPath = path.join(bugWs, 'ideas', 'ml-reg', 'raw-multi.md');
    fs.writeFileSync(
      rawMultiPath,
      wf.serializeIdeaPool({
        role: 'diverger',
        model: 'claude-sonnet-4-5',
        topic: 'ml-reg',
        baseline: 'none',
        bsha: 'none',
        body: multiPoolBody,
      }),
      'utf8',
    );
    const brRes = wf.makeBriefs(bugWs, rawMultiPath, { topic: 'ml-reg' });
    assert.equal(brRes.ok, true, 'Bug 1：多行做法/预测/主读数/判据与裸字段应拆单成功：\n' + brRes.stderr);
    assert.deepEqual(
      brRes.created.map((p) => path.basename(p)),
      ['idea_01.md', 'idea_02.md', 'idea_05.md'],
      'Bug 1：idea_01/02/05 应通过，空做法 idea_03/04 应被拒',
    );
    assert.deepEqual(brRes.rejected.map((r) => r.id), ['idea_03', 'idea_04']);
    assert.ok(brRes.rejected.every((r) => r.reason.includes('缺必填段 做法')), JSON.stringify(brRes.rejected));

    // 顺带验证 extractBriefOneLiner 正确提取 **标题** 与多行 **假设**
    const sumOneLiner = val.summarizeTopic(bugWs, { topic: 'ml-reg', writeFile: false });
    const item01 = sumOneLiner.items.find((x) => x.rawId === 'idea_01');
    assert.ok(
      item01 && item01.oneLiner.includes('多行缩进编号与多行数值字段') && item01.oneLiner.includes('残差门控'),
      'Bug 1：extractBriefOneLiner 应同时识别 **标题** 与多行假设：' + (item01 && item01.oneLiner),
    );

    // ── Bug 4: 模板移除 KEEP → go，且 checkContractFile 严格核验 §0 关联工单与裁决 ──
    const pkgTpl = fs.readFileSync(path.join(SRC, 'examples', 'templates', 'TEMPLATE.CONTRACT.md'), 'utf8');
    assert.ok(pkgTpl.includes('(`go`)') && !pkgTpl.includes('(`KEEP`)'), 'Bug 4A：包内 TEMPLATE.CONTRACT.md 应使用 (`go`) 而非 (`KEEP`)');
    const rootTplPath = path.resolve(SRC, '..', '..', 'contract', 'TEMPLATE.md');
    if (fs.existsSync(rootTplPath)) {
      const rootTpl = fs.readFileSync(rootTplPath, 'utf8');
      assert.ok(rootTpl.includes('(`go`)') && !rootTpl.includes('(`KEEP`)'), 'Bug 4A：仓库根 contract/TEMPLATE.md 应使用 (`go`) 而非 (`KEEP`)');
    }

    const mkContract = (verdictLine) => [
      '## §0 元信息',
      '- **exp_id**: exp_verdict_gate',
      ...(verdictLine !== null ? [verdictLine] : []),
      '- **baseline**: none',
      '- **数据集与 split**: ValSet (train_10k / val_1k, N=1000)',
      '## §1 Hypothesis',
      '施加残差门控后验证集准确率相对基线提升 >= +1.50pp（越过 2σ = 0.60pp）。',
      '## §2 实现锚点',
      '- 超参: lr=1e-6, kl=0.02',
      '- metric: ValSet Acc',
      '- 计算预算: 1xA100 2h',
      '- 代码对应: advantage.py::compute_gate',
      '## §3 成功信号',
      '- S1: ValSet 配对增益 >= +1.50pp（z >= 2.0）',
      '## §4 失败信号',
      '- F1: 格式合规率跌破 <= 70.0% 或长度膨胀 >= 25%',
      '## §5 必做消融',
      '| ablation | 预期看到什么 | 若看到相反结果说明什么 |',
      '|---|---|---|',
      '| A1: 去掉门控 | 增益回落至噪声带内 | 说明收益来自训练步数而非门控 |',
      '## §6 防事后合理化条款',
      '开跑前锁定，不动成功线。',
      '',
    ].join('\n');

    const writeCon = (fname, verdictLine) => {
      const p = path.join(bugWs, 'contract', fname);
      fs.writeFileSync(p, mkContract(verdictLine), 'utf8');
      return p;
    };

    // (4.1) 缺行 & 占位符 & 缺文件
    assert.equal(wf.checkContractFile(writeCon('c_miss_row.v1.md', null), { rootDir: bugWs }).rc, 1, 'Bug 4B：缺 关联工单与裁决 行必须退 1');
    assert.equal(
      wf.checkContractFile(writeCon('c_tpl_ph.v1.md', '- **关联工单与裁决**: `ideas/<topic>/briefs/<idea_id>.md` / `ideas/<topic>/verdict-<idea_id>.md` (`go`)'), { rootDir: bugWs }).rc,
      1,
      'Bug 4B：残留 <topic>/<idea_id> 占位符必须退 1',
    );
    assert.equal(
      wf.checkContractFile(writeCon('c_no_file.v1.md', '- **关联工单与裁决**: `ideas/ml-reg/briefs/idea_01.md` / `ideas/ml-reg/verdict-idea_01.md` (`go`)'), { rootDir: bugWs }).rc,
      1,
      'Bug 4B：verdict-idea_01.md 不存在时必须退 1',
    );
    assert.equal(
      wf.checkContractFile(writeCon('c_escape.v1.md', '- **关联工单与裁决**: `../outside/verdict-idea_01.md` (`go`)'), { rootDir: bugWs }).rc,
      1,
      'Bug 4B：越出仓外的裁决路径必须退 1',
    );

    // (4.2) kill / revise / 模板未填 / brief_sha 漂移均须拦截
    const v01Path = path.join(bugWs, 'ideas', 'ml-reg', 'verdict-idea_01.md');
    const cLinked = writeCon('c_linked.v1.md', '- **关联工单与裁决**: `ideas/ml-reg/briefs/idea_01.md` / `ideas/ml-reg/verdict-idea_01.md` (`go`)');

    fs.writeFileSync(v01Path, '# 裁决\n- 决定: kill\n', 'utf8');
    assert.equal(wf.checkContractFile(cLinked, { rootDir: bugWs }).rc, 1, 'Bug 4B：决定为 kill 时禁止冻结契约');

    fs.writeFileSync(v01Path, '# 裁决\n- 决定: revise\n', 'utf8');
    assert.equal(wf.checkContractFile(cLinked, { rootDir: bugWs }).rc, 1, 'Bug 4B：决定为 revise 时禁止冻结契约');

    fs.writeFileSync(v01Path, '# 裁决\n- 决定: go | revise | kill\n', 'utf8');
    assert.equal(wf.checkContractFile(cLinked, { rootDir: bugWs }).rc, 1, 'Bug 4B：决定栏未填（模板态）时禁止冻结契约');

    fs.writeFileSync(v01Path, '# 裁决\n- brief_sha: 000000000000\n- 决定: go\n', 'utf8');
    assert.equal(wf.checkContractFile(cLinked, { rootDir: bugWs }).rc, 1, 'Bug 4B：brief_sha 与当前工单漂移时必须退 1');

    // (4.3) 显式 none / 无 豁免 + 真实 go（含匹配 brief_sha 与无 brief 引用）+ 历史 keep 放行
    assert.equal(wf.checkContractFile(writeCon('c_none.v1.md', '- **关联工单与裁决**: none'), { rootDir: bugWs }).rc, 0, 'Bug 4B：显式 none 应放行');
    assert.equal(wf.checkContractFile(writeCon('c_wu.v1.md', '- **关联工单与裁决**: 无（独立探索）'), { rootDir: bugWs }).rc, 0, 'Bug 4B：显式 无 应放行');

    const b01Sha = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(bugWs, 'ideas', 'ml-reg', 'briefs', 'idea_01.md'), 'utf8').replace(/\r\n/g, '\n'), 'utf8')
      .digest('hex')
      .slice(0, 12);
    fs.writeFileSync(v01Path, '# 裁决\n- brief_sha: ' + b01Sha + '\n- 决定: go\n', 'utf8');
    const cGoRes = wf.checkContractFile(cLinked, { rootDir: bugWs });
    assert.equal(cGoRes.rc, 0, 'Bug 4B：有效 go 裁决且 brief_sha 匹配应退 0：\n' + cGoRes.stderr);

    const cVerdictOnly = writeCon('c_verdict_only.v1.md', '- **关联工单与裁决**: `ideas/ml-reg/verdict-idea_01.md` (`go`)');
    assert.equal(wf.checkContractFile(cVerdictOnly, { rootDir: bugWs }).rc, 0, 'Bug 4B：仅引用 verdict 路径且无 brief 路径时不误判 briefMissing');

    fs.writeFileSync(v01Path, '# 裁决\n- 决定: keep\n', 'utf8');
    assert.equal(wf.checkContractFile(cLinked, { rootDir: bugWs }).rc, 0, 'Bug 4B：历史兼容枚举 keep 应放行');

    // ── Bug 5: _summary.md 整票边界截断 & escapeMdCell 不截断加粗/反引号/转义管道符 ──
    const sumCardsDir = path.join(bugWs, 'ideas', 'ml-reg', 'cards');
    fs.mkdirSync(sumCardsDir, { recursive: true });
    const longVotes = [
      { seat: 'codex', model: 'gpt-5.3-codex-from-config', verdict: 'go' },
      { seat: 'claude', model: 'claude-sonnet-4-5-20250929', verdict: 'revise' },
      { seat: 'dsh', model: 'dsh-opendesign-go/deepseek-v4.1-flash', verdict: 'go' },
      { seat: 'manual1', model: 'gemini-4-carbon-high', verdict: 'go' },
    ];
    for (const lv of longVotes) {
      fs.writeFileSync(
        path.join(sumCardsDir, 'idea_01.' + lv.seat + '.md'),
        [
          '<!-- meta backend=' + lv.seat + ' model=' + lv.model + ' sha=' + b01Sha + ' -->',
          '```yaml',
          'idea_id: idea_01',
          'novelty:       {score: 4, reason: "机制清晰且与 **基线** 差异明确，包含 `compute_gate` 与 A | B 对照"}',
          'feasibility:   {score: 4, reason: "实现路径完整可执行"}',
          'baseline_fit:  {score: 4, reason: "贴合评测口径"}',
          'impl_cost:     {score: 4, reason: "改造成本可控"}',
          'expected_gain: {score: 4, reason: "显著跨过两倍标准误"}',
          'verdict: ' + lv.verdict,
          'kill_reason: null',
          'confidence: 0.85',
          'missing_info: []',
          '```',
        ].join('\n') + '\n',
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(sumCardsDir, 'idea_01.manifest'),
      '<!-- manifest schema=2 idea=idea_01 sha=' + b01Sha + ' status=OK -->\nvotes: ' + longVotes.map((x) => x.seat).join(' ') + '\n',
      'utf8',
    );
    const sumLong = val.summarizeTopic(bugWs, { topic: 'ml-reg', writeFile: true });
    assert.equal(sumLong.ok, true);
    const row01 = sumLong.markdown.split('\n').find((l) => l.includes('| `idea_01` |')) || '';
    assert.ok(row01.length > 0, 'Bug 5：应生成 idea_01 汇总表格行');
    const col6 = row01.split(/(?<!\\)\|/)[6] || '';
    assert.equal((col6.match(/\*\*/g) || []).length % 2, 0, 'Bug 5：列 6 的 ** 必须成对闭合：' + col6);
    assert.ok(!/\*\*[^*]+\*…/.test(col6) && !/\*\*[a-z]+…/i.test(col6), 'Bug 5：列 6 严禁出现残缺加粗截断：' + col6);
    assert.ok(col6.includes('manual1(gemini-4-carbon-high)→**go**[20/25]'), 'Bug 5：4 票长模型名应全部完整展示不被 130 字符腰斩：' + col6);

    // 10 票超长场景：严格按整票边界截断并附 `; …(+K票)`
    const manySeats = [];
    for (let k = 1; k <= 10; k += 1) {
      const seatName = 'seat' + k;
      manySeats.push(seatName);
      const b02Sha = crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(bugWs, 'ideas', 'ml-reg', 'briefs', 'idea_02.md'), 'utf8').replace(/\r\n/g, '\n'), 'utf8')
        .digest('hex')
        .slice(0, 12);
      fs.writeFileSync(
        path.join(sumCardsDir, 'idea_02.' + seatName + '.md'),
        [
          '<!-- meta backend=' + seatName + ' model=provider-long-name/super-extended-model-v' + k + ' sha=' + b02Sha + ' -->',
          '```yaml',
          'idea_id: idea_02',
          'novelty:       {score: 4, reason: "创新度充分"}',
          'feasibility:   {score: 4, reason: "实现可行"}',
          'baseline_fit:  {score: 4, reason: "贴合基线"}',
          'impl_cost:     {score: 4, reason: "开销合理"}',
          'expected_gain: {score: 4, reason: "收益显著"}',
          'verdict: revise',
          'kill_reason: null',
          'confidence: 0.8',
          'missing_info: []',
          '```',
        ].join('\n') + '\n',
        'utf8',
      );
      if (k === 10) {
        fs.writeFileSync(
          path.join(sumCardsDir, 'idea_02.manifest'),
          '<!-- manifest schema=2 idea=idea_02 sha=' + b02Sha + ' status=OK -->\nvotes: ' + manySeats.join(' ') + '\n',
          'utf8',
        );
      }
    }
    const sumMany = val.summarizeTopic(bugWs, { topic: 'ml-reg', writeFile: false });
    const row02 = sumMany.markdown.split('\n').find((l) => l.includes('| `idea_02` |')) || '';
    const col6Many = row02.split(/(?<!\\)\|/)[6] || '';
    assert.equal((col6Many.match(/\*\*/g) || []).length % 2, 0, 'Bug 5：10 票整票截断后 ** 必须仍成对闭合：' + col6Many);
    assert.match(col6Many, /; …\(\+\d+票\)/, 'Bug 5：超宽多票应按整票边界截断并注明省略票数：' + col6Many);

    // 直接单测 escapeMdCell 边界（腰斩 **go** / **revise** / 反引号 / 管道符）
    const cutBoldHalf = val.escapeMdCell('manual1(gemini)→**go**[20/25]', 22); // cuts at `...→**go*`
    assert.equal((cutBoldHalf.match(/\*\*/g) || []).length % 2, 0, 'escapeMdCell 腰斩 **go* 必须闭合：' + cutBoldHalf);
    assert.ok(!/\*\*go\*…/.test(cutBoldHalf), cutBoldHalf);

    const cutBoldMid = val.escapeMdCell('manual1(gemini)→**revise**[20/25]', 22); // cuts at `...→**rev`
    assert.equal((cutBoldMid.match(/\*\*/g) || []).length % 2, 0, 'escapeMdCell 腰斩 **rev 必须闭合：' + cutBoldMid);

    const cutTick = val.escapeMdCell('检查 `compute_residual_gate` 函数行为', 14);
    assert.equal((cutTick.match(/`/g) || []).length % 2, 0, 'escapeMdCell 腰斩反引号必须闭合：' + cutTick);

    const cutPipe = val.escapeMdCell('alpha | beta | gamma', 8);
    assert.ok(!/\\…$/.test(cutPipe), 'escapeMdCell 截断在管道符附近不得残留裸反斜杠：' + cutPipe);

    // 复审回归 1：截断落于空白处时，闭合 `**` 前不得保留尾随空白（CommonMark right-flanking）
    const cutBoldTrailingSpace = val.escapeMdCell('prefix **very long bold phrase that gets cut**', 25);
    assert.equal(cutBoldTrailingSpace, 'prefix **very long bold**…', 'escapeMdCell 闭合 ** 前须剥除尾随空白：' + cutBoldTrailingSpace);
    const cutBoldEmptyOpen = val.escapeMdCell('prefix **   longword**', 11);
    assert.equal(cutBoldEmptyOpen, 'prefix…', 'escapeMdCell 仅剩悬空开 ** 加空白时应剥除而非输出 ****：' + cutBoldEmptyOpen);

    // 复审回归 2：加粗内嵌反引号同时被腰斩时先闭合反引号再闭合加粗，且忽略代码跨度内的 **
    const cutBoldWithCode = val.escapeMdCell('prefix **bold with `code_identifier` inside**', 27);
    assert.equal(cutBoldWithCode, 'prefix **bold with `code_i`**…', 'escapeMdCell 应先闭合 ` 再闭合 **：' + cutBoldWithCode);
    const cutCodeWithStars = val.escapeMdCell('prefix `code **inside_identifier` tail', 23);
    assert.equal(cutCodeWithStars, 'prefix `code **inside_`…', 'escapeMdCell 忽略代码跨度内 ** 不得在外部追加多余 **：' + cutCodeWithStars);
  });

  await ta('S15 [Codex 复审核心修复回归] P1-1 跨课题/跨ID裁决与仅verdict漂移 / P1-2 HTML注释 / P1-3 前驱盘面哈希 / P1-10 wx回退校验 / P2-2 cost主读数 / P2-3 空契约节', async () => {
    const fl = await import('../lib/file-lock.mjs');
    const cWs = mkTmp('codex-core-fixes');
    assert.equal(runCli(cWs, ['init', '--topic', 'topic-a']).rc, 0);
    fs.mkdirSync(path.join(cWs, 'ideas', 'topic-b', 'briefs'), { recursive: true });

    const mkValidContract = (verdictLine, extraBody = '') => [
      '## §0 元信息',
      '- **exp_id**: exp_core_fix',
      '- **关联工单与裁决**: ' + verdictLine,
      '- **baseline**: none',
      '- **数据集与 split**: ValSet (train_10k / val_1k, N=1000)',
      '## §1 Hypothesis',
      '施加残差门控后验证集准确率相对基线提升 >= +1.50pp（越过 2σ = 0.60pp）。',
      '## §2 实现锚点',
      '- 超参: lr=1e-6, kl=0.02',
      '- metric: ValSet Acc',
      '- 计算预算: 1xA100 2h',
      '- 代码对应: advantage.py::compute_gate',
      '## §3 成功信号',
      '- S1: ValSet 配对增益 >= +1.50pp（z >= 2.0）',
      '## §4 失败信号',
      '- F1: 格式合规率跌破 <= 70.0% 或长度膨胀 >= 25%',
      '## §5 必做消融',
      '| ablation | 预期看到什么 | 若看到相反结果说明什么 |',
      '|---|---|---|',
      '| A1: 去掉门控 | 增益回落至噪声带内 | 说明收益来自训练步数而非门控 |',
      '## §6 防事后合理化条款',
      '开跑前锁定，不动成功线。' + (extraBody ? '\n' + extraBody : ''),
      '',
    ].join('\n');

    // 1) P1-1：跨课题/跨ID裁决拦截 + 仅引用 verdict 时自动核验同目录兄弟 brief 的 brief_sha
    const briefA1 = path.join(cWs, 'ideas', 'topic-a', 'briefs', 'idea_01.md');
    const briefA2 = path.join(cWs, 'ideas', 'topic-a', 'briefs', 'idea_02.md');
    const briefA1Text = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\ntopic-a idea_01\n';
    const briefA1Sha = crypto.createHash('sha256').update(briefA1Text, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(briefA1, briefA1Text, 'utf8');
    fs.writeFileSync(briefA2, '<!-- meta role=brief idea=idea_02 anchor=none -->\n### Idea\ntopic-a idea_02\n', 'utf8');
    // 手写无 brief_sha 的历史 go 裁决
    fs.writeFileSync(path.join(cWs, 'ideas', 'topic-a', 'verdict-idea_01.md'), '# 裁决\n决定: go\n', 'utf8');
    fs.writeFileSync(path.join(cWs, 'ideas', 'topic-b', 'verdict-idea_01.md'), '# 裁决\n决定: go\n', 'utf8');

    const cCrossTopic = path.join(cWs, 'contract', 'p1_1_cross_topic.v1.md');
    fs.writeFileSync(cCrossTopic, mkValidContract('`ideas/topic-a/briefs/idea_01.md` / `ideas/topic-b/verdict-idea_01.md` (`go`)'), 'utf8');
    const rCrossTopic = wf.checkContractFile(cCrossTopic, { rootDir: cWs });
    assert.equal(rCrossTopic.rc, 1, 'P1-1：跨课题借用另一个课题的 verdict 必须拦截退 1');
    assert.ok(rCrossTopic.stderr.includes('不属同一课题目录或工单编号不匹配'), rCrossTopic.stderr);

    const cCrossId = path.join(cWs, 'contract', 'p1_1_cross_id.v1.md');
    fs.writeFileSync(cCrossId, mkValidContract('`ideas/topic-a/briefs/idea_02.md` / `ideas/topic-a/verdict-idea_01.md` (`go`)'), 'utf8');
    const rCrossId = wf.checkContractFile(cCrossId, { rootDir: cWs });
    assert.equal(rCrossId.rc, 1, 'P1-1：同课题跨方案借用其他 idea 的 verdict 必须拦截退 1');

    // 手写无 brief_sha 且同课题同 ID 配对正常放行；Windows 下同文件大小写差异不误拒
    const cLegacyOk = path.join(cWs, 'contract', 'p1_1_legacy_ok.v1.md');
    fs.writeFileSync(cLegacyOk, mkValidContract('`ideas/topic-a/briefs/idea_01.md` / `ideas/topic-a/verdict-idea_01.md` (`go`)'), 'utf8');
    assert.equal(wf.checkContractFile(cLegacyOk, { rootDir: cWs }).rc, 0, 'P1-1：手写无 brief_sha 且同课题同 ID 的裁决应继续放行');
    if (process.platform === 'win32') {
      const cWinCase = path.join(cWs, 'contract', 'p1_1_win_case.v1.md');
      fs.writeFileSync(cWinCase, mkValidContract('`ideas/topic-a/briefs/IDEA_01.md` / `ideas/topic-a/verdict-idea_01.md` (`go`)'), 'utf8');
      assert.equal(wf.checkContractFile(cWinCase, { rootDir: cWs }).rc, 0, 'P1-1：Windows 上同一 NTFS 工单的大小写引用差异不应误判为跨方案');
    }

    // 仅引用 verdict 路径时，若存在同目录兄弟 brief 且 verdict 内 brief_sha 已漂移必须拦截
    fs.writeFileSync(
      path.join(cWs, 'ideas', 'topic-a', 'verdict-idea_01.md'),
      '# 裁决\n决定: go\nbrief_sha: 000000000000\n',
      'utf8',
    );
    const cVerdictOnlyStale = path.join(cWs, 'contract', 'p1_1_vonly_stale.v1.md');
    fs.writeFileSync(cVerdictOnlyStale, mkValidContract('`ideas/topic-a/verdict-idea_01.md` (`go`)'), 'utf8');
    const rVOnlyStale = wf.checkContractFile(cVerdictOnlyStale, { rootDir: cWs });
    assert.equal(rVOnlyStale.rc, 1, 'P1-1：仅引用 verdict 路径且兄弟 brief 已变导致 brief_sha 漂移时必须拦截退 1');

    // 更新为匹配 brief_sha 后仅引用 verdict 路径通过；无兄弟 brief 的独立 verdict 也不误判 briefMissing
    fs.writeFileSync(
      path.join(cWs, 'ideas', 'topic-a', 'verdict-idea_01.md'),
      '# 裁决\n决定: go\nbrief_sha: ' + briefA1Sha + '\n',
      'utf8',
    );
    assert.equal(wf.checkContractFile(cVerdictOnlyStale, { rootDir: cWs }).rc, 0, 'P1-1：兄弟 brief_sha 匹配时仅引用 verdict 应退 0');
    fs.writeFileSync(path.join(cWs, 'ideas', 'topic-a', 'verdict-standalone_99.md'), '# 裁决\n决定: go\n', 'utf8');
    const cStandaloneV = path.join(cWs, 'contract', 'p1_1_standalone_v.v1.md');
    fs.writeFileSync(cStandaloneV, mkValidContract('`ideas/topic-a/verdict-standalone_99.md` (`go`)'), 'utf8');
    assert.equal(wf.checkContractFile(cStandaloneV, { rootDir: cWs }).rc, 0, 'P1-1：无兄弟 brief 的独立 verdict 路径不应误判 briefMissing');

    // 2) P1-2：parseVerdictText 忽略单行/多行/未闭合 HTML 注释，同时保护行内代码与引用行
    assert.equal(val.parseVerdictText('# 草稿\n<!--\nDecision: go\n-->\n').decision, null, 'P1-2：多行 HTML 注释内的 Decision: go 不得当成有效裁决');
    assert.equal(val.parseVerdictText('<!-- 决定: go -->\n').decision, null, 'P1-2：单行 HTML 注释内的 决定: go 不得当成有效裁决');
    assert.equal(val.parseVerdictText('<!-- 未闭合草稿\nDecision: go\n').decision, null, 'P1-2：未闭合 HTML 注释后的 Decision: go 不得当成有效裁决');
    assert.equal(
      val.parseVerdictText('<!-- 曾考虑：\n## 终裁\nDecision: go\n-->\n## 决定\n决定: kill\n').decision,
      'kill',
      'P1-2：HTML 注释内的 ## 终裁 绝不得覆盖真实 ## 决定',
    );
    assert.equal(
      val.parseVerdictText('决定: go <!-- 旧草稿: kill -->\n').decision,
      'go',
      'P1-2：同行尾部注释不得破坏有效决定解析',
    );
    assert.equal(
      val.parseVerdictText('备注：请勿残留 `<!--` 注释符\n> 引用提及 <!-- 片段\n## 决定\n决定: go\n').decision,
      'go',
      'P1-2：行内代码跨度与引用行中的 `<!--` 不得吞掉后续真实决定',
    );
    const commentBadSha = val.parseVerdictText(
      '<!-- 示例：\nbrief_sha: <todo>\n决定: kill\n-->\n决定: go\nbrief_sha: ' + briefA1Sha + '\n',
      { expectedBriefSha: briefA1Sha },
    );
    assert.equal(commentBadSha.decision, 'go', 'P1-2：注释内占位 brief_sha 与示例决定不得污染真实裁决');
    assert.equal(commentBadSha.corruptSha, false);
    assert.equal(
      val.parseVerdictText('```md <!-- note\n决定: kill\n```\n决定: go\n').decision,
      'go',
      'P1-2：代码块围栏信息串中的 `<!--` 绝不得把注释状态泄露到围栏外部吞掉真实决定',
    );
    assert.equal(
      val.parseVerdictText('<!-- prefix --> ```md <!-- note\n决定: kill\n```\n决定: go\n').decision,
      'go',
      'P1-2：内联注释后紧跟围栏信息串中的 `<!--` 亦不得泄露注释状态',
    );

    // 3) P1-3：保留 --re-record --reason，同时校验 .v2 → .v1 前驱磁盘存在性与 sha12
    const chainV1 = path.join(cWs, 'contract', 'exp_chain.v1.md');
    const chainV2 = path.join(cWs, 'contract', 'exp_chain.v2.md');
    const chainV3 = path.join(cWs, 'contract', 'exp_chain.v3.md');
    fs.writeFileSync(chainV1, mkValidContract('none', 'v1 原文'), 'utf8');
    fs.writeFileSync(chainV2, mkValidContract('none', 'v2 迭代'), 'utf8');
    fs.writeFileSync(chainV3, mkValidContract('none', 'v3 迭代'), 'utf8');

    const rChV1 = wf.checkContractFile(chainV1, { rootDir: cWs, record: true });
    assert.equal(rChV1.rc, 0, 'P1-3：v1 首次冻结应成功：' + rChV1.stderr);
    // 验证 --re-record --reason 仍作为留痕逃生口可用，且保留旧指纹
    fs.writeFileSync(chainV1, mkValidContract('none', 'v1 开跑前修 typo'), 'utf8');
    const rReRec = wf.checkContractFile(chainV1, { rootDir: cWs, reRecord: true, reason: '开跑前修正文字 typo' });
    assert.equal(rReRec.rc, 0, 'P1-3：显式 --re-record --reason 必须保持可用：' + rReRec.stderr);
    const clContent = fs.readFileSync(path.join(cWs, 'contract', 'CHANGELOG.md'), 'utf8');
    assert.ok(clContent.includes(rChV1.sha12) && clContent.includes(rReRec.sha12), 'P1-3：重录应保留旧 sha12 并追加新 sha12');

    // v1 盘面完好时 v2 可正常冻结
    assert.equal(wf.checkContractFile(chainV2, { rootDir: cWs, record: true, reason: '增加消融' }).rc, 0, 'P1-3：v1 盘面一致时 v2 应正常冻结');

    // 原地篡改 v1 后，v2 只读校验与 v3 冻结均必须拦截
    const v1GoodCopy = fs.readFileSync(chainV1, 'utf8');
    fs.writeFileSync(chainV1, v1GoodCopy + '\n事后偷改 v1\n', 'utf8');
    const rV2TamperedV1 = wf.checkContractFile(chainV2, { rootDir: cWs });
    assert.equal(rV2TamperedV1.rc, 1, 'P1-3：前驱 v1 被事后篡改时 v2 校验必须拦截退 1');
    assert.ok(rV2TamperedV1.stderr.includes('在冻结后被改动'), rV2TamperedV1.stderr);
    const rV3TamperedV1 = wf.checkContractFile(chainV3, { rootDir: cWs, record: true, reason: '尝试继续推进' });
    assert.equal(rV3TamperedV1.rc, 1, 'P1-3：前驱 v1 被篡改时 v3 冻结必须拦截退 1');

    // 删除 v1 后，v2 校验必须拦截
    fs.unlinkSync(chainV1);
    const rV2DeletedV1 = wf.checkContractFile(chainV2, { rootDir: cWs });
    assert.equal(rV2DeletedV1.rc, 1, 'P1-3：前驱 v1 从磁盘删除时 v2 校验必须拦截退 1');
    assert.ok(rV2DeletedV1.stderr.includes('在磁盘上已缺失'), rV2DeletedV1.stderr);

    // 4) P1-10：无硬链接文件系统 wx 回退路径可正常持锁，且在写入期间被并发抢占时绝不产生双持锁
    const wxDir = mkTmp('p1-10-wx-fallback');
    const wxLock = path.join(wxDir, 'fallback.lock');
    const origLinkSync = fs.linkSync;
    const origCloseSync = fs.closeSync;
    try {
      fs.linkSync = () => {
        const err = new Error('hardlinks unsupported');
        err.code = 'ENOTSUP';
        throw err;
      };
      const wxOk = fl.acquireExclusiveLock(wxLock);
      assert.equal(wxOk.ok, true, 'P1-10：不支持硬链接时 wx 回退应可正常拿锁');
      assert.equal(fl.releaseExclusiveLock(wxLock, wxOk.nonce), true);
      assert.equal(fs.existsSync(wxLock), false);

      // 模拟 wx 初始化关闭后锁文件已被并发抢占为另一活持有者
      let hijacked = false;
      const otherPayload = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'winner-other-holder' }) + '\n';
      fs.closeSync = (fd) => {
        origCloseSync(fd);
        if (!hijacked && fs.existsSync(wxLock)) {
          hijacked = true;
          fs.writeFileSync(wxLock, otherPayload, 'utf8');
        }
      };
      const wxRaced = fl.acquireExclusiveLock(wxLock);
      assert.equal(hijacked, true);
      assert.equal(wxRaced.ok, false, 'P1-10：wx 回退期间锁被其他进程替换时必须拒绝双持锁');
      assert.equal(wxRaced.code, 'BUSY');
      assert.equal(fs.readFileSync(wxLock, 'utf8'), otherPayload, 'P1-10：拒绝后不得破坏胜出持有者的锁内容');
    } finally {
      fs.closeSync = origCloseSync;
      fs.linkSync = origLinkSync;
    }

    // 5) P2-2：cost 型主读数必须含数值，同时判据对异构成本单位保持宽松
    const costPoolBody = [
      '### idea_01 缺数值的 cost 主读数必须被拒',
      '- 假设：通过精简视觉 token 路由表可大幅压缩前向推理墙钟耗时，同时保持下游答题准确率稳定。',
      '- 做法：在视觉投影层后增加静态稀疏掩码并跳过低方差通道，保持全部训练超参与数据顺序不变。',
      '- 最小证伪实验：单卡前向测 200 题推理延迟并与基线对比。',
      '- 预测：单题推理耗时明显降低 -20%。',
      '- 主读数：cost wall clock',
      '- 判据：measure training metadata for run 2',
      '- 若失败说明什么：说明该层不是推理瓶颈。',
      '',
      '### idea_02 含数值的 cost 主读数与 GB 单位判据必须放行',
      '- 假设：采用分块 KV 缓存量化可在几乎无损推理精度的前提下明显压低峰值显存占用。',
      '- 做法：仅对超过 512 token 的历史 KV 缓存启用分组对称量化，保持所有优化器与学习率不变。',
      '- 最小证伪实验：单卡跑 200 题长上下文前向并记录峰值显存与准确率波动。',
      '- 预测：峰值显存下降 -1.5GB，主指标波动 <= 0.3pp。',
      '- 主读数：cost 峰值显存 -1.5GB',
      '- 判据：同配置 3 次重跑显存重复性 2σ=0.2GB',
      '- 若失败说明什么：若峰值显存降幅不足则瓶颈在激活值而非 KV 缓存。',
    ].join('\n');
    const costPoolPath = path.join(cWs, 'ideas', 'topic-a', 'raw-cost.md');
    fs.writeFileSync(
      costPoolPath,
      wf.serializeIdeaPool({ role: 'diverger', model: 'mock-m', topic: 'topic-a', baseline: 'none', bsha: 'none', body: costPoolBody }),
      'utf8',
    );
    const costRes = wf.makeBriefs(cWs, costPoolPath, { topic: 'topic-a', force: true });
    assert.equal(costRes.ok, true, 'P2-2：合格的 cost 工单应拆单成功：\n' + costRes.stderr);
    assert.deepEqual(costRes.created.map((p) => path.basename(p)), ['idea_02.md'], 'P2-2：仅 idea_02 应通过，缺数值主读数的 idea_01 必须被拒');
    assert.deepEqual(costRes.rejected.map((r) => r.id), ['idea_01']);
    assert.ok(costRes.rejected[0].reason.includes('主读数'), costRes.rejected[0].reason);

    // 6) P2-3：空 §0 / 空 §2 契约节返回结构化 rc=1 诊断而非未捕获 TypeError
    const emptySec0Path = path.join(cWs, 'contract', 'empty_sec0.v1.md');
    fs.writeFileSync(emptySec0Path, [
      '## §0 元信息',
      '## §1 Hypothesis',
      '主指标提升 >= +1.50pp。',
      '## §2 实现锚点',
      '- 超参: lr=1e-6',
      '- metric: Acc',
      '- 计算预算: 1h',
      '- 代码对应: train.py',
      '## §3 成功信号',
      '- S1: Acc >= +1.50pp',
      '## §4 失败信号',
      '- F1: 长度膨胀 >= 25%',
      '## §5 必做消融',
      '| ablation | 预期 | 相反说明 |',
      '|---|---|---|',
      '| A1 | 回落 | 无效 |',
      '## §6 防事后合理化条款',
      '锁定。',
      '',
    ].join('\n'), 'utf8');
    const rEmpty0 = wf.checkContractFile(emptySec0Path, { rootDir: cWs });
    assert.equal(rEmpty0.ok, false, 'P2-3：空 §0 应返回结构化不合格而非抛 TypeError');
    assert.equal(rEmpty0.rc, 1);
    assert.ok(rEmpty0.problems.some((p) => p.includes('§0 缺 exp_id 行')), JSON.stringify(rEmpty0.problems));

    const emptySec2Path = path.join(cWs, 'contract', 'empty_sec2.v1.md');
    fs.writeFileSync(emptySec2Path, [
      '## §0 元信息',
      '- exp_id: exp_empty_s2',
      '- 关联工单与裁决: none',
      '- baseline: none',
      '- 数据集与 split: ValSet (N=100)',
      '## §1 Hypothesis',
      '主指标提升 >= +1.50pp。',
      '## §2 实现锚点',
      '## §3 成功信号',
      '- S1: Acc >= +1.50pp',
      '## §4 失败信号',
      '- F1: 长度膨胀 >= 25%',
      '## §5 必做消融',
      '| ablation | 预期 | 相反说明 |',
      '|---|---|---|',
      '| A1 | 回落 | 无效 |',
      '## §6 防事后合理化条款',
      '锁定。',
      '',
    ].join('\n'), 'utf8');
    const rEmpty2 = wf.checkContractFile(emptySec2Path, { rootDir: cWs });
    assert.equal(rEmpty2.ok, false, 'P2-3：空 §2 应返回结构化不合格而非抛 TypeError');
    assert.equal(rEmpty2.rc, 1);
    assert.ok(rEmpty2.problems.some((p) => p.includes('§2 的『超参』没有填值')), JSON.stringify(rEmpty2.problems));
  });

  await ta('S16 [Round-2 Codex 复审全量回归] P1-1/P1-3/P1-4/P1-6/P1-7/P2-1/P2-2/P2-3/P2-7/P2-8/P2-9/P2-10', async () => {
    const fl = await import('../lib/file-lock.mjs');
    const atomicFs = await import('../lib/atomic-fs.mjs');
    const sfMod = await import('../lib/settings-file.mjs');
    const r2Ws = mkTmp('r2-codex-core');
    assert.equal(runCli(r2Ws, ['init', '--topic', 'r2t']).rc, 0);

    // 1) P1-1: briefs --force 的 .superseded/ 符号链接/联接越界必须 fail-closed (rc=2)
    const outsideSupDir = mkTmp('r2-outside-sup');
    const r2BriefsDir = path.join(r2Ws, 'ideas', 'r2t', 'briefs');
    fs.mkdirSync(r2BriefsDir, { recursive: true });
    fs.writeFileSync(path.join(r2BriefsDir, 'idea_01.md'), '<!-- meta role=brief idea=idea_01 anchor=none -->\nold brief\n', 'utf8');
    const supLinkPath = path.join(r2BriefsDir, '.superseded');
    let supLinked = false;
    try {
      fs.symlinkSync(outsideSupDir, supLinkPath, process.platform === 'win32' ? 'junction' : 'dir');
      supLinked = true;
    } catch { /* 无权限创建链接时跳过 */ }
    if (supLinked) {
      const r2PoolPath = path.join(r2Ws, 'ideas', 'r2t', 'raw-p1-1.md');
      const r2PoolBody = [
        '### idea_01 归档越界回归工单',
        '- 假设：残差门控可显著提升推理一致性且不增加无效长度。',
        '- 做法：在采样阶段增加固定门控阈值，保持其余超参不变。',
        '- 最小证伪实验：单卡跑 200 题配对评测并记录准确率与长度。',
        '- 预测：主指标提升 +2.0pp，长度变化 <= 5%。',
        '- 主读数：acc +2.0pp',
        '- 判据：2σ=0.60pp，需 >= +1.20pp',
        '- 若失败说明什么：说明门控并未改善一致性。',
      ].join('\n');
      fs.writeFileSync(
        r2PoolPath,
        wf.serializeIdeaPool({ role: 'diverger', model: 'mock-m', topic: 'r2t', baseline: 'none', bsha: 'none', body: r2PoolBody }),
        'utf8',
      );
      const rSupEsc = wf.makeBriefs(r2Ws, r2PoolPath, { topic: 'r2t', force: true });
      assert.equal(rSupEsc.ok, false, 'P1-1：.superseded/ 指向仓外时 briefs --force 必须拦截');
      assert.equal(rSupEsc.rc, 2, 'P1-1：越界 .superseded/ 必须退 2，实得 ' + rSupEsc.rc);
      assert.equal(fs.readdirSync(outsideSupDir).length, 0, 'P1-1：绝不得向仓外目标目录写入归档文件');
      fs.rmSync(supLinkPath, { recursive: true, force: true });
    }

    // 2) P1-3: readManifest + summarizeTopic + scanPendingVerdicts 校验 card_shas 与缺卡
    const mfParseOk = val.readManifest('<!-- manifest schema=2 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: claude codex\ncard_shas: claude=111122223333 codex=444455556666\n');
    assert.deepEqual(mfParseOk.cardShas, { claude: '111122223333', codex: '444455556666' });
    assert.equal(mfParseOk.cardShasInvalid, false);
    const mfParseLegacy = val.readManifest('<!-- manifest schema=2 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: codex\n');
    assert.equal(mfParseLegacy.cardShas, null, 'P1-3：旧版无 card_shas 的 manifest 应返回 null 保持兼容');
    assert.equal(mfParseLegacy.cardShasInvalid, false);
    assert.equal(val.readManifest('<!-- manifest schema=2 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: codex\ncard_shas: bad-token\n').cardShasInvalid, true);

    const p13BriefText = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\np1-3 card sha test\n';
    const p13BriefSha = crypto.createHash('sha256').update(p13BriefText, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(r2BriefsDir, 'idea_01.md'), p13BriefText, 'utf8');
    const r2CardsDir = path.join(r2Ws, 'ideas', 'r2t', 'cards');
    fs.mkdirSync(r2CardsDir, { recursive: true });
    const mkP13Card = (seat, score, reason) => [
      '<!-- meta backend=' + seat + ' model=m-' + seat + ' sha=' + p13BriefSha + ' -->',
      '```yaml',
      'idea_id: idea_01',
      'novelty:       {score: ' + score + ', reason: "' + reason + '"}',
      'feasibility:   {score: 4, reason: "实现可行"}',
      'baseline_fit:  {score: 4, reason: "贴合基线"}',
      'impl_cost:     {score: 4, reason: "成本可控"}',
      'expected_gain: {score: 4, reason: "增益显著"}',
      'verdict: go',
      'kill_reason: null',
      'confidence: 0.85',
      'missing_info: []',
      '```',
      '',
    ].join('\n');
    const cardCodexV1 = mkP13Card('codex', 4, '第一轮评审结论');
    const cardClaudeV1 = mkP13Card('claude', 5, '第一轮评审结论');
    const shaCodexV1 = crypto.createHash('sha256').update(cardCodexV1, 'utf8').digest('hex').slice(0, 12);
    const shaClaudeV1 = crypto.createHash('sha256').update(cardClaudeV1, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(r2CardsDir, 'idea_01.codex.md'), cardCodexV1, 'utf8');
    fs.writeFileSync(path.join(r2CardsDir, 'idea_01.claude.md'), cardClaudeV1, 'utf8');
    fs.writeFileSync(
      path.join(r2CardsDir, 'idea_01.manifest'),
      '<!-- manifest schema=2 idea=idea_01 sha=' + p13BriefSha + ' status=OK -->\nvotes: claude codex\ncard_shas: claude=' + shaClaudeV1 + ' codex=' + shaCodexV1 + '\n',
      'utf8',
    );
    const sumP13Ok = val.summarizeTopic(r2Ws, { topic: 'r2t', writeFile: false });
    assert.equal(sumP13Ok.items[0].evidenceStatus, 'verified');
    assert.equal(sumP13Ok.items[0].rank, 1);
    assert.equal(sumP13Ok.items[0].counts.go, 2);

    // 模拟重跑中途仅覆写了 codex 卡后崩溃，manifest 仍停留第一轮
    fs.writeFileSync(path.join(r2CardsDir, 'idea_01.codex.md'), mkP13Card('codex', 5, '第二轮被覆写的新卡内容'), 'utf8');
    const sumP13Torn = val.summarizeTopic(r2Ws, { topic: 'r2t', writeFile: false });
    assert.equal(sumP13Torn.items[0].evidenceStatus, 'mismatch', 'P1-3：卡片内容与 manifest card_shas 不符时必须判 mismatch');
    assert.equal(sumP13Torn.items[0].rank, null, 'P1-3：半途撕裂轮次绝不得进入 Ranking');
    assert.equal(sumP13Torn.items[0].counts.go, 0, 'P1-3：半途撕裂轮次全部票均须排除计票');
    assert.equal(sumP13Torn.items[0].votes.find((v) => v.seat === 'codex').excludedReason, 'card-content-sha-mismatch');
    assert.equal(sumP13Torn.items[0].votes.find((v) => v.seat === 'claude').excludedReason, 'manifest-card-sha-mismatch');
    const statP13Torn = val.scanPendingVerdicts(r2Ws, { topic: 'r2t' });
    assert.ok(statP13Torn.buckets.drifted.includes('idea_01'), 'P1-3：status 亦应检出 card_shas 漂移');

    // 恢复 codex 并删掉 claude 卡（manifest 列出但缺卡）
    fs.writeFileSync(path.join(r2CardsDir, 'idea_01.codex.md'), cardCodexV1, 'utf8');
    fs.unlinkSync(path.join(r2CardsDir, 'idea_01.claude.md'));
    const sumP13Miss = val.summarizeTopic(r2Ws, { topic: 'r2t', writeFile: false });
    assert.equal(sumP13Miss.items[0].evidenceStatus, 'unverifiable', 'P1-3：manifest 列出座位缺卡时必须判 unverifiable');
    assert.equal(sumP13Miss.items[0].rank, null, 'P1-3：缺卡轮次不得进入 Ranking');
    assert.equal(sumP13Miss.items[0].counts.go, 0);

    // 3) P1-4: 声明 brief_sha 的孤儿 go 裁决必须被 checkContractFile 拦截，无 brief_sha 的独立历史裁决仍放行
    const mkR2Con = (verdictLine) => [
      '## §0 元信息',
      '- **exp_id**: exp_r2_p1_4',
      '- **关联工单与裁决**: ' + verdictLine,
      '- **baseline**: none',
      '- **数据集与 split**: ValSet (N=200)',
      '## §1 Hypothesis',
      '主指标提升 >= +1.50pp。',
      '## §2 实现锚点',
      '- 超参: lr=1e-6',
      '- metric: Acc',
      '- 计算预算: 1h',
      '- 代码对应: train.py',
      '## §3 成功信号',
      '- S1: Acc >= +1.50pp',
      '## §4 失败信号',
      '- F1: 长度膨胀 >= 25%',
      '## §5 必做消融',
      '| ablation | 预期 | 相反说明 |',
      '|---|---|---|',
      '| A1 | 回落 | 无效 |',
      '## §6 防事后合理化条款',
      '锁定。',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(r2Ws, 'ideas', 'r2t', 'verdict-orphan_01.md'), '# 裁决\nbrief_sha: aabbccddeeff\n决定: go\n', 'utf8');
    const conOrphanSha = path.join(r2Ws, 'contract', 'r2_orphan_sha.v1.md');
    fs.writeFileSync(conOrphanSha, mkR2Con('`ideas/r2t/verdict-orphan_01.md` (`go`)'), 'utf8');
    const rOrphanSha = wf.checkContractFile(conOrphanSha, { rootDir: r2Ws, record: true });
    assert.equal(rOrphanSha.rc, 1, 'P1-4：声明 brief_sha 但兄弟 brief 缺失的孤儿裁决必须拦截退 1');
    assert.ok(rOrphanSha.stderr.includes('brief_sha'), rOrphanSha.stderr);

    fs.writeFileSync(path.join(r2Ws, 'ideas', 'r2t', 'verdict-legacy_99.md'), '# 历史裁决\n决定: go\n', 'utf8');
    const conLegacyNoSha = path.join(r2Ws, 'contract', 'r2_legacy_nosha.v1.md');
    fs.writeFileSync(conLegacyNoSha, mkR2Con('`ideas/r2t/verdict-legacy_99.md` (`go`)'), 'utf8');
    assert.equal(wf.checkContractFile(conLegacyNoSha, { rootDir: r2Ws }).rc, 0, 'P1-4：无 brief_sha 的独立历史裁决仍应放行');

    // 4) P1-6 & P1-9 flag: 缺失值选项不得吞掉 --dry / --no-write，且 scout 支持 --force
    const rSwallowPool = runCli(r2Ws, ['pool', '--out', '--dry']);
    assert.equal(rSwallowPool.rc, 1, 'P1-6：pool --out --dry 必须报缺少参数值退 1');
    assert.ok(rSwallowPool.stderr.includes('缺少参数值'), rSwallowPool.stderr);
    assert.equal(fs.existsSync(path.join(r2Ws, '--dry')), false, 'P1-6：绝不得创建名为 --dry 的输出文件');

    const rSwallowSum = runCli(r2Ws, ['summary', '--out', '--no-write']);
    assert.equal(rSwallowSum.rc, 1, 'P1-6：summary --out --no-write 必须报缺少参数值退 1');
    assert.equal(fs.existsSync(path.join(r2Ws, '--no-write')), false);

    const rSwallowScout = runCli(r2Ws, ['scout', 'multimodal reasoning', '2', '--out', '--dry']);
    assert.equal(rSwallowScout.rc, 1, 'P1-6：scout --out --dry 必须报缺少参数值退 1');

    const r2SeatsPath = path.join(r2Ws, 'dispatch', 'seats.json');
    const r2SeatsObj = JSON.parse(fs.readFileSync(r2SeatsPath, 'utf8'));
    const codexSeat = (r2SeatsObj.seats || []).find((s) => s.id === 'codex');
    if (codexSeat) codexSeat.command = process.execPath;
    fs.writeFileSync(r2SeatsPath, JSON.stringify(r2SeatsObj, null, 2) + '\n', 'utf8');

    const rScoutForceDry = runCli(r2Ws, ['scout', 'multimodal reasoning', '1', '--agent', 'codex', '--force', '--dry']);
    assert.equal(rScoutForceDry.rc, 0, 'P1-9：scout --force --dry 应正常解析并预演退 0：\n' + rScoutForceDry.out);

    // 5) P1-7: repro-watch 支持反引号/表格/含空格数据路径，并拒绝静默跳过未解析 sha256 行
    const spBaseDir = path.join(r2Ws, 'baselines', 'b_sp');
    fs.mkdirSync(path.join(spBaseDir, 'data'), { recursive: true });
    const spDataFile = path.join(spBaseDir, 'data', 'my eval split.jsonl');
    const spDataBytes = '{"id":1,"ans":"ok"}\n';
    fs.writeFileSync(spDataFile, spDataBytes, 'utf8');
    const spSha = crypto.createHash('sha256').update(spDataBytes, 'utf8').digest('hex');
    const spLog = path.join(spBaseDir, 'run.log');
    fs.writeFileSync(spLog, 'step=1 loss=0.5\n', 'utf8');

    for (const [label, sec2Line] of [
      ['反引号包裹', '`' + spSha + '`  `data/my eval split.jsonl`'],
      ['含空格裸路径', spSha + '  data/my eval split.jsonl'],
      ['二进制星号加引号', spSha + ' *"data/my eval split.jsonl"'],
      ['Markdown表格行', '| `' + spSha + '` | `data/my eval split.jsonl` |'],
    ]) {
      fs.writeFileSync(path.join(spBaseDir, 'REPRO.md'), '# REPRO\n## 2. 数据校验\n' + sec2Line + '\n## 4. 签字\nSIGNOFF: PASS\n', 'utf8');
      const rSp = wf.watchRepro(r2Ws, spBaseDir, { logPath: spLog });
      assert.equal(rSp.ok, true, 'P1-7（' + label + '）应校验通过：' + rSp.stderr);
      assert.equal(rSp.checkedDataCount, 1, 'P1-7（' + label + '）checkedDataCount 必须为 1');
    }

    fs.writeFileSync(path.join(spBaseDir, 'REPRO.md'), '# REPRO\n## 2. 数据校验\n' + spSha + '\n## 4. 签字\nSIGNOFF: PASS\n', 'utf8');
    const rUnparsed = wf.watchRepro(r2Ws, spBaseDir, { logPath: spLog });
    assert.equal(rUnparsed.ok, false, 'P1-7：§2 存在无法解析路径的 sha256 行时即使传 --log 也绝不得静默返回 ok=true');
    assert.equal(rUnparsed.rc, 2);

    // 6) P2-1: atomic-fs 使用 wx 建临时文件，assertDestRegularOrAbsent 返回 stat，POSIX 保留 mode
    const atFile = path.join(r2Ws, 'atomic_test.txt');
    assert.equal(atomicFs.assertDestRegularOrAbsent(atFile), null);
    let sawWxFlag = false;
    const origWriteFileSync = fs.writeFileSync;
    try {
      fs.writeFileSync = (p, data, opts) => {
        if (String(p).includes('atomic_test.txt.') && opts && opts.flag === 'wx') sawWxFlag = true;
        return origWriteFileSync(p, data, opts);
      };
      atomicFs.writeFileAtomic(atFile, 'v1');
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(sawWxFlag, true, 'P2-1：writeFileAtomic 必须使用 flag: "wx" 创建临时文件');
    assert.ok(atomicFs.assertDestRegularOrAbsent(atFile)?.isFile());
    if (process.platform !== 'win32') {
      fs.chmodSync(atFile, 0o600);
      atomicFs.writeFileAtomic(atFile, 'v2');
      assert.equal(fs.statSync(atFile).mode & 0o777, 0o600, 'P2-1：POSIX 覆写必须保留原 0600 权限');
    }

    // 7) P2-2 & P2-3: file-lock 超大时间戳不抛 RangeError + release 重试与 wx 回退失败自清
    const lkDir = mkTmp('r2-file-lock');
    const badTsLock = path.join(lkDir, 'huge_ts.lock');
    fs.writeFileSync(badTsLock, JSON.stringify({ pid: process.pid, at: 1e20, nonce: 'huge-ts' }) + '\n', 'utf8');
    assert.equal(fl.formatLockOwner(badTsLock), 'pid ' + process.pid, 'P2-3：非法超大时间戳不得抛 RangeError');
    const acqHugeTs = fl.acquireExclusiveLock(badTsLock);
    assert.equal(acqHugeTs.ok, false);
    assert.equal(acqHugeTs.code, 'BUSY');
    fs.unlinkSync(badTsLock);

    // P2-2a: releaseExclusiveLock 遇瞬态 EBUSY 重试成功；持续 EPERM 时 withExclusiveFileLock 显式抛错
    const retryLk = path.join(lkDir, 'retry.lock');
    const origUnlinkSync = fs.unlinkSync;
    try {
      let busyLeft = 2;
      fs.unlinkSync = (p) => {
        if (p === retryLk && busyLeft > 0) {
          busyLeft -= 1;
          const e = new Error('transient busy');
          e.code = 'EBUSY';
          throw e;
        }
        return origUnlinkSync(p);
      };
      const outVal = fl.withExclusiveFileLock(retryLk, () => 'ok-after-retry');
      assert.equal(outVal, 'ok-after-retry');
      assert.equal(busyLeft, 0, 'P2-2：releaseExclusiveLock 应对瞬态 EBUSY 退避重试');
      assert.equal(fs.existsSync(retryLk), false);

      fs.unlinkSync = (p) => {
        if (p === retryLk) {
          const e = new Error('persistent eperm');
          e.code = 'EPERM';
          throw e;
        }
        return origUnlinkSync(p);
      };
      assert.throws(
        () => fl.withExclusiveFileLock(retryLk, () => 'done'),
        /persistent eperm/,
        'P2-2：释放锁持续 EPERM 时 withExclusiveFileLock 不得静默吞错导致自死锁',
      );
    } finally {
      fs.unlinkSync = origUnlinkSync;
      if (fs.existsSync(retryLk)) fs.unlinkSync(retryLk);
    }

    // P2-2b: wx 回退路径在 writeSync / readFileSync 抛非 EEXIST 异常时执行归属清理，不留活 PID 孤儿锁
    const wxFailLk = path.join(lkDir, 'wx_fail.lock');
    const origLinkSync2 = fs.linkSync;
    const origWriteSync2 = fs.writeSync;
    const origReadFileSync2 = fs.readFileSync;
    try {
      fs.linkSync = () => {
        const e = new Error('no hardlink');
        e.code = 'ENOTSUP';
        throw e;
      };
      fs.writeSync = () => {
        const e = new Error('disk full');
        e.code = 'ENOSPC';
        throw e;
      };
      const wFail = fl.acquireExclusiveLock(wxFailLk);
      assert.equal(wFail.ok, false);
      assert.equal(fs.existsSync(wxFailLk), false, 'P2-2：wx writeSync 异常后必须清理自身创建的锁文件');

      fs.writeSync = origWriteSync2;
      let trippedRead = false;
      fs.readFileSync = (p, enc) => {
        if (p === wxFailLk && !trippedRead) {
          trippedRead = true;
          const e = new Error('read io err');
          e.code = 'EIO';
          throw e;
        }
        return origReadFileSync2(p, enc);
      };
      const rFail = fl.acquireExclusiveLock(wxFailLk);
      assert.equal(rFail.ok, false);
      assert.equal(fs.existsSync(wxFailLk), false, 'P2-2：wx 写完后 readFileSync 异常也必须按归属清理活 PID 锁文件');
    } finally {
      fs.linkSync = origLinkSync2;
      fs.writeSync = origWriteSync2;
      fs.readFileSync = origReadFileSync2;
      if (fs.existsSync(wxFailLk)) fs.unlinkSync(wxFailLk);
    }

    // 8) P2-7: settings-file 解析单行扁平 YAML flow mapping
    const flowYaml = [
      '- id: research-dispatch',
      '  config: {scoutCommand: codex, divergeCount: 12, reviewVotes: "codex:gpt-5, claude:sonnet"} # inline comment',
      '',
    ].join('\n');
    assert.deepEqual(sfMod.parseEntryConfig(flowYaml), {
      scoutCommand: 'codex',
      divergeCount: '12',
      reviewVotes: 'codex:gpt-5, claude:sonnet',
    }, 'P2-7：单行扁平 flow mapping config 应完整解析而非返回空对象');
    assert.deepEqual(sfMod.parseEntryConfig('- id: research-dispatch\n  config: {}\n'), {});

    // 9) P2-8: checkNoveltyReport 支持 expectedIdeaId 与自定义文件名 meta.idea，且保留 idea_02 vs idea_01 强校验
    const novDir = path.join(r2Ws, 'papers', 'novelty');
    fs.mkdirSync(novDir, { recursive: true });
    const mkNovContent = (metaIdea, bodyIdea) => [
      '<!-- meta role=novelty idea=' + metaIdea + ' brief=ideas/r2t/briefs/my idea_01.md -->',
      '```yaml',
      'idea_id: "' + bodyIdea + '"',
      'duplication_risk: "low"',
      'closest_works: []',
      'confidence: 0.85',
      'note: "已在 arXiv 与 Semantic Scholar 按核心关键词检索，未发现直接相同的机制设计。"',
      '```',
      '',
    ].join('\n');
    const customNovPath = path.join(novDir, 'custom-report.md');
    fs.writeFileSync(customNovPath, mkNovContent('idea_01', 'idea_01'), 'utf8');
    assert.equal(wf.checkNoveltyReport(customNovPath, { expectedIdeaId: 'idea_01' }).rc, 0, 'P2-8：显式 expectedIdeaId 匹配时应退 0');
    assert.equal(wf.checkNoveltyReport(customNovPath, { expectedIdeaId: 'idea_02' }).rc, 1, 'P2-8：显式 expectedIdeaId 不匹配时必须退 1');
    assert.equal(wf.checkNoveltyReport(customNovPath).rc, 0, 'P2-8：自定义文件名匹配 meta.idea 时应退 0');

    const wrongIdeaFile = path.join(novDir, 'idea_02.md');
    fs.writeFileSync(wrongIdeaFile, mkNovContent('idea_01', 'idea_01'), 'utf8');
    assert.equal(wf.checkNoveltyReport(wrongIdeaFile).rc, 1, 'P2-8：文件名为 idea_02.md 但正文为 idea_01 时必须继续拦退 1');

    // 10) P2-9: checkPaperCard 拒绝包在 <!-- ... --> 注释内的文献卡，同时放行注释草稿后的真实卡
    const r2PaperDir = path.join(r2Ws, 'papers', 'cards');
    fs.mkdirSync(r2PaperDir, { recursive: true });
    const commentedCardPath = path.join(r2PaperDir, 'commented-card.md');
    fs.writeFileSync(commentedCardPath, [
      '# 顶部短标题二十二个字符长度测试说明',
      '<!--',
      '```yaml',
      'paper_id: "commented-card"',
      'title: "Commented Out Paper Card"',
      'venue: "ICLR"',
      'code_url: "none"',
      'abstract_zh: "这是一段被包在 HTML 注释中的完整摘要文本。"',
      'intro_key: "这是一段被包在 HTML 注释中的完整引言文本。"',
      'relevance: "这是一段被包在 HTML 注释中的完整相关性说明。"',
      '```',
      '-->',
      '尾部短补充二十二个字符长度测试说明',
      '',
    ].join('\n'), 'utf8');
    assert.equal(wf.checkPaperCard(commentedCardPath).rc, 1, 'P2-9：包在 HTML 注释内的文献卡必须退 1');

    const cardWithCommentDraft = path.join(r2PaperDir, 'real-after-comment.md');
    fs.writeFileSync(cardWithCommentDraft, [
      '<!-- old draft:',
      '```yaml',
      'paper_id: "old-draft"',
      '```',
      '-->',
      '```yaml',
      'paper_id: "real-after-comment"',
      'title: "Real Active Paper Card"',
      'venue: "NeurIPS"',
      'code_url: "none"',
      'abstract_zh: "提出配对优势估计方法，在多模态数学基准上降低方差。"',
      'intro_key: "现有组均值估计把长度偏差混入梯度信号。"',
      'relevance: "直接对应本课题的优势校准基线。"',
      '```',
      '',
    ].join('\n'), 'utf8');
    assert.equal(wf.checkPaperCard(cardWithCommentDraft).rc, 0, 'P2-9：注释内旧草稿围栏不应干扰后续真实文献卡');

    // 11) P2-10: pilot-stats --check-prompt 缺字段必抛错；isCompliantValue 拒绝 off / 0.0 / fail 等假阳性
    assert.throws(
      () => ps.computePairedStats(
        [{ id: 'q1', prompt: 'Solve 1+1', correct: 1 }, { id: 'q2', prompt: 'Solve 2+2', correct: 0 }],
        [{ id: 'q1', correct: 1 }, { id: 'q2', correct: 1 }],
        { checkPromptMatch: true },
      ),
      /缺少 prompt 字段/,
      'P2-10：单臂缺 prompt 时 --check-prompt 必须抛错而非静默 prompt_checked=0 通过',
    );
    assert.throws(
      () => ps.computePairedStats(
        [{ id: 'q1', correct: 1 }, { id: 'q2', correct: 0 }],
        [{ id: 'q1', correct: 1 }, { id: 'q2', correct: 1 }],
        { checkPromptMatch: true },
      ),
      /缺少 prompt 字段/,
      'P2-10：双臂均缺 prompt 时 --check-prompt 必须抛错',
    );
    const promptOkStats = ps.computePairedStats(
      [{ id: 'q1', prompt: 'Solve 1+1', correct: 0 }, { id: 'q2', prompt: 'Solve 2+2', correct: 1 }],
      [{ id: 'q1', prompt: 'Solve 1+1', correct: 1 }, { id: 'q2', prompt: 'Solve 2+2', correct: 1 }],
      { checkPromptMatch: true },
    );
    assert.equal(promptOkStats.prompt_checked, 2);
    assert.equal(promptOkStats.prompt_mismatches, 0);

    const compRowsA = [
      { id: 'c1', correct: 1 }, { id: 'c2', correct: 1 }, { id: 'c3', correct: 1 },
      { id: 'c4', correct: 1 }, { id: 'c5', correct: 1 }, { id: 'c6', correct: 1 },
      { id: 'c7', correct: 1 }, { id: 'c8', correct: 1 },
    ];
    const compRowsB = [
      { id: 'c1', correct: 1, ok: 'off' },
      { id: 'c2', correct: 1, ok: '0.0' },
      { id: 'c3', correct: 1, ok: 'n' },
      { id: 'c4', correct: 1, ok: 'fail' },
      { id: 'c5', correct: 1, ok: 'nan' },
      { id: 'c6', correct: 1, ok: 'on' },
      { id: 'c7', correct: 1, ok: '1.0' },
      { id: 'c8', correct: 1, ok: '42' },
    ];
    const compStats = ps.computePairedStats(compRowsA, compRowsB, { compliantField: 'ok' });
    assert.equal(compStats.compliant_subset.n_compliant, 3, 'P2-10：off/0.0/n/fail/nan 必须判为不合规，仅 on/1.0/42 合规');

    // 12) Verifier 回归 1：isInsideRoot 在非符号链接瞬态文件被并发移除（lstat 后 realpath 抛 ENOENT）时不误报逃逸，但仍拦截悬空软链
    const raceLockPath = path.join(r2Ws, '.flow', 'transient.lock');
    fs.mkdirSync(path.dirname(raceLockPath), { recursive: true });
    fs.writeFileSync(raceLockPath, 'tmp', 'utf8');
    const origRealpathSync = fs.realpathSync;
    try {
      fs.realpathSync = (p) => {
        if (path.resolve(String(p)) === path.resolve(raceLockPath)) {
          const e = new Error('vanished between lstat and realpath');
          e.code = 'ENOENT';
          throw e;
        }
        return origRealpathSync(p);
      };
      assert.equal(val.isInsideRoot(r2Ws, raceLockPath), true, 'isInsideRoot：非软链瞬态文件在 lstat 后被并发删除不得误报符号链接逃逸');
    } finally {
      fs.realpathSync = origRealpathSync;
      if (fs.existsSync(raceLockPath)) fs.unlinkSync(raceLockPath);
    }

    // 13) Verifier 回归 2：moveFileSafe 跨卷/失败时不预删已有目标文件（防部分删除）
    const origBriefText = fs.readFileSync(path.join(r2BriefsDir, 'idea_01.md'), 'utf8');
    const origBriefSha = crypto.createHash('sha256').update(origBriefText, 'utf8').digest('hex').slice(0, 12);
    const existingSupDir = path.join(r2BriefsDir, '.superseded');
    fs.mkdirSync(existingSupDir, { recursive: true });
    const existingSupFile = path.join(existingSupDir, 'idea_01.' + origBriefSha + '.md');
    fs.writeFileSync(existingSupFile, 'EXISTING_ARCHIVED_CONTENT', 'utf8');
    const movePoolPath = path.join(r2Ws, 'ideas', 'r2t', 'raw-move-safe.md');
    fs.writeFileSync(
      movePoolPath,
      wf.serializeIdeaPool({
        role: 'diverger',
        model: 'mock-m',
        topic: 'r2t',
        baseline: 'none',
        bsha: 'none',
        body: [
          '### idea_01 安全归档不预删回归',
          '- 假设：残差门控可显著提升推理一致性且不增加无效长度。',
          '- 做法：在采样阶段增加固定门控阈值，保持其余超参不变。',
          '- 最小证伪实验：单卡跑 200 题配对评测并记录准确率与长度。',
          '- 预测：主指标提升 +2.0pp，长度变化 <= 5%。',
          '- 主读数：acc +2.0pp',
          '- 判据：2σ=0.60pp，需 >= +1.20pp',
          '- 若失败说明什么：说明门控并未改善一致性。',
        ].join('\n'),
      }),
      'utf8',
    );
    const origRenameSync2 = fs.renameSync;
    const origCopyFileSync2 = fs.copyFileSync;
    try {
      fs.renameSync = (src, dst) => {
        if (path.resolve(String(dst)) === path.resolve(existingSupFile)) {
          const e = new Error('cross-device');
          e.code = 'EXDEV';
          throw e;
        }
        return origRenameSync2(src, dst);
      };
      fs.copyFileSync = (src, dst, mode) => {
        if (String(dst).includes('idea_01.' + origBriefSha + '.md.')) {
          const e = new Error('no space left');
          e.code = 'ENOSPC';
          throw e;
        }
        return origCopyFileSync2(src, dst, mode);
      };
      const rMoveFail = wf.makeBriefs(r2Ws, movePoolPath, { topic: 'r2t', force: true });
      assert.equal(rMoveFail.ok, false, 'moveFileSafe：复制失败时应拒绝该条');
      assert.equal(
        fs.readFileSync(existingSupFile, 'utf8'),
        'EXISTING_ARCHIVED_CONTENT',
        'moveFileSafe：搬运失败时绝不得预删已存在的归档目标文件',
      );
    } finally {
      fs.renameSync = origRenameSync2;
      fs.copyFileSync = origCopyFileSync2;
    }
  });

  await ta('S17 [Round-3 复审回归] P1-1 路径分段防反斜杠劈裂 / P1-6 深层 prompt 比对与严格合规白名单 / P2-1 schema>=3 强制 card_shas', async () => {
    const r3Ws = mkTmp('r3-fix-core');
    assert.equal(runCli(r3Ws, ['init', '--topic', 'r3t']).rc, 0);

    // 1) P1-1: isInsideRoot 平台感知路径分段 + 未落盘子节点祖先校验
    const r3Outside = mkTmp('r3-outside');
    const r3RealSub = path.join(r3Ws, 'real_sub');
    fs.mkdirSync(r3RealSub, { recursive: true });

    // 首段即未落盘文件 / 已有仓内子目录下未落盘文件 → 均放行
    assert.equal(val.isInsideRoot(r3Ws, path.join(r3Ws, 'first_missing.md')), true, 'P1-1：根下首段未落盘路径应放行');
    assert.equal(val.isInsideRoot(r3Ws, path.join(r3RealSub, 'nested_missing.md')), true, 'P1-1：已验证仓内目录下未落盘子节点应放行');

    // 指向仓外的目录联接/软链下的未落盘子节点 → 必须拦截
    const escDirLink = path.join(r3Ws, 'escape_dir');
    let escLinked = false;
    try {
      fs.symlinkSync(r3Outside, escDirLink, process.platform === 'win32' ? 'junction' : 'dir');
      escLinked = true;
    } catch { /* 无权限创建链接时跳过 */ }
    if (escLinked) {
      assert.equal(
        val.isInsideRoot(r3Ws, path.join(escDirLink, 'nonexistent_child.md')),
        false,
        'P1-1：仓外软链/联接下的未落盘子节点必须被拦截',
      );
      fs.rmSync(escDirLink, { recursive: true, force: true });
    }

    // POSIX 含字面反斜杠文件名/软链不得被 /[\\/]+/ 劈成假段而漏检
    if (process.platform !== 'win32') {
      const bsLink = path.join(r3Ws, 'a\\b');
      fs.symlinkSync(r3Outside, bsLink, 'dir');
      assert.equal(
        val.isInsideRoot(r3Ws, path.join(bsLink, 'secret.txt')),
        false,
        'P1-1（POSIX 实盘）：名为 a\\b 的仓外软链不得因反斜杠劈裂而绕过校验',
      );
      fs.unlinkSync(bsLink);
      const bsReg = path.join(r3Ws, 'c\\d');
      fs.writeFileSync(bsReg, 'ok', 'utf8');
      assert.equal(val.isInsideRoot(r3Ws, bsReg), true, 'P1-1（POSIX 实盘）：仓内含反斜杠普通文件应放行');
      fs.unlinkSync(bsReg);
    }
    // 跨平台确定性单元测试（含 Windows）：模拟 POSIX 平台下 rel="a\\b" 不可按反斜杠拆段
    {
      const realRoot = fs.realpathSync(r3Ws);
      const realOut = fs.realpathSync(r3Outside);
      const targetBs = path.join(realRoot, 'a\\b');
      const fakeSplitFirst = path.join(realRoot, 'a');
      const queried = [];
      const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
      const origLstat = fs.lstatSync;
      const origRealpath = fs.realpathSync;
      try {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true, writable: true, enumerable: true });
        fs.lstatSync = (p, ...rest) => {
          const rp = path.resolve(String(p));
          queried.push(rp);
          if (rp === path.resolve(targetBs)) {
            return { isSymbolicLink: () => true };
          }
          if (rp === path.resolve(fakeSplitFirst)) {
            const e = new Error('ENOENT');
            e.code = 'ENOENT';
            throw e;
          }
          return origLstat.call(fs, p, ...rest);
        };
        fs.realpathSync = (p, ...rest) => {
          const rp = path.resolve(String(p));
          if (rp === path.resolve(targetBs)) return realOut;
          return origRealpath.call(fs, p, ...rest);
        };
        assert.equal(
          val.isInsideRoot(realRoot, targetBs),
          false,
          'P1-1：POSIX 模式下含反斜杠段必须按整段 lstat 并拦截仓外软链',
        );
        assert.ok(
          !queried.includes(path.resolve(fakeSplitFirst)),
          'P1-1：POSIX 模式下绝不得将 a\\b 劈裂为假段 a 去 lstat',
        );
        assert.ok(
          queried.includes(path.resolve(targetBs)),
          'P1-1：POSIX 模式下必须以完整段 a\\b 调用 lstat',
        );
      } finally {
        fs.lstatSync = origLstat;
        fs.realpathSync = origRealpath;
        if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
      }
    }

    // 2) P2-1: readManifest / summarizeTopic / scanPendingVerdicts 对 schema>=3 强制校验 card_shas，并保持 schema=1/2 兼容
    const mfS3Ok = val.readManifest('<!-- manifest schema=3 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: claude codex\ncard_shas: claude=111122223333 codex=444455556666\n');
    assert.equal(mfS3Ok.schema, 3);
    assert.equal(mfS3Ok.invalid, false);
    assert.equal(mfS3Ok.cardShasInvalid, false);
    assert.equal(mfS3Ok.cardShasMissing, false);

    const mfS3Missing = val.readManifest('<!-- manifest schema=3 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: claude codex\n');
    assert.equal(mfS3Missing.schema, 3);
    assert.equal(mfS3Missing.cardShas, null);
    assert.equal(mfS3Missing.cardShasMissing, true, 'P2-1：schema=3 缺失 card_shas: 必须标记 cardShasMissing');
    assert.equal(mfS3Missing.cardShasInvalid, true, 'P2-1：schema=3 缺失 card_shas: 必须标记 cardShasInvalid');

    const mfS3Partial = val.readManifest('<!-- manifest schema=3 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: claude codex\ncard_shas: codex=444455556666\n');
    assert.equal(mfS3Partial.schema, 3);
    assert.equal(mfS3Partial.cardShasInvalid, true, 'P2-1：schema=3 仅覆盖部分座位时必须标记 cardShasInvalid');
    assert.deepEqual(mfS3Partial.cardShasMissingSeats, ['claude']);

    const mfS3NoVotes = val.readManifest('<!-- manifest schema=3 idea=idea_01 sha=aabbccddeeff status=OK -->\nseats: codex\ncard_shas: codex=444455556666\n');
    assert.equal(mfS3NoVotes.invalid, true, 'P2-1：schema=3 缺失 votes: 时绝不得回退 seats:');

    const mfS2Compat = val.readManifest('<!-- manifest schema=2 idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: codex\n');
    assert.equal(mfS2Compat.schema, 2);
    assert.equal(mfS2Compat.invalid, false);
    assert.equal(mfS2Compat.cardShas, null);
    assert.equal(mfS2Compat.cardShasInvalid, false, 'P2-1：schema=2 无 card_shas: 须保持向后兼容');

    const mfS1Compat = val.readManifest('<!-- manifest idea=idea_01 sha=aabbccddeeff status=OK -->\nseats: codex\n');
    assert.equal(mfS1Compat.schema, 1);
    assert.equal(mfS1Compat.invalid, false);
    assert.equal(mfS1Compat.cardShasInvalid, false, 'P2-1：schema=1 无 card_shas: 须保持向后兼容');

    const mfBadSchema = val.readManifest('<!-- manifest schema=abc idea=idea_01 sha=aabbccddeeff status=OK -->\nvotes: codex\n');
    assert.equal(mfBadSchema.schemaInvalid, true);
    assert.equal(mfBadSchema.invalid, true);

    // 实盘目录校验：schema=3 完整 vs 缺 card_shas vs 缺单座 vs 缺单座+错哈希 vs schema=2 向后兼容
    const r3BriefsDir = path.join(r3Ws, 'ideas', 'r3t', 'briefs');
    const r3CardsDir = path.join(r3Ws, 'ideas', 'r3t', 'cards');
    fs.mkdirSync(r3BriefsDir, { recursive: true });
    fs.mkdirSync(r3CardsDir, { recursive: true });
    const mkR3Idea = (id, scoreA, scoreB, manifestLineBuilder) => {
      const bText = '<!-- meta role=brief idea=' + id + ' anchor=none -->\n### Idea\n' + id + '\n';
      const bSha = crypto.createHash('sha256').update(bText, 'utf8').digest('hex').slice(0, 12);
      fs.writeFileSync(path.join(r3BriefsDir, id + '.md'), bText, 'utf8');
      const mkCard = (seat, sc) => [
        '<!-- meta backend=' + seat + ' model=m-' + seat + ' sha=' + bSha + ' -->',
        '```yaml',
        'idea_id: ' + id,
        'novelty:       {score: ' + sc + ', reason: "机制清晰且与基线可比"}',
        'feasibility:   {score: 4, reason: "单卡即可完成最小验证"}',
        'baseline_fit:  {score: 4, reason: "严格对齐基线评测协议"}',
        'impl_cost:     {score: 4, reason: "改动范围集中且可控"}',
        'expected_gain: {score: 4, reason: "预期增益超过 2σ 门槛"}',
        'verdict: go',
        'kill_reason: null',
        'confidence: 0.85',
        'missing_info: []',
        '```',
        '',
      ].join('\n');
      const cCodex = mkCard('codex', scoreA);
      const cClaude = mkCard('claude', scoreB);
      const shaCodex = crypto.createHash('sha256').update(cCodex, 'utf8').digest('hex').slice(0, 12);
      const shaClaude = crypto.createHash('sha256').update(cClaude, 'utf8').digest('hex').slice(0, 12);
      fs.writeFileSync(path.join(r3CardsDir, id + '.codex.md'), cCodex, 'utf8');
      fs.writeFileSync(path.join(r3CardsDir, id + '.claude.md'), cClaude, 'utf8');
      fs.writeFileSync(
        path.join(r3CardsDir, id + '.manifest'),
        manifestLineBuilder({ bSha, shaCodex, shaClaude }),
        'utf8',
      );
    };

    mkR3Idea('idea_01', 5, 5, ({ bSha, shaCodex, shaClaude }) => (
      '<!-- manifest schema=3 idea=idea_01 sha=' + bSha + ' status=OK -->\nvotes: claude codex\ncard_shas: claude=' + shaClaude + ' codex=' + shaCodex + '\n'
    ));
    mkR3Idea('idea_02', 5, 5, ({ bSha }) => (
      '<!-- manifest schema=3 idea=idea_02 sha=' + bSha + ' status=OK -->\nvotes: claude codex\n'
    ));
    mkR3Idea('idea_03', 5, 5, ({ bSha, shaCodex }) => (
      '<!-- manifest schema=3 idea=idea_03 sha=' + bSha + ' status=OK -->\nvotes: claude codex\ncard_shas: codex=' + shaCodex + '\n'
    ));
    mkR3Idea('idea_04', 5, 5, ({ bSha }) => (
      '<!-- manifest schema=3 idea=idea_04 sha=' + bSha + ' status=OK -->\nvotes: claude codex\ncard_shas: codex=000000000000\n'
    ));
    mkR3Idea('idea_05', 4, 4, ({ bSha }) => (
      '<!-- manifest schema=2 idea=idea_05 sha=' + bSha + ' status=OK -->\nvotes: claude codex\n'
    ));

    const r3Sum = val.summarizeTopic(r3Ws, { topic: 'r3t', writeFile: false });
    const byId = Object.fromEntries(r3Sum.items.map((it) => [it.rawId, it]));
    assert.equal(byId.idea_01.evidenceStatus, 'verified', 'P2-1：schema=3 完整 card_shas 应 verified');
    assert.equal(byId.idea_01.rank, 1);
    assert.equal(byId.idea_01.counts.go, 2);

    assert.equal(byId.idea_02.evidenceStatus, 'unverifiable', 'P2-1：schema=3 缺 card_shas 必须判 unverifiable');
    assert.equal(byId.idea_02.rank, null, 'P2-1：schema=3 缺 card_shas 绝不得进 Ranking');
    assert.equal(byId.idea_02.counts.go, 0);

    assert.equal(byId.idea_03.evidenceStatus, 'unverifiable', 'P2-1：schema=3 部分 card_shas 必须判 unverifiable');
    assert.equal(byId.idea_03.rank, null, 'P2-1：schema=3 部分 card_shas 绝不得进 Ranking');
    assert.equal(byId.idea_03.counts.go, 0);

    assert.equal(byId.idea_04.evidenceStatus, 'mismatch', 'P2-1：schema=3 部分 card_shas 且已有座位哈希失配应判 mismatch');
    assert.equal(byId.idea_04.rank, null);
    assert.equal(byId.idea_04.counts.go, 0);

    assert.equal(byId.idea_05.evidenceStatus, 'verified', 'P2-1：schema=2 无 card_shas 须保持兼容并 verified');
    assert.equal(byId.idea_05.rank, 2, 'P2-1：schema=2 兼容工单应正常进 Ranking');
    assert.equal(byId.idea_05.counts.go, 2);

    const r3Stat = val.scanPendingVerdicts(r3Ws, { topic: 'r3t' });
    assert.equal(r3Stat.rc, 1);
    assert.ok(!r3Stat.buckets.unchecked.includes('idea_01') && !r3Stat.buckets.drifted.includes('idea_01'));
    assert.ok(!r3Stat.buckets.unchecked.includes('idea_05') && !r3Stat.buckets.drifted.includes('idea_05'));
    assert.ok(r3Stat.buckets.unchecked.includes('idea_02'), 'P2-1：status 必须将缺 card_shas 的 schema=3 归入 unchecked');
    assert.ok(r3Stat.buckets.unchecked.includes('idea_03'), 'P2-1：status 必须将缺单座 card_shas 的 schema=3 归入 unchecked');
    assert.ok(r3Stat.buckets.unchecked.includes('idea_04') && r3Stat.buckets.drifted.includes('idea_04'), 'P2-1：status 必须同时检出缺座 unchecked 与哈希失配 drifted');

    // 3) P1-6: pilot-stats 结构化 prompt 深度比对 + isCompliantValue 严格白名单
    const msgMatchA = [
      { id: 'm1', correct: 0, prompt: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: [{ type: 'text', text: '1+1?' }] }] },
      { id: 'm2', correct: 1, prompt: { meta: { seed: 1, split: 'val' }, question: '2+2?' } },
    ];
    const msgMatchB = [
      { id: 'm1', correct: 1, prompt: [{ content: 'Be brief', role: 'system' }, { content: [{ text: '1+1?', type: 'text' }], role: 'user' }] },
      { id: 'm2', correct: 1, prompt: { question: '2+2?', meta: { split: 'val', seed: 1 } } },
    ];
    const deepMatchStats = ps.computePairedStats(msgMatchA, msgMatchB, { checkPromptMatch: true });
    assert.equal(deepMatchStats.prompt_checked, 2);
    assert.equal(deepMatchStats.prompt_mismatches, 0, 'P1-6：键序不同但语义等价的结构化 prompt 对象/数组必须判定一致');

    const msgDiffA = [
      { id: 'd1', correct: 0, prompt: [{ role: 'user', content: 'Solve 1+1' }] },
      { id: 'd2', correct: 1, prompt: { question: '2+2?', system: 'A' } },
    ];
    const msgDiffB = [
      { id: 'd1', correct: 1, prompt: [{ role: 'user', content: 'Solve 2+2' }] },
      { id: 'd2', correct: 1, prompt: { question: '2+2?', system: 'B' } },
    ];
    const deepDiffNoCheck = ps.computePairedStats(msgDiffA, msgDiffB, { checkPromptMatch: false });
    assert.equal(deepDiffNoCheck.prompt_checked, 2);
    assert.equal(deepDiffNoCheck.prompt_mismatches, 2, 'P1-6：不同结构化对象/数组绝不得因 String() 坍缩为 [object Object] 而漏检');
    assert.throws(
      () => ps.computePairedStats(msgDiffA, msgDiffB, { checkPromptMatch: true }),
      /2\/2 条样本的 prompt 不一致/,
      'P1-6：启用 --check-prompt 时不同结构化 prompt 必须抛错',
    );

    // Round-4 P2-2: 非有限数值（Infinity/-Infinity/NaN）严禁被 JSON.stringify 坍缩为 null 而误判一致
    const nonFiniteMatchA = [
      { id: 'nf1', correct: 0, prompt: { x: Infinity, nested: [Infinity, -Infinity, NaN, -0] } },
      { id: 'nf2', correct: 1, prompt: { x: NaN, keep: 1, omitted: undefined } },
      { id: 'nf3', correct: 1, prompt: JSON.parse('{"x":1e400,"z":-0}') },
    ];
    const nonFiniteMatchB = [
      { id: 'nf1', correct: 1, prompt: { nested: [Infinity, -Infinity, NaN, 0], x: Infinity } },
      { id: 'nf2', correct: 1, prompt: { keep: 1, x: NaN } },
      { id: 'nf3', correct: 1, prompt: { z: 0, x: Infinity } },
    ];
    const nonFiniteMatchStats = ps.computePairedStats(nonFiniteMatchA, nonFiniteMatchB, { checkPromptMatch: true });
    assert.equal(nonFiniteMatchStats.prompt_checked, 3);
    assert.equal(nonFiniteMatchStats.prompt_mismatches, 0, 'P2-2：{x:Infinity} vs {x:Infinity}、{x:NaN} vs {x:NaN}、-0 vs 0 必须判定一致');

    const nonFiniteDiffA = [
      { id: 'nd1', correct: 0, prompt: JSON.parse('{"x":1e400}') },
      { id: 'nd2', correct: 1, prompt: { x: NaN } },
      { id: 'nd3', correct: 1, prompt: { x: -Infinity } },
      { id: 'nd4', correct: 0, prompt: [Infinity] },
      { id: 'nd5', correct: 0, prompt: { x: undefined } },
    ];
    const nonFiniteDiffB = [
      { id: 'nd1', correct: 1, prompt: { x: null } },
      { id: 'nd2', correct: 1, prompt: { x: null } },
      { id: 'nd3', correct: 1, prompt: { x: Infinity } },
      { id: 'nd4', correct: 1, prompt: [null] },
      { id: 'nd5', correct: 1, prompt: { x: null } },
    ];
    const nonFiniteDiffStats = ps.computePairedStats(nonFiniteDiffA, nonFiniteDiffB, { checkPromptMatch: false });
    assert.equal(nonFiniteDiffStats.prompt_checked, 5);
    assert.equal(
      nonFiniteDiffStats.prompt_mismatches,
      5,
      'P2-2：{x:1e400}(Infinity)/{x:NaN}/[Infinity] vs null、-Infinity vs Infinity、undefined vs null 均必须判为不一致',
    );
    assert.throws(
      () => ps.computePairedStats(nonFiniteDiffA, nonFiniteDiffB, { checkPromptMatch: true }),
      /5\/5 条样本的 prompt 不一致/,
      'P2-2：启用 --check-prompt 时 Infinity/NaN vs null 必须抛错拦截',
    );

    const cycPromptA = { role: 'user' };
    cycPromptA.self = cycPromptA;
    const cycPromptB = { role: 'user' };
    cycPromptB.self = cycPromptB;
    assert.throws(
      () => ps.computePairedStats(
        [{ id: 'c1', correct: 0, prompt: cycPromptA }],
        [{ id: 'c1', correct: 1, prompt: cycPromptB }],
        { checkPromptMatch: true },
      ),
      /循环引用/,
      'P2-2：结构化 prompt 含循环引用时必须显式抛错而非栈溢出',
    );

    // isCompliantValue：显式真假白名单（含中文与 reject/rejected）+ 未知标签抛错
    const strictRowsA = Array.from({ length: 10 }, (_, i) => ({ id: 's' + i, correct: 1 }));
    const strictRowsB = [
      { id: 's0', correct: 1, flag: '不合规' },
      { id: 's1', correct: 1, flag: '未通过' },
      { id: 's2', correct: 1, flag: 'reject' },
      { id: 's3', correct: 1, flag: 'REJECTED' },
      { id: 's4', correct: 1, flag: '空' },
      { id: 's5', correct: 1, flag: null },
      { id: 's6', correct: 1, flag: '合规' },
      { id: 's7', correct: 1, flag: '通过' },
      { id: 's8', correct: 1, flag: 'compliant' },
      { id: 's9', correct: 1, flag: 'passed' },
    ];
    const strictCompStats = ps.computePairedStats(strictRowsA, strictRowsB, { compliantField: 'flag' });
    assert.equal(strictCompStats.compliant_subset.n_compliant, 4, 'P1-6：不合规/未通过/reject/REJECTED/空/null 必须判 false，仅 4 条显式合规标签为 true');

    for (const badLabel of ['maybe', 'flase', 'unknown_tag', {}, []]) {
      assert.throws(
        () => ps.computePairedStats(
          [{ id: 'u1', correct: 1 }, { id: 'u2', correct: 0 }],
          [{ id: 'u1', correct: 1, flag: badLabel }, { id: 'u2', correct: 1, flag: true }],
          { compliantField: 'flag' },
        ),
        /合规字段 "flag"/,
        'P1-6：无法识别的合规字段值 (' + JSON.stringify(badLabel) + ') 必须显式报错，严禁静默当 true 抬高合规数',
      );
    }

    // CLI 端到端验证未知合规值退 1
    const r3ArmA = path.join(r3Ws, 'armA.jsonl');
    const r3ArmB = path.join(r3Ws, 'armB.jsonl');
    fs.writeFileSync(r3ArmA, '{"id":"q1","correct":1}\n{"id":"q2","correct":0}\n', 'utf8');
    fs.writeFileSync(r3ArmB, '{"id":"q1","correct":1,"flag":"maybe"}\n{"id":"q2","correct":1,"flag":"compliant"}\n', 'utf8');
    const rBadFlagCli = runCli(r3Ws, ['pilot-stats', r3ArmA, r3ArmB, '--compliant-field', 'flag']);
    assert.equal(rBadFlagCli.rc, 1, 'P1-6：CLI 遇未知合规标签应退 1');
    assert.ok(rBadFlagCli.stderr.includes('无法识别'), rBadFlagCli.stderr);
  });

  await ta('S18 [Round-6 复审回归] P1-4 S6隐式兄弟工单真实路径 / P2-1 pool缺目录非目录禁无锁回退 / P2-2 pool禁写.cards.lock与辅助文件 / 同名outFile跨目录不误跳 / USAGE补全', async () => {
    const r6Ws = mkTmp('r6-pipeline-fixes');
    assert.equal(runCli(r6Ws, ['init', '--topic', 'topic-a']).rc, 0);
    fs.mkdirSync(path.join(r6Ws, 'ideas', 'topic-b', 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(r6Ws, 'ideas', 'topic-c'), { recursive: true });
    fs.mkdirSync(path.join(r6Ws, 'ideas', 'topic-legacy'), { recursive: true });

    const mkR6Contract = (verdictLine) => [
      '## §0 元信息',
      '- **exp_id**: exp_r6_check',
      '- **关联工单与裁决**: ' + verdictLine,
      '- **baseline**: none',
      '- **数据集与 split**: ValSet (train_10k / val_1k, N=1000)',
      '## §1 Hypothesis',
      '采用双阈值门控后验证集准确率提升 >= +1.50pp（越过 2σ = 0.60pp）。',
      '## §2 实现锚点',
      '- 超参: lr=1e-6, kl=0.02',
      '- metric: ValSet Acc',
      '- 计算预算: 1xA100 2h',
      '- 代码对应: train/gate.py::compute_gate',
      '## §3 成功信号',
      '- S1: ValSet 配对增益 >= +1.50pp（z >= 2.0）',
      '## §4 失败信号',
      '- F1: 格式合规率跌破 <= 70.0% 或长度膨胀 >= 25%',
      '## §5 必做消融',
      '| ablation | 预期看到什么 | 若看到相反结果说明什么 |',
      '|---|---|---|',
      '| A1: 去掉门控 | 增益回落至噪声带内 | 说明收益来自训练步数而非门控 |',
      '## §6 防事后合理化条款',
      '开跑前锁定，不动成功线。',
      '',
    ].join('\n');

    // ── 1) Codex P1-4: S6 仅填 verdict-<id>.md 时，隐式兄弟工单 briefs/<id>.md 真实路径必须与 verdict 属于同一课题目录与同一 ID ──
    const briefB1Path = path.join(r6Ws, 'ideas', 'topic-b', 'briefs', 'idea_01.md');
    const briefB1Text = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\ntopic-b real idea_01\n';
    const briefB1Sha = crypto.createHash('sha256').update(briefB1Text, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(briefB1Path, briefB1Text, 'utf8');

    const briefA2Path = path.join(r6Ws, 'ideas', 'topic-a', 'briefs', 'idea_02.md');
    const briefA2Text = '<!-- meta role=brief idea=idea_02 anchor=none -->\n### Idea\ntopic-a real idea_02\n';
    const briefA2Sha = crypto.createHash('sha256').update(briefA2Text, 'utf8').digest('hex').slice(0, 12);
    fs.writeFileSync(briefA2Path, briefA2Text, 'utf8');

    // (1a) 目录软链 / NTFS junction：ideas/topic-c/briefs -> ideas/topic-b/briefs，仅引用 topic-c/verdict-idea_01.md（含匹配 brief_sha）
    const topicCBriefsLink = path.join(r6Ws, 'ideas', 'topic-c', 'briefs');
    const topicCVerdict = path.join(r6Ws, 'ideas', 'topic-c', 'verdict-idea_01.md');
    fs.writeFileSync(topicCVerdict, '# 裁决\n决定: go\nbrief_sha: ' + briefB1Sha + '\n', 'utf8');
    const cDirLink = path.join(r6Ws, 'contract', 'r6_p1_4_dirlink.v1.md');
    fs.writeFileSync(cDirLink, mkR6Contract('`ideas/topic-c/verdict-idea_01.md` (`go`)'), 'utf8');
    let dirLinked = false;
    try {
      fs.symlinkSync(
        path.join(r6Ws, 'ideas', 'topic-b', 'briefs'),
        topicCBriefsLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      dirLinked = true;
    } catch { dirLinked = false; }
    if (dirLinked) {
      const rDirLink = wf.checkContractFile(cDirLink, { rootDir: r6Ws });
      assert.equal(rDirLink.rc, 1, 'R6 P1-4：briefs/ 目录软链指向另一课题时，仅填 verdict 必须被拦截退 1');
      assert.ok(rDirLink.stderr.includes('真实路径不属同一课题目录或工单编号不匹配'), rDirLink.stderr);
      // 即使 verdict 不含 brief_sha，只要存在指向另一课题的隐式兄弟工单也必须拦截
      fs.writeFileSync(topicCVerdict, '# 裁决\n决定: go\n', 'utf8');
      const rDirLinkNoSha = wf.checkContractFile(cDirLink, { rootDir: r6Ws });
      assert.equal(rDirLinkNoSha.rc, 1, 'R6 P1-4：无 brief_sha 时 briefs/ 目录软链指向另一课题同样必须被拦截');
      assert.ok(rDirLinkNoSha.stderr.includes('真实路径不属同一课题目录或工单编号不匹配'), rDirLinkNoSha.stderr);
      fs.rmSync(topicCBriefsLink, { recursive: true, force: true });
    }

    // (1b) 文件符号链接（跨课题 + 跨 ID）实盘测试；Windows 无 file symlink 权限时优雅探测并用确定性 realpath 测试保底覆盖
    const topicAVerdict = path.join(r6Ws, 'ideas', 'topic-a', 'verdict-idea_01.md');
    const topicABrief1 = path.join(r6Ws, 'ideas', 'topic-a', 'briefs', 'idea_01.md');
    const cFileLink = path.join(r6Ws, 'contract', 'r6_p1_4_filelink.v1.md');
    fs.writeFileSync(cFileLink, mkR6Contract('`ideas/topic-a/verdict-idea_01.md` (`go`)'), 'utf8');
    let fileSymlinkSupported = false;
    try {
      fs.symlinkSync(briefB1Path, topicABrief1, 'file');
      fileSymlinkSupported = true;
    } catch { fileSymlinkSupported = false; }
    if (fileSymlinkSupported) {
      // 跨课题文件软链 + 匹配 brief_sha → 拦截
      fs.writeFileSync(topicAVerdict, '# 裁决\n决定: go\nbrief_sha: ' + briefB1Sha + '\n', 'utf8');
      const rCrossTopicFile = wf.checkContractFile(cFileLink, { rootDir: r6Ws });
      assert.equal(rCrossTopicFile.rc, 1, 'R6 P1-4：briefs/idea_01.md 为跨课题文件软链时必须拦截退 1');
      assert.ok(rCrossTopicFile.stderr.includes('真实路径不属同一课题目录或工单编号不匹配'), rCrossTopicFile.stderr);
      fs.unlinkSync(topicABrief1);

      // 同课题跨 ID 文件软链（briefs/idea_01.md -> briefs/idea_02.md）+ 匹配 brief_sha → 拦截
      fs.symlinkSync(briefA2Path, topicABrief1, 'file');
      fs.writeFileSync(topicAVerdict, '# 裁决\n决定: go\nbrief_sha: ' + briefA2Sha + '\n', 'utf8');
      const rCrossIdFile = wf.checkContractFile(cFileLink, { rootDir: r6Ws });
      assert.equal(rCrossIdFile.rc, 1, 'R6 P1-4：briefs/idea_01.md 指向同课题 idea_02.md 时必须拦截退 1');
      assert.ok(rCrossIdFile.stderr.includes('真实路径不属同一课题目录或工单编号不匹配'), rCrossIdFile.stderr);
      fs.unlinkSync(topicABrief1);
    } else {
      // 无 file symlink 权限环境（如未开开发者模式的 Windows）：确定性校验跨课题与跨 ID 真实路径失配分支
      fs.writeFileSync(topicABrief1, briefA2Text, 'utf8');
      fs.writeFileSync(topicAVerdict, '# 裁决\n决定: go\nbrief_sha: ' + briefA2Sha + '\n', 'utf8');
      const origRealpath = fs.realpathSync;
      try {
        fs.realpathSync = (p, ...rest) => {
          if (path.resolve(String(p)) === path.resolve(topicABrief1)) {
            return origRealpath.call(fs, briefA2Path, ...rest);
          }
          return origRealpath.call(fs, p, ...rest);
        };
        const rSimCrossId = wf.checkContractFile(cFileLink, { rootDir: r6Ws });
        assert.equal(rSimCrossId.rc, 1, 'R6 P1-4（确定性）：隐式兄弟工单真实路径指向 idea_02.md 必须拦截退 1');
        assert.ok(rSimCrossId.stderr.includes('真实路径不属同一课题目录或工单编号不匹配'), rSimCrossId.stderr);

        fs.writeFileSync(topicAVerdict, '# 裁决\n决定: go\nbrief_sha: ' + briefB1Sha + '\n', 'utf8');
        fs.realpathSync = (p, ...rest) => {
          if (path.resolve(String(p)) === path.resolve(topicABrief1)) {
            return origRealpath.call(fs, briefB1Path, ...rest);
          }
          return origRealpath.call(fs, p, ...rest);
        };
        const rSimCrossTopic = wf.checkContractFile(cFileLink, { rootDir: r6Ws });
        assert.equal(rSimCrossTopic.rc, 1, 'R6 P1-4（确定性）：隐式兄弟工单真实路径指向另一课题必须拦截退 1');
        assert.ok(rSimCrossTopic.stderr.includes('真实路径不属同一课题目录或工单编号不匹配'), rSimCrossTopic.stderr);
      } finally {
        fs.realpathSync = origRealpath;
        try { fs.unlinkSync(topicABrief1); } catch { /* ignore */ }
      }
    }

    // (1c) 契约 #2 回归保护：无 brief_sha 且无兄弟工单的纯手写/历史归档 CLI 裁决仍允许通过；真实同课题同 ID 兄弟工单也正常通过
    fs.writeFileSync(path.join(r6Ws, 'ideas', 'topic-legacy', 'verdict-idea_99.md'), '# 历史裁决\n决定: go\n', 'utf8');
    const cLegacyOnly = path.join(r6Ws, 'contract', 'r6_p1_4_legacy.v1.md');
    fs.writeFileSync(cLegacyOnly, mkR6Contract('`ideas/topic-legacy/verdict-idea_99.md` (`go`)'), 'utf8');
    assert.equal(wf.checkContractFile(cLegacyOnly, { rootDir: r6Ws }).rc, 0, 'R6 P1-4：无 brief_sha 的纯手写/历史归档裁决必须继续放行');

    fs.writeFileSync(path.join(r6Ws, 'ideas', 'topic-b', 'verdict-idea_01.md'), '# 裁决\n决定: go\nbrief_sha: ' + briefB1Sha + '\n', 'utf8');
    const cTopicBOk = path.join(r6Ws, 'contract', 'r6_p1_4_ok.v1.md');
    fs.writeFileSync(cTopicBOk, mkR6Contract('`ideas/topic-b/verdict-idea_01.md` (`go`)'), 'utf8');
    assert.equal(wf.checkContractFile(cTopicBOk, { rootDir: r6Ws }).rc, 0, 'R6 P1-4：真实同课题同 ID 兄弟工单且 brief_sha 匹配应正常放行');

    // ── 2) Codex P2-1 + Auditor P2-1: assemblePaperPool(dry:false) 目录不存在返 rc=2 不建目录/锁；路径为普通文件返 rc=3 ──
    const missingCardsDir = path.join(r6Ws, 'papers', 'no-such-cards');
    const rMissingPool = wf.assemblePaperPool(r6Ws, {
      cardsDir: 'papers/no-such-cards',
      outFile: 'papers/no-such-cards/_pool.md',
      dry: false,
    });
    assert.equal(rMissingPool.ok, false);
    assert.equal(rMissingPool.rc, 2, 'R6 P2-1：cardsDir 不存在时 dry=false 必须直接返回 rc=2');
    assert.ok(rMissingPool.stderr.includes('目录不存在'), rMissingPool.stderr);
    assert.equal(fs.existsSync(missingCardsDir), false, 'R6 P2-1：cardsDir 不存在时严禁创建目录或 .cards.lock');

    const fileAsCardsDir = path.join(r6Ws, 'papers', 'cards-is-file');
    fs.writeFileSync(fileAsCardsDir, 'not a dir\n', 'utf8');
    const rFileCards = wf.assemblePaperPool(r6Ws, {
      cardsDir: 'papers/cards-is-file',
      outFile: 'papers/_pool_filetest.md',
      dry: false,
    });
    assert.equal(rFileCards.ok, false);
    assert.equal(rFileCards.rc, 3, 'R6 P2-1：cardsDir 为普通文件时 dry=false 必须直接返回 rc=3');
    assert.ok(rFileCards.stderr.includes('不是目录'), rFileCards.stderr);

    // ── 3) Codex P2-2: pool --out 指向 .cards.lock 或其辅助文件在真实与 --dry 均退 2，不破坏现有 .cards.lock 且不移动坏卡 ──
    const p22CardsDir = path.join(r6Ws, 'papers', 'cards');
    const validCardBody = (pid) => [
      '```yaml',
      'paper_id: ' + pid,
      'title: "Round 6 Pool Guard Verification Paper"',
      'venue: ICLR',
      'code_url: none',
      'abstract_zh: "用于验证文献池拼装锁文件防护与同名输出路径边界的合格文献卡。"',
      'intro_key: "避免输出文件覆写目录锁或跨目录同名冲突。"',
      'relevance: "直接回归验证 Round-6 P2-2 与 Auditor P2-2 修复。"',
      '```',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(p22CardsDir, 'good-r6.md'), validCardBody('good-r6'), 'utf8');
    const badCardPath = path.join(p22CardsDir, 'bad-r6.md');
    fs.writeFileSync(badCardPath, 'not a yaml card\n', 'utf8');
    const existingLockPath = path.join(p22CardsDir, '.cards.lock');
    fs.writeFileSync(existingLockPath, 'EXISTING_LOCK_SENTINEL\n', 'utf8');

    const forbiddenLockOuts = [
      'papers/cards/.cards.lock',
      'papers/cards/.cards.lock.claim',
      'papers/cards/.cards.lock.init.x',
    ];
    if (process.platform === 'win32') {
      forbiddenLockOuts.push('PAPERS/CARDS/.CARDS.LOCK');
    }
    for (const outCandidate of forbiddenLockOuts) {
      for (const dryMode of [false, true]) {
        const resLockOut = wf.assemblePaperPool(r6Ws, {
          cardsDir: 'papers/cards',
          outFile: outCandidate,
          dry: dryMode,
        });
        assert.equal(resLockOut.ok, false, 'R6 P2-2：outFile=' + outCandidate + ' (dry=' + dryMode + ') 必须失败');
        assert.equal(resLockOut.rc, 2, 'R6 P2-2：outFile=' + outCandidate + ' (dry=' + dryMode + ') 必须退 2');
        assert.ok(resLockOut.stderr.includes('outFile 不能指向文献卡目录锁或其辅助文件'), resLockOut.stderr);
        assert.equal(fs.readFileSync(existingLockPath, 'utf8'), 'EXISTING_LOCK_SENTINEL\n', 'R6 P2-2：严禁破坏现有 .cards.lock');
        assert.equal(fs.existsSync(badCardPath), true, 'R6 P2-2：被拒的锁重叠 --out 绝不得提前移动坏卡');
        assert.equal(fs.existsSync(path.join(p22CardsDir, 'rejected')), false, 'R6 P2-2：被拒时绝不得创建 rejected/');
      }
    }

    // 通过目录软链/联接别名绕道指向 .cards.lock.claim 也必须被规范化真实路径拦截
    const cardsAliasLink = path.join(r6Ws, 'papers', 'cards-alias');
    let aliasLinked = false;
    try {
      fs.symlinkSync(p22CardsDir, cardsAliasLink, process.platform === 'win32' ? 'junction' : 'dir');
      aliasLinked = true;
    } catch { aliasLinked = false; }
    if (aliasLinked) {
      for (const dryMode of [false, true]) {
        const resAlias = wf.assemblePaperPool(r6Ws, {
          cardsDir: 'papers/cards',
          outFile: 'papers/cards-alias/.cards.lock.claim',
          dry: dryMode,
        });
        assert.equal(resAlias.rc, 2, 'R6 P2-2：经目录别名绕道指向 .cards.lock.claim 同样必须退 2');
        assert.equal(fs.readFileSync(existingLockPath, 'utf8'), 'EXISTING_LOCK_SENTINEL\n');
        assert.equal(fs.existsSync(badCardPath), true);
      }
      fs.rmSync(cardsAliasLink, { recursive: true, force: true });
    }
    fs.unlinkSync(existingLockPath);

    // ── 4) Auditor P2-2: pool --out reports/same-name.md 不会跳过 papers/cards/same-name.md ──
    const sameNameDir = path.join(r6Ws, 'papers', 'same-name-cards');
    fs.mkdirSync(sameNameDir, { recursive: true });
    fs.writeFileSync(path.join(sameNameDir, 'same-name.md'), validCardBody('same-name'), 'utf8');
    const rSameNameCrossDir = wf.assemblePaperPool(r6Ws, {
      cardsDir: 'papers/same-name-cards',
      outFile: 'reports/same-name.md',
      dry: false,
    });
    assert.equal(rSameNameCrossDir.ok, true, 'Auditor P2-2：输出到不同目录 reports/same-name.md 不得误跳过 papers/same-name-cards/same-name.md：\n' + rSameNameCrossDir.stderr);
    assert.equal(rSameNameCrossDir.rc, 0);
    assert.equal(rSameNameCrossDir.validCount, 1);
    assert.ok(fs.readFileSync(path.join(r6Ws, 'reports', 'same-name.md'), 'utf8').includes('paper_id: same-name'));

    // Codex P2-4：outFile 指向 cardsDir 同目录下已有源文献卡（papers/same-name-cards/same-name.md）时必须拒绝覆盖（rc=2）并保持源卡完好
    const origSameNameBody = fs.readFileSync(path.join(sameNameDir, 'same-name.md'), 'utf8');
    fs.writeFileSync(path.join(sameNameDir, 'other-card.md'), validCardBody('other-card'), 'utf8');
    const sameNameBadCard = path.join(sameNameDir, 'temp-bad-card.md');
    fs.writeFileSync(sameNameBadCard, 'not a valid card\n', 'utf8');
    for (const dryMode of [true, false]) {
      const rRefuseOverwrite = wf.assemblePaperPool(r6Ws, {
        cardsDir: 'papers/same-name-cards',
        outFile: 'papers/same-name-cards/same-name.md',
        dry: dryMode,
      });
      assert.equal(rRefuseOverwrite.ok, false, 'Codex P2-4：outFile 指向源文献卡时 (dry=' + dryMode + ') 必须拒绝');
      assert.equal(rRefuseOverwrite.rc, 2, 'Codex P2-4：outFile 指向源文献卡时 (dry=' + dryMode + ') 必须退 2');
      assert.ok(rRefuseOverwrite.stderr.includes('源文献卡'), 'Codex P2-4：拒绝信息应说明目标为现有源文献卡：\n' + rRefuseOverwrite.stderr);
      assert.equal(fs.readFileSync(path.join(sameNameDir, 'same-name.md'), 'utf8'), origSameNameBody, 'Codex P2-4：被拒时源卡 same-name.md 必须完全保持原样');
      assert.equal(fs.existsSync(sameNameBadCard), true, 'Codex P2-4：被拒时不得提前移动其它坏卡');
      assert.equal(fs.existsSync(path.join(sameNameDir, 'rejected')), false, 'Codex P2-4：被拒时不得创建 rejected/');
    }

    // Codex R7 P2-4：cardsDir 内不含 paper_id: 的残缺卡或笔记文件（非空且无 _pool 头）同样必须拒绝覆盖并保持原样
    const malformedNoIdPath = path.join(sameNameDir, 'malformed-no-id.md');
    const malformedNoIdBody = '# draft card missing yaml header\ntitle: "Unfinished Note"\n';
    fs.writeFileSync(malformedNoIdPath, malformedNoIdBody, 'utf8');
    for (const dryMode of [true, false]) {
      const rRefuseMalformed = wf.assemblePaperPool(r6Ws, {
        cardsDir: 'papers/same-name-cards',
        outFile: 'papers/same-name-cards/malformed-no-id.md',
        dry: dryMode,
      });
      assert.equal(rRefuseMalformed.ok, false, 'Codex R7 P2-4：outFile 指向无 paper_id 的残缺卡时 (dry=' + dryMode + ') 必须拒绝');
      assert.equal(rRefuseMalformed.rc, 2, 'Codex R7 P2-4：outFile 指向无 paper_id 的残缺卡时 (dry=' + dryMode + ') 必须退 2');
      assert.ok(rRefuseMalformed.stderr.includes('源文献卡或非池文件'), 'Codex R7 P2-4：拒绝信息应说明目标为源文献卡或非池文件：\n' + rRefuseMalformed.stderr);
      assert.equal(fs.readFileSync(malformedNoIdPath, 'utf8'), malformedNoIdBody, 'Codex R7 P2-4：被拒时 malformed-no-id.md 内容必须完好');
      assert.equal(fs.existsSync(sameNameBadCard), true, 'Codex R7 P2-4：被拒时不得提前移动其它坏卡');
      assert.equal(fs.existsSync(path.join(sameNameDir, 'rejected')), false, 'Codex R7 P2-4：被拒时不得创建 rejected/');
    }
    fs.unlinkSync(malformedNoIdPath);
    fs.unlinkSync(sameNameBadCard);

    // Codex R8 P2-5：(a) cardsDir/rejected/ 子目录内已有隔离件 与 (b) 含 BOM+空白的非零字节文件 均必须拒绝覆盖并保持原样
    const rejectedSubDir = path.join(sameNameDir, 'rejected');
    const quarantinedPath = path.join(rejectedSubDir, 'quarantined.md.rejected');
    const quarantinedBody = 'quarantined broken card evidence\n';
    fs.mkdirSync(rejectedSubDir, { recursive: true });
    fs.writeFileSync(quarantinedPath, quarantinedBody, 'utf8');
    for (const dryMode of [true, false]) {
      const rRefuseRej = wf.assemblePaperPool(r6Ws, {
        cardsDir: 'papers/same-name-cards',
        outFile: 'papers/same-name-cards/rejected/quarantined.md.rejected',
        dry: dryMode,
      });
      assert.equal(rRefuseRej.ok, false, 'Codex R8 P2-5：outFile 指向 rejected/ 下既有文件时 (dry=' + dryMode + ') 必须拒绝');
      assert.equal(rRefuseRej.rc, 2, 'Codex R8 P2-5：outFile 指向 rejected/ 下既有文件时 (dry=' + dryMode + ') 必须退 2');
      assert.equal(fs.readFileSync(quarantinedPath, 'utf8'), quarantinedBody, 'Codex R8 P2-5：rejected/ 隔离件内容必须完好');
    }
    fs.rmSync(rejectedSubDir, { recursive: true, force: true });

    const bomOnlyPath = path.join(sameNameDir, 'bom-only.md');
    const bomOnlyBody = '\uFEFF   \n';
    fs.writeFileSync(bomOnlyPath, bomOnlyBody, 'utf8');
    for (const dryMode of [true, false]) {
      const rRefuseBom = wf.assemblePaperPool(r6Ws, {
        cardsDir: 'papers/same-name-cards',
        outFile: 'papers/same-name-cards/bom-only.md',
        dry: dryMode,
      });
      assert.equal(rRefuseBom.ok, false, 'Codex R8 P2-5：outFile 指向非零字节 BOM+空白文件时 (dry=' + dryMode + ') 必须拒绝');
      assert.equal(rRefuseBom.rc, 2, 'Codex R8 P2-5：outFile 指向非零字节 BOM+空白文件时 (dry=' + dryMode + ') 必须退 2');
      assert.equal(fs.readFileSync(bomOnlyPath, 'utf8'), bomOnlyBody, 'Codex R8 P2-5：bom-only.md 原字节内容必须完好');
    }
    fs.unlinkSync(bomOnlyPath);

    // Codex R9 #7：--out 指向尚未存在的 rejected/<bad>.rejected 路径时，须在扫描/隔离前无条件退 2，防同轮隔离坏卡撞车
    const r9BadCardPath = path.join(sameNameDir, 'bad-card.md');
    const r9BadCardBody = 'broken card for r9 rejected collision check\n';
    const r9UncreatedRejOut = path.join(sameNameDir, 'rejected', 'bad-card.md.rejected');
    fs.writeFileSync(r9BadCardPath, r9BadCardBody, 'utf8');
    for (const dryMode of [true, false]) {
      const rRefuseRejNew = wf.assemblePaperPool(r6Ws, {
        cardsDir: 'papers/same-name-cards',
        outFile: 'papers/same-name-cards/rejected/bad-card.md.rejected',
        dry: dryMode,
      });
      assert.equal(rRefuseRejNew.ok, false, 'Codex R9 #7：outFile 指向未创建的 rejected/ 路径时 (dry=' + dryMode + ') 必须拒绝');
      assert.equal(rRefuseRejNew.rc, 2, 'Codex R9 #7：outFile 指向未创建的 rejected/ 路径时 (dry=' + dryMode + ') 必须退 2');
      assert.ok(rRefuseRejNew.stderr.includes('rejected/'), 'Codex R9 #7：拒绝信息应说明不得指向 rejected/：\n' + rRefuseRejNew.stderr);
      assert.equal(fs.existsSync(r9BadCardPath), true, 'Codex R9 #7：被拒时 bad-card.md 必须留在原处不被移动');
      assert.equal(fs.readFileSync(r9BadCardPath, 'utf8'), r9BadCardBody, 'Codex R9 #7：bad-card.md 内容必须完好');
      assert.equal(fs.existsSync(r9UncreatedRejOut), false, 'Codex R9 #7：不得在 rejected/ 写入输出文件');
      assert.equal(fs.existsSync(path.join(sameNameDir, 'rejected')), false, 'Codex R9 #7：被拒时不得创建 rejected/ 目录');
    }
    fs.unlinkSync(r9BadCardPath);

    // 对照：同目录下使用独立自定义池文件名（custom-pool.md）—— 首次创建与带 _pool 头部二次重拼均排除自身并合并两张源卡
    const customPoolRel = 'papers/same-name-cards/custom-pool.md';
    const customPoolAbs = path.join(sameNameDir, 'custom-pool.md');
    const rCustomFirst = wf.assemblePaperPool(r6Ws, {
      cardsDir: 'papers/same-name-cards',
      outFile: customPoolRel,
      dry: false,
    });
    assert.equal(rCustomFirst.ok, true, 'Codex P2-4：首次创建 custom-pool.md 必须成功：\n' + rCustomFirst.stderr);
    assert.equal(rCustomFirst.rc, 0);
    assert.equal(rCustomFirst.validCount, 2, 'Codex P2-4：custom-pool.md 首次创建应合并 same-name.md + other-card.md 共 2 张');
    const customPoolTxt1 = fs.readFileSync(customPoolAbs, 'utf8');
    assert.ok(customPoolTxt1.startsWith('<!-- _pool assembled by research-dispatch'), 'Codex P2-4：输出池应带标准 _pool 头');
    assert.ok(customPoolTxt1.includes('paper_id: same-name') && customPoolTxt1.includes('paper_id: other-card'));

    for (const dryMode of [true, false]) {
      const rCustomReassemble = wf.assemblePaperPool(r6Ws, {
        cardsDir: 'papers/same-name-cards',
        outFile: customPoolRel,
        dry: dryMode,
      });
      assert.equal(rCustomReassemble.ok, true, 'Codex P2-4：已带 _pool 头的 custom-pool.md 二次重拼 (dry=' + dryMode + ') 必须成功：\n' + rCustomReassemble.stderr);
      assert.equal(rCustomReassemble.rc, 0);
      assert.equal(rCustomReassemble.validCount, 2, 'Codex P2-4：二次重拼必须排除 custom-pool.md 自身，仍计 2 张有效源卡');
    }
    const customPoolTxt2 = fs.readFileSync(customPoolAbs, 'utf8');
    assert.ok(customPoolTxt2.includes('paper_id: same-name') && customPoolTxt2.includes('paper_id: other-card'));

    // ── 5) Auditor P2-4: dispatch --help USAGE 包含补齐的全部 CLI 标志 ──
    const rHelp = runCli(r6Ws, ['--help']);
    assert.equal(rHelp.rc, 0);
    for (const flagSnippet of [
      '--out <file>',
      '--effort <lv>',
      '--no-baseline',
      '--use-dead-ends',
      '--calibration',
      '--max-stale <sec>',
      '--re-record --reason <text>] [--json]',
    ]) {
      assert.ok(rHelp.stdout.includes(flagSnippet), 'Auditor P2-4：USAGE 应包含 ' + flagSnippet);
    }

    // ── 6) Auditor P2-4 (R7): summarizeTopic 顶部「待裁决」计数须包含 brief_sha 漂移的「旧版已过期」，与 scanPendingVerdicts 一致 ──
    const staleTopic = 'stale-verdict-cnt';
    const stBriefs = path.join(r6Ws, 'ideas', staleTopic, 'briefs');
    const stCards = path.join(r6Ws, 'ideas', staleTopic, 'cards');
    fs.mkdirSync(stBriefs, { recursive: true });
    fs.mkdirSync(stCards, { recursive: true });
    const mkStaleCase = (id) => {
      const briefTxt = '<!-- meta role=brief idea=' + id + ' -->\n### Baseline\nAcc 80%\n### Idea\n**ID**: ' + id + '\n**一句话**: 校验 ' + id + '\n';
      const briefSha = crypto.createHash('sha256').update(briefTxt.replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 12);
      const cardTxt = [
        '<!-- meta backend=codex brief=ideas/' + staleTopic + '/briefs/' + id + '.md sha=' + briefSha + ' model=gpt-5 ts=2026-04-01T00:00:00Z -->',
        '```yaml',
        'idea_id: ' + id,
        'scores:',
        '  novelty: { score: 4, reason: "创新点明确且差异清晰" }',
        '  feasibility: { score: 4, reason: "工程改动范围可控" }',
        '  evidence_strength: { score: 4, reason: "量化预测与判据完备" }',
        '  significance: { score: 4, reason: "解决核心瓶颈收益高" }',
        '  impl_cost: { score: 4, reason: "算力与人力成本可控" }',
        'verdict: go',
        'confidence: 0.85',
        'fatal_flaw: none',
        'summary: "整体方案完整可推进"',
        '```',
        '',
      ].join('\n');
      const cardSha = crypto.createHash('sha256').update(cardTxt.replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 12);
      fs.writeFileSync(path.join(stBriefs, id + '.md'), briefTxt, 'utf8');
      fs.writeFileSync(path.join(stCards, id + '.codex.md'), cardTxt, 'utf8');
      fs.writeFileSync(
        path.join(stCards, id + '.manifest'),
        '<!-- manifest schema=3 idea=' + id + ' sha=' + briefSha + ' status=OK -->\nvotes: codex\ncard_shas: codex=' + cardSha + '\n',
        'utf8',
      );
      return { briefSha };
    };
    mkStaleCase('idea_01');
    mkStaleCase('idea_02');
    const c03 = mkStaleCase('idea_03');
    // idea_01 写入 brief_sha 漂移的旧版裁决（旧版已过期），idea_02 无裁决（待裁决），idea_03 匹配当前 brief_sha（go）
    fs.writeFileSync(
      path.join(r6Ws, 'ideas', staleTopic, 'verdict-idea_01.md'),
      '# 人工裁决\n- brief_sha: 000000000000\n- 决定: go\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(r6Ws, 'ideas', staleTopic, 'verdict-idea_03.md'),
      '# 人工裁决\n- brief_sha: ' + c03.briefSha + '\n- 决定: go\n',
      'utf8',
    );
    const stSum = val.summarizeTopic(r6Ws, { topic: staleTopic, writeFile: true });
    const stStatus = val.scanPendingVerdicts(r6Ws, { topic: staleTopic });
    const stById = new Map(stSum.items.map((x) => [x.rawId, x]));
    assert.equal(stById.get('idea_01').humanVerdict, '旧版已过期', 'Auditor P2-4：brief_sha 漂移的旧裁决应标为旧版已过期');
    assert.equal(stById.get('idea_02').humanVerdict, '待裁决');
    assert.equal(stById.get('idea_03').humanVerdict, 'go');
    assert.equal(stStatus.pendingCount, 2, 'scanPendingVerdicts 应将旧版已过期与未裁决合计为 2');
    assert.ok(
      stSum.markdown.includes('共 **3** 单 · 待裁决 **2** · 已裁决 **1** · 未派工 **0**'),
      'Auditor P2-4：_summary.md 头部「待裁决」计数必须把旧版已过期计入（与 dispatch status 对齐），实得：\n' + stSum.markdown.split('\n').slice(0, 6).join('\n'),
    );
  });

  await ta('S19 [Round-6 Codex #3 回归] pool 默认输出 <cardsDir>/_pool.md / 跨目录非池与锁防覆写 / 跨目录双锁全序串行', async () => {
    const fl = await import('../lib/file-lock.mjs');
    const c3Ws = mkTmp('r6-codex3-pool');
    assert.equal(runCli(c3Ws, ['init', '--topic', 'c3']).rc, 0);

    const defaultCardsDir = path.join(c3Ws, 'papers', 'cards');
    const defaultPoolPath = path.join(defaultCardsDir, '_pool.md');
    const defaultPoolSentinel = 'DEFAULT_CARDS_POOL_SENTINEL\n';
    fs.mkdirSync(defaultCardsDir, { recursive: true });
    fs.writeFileSync(defaultPoolPath, defaultPoolSentinel, 'utf8');

    const dirA = path.join(c3Ws, 'papers', 'dirA');
    const dirB = path.join(c3Ws, 'papers', 'dirB');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const mkValidCard = (pid) => [
      '```yaml',
      'paper_id: ' + pid,
      'title: "Codex #3 Cross-Directory Pool Guard Paper (' + pid + ')"',
      'venue: ICLR',
      'code_url: none',
      'abstract_zh: "用于验证 pool 默认输出路径、跨目录源卡与锁防覆写以及跨目录双锁串行。"',
      'intro_key: "避免省略 --out 覆盖默认池或跨目录误覆写已有文献卡与锁文件。"',
      'relevance: "直接回归覆盖 Round-6 Codex #3 全部分支。"',
      '```',
      '',
    ].join('\n');

    fs.writeFileSync(path.join(dirA, 'dira-card.md'), mkValidCard('dira-card'), 'utf8');

    // 1) 省略 --out / outFile 时写入 papers/dirA/_pool.md，绝不触碰 papers/cards/_pool.md
    const apiDefaultRes = wf.assemblePaperPool(c3Ws, { cardsDir: 'papers/dirA' });
    assert.equal(apiDefaultRes.ok, true, 'Codex #3：assemblePaperPool 省略 outFile 应成功：\n' + apiDefaultRes.stderr);
    assert.equal(apiDefaultRes.rc, 0);
    assert.equal(apiDefaultRes.validCount, 1);
    const dirAPoolPath = path.join(dirA, '_pool.md');
    assert.equal(fs.existsSync(dirAPoolPath), true, 'Codex #3：API 省略 outFile 必须写入 papers/dirA/_pool.md');
    assert.ok(fs.readFileSync(dirAPoolPath, 'utf8').includes('paper_id: dira-card'));
    assert.equal(fs.readFileSync(defaultPoolPath, 'utf8'), defaultPoolSentinel, 'Codex #3：API 省略 outFile 绝不得触碰 papers/cards/_pool.md');

    fs.unlinkSync(dirAPoolPath);
    const cliDefaultRes = runCli(c3Ws, ['pool', '--cards', 'papers/dirA']);
    assert.equal(cliDefaultRes.rc, 0, 'Codex #3：CLI pool --cards papers/dirA 应退 0：\n' + cliDefaultRes.stderr);
    assert.equal(fs.existsSync(dirAPoolPath), true, 'Codex #3：CLI 省略 --out 必须写入 papers/dirA/_pool.md');
    assert.ok(fs.readFileSync(dirAPoolPath, 'utf8').includes('paper_id: dira-card'));
    assert.equal(fs.readFileSync(defaultPoolPath, 'utf8'), defaultPoolSentinel, 'Codex #3：CLI 省略 --out 绝不得触碰 papers/cards/_pool.md');
    fs.unlinkSync(dirAPoolPath);

    // 2) 跨目录覆盖防护：目标目录已有源卡、已存在目录、非池 _pool.md 在 dry=true/false 与 CLI 均退 2，且不提前隔离 dirA 坏卡
    const dirABadPath = path.join(dirA, 'dira-bad.md');
    fs.writeFileSync(dirABadPath, 'invalid card in dirA\n', 'utf8');
    const dirBExistingCard = path.join(dirB, 'existing-card.md');
    const dirBExistingBody = mkValidCard('existing-card');
    fs.writeFileSync(dirBExistingCard, dirBExistingBody, 'utf8');

    for (const dryMode of [true, false]) {
      const rCrossCard = wf.assemblePaperPool(c3Ws, {
        cardsDir: 'papers/dirA',
        outFile: 'papers/dirB/existing-card.md',
        dry: dryMode,
      });
      assert.equal(rCrossCard.ok, false, 'Codex #3：跨目录指向现有卡 (dry=' + dryMode + ') 必须失败');
      assert.equal(rCrossCard.rc, 2, 'Codex #3：跨目录指向现有卡 (dry=' + dryMode + ') 必须退 2');
      assert.ok(rCrossCard.stderr.includes('源文献卡或非池文件'), rCrossCard.stderr);
      assert.equal(fs.readFileSync(dirBExistingCard, 'utf8'), dirBExistingBody, 'Codex #3：dirB/existing-card.md 必须完好');
      assert.equal(fs.existsSync(dirABadPath), true, 'Codex #3：被拒时不得提前隔离 dirA 坏卡');
      assert.equal(fs.existsSync(path.join(dirA, 'rejected')), false, 'Codex #3：被拒时不得创建 dirA/rejected/');

      const rCrossDir = wf.assemblePaperPool(c3Ws, {
        cardsDir: 'papers/dirA',
        outFile: 'papers/dirB',
        dry: dryMode,
      });
      assert.equal(rCrossDir.ok, false);
      assert.equal(rCrossDir.rc, 2, 'Codex #3：outFile 指向已存在目录 (dry=' + dryMode + ') 必须退 2');
      assert.equal(fs.existsSync(dirABadPath), true, 'Codex #3：目标为目录被拒时不得提前隔离 dirA 坏卡');
      assert.equal(fs.existsSync(path.join(dirA, 'rejected')), false);
    }
    const rCliCrossCard = runCli(c3Ws, ['pool', '--cards', 'papers/dirA', '--out', 'papers/dirB/existing-card.md']);
    assert.equal(rCliCrossCard.rc, 2, 'Codex #3：CLI 跨目录覆盖现有卡必须退 2');
    assert.equal(fs.readFileSync(dirBExistingCard, 'utf8'), dirBExistingBody);
    assert.equal(fs.existsSync(dirABadPath), true);
    assert.equal(fs.existsSync(path.join(dirA, 'rejected')), false);

    // 跨目录非池 _pool.md（无 research-dispatch 池头）同样受保护，退 2
    const dirBNonPoolPath = path.join(dirB, '_pool.md');
    const dirBNonPoolBody = '# hand-written non-pool notes\n';
    fs.writeFileSync(dirBNonPoolPath, dirBNonPoolBody, 'utf8');
    for (const dryMode of [true, false]) {
      const rCrossNonPool = wf.assemblePaperPool(c3Ws, {
        cardsDir: 'papers/dirA',
        outFile: 'papers/dirB/_pool.md',
        dry: dryMode,
      });
      assert.equal(rCrossNonPool.rc, 2, 'Codex #3：跨目录非池 _pool.md (dry=' + dryMode + ') 必须退 2');
      assert.equal(fs.readFileSync(dirBNonPoolPath, 'utf8'), dirBNonPoolBody);
      assert.equal(fs.existsSync(dirABadPath), true);
    }
    fs.unlinkSync(dirBNonPoolPath);

    // 3) 跨目录锁文件与辅助锁文件防护（dry=true/false 均退 2，dirB/.cards.lock 完好且不隔离 dirA 坏卡）
    const dirBLockPath = path.join(dirB, '.cards.lock');
    const dirBLockSentinel = 'DIRB_LOCK_SENTINEL\n';
    fs.writeFileSync(dirBLockPath, dirBLockSentinel, 'utf8');
    const crossLockOuts = [
      'papers/dirB/.cards.lock',
      'papers/dirB/.cards.lock.claim',
      'papers/dirB/.cards.lock/nested.md',
    ];
    if (process.platform === 'win32') {
      crossLockOuts.push('papers/dirB/.CARDS.LOCK');
      crossLockOuts.push('papers/dirB/.CARDS.LOCK.CLAIM');
    }
    for (const lockOut of crossLockOuts) {
      for (const dryMode of [true, false]) {
        const rLock = wf.assemblePaperPool(c3Ws, {
          cardsDir: 'papers/dirA',
          outFile: lockOut,
          dry: dryMode,
        });
        assert.equal(rLock.ok, false, 'Codex #3：跨目录锁目标 ' + lockOut + ' (dry=' + dryMode + ') 必须失败');
        assert.equal(rLock.rc, 2, 'Codex #3：跨目录锁目标 ' + lockOut + ' (dry=' + dryMode + ') 必须退 2');
        assert.ok(rLock.stderr.includes('outFile 不能指向文献卡目录锁或其辅助文件'), rLock.stderr);
        assert.equal(fs.readFileSync(dirBLockPath, 'utf8'), dirBLockSentinel, 'Codex #3：dirB/.cards.lock 原内容必须完好');
        assert.equal(fs.existsSync(dirABadPath), true, 'Codex #3：锁路径被拒时不得提前隔离 dirA 坏卡');
        assert.equal(fs.existsSync(path.join(dirA, 'rejected')), false);
      }
    }
    fs.unlinkSync(dirBLockPath);
    fs.unlinkSync(dirABadPath);

    // 4) 跨目录双锁全序串行：父进程持 papers/dirB/.cards.lock 时子进程阻塞，释放后立即写池成功且两目录零锁残留
    const acqB = fl.acquireExclusiveLock(dirBLockPath);
    assert.equal(acqB.ok, true, 'Codex #3：父进程获取 dirB/.cards.lock 应成功');
    let releasedB = false;
    const releaseB = () => {
      if (releasedB) return;
      releasedB = true;
      fl.releaseExclusiveLock(dirBLockPath, acqB.nonce);
    };
    try {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          [
            'import { assemblePaperPool } from ' + JSON.stringify(pathToFileURL(path.join(SRC, 'lib', 'workflow.mjs')).href) + ';',
            'process.stdout.write("READY\\n");',
            'const res = assemblePaperPool(' + JSON.stringify(c3Ws) + ', { cardsDir: "papers/dirA", outFile: "papers/dirB/_pool.md", dry: false });',
            'process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");',
          ].join('\n'),
        ],
        { cwd: c3Ws, env: cleanEnv(c3Ws), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let cOut = '';
      let cErr = '';
      let cExited = false;
      let readyResolve;
      const readyPromise = new Promise((resolve) => { readyResolve = resolve; });
      const exitPromise = new Promise((resolve) => {
        child.on('close', (code) => {
          cExited = true;
          resolve(code);
        });
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        cOut += chunk;
        if (cOut.includes('READY\n')) readyResolve();
      });
      child.stderr.on('data', (chunk) => { cErr += chunk; });

      await Promise.race([
        readyPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('跨目录双锁子进程启动超时：' + cErr)), 10000)),
      ]);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(cExited, false, 'Codex #3：持有 dirB/.cards.lock 期间跨目录 assemblePaperPool 必须阻塞等待');
      assert.equal(fs.existsSync(path.join(dirB, '_pool.md')), false, 'Codex #3：持锁期间绝不得提前写入 dirB/_pool.md');

      releaseB();
      const cCode = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('释放 dirB/.cards.lock 后子进程未完成：' + cErr)), 10000)),
      ]);
      assert.equal(cCode, 0, 'Codex #3：解锁后跨目录子进程应退 0，stderr=' + cErr);
      const resLine = cOut.split(/\r?\n/).find((l) => l.startsWith('RESULT:'));
      assert.ok(resLine, 'Codex #3：子进程应输出 RESULT JSON，实得：' + cOut);
      const crossPoolRes = JSON.parse(resLine.slice('RESULT:'.length));
      assert.equal(crossPoolRes.ok, true, 'Codex #3：解锁后跨目录写池应成功：' + JSON.stringify(crossPoolRes));
      assert.equal(crossPoolRes.rc, 0);
      assert.equal(crossPoolRes.validCount, 1);
      const dirBPoolTxt = fs.readFileSync(path.join(dirB, '_pool.md'), 'utf8');
      assert.ok(dirBPoolTxt.startsWith('<!-- _pool assembled by research-dispatch'));
      assert.ok(dirBPoolTxt.includes('paper_id: dira-card'));
      assert.equal(fs.existsSync(path.join(dirA, '.cards.lock')), false, 'Codex #3：dirA 不得残留 .cards.lock');
      assert.equal(fs.existsSync(dirBLockPath), false, 'Codex #3：dirB 不得残留 .cards.lock');

      // 带标准 _pool 头的跨目录 _pool.md 二次重拼应放行且零锁残留
      const rCrossReassemble = wf.assemblePaperPool(c3Ws, {
        cardsDir: 'papers/dirA',
        outFile: 'papers/dirB/_pool.md',
        dry: false,
      });
      assert.equal(rCrossReassemble.ok, true, 'Codex #3：带 _pool 头的跨目录池文件二次重拼应成功：\n' + rCrossReassemble.stderr);
      assert.equal(rCrossReassemble.rc, 0);
      assert.equal(fs.existsSync(path.join(dirA, '.cards.lock')), false);
      assert.equal(fs.existsSync(dirBLockPath), false);
    } finally {
      releaseB();
    }
  });

} finally {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略清理异常 */ }
  }
}

console.log();
if (fails > 0) {
  console.log('✗ ' + fails + '/' + checks + ' 条断言失守 —— v2.0.0 全链路工作流自检未通过');
  process.exit(1);
}
console.log('全部 ' + checks + ' 条断言通过（workflow v2.0.0 全链路纯 Node 闭环与沙箱隔离，零联网零外部桩）');
