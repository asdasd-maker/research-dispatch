import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { manualEvidence, currentVerdictEvidence, briefHasVersionHistory, parseVerdictText, checkAnchor } from '../lib/validators.mjs';
import { measure } from '../lib/outcomes.mjs';
import { computePairedStats } from '../lib/pilot-stats.mjs';
import { checkNoveltyReport, makeBriefs } from '../lib/workflow.mjs';
import { buildSeatChildEnv } from '../lib/run.mjs';
import { validatePricing, usageRecord, settleBilling } from '../lib/auto/billing.mjs';
import { loadProfile } from '../lib/auto/service.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dispatch = path.resolve(here, '../bin/dispatch.mjs');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-audit-' + name + '-'));
const sha12 = s => crypto.createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, 'utf8'); return f; };
let n = 0;
const test = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

test('A1 换版后无指纹旧 GO 失效，绑定当前 brief_sha 的新裁决通过', () => {
  const root = tmp('a1');
  const briefRel = 'ideas/t/briefs/idea_01.md';
  const brief = '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\nbody v2\n';
  put(root, briefRel, brief);
  const vpath = put(root, 'ideas/t/verdict-idea_01.md', '决定: go\n课题: t\n时间: 2026-01-01\n');
  assert.equal(currentVerdictEvidence(root, vpath, fs.readFileSync(vpath, 'utf8')), true, '无换版历史的手写 GO 保持兼容');
  put(root, 'ideas/t/briefs/.superseded/idea_01.deadbeef0000.md', '<!-- meta role=brief idea=idea_01 anchor=none -->\n### Idea\nbody v1\n');
  assert.equal(briefHasVersionHistory(root, 'ideas/t', 'idea_01'), true);
  assert.equal(currentVerdictEvidence(root, vpath, fs.readFileSync(vpath, 'utf8')), false, '换版后旧无指纹 GO 必须失效');
  const bound = '决定: go\n课题: t\nbrief_sha: ' + sha12(brief) + '\n';
  assert.equal(currentVerdictEvidence(root, vpath, bound), true, '新裁决绑定当前版本应通过');
  const vp = parseVerdictText('决定: go\n课题: t\n', { expectedBriefSha: sha12(brief), requireBriefSha: true });
  assert.equal(vp.stale, true);
});

test('A5/A7 裁决证据按课题归属，公共报告变更不影响乙，自有报告和含空格锚点变更生效', () => {
  const root = tmp('a5');
  const aBrief = '<!-- meta role=brief idea=idea_01 anchor=none -->\na\n';
  const bBrief = '<!-- meta role=brief idea=idea_01 anchor=none -->\nb\n';
  put(root, 'ideas/甲/briefs/idea_01.md', aBrief);
  put(root, 'ideas/乙/briefs/idea_01.md', bBrief);
  put(root, 'baselines/model v1/BRIEF_BLOCK.md', '# block\nacc=70\n');
  put(root, 'baselines/model v1/REPRO.md', '## 3. 指标\nacc 70\n');
  put(root, 'papers/novelty/甲/idea_01.md', '<!-- meta role=novelty idea=idea_01 brief=ideas/甲/briefs/idea_01.md -->\n甲报告\n');
  put(root, 'papers/novelty/乙/idea_01.md', '<!-- meta role=novelty idea=idea_01 brief=ideas/乙/briefs/idea_01.md -->\n乙报告\n');
  put(root, 'papers/novelty/idea_01.md', '<!-- meta role=novelty idea=idea_01 -->\n公共旧报告\n');
  const beforeB = manualEvidence(root, 'ideas/乙', 'idea_01', 'baselines/model v1', sha12(bBrief));
  put(root, 'papers/novelty/idea_01.md', '<!-- meta role=novelty idea=idea_01 -->\n公共报告已更新\n');
  assert.equal(manualEvidence(root, 'ideas/乙', 'idea_01', 'baselines/model v1', sha12(bBrief)), beforeB, '甲更新公共报告不影响乙');
  put(root, 'papers/novelty/乙/idea_01.md', '<!-- meta role=novelty idea=idea_01 brief=ideas/乙/briefs/idea_01.md -->\n乙报告已更新\n');
  assert.notEqual(manualEvidence(root, 'ideas/乙', 'idea_01', 'baselines/model v1', sha12(bBrief)), beforeB, '更新乙自有报告使乙失效');
  const beforeAnchor = manualEvidence(root, 'ideas/乙', 'idea_01', 'baselines/model v1', sha12(bBrief));
  put(root, 'baselines/model v1/BRIEF_BLOCK.md', '# block\nacc=71\n');
  assert.notEqual(manualEvidence(root, 'ideas/乙', 'idea_01', 'baselines/model v1', sha12(bBrief)), beforeAnchor, '含空格 anchor 修改后证据变化');
});

test('A4 基线只接受实测字段，拒绝论文值，容差边界通过', () => {
  const root = tmp('a4');
  const repro = ['## 3. 关键指标', '| metric | 论文报告 | 我复现 | 容差 | 判定 |', '|---|---|---|---|---|', '| acc | 80% | 80% | ±0.30pp | PASS |', '## 4. 签字', 'SIGNOFF: PASS', ''].join('\n');
  put(root, 'baselines/b/REPRO.md', repro);
  put(root, 'baselines/b/BRIEF_BLOCK.md', '- 实测复现主指标：acc = 75%（原论文报告 80%，复现偏差 ±5pp）\n');
  assert.equal(checkAnchor(root, 'baselines/b').ok, false, '论文值 80 不得顶替实测 75');
  put(root, 'baselines/b/BRIEF_BLOCK.md', '- 实测复现主指标：acc = 80.3%（原论文报告 85%，复现偏差 ±4.7pp）\n');
  assert.equal(checkAnchor(root, 'baselines/b').ok, true, '容差边界 0.30pp 应通过');
  put(root, 'baselines/b/BRIEF_BLOCK.md', '- 实测复现主指标：acc = 80.31%（原论文报告 85%）\n');
  assert.equal(checkAnchor(root, 'baselines/b').ok, false, '超容差应拒绝');
});

test('A2/A3 显式合规字段和浮点残差统一判定', () => {
  const root = tmp('a2');
  const rows = (vals, promptShift = '') => vals.map((v, i) => JSON.stringify({ id: 'q' + i, prompt: 'p' + i + promptShift, correct: v, compliant: v >= 0.5? true : false })).join('\n') + '\n';
  // 全量快但合规子集慢：A/B 各自准确率按题配对，合规子集 B 更低
  const a = [{c:1},{c:1},{c:1},{c:1}];
  const b = [{c:1},{c:1},{c:0},{c:0}];
  const armA = a.map((x, i) => JSON.stringify({ id: 'i' + i, prompt: 'p' + i, correct: x.c, compliant: i < 2 })).join('\n') + '\n';
  const armB = b.map((x, i) => JSON.stringify({ id: 'i' + i, prompt: 'p' + i, correct: x.c, compliant: i < 2 })).join('\n') + '\n';
  put(root, 'a.jsonl', armA); put(root, 'b.jsonl', armB);
  const plan = { field: 'correct', unit: '%', goal: 'max', threshold: 0, change: 'pp', uncertainty: 'paired', compliantField: 'compliant', minCoverage: 0 };
  const r = measure(path.join(root, 'a.jsonl'), path.join(root, 'b.jsonl'), plan);
  assert.ok(r.subset, '应返回合规子集');
  put(root, 'pa.jsonl', rows([1, 1, 1, 1]));
  put(root, 'pb.jsonl', rows([1, 1, 1, 1]));
  const plan2 = { field: 'correct', unit: '%', goal: 'max', threshold: 0, change: 'pp', uncertainty: 'paired', minItems: 2 };
  const r2 = measure(path.join(root, 'pa.jsonl'), path.join(root, 'pb.jsonl'), plan2);
  assert.equal(r2.se, 0, '理论零离散度应得到精确 0 标准误');
  // 恒定差值浮点残差（0.3-0.1 类）
  const fa = [0.1, 0.2, 0.3].map((v, i) => JSON.stringify({ id: 'x' + i, correct: v })).join('\n') + '\n';
  const fb = [0.4, 0.5, 0.6].map((v, i) => JSON.stringify({ id: 'x' + i, correct: v })).join('\n') + '\n';
  put(root, 'fa.jsonl', fa); put(root, 'fb.jsonl', fb);
  const r3 = measure(path.join(root, 'fa.jsonl'), path.join(root, 'fb.jsonl'), plan2);
  assert.equal(r3.se, 0, '恒定差值浮点残差应清理为 0');
});

test('B1 凭据脱敏不误伤普通 NLP 变量，真实凭据仍被隐藏', () => {
  const src = fs.readFileSync(path.resolve(here, '../lib/auto/job-service.mjs'), 'utf8');
  const a = src.indexOf('  const hide=');
  const b = src.indexOf('  const emit=', a);
  const hide = new Function(src.slice(a, b).replace('  const hide=', '  return '))();
  for (const code of ['pad_token = 0', 'def decode(token: int):', 'max_new_tokens = 128', 'token: int', 'token = None']) {
    assert.equal(hide(code), code, '普通代码不应被误脱敏: ' + code);
  }
  for (const secret of ['api_key = "sk-1234567890abcdef"', 'access_token: "abc123456789"', 'password: hunter2secret', '-----BEGIN RSA PRIVATE KEY-----abc-----END RSA PRIVATE KEY-----', 'Authorization: Bearer abcdef123456']) {
    assert.notEqual(hide(secret), secret, '真实凭据必须脱敏: ' + secret);
    assert.ok(!hide(secret).includes('hunter2secret') && !hide(secret).includes('sk-1234567890abcdef'));
  }
});

test('B2/A10 查新列表 URL/冒号字符串解析、明确未命中表达与字段类型校验', () => {
  const root = tmp('b2');
  const report = note => ['<!-- meta role=novelty idea=idea_01 -->', '```yaml', 'idea_id: idea_01', 'duplication_risk: low', 'closest_works: []', 'confidence: 0.8', 'searched_sources:', '  - https://arxiv.org/list', '  - "https://scholar.google.com"', 'search_queries:', '  - ti:adaptive integration ODE', '  - cat:cs.LG step size control', 'note: "' + note + '"', '```', ''].join('\n');
  for (const note of ['已在 arXiv 与 Semantic Scholar 检索，未见直接相关工作。', '已在 arXiv 与 Semantic Scholar 检索，未发现同类方法。', '已在 arXiv 与 Semantic Scholar 检索，未发现直接相同的机制设计。']) {
    put(root, 'papers/novelty/idea_01.md', report(note));
    const r = checkNoveltyReport(path.join(root, 'papers/novelty/idea_01.md'));
    assert.equal(r.rc, 0, '应放行明确未命中表达: ' + note + ' ' + JSON.stringify(r.problems));
  }
  put(root, 'papers/novelty/idea_01.md', report('只写了未字但没有明确结论').replace('note: "只写了未字但没有明确结论"', 'note: "未"'));
  assert.equal(checkNoveltyReport(path.join(root, 'papers/novelty/idea_01.md')).rc, 1, '单个未字不得放行');
  put(root, 'papers/novelty/idea_01.md', report('未见直接相关工作').replace('searched_sources:\n  - https://arxiv.org/list\n  - "https://scholar.google.com"', 'searched_sources: https://arxiv.org/list'));
  const bad = checkNoveltyReport(path.join(root, 'papers/novelty/idea_01.md'));
  assert.equal(bad.rc, 1); assert.ok(bad.problems.some(p => p.includes('searched_sources')));
});

test('B4 DSH 子进程公共入口默认 read-only，显式配置保留，非 DSH 不注入', () => {
  const dsh = { id: 'dsh', identity: { kind: 'settings' } };
  const base = { PATH: 'x' };
  assert.equal(buildSeatChildEnv(dsh, base).DSH_PERMISSION_MODE, 'read-only');
  assert.equal(buildSeatChildEnv(dsh, { ...base, DSH_PERMISSION_MODE: 'workspace-write' }).DSH_PERMISSION_MODE, 'workspace-write');
  assert.equal(buildSeatChildEnv(dsh, base, 'workspace-write').DSH_PERMISSION_MODE, 'workspace-write');
  assert.equal(buildSeatChildEnv({ id: 'codex', command: 'codex' }, base).DSH_PERMISSION_MODE, undefined);
  assert.equal(base.DSH_PERMISSION_MODE, undefined, '不得修改全局环境');
});

test('B7 合法方括号模型名参与计价、回执与估算', () => {
  const pricing = validatePricing({ currency: 'CNY', gpuPerHour: 0, models: { 'model-v1[1m]': { inputPerMillion: 1, outputPerMillion: 2 } } });
  assert.ok(pricing.models['model-v1[1m]']);
  const rec = usageRecord({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }, 'model-v1[1m]');
  assert.equal(rec.model, 'model-v1[1m]');
  const bill = settleBilling([rec], 1, 0, pricing);
  assert.ok(bill.entries[0].estimated && bill.entries[0].estimated.currency === 'CNY');
  assert.throws(() => validatePricing({ currency: 'CNY', gpuPerHour: 0, models: { 'sk-secret123456': { inputPerMillion: 1, outputPerMillion: 1 } } }));
});

test('A8 配置读取兼容 UTF-8 BOM、./ 与 PowerShell .\\，缺文件提示已初始化项目示例', () => {
  const root = tmp('a8');
  put(root, 'dispatch/automation.json', '\uFEFF' + JSON.stringify({ limits: {}, target: {}, policy: {} }));
  assert.ok(loadProfile(root).limits);
  assert.ok(loadProfile(root, './dispatch/automation.json').target);
  assert.ok(loadProfile(root, '.\\dispatch\\automation.json').target);
  let msg = '';
  try { loadProfile(root, 'dispatch/missing.json'); } catch (e) { msg = e.message; }
  assert.match(msg, /dispatch\/automation\.example\.json/);
});


test('A2 CLI 显式合规字段和 check-prompt 不再被丢弃，冲突明确报错', () => {
  const root = tmp('a2cli');
  const write = (name, rows) => { const f = put(root, name, rows.map(x => JSON.stringify(x)).join('\n') + '\n'); return f; };
  const a = write('a.jsonl', [20,20,20,20].map((v,i)=>({id:'i'+i,prompt:'p'+i,latency:v,compliant:i<2})));
  const b = write('b.jsonl', [21,21,10,10].map((v,i)=>({id:'i'+i,prompt:'p'+i,latency:v,compliant:i<2})));
  const plan = put(root, 'plan.json', JSON.stringify({field:'latency',unit:'ms',goal:'min',threshold:20,change:'relative',uncertainty:'deterministic',minCoverage:0}));
  const run = (...extra) => spawnSync(process.execPath, [dispatch, 'pilot-stats', a, b, '--metric', plan, '--json', '--bootstrap', '20', '--seed', '1', ...extra], { encoding: 'utf8' });
  const full = run();
  assert.equal(full.status, 0, full.stderr);
  const fj = JSON.parse(full.stdout);
  assert.equal(fj.status, 'supported');
  assert.equal(fj.change, -22.5);
  const filtered = run('--compliant-field', 'compliant');
  assert.equal(filtered.status, 0, filtered.stderr);
  const sj = JSON.parse(filtered.stdout);
  assert.equal(sj.subset.change, 5, '合规子集应慢 5%');
  assert.notEqual(sj.status, 'supported', '合规子集变慢时带过滤不得达标');
  const conflict = run('--correct-field', 'latency');
  assert.equal(conflict.status, 0, '与登记字段一致的显式字段应允许: ' + conflict.stderr);
  const wrongField = run('--correct-field', 'other');
  assert.notEqual(wrongField.status, 0, '与登记字段冲突应报错而非静默覆盖');
  const bp = put(root, 'b2.jsonl', [21,21,10,10].map((v,i)=>JSON.stringify({id:'i'+i,prompt:'p'+i+(i===1?' changed':''),latency:v,compliant:i<2})).join('\n') + '\n');
  const badPrompt = spawnSync(process.execPath, [dispatch, 'pilot-stats', a, bp, '--metric', plan, '--check-prompt', '--bootstrap', '20', '--seed', '1'], { encoding: 'utf8' });
  assert.notEqual(badPrompt.status, 0, '启用 check-prompt 且提示词被改必须失败');
  assert.match(badPrompt.stderr, /prompt/);
});

test('A3 配对零离散度、尺度平移与 McNemar/题簇定义分别成立', () => {
  const root = tmp('a3arr');
  const w = (name, rows) => put(root, name, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  const A = [20,16,19,17,21,19], B = A.map(v => v - 5);
  w('a.jsonl', A.map((v,i)=>({id:'i'+i,latency:v})));
  w('b.jsonl', B.map((v,i)=>({id:'i'+i,latency:v})));
  const plan = {field:'latency',unit:'ms',goal:'min',threshold:2,change:'absolute',uncertainty:'paired'};
  const r1 = measure(path.join(root,'a.jsonl'), path.join(root,'b.jsonl'), plan);
  assert.equal(r1.change, -5); assert.equal(r1.se, 0); assert.equal(r1.status, 'inconclusive');
  w('a3.jsonl', A.map((v,i)=>({id:'i'+i,latency:v+3})));
  w('b3.jsonl', B.map((v,i)=>({id:'i'+i,latency:v+3})));
  const r2 = measure(path.join(root,'a3.jsonl'), path.join(root,'b3.jsonl'), plan);
  assert.equal(r2.status, r1.status, '两臂同时加 3ms 判定必须一致');
  assert.equal(r2.change, r1.change);
  w('ad.jsonl', A.map((v,i)=>({id:'i'+i,latency:v})));
  w('bd.jsonl', B.map((v,i)=>({id:'i'+i,latency:v - (i%3)})));
  const rd = measure(path.join(root,'ad.jsonl'), path.join(root,'bd.jsonl'), plan);
  assert.ok(rd.se > 0, '确有离散度时必须保留正标准误');
  const ga = [], gb = [];
  for (let q = 0; q < 3; q++) for (let r = 0; r < 10; r++) {
    const id = 'q' + q + '-' + r;
    ga.push({id, item:'q' + q, correct: 0});
    gb.push({id, item:'q' + q, correct: r === 0 ? 1 : 0});
  }
  const ps = computePairedStats(ga, gb, {itemField:'item', bootstrapIters:20, seed:1});
  assert.equal(ps.delta_pp, 10);
  assert.ok(ps.se_pp > 0 && ps.mcnemar_chi2 === 3, '二元 McNemar 应保留独立标准误');
  assert.equal(ps.item_level.se_pp, 0, '每题恰好多答对 1 次时题簇层理论零离散度应清理为 0');
  assert.equal(ps.item_level_mde_status, 'SE_UNESTIMABLE');
});

test('B5 手写 score 接受明确量纲，acc 仍要求 2σ，自动模式核对登记 metric', () => {
  const raw = (lines) => '# 候选池\n\n' + lines.join('\n');
  const idea = (id, readout, judge) => [
    '### ' + id + ' 候选 ' + id,
    '- 假设：机制 ' + id + ' 可以独立改善结果',
    '- 做法：固定其余条件仅调整 ' + id,
    '- 最小证伪实验：在开发集运行配对试验',
    '- 预测：结果改善 ' + id.replace('idea_',''),
    '- 主读数：' + readout,
    '- 判据：' + judge,
    '- 若失败说明什么：机制不成立',
    '',
  ].join('\n');
  const root = tmp('b5');
  const pool = raw([
    idea('idea_01', 'score +5.0 pts', '2σ=3 pts，且不低于基线'),
    idea('idea_02', 'score +2 分', '2σ=1分'),
    idea('idea_03', 'score +5', '2σ=3 pts'),
    idea('idea_04', 'acc +2.00pp', '2σ=3.00pp'),
    idea('idea_05', 'score +10%', '2σ=5%'),
  ]);
  const f1 = put(root, 'ideas/t/raw-manual.md', pool);
  const manual = makeBriefs(root, f1, {topic:'t', allowNoProvenance:true});
  assert.ok(manual.created.some(x => x.endsWith('idea_01.md')), 'score +5.0 pts 应通过');
  assert.ok(manual.created.some(x => x.endsWith('idea_02.md')), '中文分数应通过');
  assert.ok(manual.rejected.some(x => x.id === 'idea_03' && /有量纲/.test(x.reason)), '缺失单位应提示补充');
  assert.ok(manual.rejected.some(x => x.id === 'idea_04' && /2σ/.test(x.reason)), 'acc 缺 2σ 的 2.00pp 仍拦截');
  const registered = makeBriefs(root, f1, {topic:'t2', allowNoProvenance:true, registeredMetric:{field:'score',unit:'pts',goal:'max',change:'absolute',threshold:2,uncertainty:'paired'}});
  assert.ok(registered.created.some(x => x.endsWith('idea_01.md')), '与登记单位一致的 score 应通过');
  assert.ok(registered.rejected.some(x => x.id === 'idea_05' && /metric/.test(x.reason)), '自动模式单位/change 不一致应拦截');
  const f2 = put(root, 'ideas/t3/raw-acc.md', raw([
    idea('idea_01', 'latency +2.00pp', '2σ=3.00pp'),
    idea('idea_02', 'correct +2.00%', '2σ=5%'),
    idea('idea_03', 'correct +2.00pp', '2σ=1.00pp'),
  ]));
  const acc = makeBriefs(root, f2, {topic:'t3', allowNoProvenance:true, registeredMetric:{field:'correct',unit:'%',goal:'max',change:'pp',threshold:1,uncertainty:'paired'}});
  assert.ok(acc.rejected.some(x => x.id === 'idea_01' && /字段/.test(x.reason)), '自动模式字段不一致应拦截');
  assert.ok(acc.rejected.some(x => x.id === 'idea_02' && /单位/.test(x.reason)), '登记 change=pp 但写成相对百分号应拒绝');
  assert.ok(acc.created.some(x => x.endsWith('idea_03.md')), '字段、单位与 change 均一致应通过');
});

test('B3 原子写盘同目录唯一临时文件重试、失败清理与持续失败诊断', () => {
  const src = fs.readFileSync(path.resolve(here, '../lib/auto/job-service.mjs'), 'utf8');
  const a = src.indexOf('  const json='), b = src.indexOf('  const read=', a);
  const body = src.slice(a, b).replace('  const json=', '  return ');
  const mk = (mock) => new Function('fs','crypto','path','process','pause','const lookup=p=>p;' + body)(mock, crypto, path, process, () => {});
  const root = tmp('b3json');
  const target = path.join(root, 'status.json');
  let renameCalls = 0, tmpNames = [];
  const mock = { ...fs,
    writeFileSync: (p, ...rest) => { tmpNames.push(p); return fs.writeFileSync(p, ...rest); },
    renameSync: (from, to) => { renameCalls++; if (renameCalls === 1) { const e = new Error('locked'); e.code = 'EPERM'; throw e; } return fs.renameSync(from, to); },
  };
  const json = mk(mock);
  json(target, {heartbeat: 1});
  assert.equal(renameCalls, 2, '一次 EPERM 后应换唯一临时文件重试成功');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {heartbeat: 1});
  assert.equal(fs.readdirSync(root).filter(x => x.endsWith('.tmp')).length, 0, '失败临时文件应清理');
  assert.equal(new Set(tmpNames).size, 2, '每次重试必须使用不同临时文件名');
  let failCalls = 0;
  const failMock = { ...fs,
    renameSync: () => { failCalls++; const e = new Error('persistent'); e.code = 'EPERM'; throw e; },
  };
  const badJson = mk(failMock);
  let err = null;
  try { badJson(path.join(root, 'result.json'), {ok: true}); } catch (e) { err = e; }
  assert.equal(err && err.code, 'EPERM', '持续失败必须抛出可诊断错误');
  assert.equal(failCalls, 5, '有限退避重试 5 次后停止');
  assert.equal(fs.readdirSync(root).filter(x => x.endsWith('.tmp')).length, 0, '持续失败也不得遗留临时文件');
});

console.log('\n全部 ' + n + ' 条审计回归断言通过');
