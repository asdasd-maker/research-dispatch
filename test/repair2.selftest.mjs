import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { checkAnchor, currentVerdictEvidence, briefHasVersionHistory, maskSecrets } from '../lib/validators.mjs';
import { serializeIdeaPool, makeBriefs } from '../lib/workflow.mjs';
import { baselineRecovery, planDigest, validationVersion } from '../lib/auto/proof.mjs';
import { acceptBaseline } from '../lib/auto/cycle.mjs';
import { validateLimits, authorize, reserve, settle, remaining, reconcileToken } from '../lib/auto/ledger.mjs';
import { readTask, transact, writeArtifact, reference, jobDir, sha } from '../lib/auto/store.mjs';
import { resumeOperation, drive, controlTask, reconcileTask } from '../lib/auto/engine.mjs';
import { verifyTask, summary } from '../lib/auto/report.mjs';
import { workflowRequest } from '../lib/auto/service.mjs';
import { measure } from '../lib/outcomes.mjs';
import { acquireExclusiveLock, releaseExclusiveLock } from '../lib/file-lock.mjs';
import { safeInput, designInput, compileCandidates } from '../lib/auto/research.mjs';
import { profileToggleResult } from '../src/client/workflow.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-repair2-' + name + '-'));
const sha12 = s => crypto.createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
const put = (root, rel, text) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text, 'utf8');
  return f;
};
let count = 0;
async function test(name, fn) {
  try {
    await fn();
    count++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name);
    throw e;
  }
}

const poolBody = note => [
  '### idea_01 门控改进',
  '- 假设：残差门控能独立降低注意力分支计算量，并保持验证集精度不变。',
  '- 做法：固定其余条件，仅在相邻层之间加入可学习残差门控并在开发集验证。',
  '- 最小证伪实验：单次前向测相邻层特征相似度分布，约 30 分钟。',
  '- 预测：注意力分支 FLOPs -35%，主指标波动 <= 0.3pp。',
  '- 主读数：cost 注意力分支 FLOPs -35%',
  '- 判据：同配置重跑计数重复性 2σ=0.5%',
  '- 若失败说明什么：若相邻层余弦相似度中位数 < 0.85 则冗余假设不成立。',
  '- 备注：' + note,
  '',
].join('\n');
const poolFile = (root, rel, body) => put(root, rel, serializeIdeaPool({
  role: 'diverger', model: 'mock-m', topic: 't', baseline: 'none', bsha: 'none', body,
}));

await test('A1 换版归档裁决、指纹持久化、干净副本旧 GO 失效、同内容不换版', () => {
  const root = tmp('a1');
  const raw = poolFile(root, 'ideas/t/raw-1.md', poolBody('第一版正文'));
  const r1 = makeBriefs(root, raw, { topic: 't' });
  assert.equal(r1.ok, true, r1.stderr);
  const briefAbs = path.join(root, 'ideas/t/briefs/idea_01.md');
  const oldBrief = fs.readFileSync(briefAbs, 'utf8');
  const oldSha = sha12(oldBrief);
  const verdictText = '决定: go\n课题: t\n时间: 2026-01-01\n';
  const verdictAbs = put(root, 'ideas/t/verdict-idea_01.md', verdictText);

  poolFile(root, 'ideas/t/raw-1.md', poolBody('第二版正文已修改'));
  const r2 = makeBriefs(root, raw, { topic: 't', force: true });
  assert.equal(r2.ok, true, r2.stderr);
  assert.ok(r2.superseded.some(x => x.startsWith('idea_01 →')), JSON.stringify(r2.superseded));
  assert.ok(!fs.existsSync(verdictAbs), '换版后活动裁决必须归档');
  const newBrief = fs.readFileSync(briefAbs, 'utf8');
  assert.match(newBrief, new RegExp('revised=' + oldSha));
  const vSha = sha12(verdictText);
  const archivedVerdict = path.join(root, 'ideas/t/briefs/.superseded', 'verdict-idea_01.' + vSha + '.md');
  const archivedBrief = path.join(root, 'ideas/t/briefs/.superseded', 'idea_01.' + oldSha + '.md');
  assert.ok(fs.existsSync(archivedVerdict), '旧裁决应归档到 briefs/.superseded');
  assert.ok(fs.existsSync(archivedBrief), '旧工单应归档');
  assert.equal(currentVerdictEvidence(root, verdictAbs, verdictText), false);

  const clean = tmp('a1clean');
  fs.cpSync(path.join(root, 'ideas/t/briefs'), path.join(clean, 'ideas/t/briefs'), { recursive: true });
  const cleanBrief = path.join(clean, 'ideas/t/briefs/idea_01.md');
  const cleanVerdict = path.join(clean, 'ideas/t/verdict-idea_01.md');
  assert.equal(briefHasVersionHistory(clean, 'ideas/t', 'idea_01'), true, '干净副本仍须识别换版');
  assert.equal(currentVerdictEvidence(clean, cleanVerdict, verdictText), false, '无 .superseded 也拒绝旧 GO');
  put(clean, 'ideas/t/verdict-idea_01.md', verdictText);
  assert.equal(currentVerdictEvidence(clean, cleanVerdict, verdictText), false, '旧裁决拷回仍拒绝');
  const boundText = '决定: go\n课题: t\nbrief_sha: ' + sha12(newBrief) + '\n';
  put(clean, 'ideas/t/verdict-idea_01.md', boundText);
  assert.equal(currentVerdictEvidence(clean, cleanVerdict, boundText), true, '绑定新指纹的新裁决通过');

  put(root, 'ideas/t/verdict-idea_01.md', '决定: go\n课题: t\nbrief_sha: ' + sha12(newBrief) + '\n');
  const verdictBefore = fs.readFileSync(verdictAbs, 'utf8');
  const again = makeBriefs(root, raw, { topic: 't', force: true });
  assert.equal(again.ok, true, again.stderr);
  assert.equal(fs.readFileSync(verdictAbs, 'utf8'), verdictBefore, '同内容重拆不得归档新裁决');
  assert.match(fs.readFileSync(briefAbs, 'utf8'), new RegExp('revised=' + oldSha), '同内容重拆保留版本标记');
});

await test('A1 归档失败整体回滚，不留下半换版状态', () => {
  const root = tmp('a1roll');
  const raw = poolFile(root, 'ideas/t/raw-1.md', poolBody('回滚前正文'));
  const first = makeBriefs(root, raw, { topic: 't' });
  assert.equal(first.ok, true, first.stderr);
  const briefAbs = path.join(root, 'ideas/t/briefs/idea_01.md');
  const oldBrief = fs.readFileSync(briefAbs, 'utf8');
  const oldSha = sha12(oldBrief);
  const verdictText = '决定: go\n课题: t\n';
  const verdictAbs = put(root, 'ideas/t/verdict-idea_01.md', verdictText);
  const badDest = path.join(root, 'ideas/t/briefs/.superseded', 'verdict-idea_01.' + sha12(verdictText) + '.md');
  fs.mkdirSync(badDest, { recursive: true });

  poolFile(root, 'ideas/t/raw-1.md', poolBody('回滚后新正文'));
  const res = makeBriefs(root, raw, { topic: 't', force: true });
  assert.equal(res.ok, false);
  assert.ok(res.rejected.some(x => x.id === 'idea_01' && /回滚/.test(x.reason)), JSON.stringify(res.rejected));
  assert.equal(fs.readFileSync(briefAbs, 'utf8'), oldBrief, '原工单字节必须恢复');
  assert.equal(fs.readFileSync(verdictAbs, 'utf8'), verdictText, '原裁决必须保留');
  assert.ok(!fs.existsSync(path.join(root, 'ideas/t/briefs/.superseded', 'idea_01.' + oldSha + '.md')),
    '失败后不得残留新归档工单');
});

const reproText = (metric, paper, value, interpreter = 'python3', signoff = 'PASS') => [
  '# 自动复现记录 · p1', '', '## 0. 来源', 'paper source', 'https://example.org/p1 · abc',
  '## 1. 环境', 'sha256:' + '1'.repeat(64) + ' · ' + interpreter,
  '## 2. 数据与证据', 'data.json · abcdef123456', '作业 job1 · 1 项',
  '## 3. 关键指标', '| metric | 论文声称 | 我复现 | 容差 | 偏差 |', '| --- | --- | --- | --- | --- |',
  '| ' + metric + ' | ' + paper + ' | ' + value + ' | 10 | ' + (value - paper) + ' |',
  '## 4. 人工验收', 'SIGNOFF: ' + signoff, '',
].join('\n');
const bbTemplate = (
  '主指标 latency = 20 ms，所用解释器 python3。独立样本数 1。\n'
  + '- 对照方法：固定随机种子，保持评测协议、样本切分、评分器与全部对照条件不变。\n'
  + '- 测量规则：latency 单位 ms，目标最小化，容差 ±10 ms，使用独立样本。\n'
  + '- 数据和协议：公开数据与固定命令复现，仅允许改变研究假设中的单个因素。\n'
  + '- 限制：解释器 python3 固定，不得在复现中更换环境或调整评分标准。\n'
  + '- 补充说明：本基线锚点用于自动拆单与盲审共享口径，确保后续候选与基线可比较。\n'
);

await test('A4 真实模板数值只提取指标值，真实基线只读检查通过', () => {
  const realOk = checkAnchor(repoRoot, 'baselines/papo-3b');
  assert.equal(realOk.ok, true, '真实 papo-3b 基线应通过只读检查: ' + JSON.stringify(realOk));
  const realPooled = checkAnchor(repoRoot, 'baselines/papo-3b-pooled2740');
  assert.equal(realPooled.ok, true, '真实 papo-3b-pooled2740 基线应通过只读检查: ' + JSON.stringify(realPooled));

  const root = tmp('a4');
  put(root, 'baselines/b/REPRO.md', reproText('latency', 25, 20, 'python3'));
  put(root, 'baselines/b/BRIEF_BLOCK.md', bbTemplate);
  const ok = checkAnchor(root, 'baselines/b');
  assert.equal(ok.ok, true, '模板中的 python3 与样本数 1 不应顶替 latency=20: ' + JSON.stringify(ok));
  put(root, 'baselines/node/REPRO.md', reproText('latency', 25, 20, 'node'));
  put(root, 'baselines/node/BRIEF_BLOCK.md', bbTemplate.replace('python3', 'node'));
  assert.equal(checkAnchor(root, 'baselines/node').ok, true, 'node 解释器对照同样通过');
  put(root, 'baselines/bad/REPRO.md', reproText('latency', 25, 20, 'python3'));
  put(root, 'baselines/bad/BRIEF_BLOCK.md', bbTemplate.replace('latency = 20 ms', 'latency = 40 ms'));
  assert.equal(checkAnchor(root, 'baselines/bad').ok, false, '真实偏差仍须拒绝');
});

await test('A4 签字预校验失败不落盘，可安全重试；遗留半签须人工确认恢复', () => {
  const root = tmp('a4accept');
  put(root, 'baselines/b/REPRO.md', reproText('latency', 25, 20, 'python3', 'PENDING'));
  put(root, 'baselines/b/BRIEF_BLOCK.md', bbTemplate);
  const bbRef = reference(root, 'baselines/b/BRIEF_BLOCK.md');
  const reproRef = reference(root, 'baselines/b/REPRO.md');
  const mk = () => ({
    phase: 'awaiting_baseline', history: [], topic: 't',
    baseline: { dir: 'baselines/b', id: 'job1', paperId: 'p1', refs: [bbRef, reproRef] },
  });
  // 预校验失败（签名内容不一致），不得写入 REPRO 或改 refs
  put(root, 'baselines/b/BRIEF_BLOCK.md', bbTemplate.replace('latency = 20 ms', 'latency = 40 ms'));
  const badBbRef = reference(root, 'baselines/b/BRIEF_BLOCK.md');
  const badState = mk();
  badState.baseline.refs[0] = badBbRef;
  const beforeRepro = fs.readFileSync(path.join(root, 'baselines/b/REPRO.md'), 'utf8');
  assert.throws(() => acceptBaseline(root, badState, true));
  assert.equal(fs.readFileSync(path.join(root, 'baselines/b/REPRO.md'), 'utf8'), beforeRepro, '签名失败后 REPRO 仍为 PENDING');
  assert.equal(badState.baseline.refs[0], badBbRef);
  assert.equal(badState.accepted, undefined);
  // 修复后可安全重试
  put(root, 'baselines/b/BRIEF_BLOCK.md', bbTemplate);
  const goodState = mk();
  acceptBaseline(root, goodState, true);
  assert.equal(goodState.phase, 'round');
  assert.match(fs.readFileSync(path.join(root, 'baselines/b/REPRO.md'), 'utf8'), /SIGNOFF: PASS\n$/);

  // 遗留不一致：磁盘已 PASS，但任务仍待验收且 refs 仍指向 PENDING
  const root2 = tmp('a4legacy');
  put(root2, 'baselines/b/REPRO.md', reproText('latency', 25, 20, 'python3', 'PENDING'));
  put(root2, 'baselines/b/BRIEF_BLOCK.md', bbTemplate);
  const pendingRefs = [reference(root2, 'baselines/b/BRIEF_BLOCK.md'), reference(root2, 'baselines/b/REPRO.md')];
  put(root2, 'baselines/b/REPRO.md', reproText('latency', 25, 20, 'python3', 'PASS'));
  const legacy = {
    phase: 'awaiting_baseline', history: [], topic: 't',
    baseline: { dir: 'baselines/b', id: 'job1', paperId: 'p1', refs: pendingRefs.map(x => ({ ...x })) },
  };
  const recovery = baselineRecovery(root2, legacy);
  assert.equal(recovery?.recoverable, true);
  assert.throws(() => acceptBaseline(root2, legacy, true), /EVIDENCE_CHANGED|发生变化/, '无人工恢复不得自动批准');
  acceptBaseline(root2, legacy, true, { recover: true });
  assert.equal(legacy.phase, 'round');
  assert.equal(checkAnchor(root2, 'baselines/b').ok, true);
  // 任意篡改的记录指纹不得凭磁盘 PASS 自动恢复
  const again = { phase: 'awaiting_baseline', history: [], topic: 't',
    baseline: { dir: 'baselines/b', id: 'job1', paperId: 'p1', refs: [{ file: 'baselines/b/REPRO.md', sha: '000000000000' }] } };
  assert.equal(Boolean(baselineRecovery(root2, again)?.recoverable), false, '磁盘 PASS 与已记录指纹不符须拒绝任意篡改恢复');
});

await test('A6 running 持久证据跨重启，期限前后 missing 均保留预留，迟到终态仅结算一次', async () => {
  const root = tmp('a6');
  const topic = 't';
  const makeJob = () => transact(root, topic, undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-a6', topic, revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', planSha: 'plan-a6',
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      baseline: null, candidates: [], workers: {}, direction: 'd',
    });
    authorize(st, st.planSha);
    reserve(st, 'reproducing', { seconds: 60, gpus: 1 });
    const op = { channel: 'job', kind: 'scout', spec: { type: 'inspect', url: 'https://example.org/x' } };
    st.pending.request = writeArtifact(root, jobDir(topic) + '/operations/' + st.pending.id + '.request.json', op);
    return st;
  }, { create: true });
  const s1 = makeJob();
  const id = s1.pending.id;
  let submitCount = 0;
  const r1 = await resumeOperation(root, s1, { returnOnSubmit: true }, async req => {
    if (req.action === 'submit') submitCount++;
    return { task: s1.id, id, status: 'running' };
  }, true);
  assert.equal(r1, null);
  assert.equal(submitCount, 1);
  let s2 = readTask(root, topic);
  assert.equal(s2.pending.observedRunning, true);
  assert.equal(s2.pending.lastStatus, 'running');
  assert.equal(s2.receipts.length, 0);

  // 断线后重启查询失败
  await resumeOperation(root, s2, {}, async () => { throw new Error('connection lost'); }, false);
  s2 = readTask(root, topic);
  assert.match(s2.pending.diagnostic, /connection lost/);
  assert.equal(s2.pending.observedRunning, true);
  assert.equal(s2.receipts.length, 0);

  // 重启后 missing（期限前）不得重派、不得结算 0
  let q = 0;
  await resumeOperation(root, s2, {}, async req => {
    if (req.action === 'submit') submitCount++;
    q++;
    return { task: s2.id, id, status: 'missing' };
  }, false);
  s2 = readTask(root, topic);
  assert.equal(submitCount, 1, '已观察运行后不得因 missing 重新提交');
  assert.equal(s2.receipts.length, 0);
  assert.equal(s2.pending.needsReconcile, true);

  // 超过期限后 missing 仍须保留预留与人工核对
  transact(root, topic, undefined, cur => { cur.pending.deadline = Date.now() - 1000; });
  s2 = readTask(root, topic);
  await resumeOperation(root, s2, {}, async () => ({ task: s2.id, id, status: 'missing' }), false);
  s2 = readTask(root, topic);
  assert.equal(s2.receipts.length, 0, '观察运行过的作业过期 missing 不得按未提交结算 0');
  assert.ok(s2.pending && s2.pending.needsReconcile === true);

  // 迟到终态按实际耗时结算一次
  const rLate = await resumeOperation(root, s2, {}, async () => ({
    task: s2.id, id, status: 'failed', elapsedMs: 1234, error: 'late terminal',
  }), false);
  assert.ok(rLate === undefined || rLate === null || rLate.id === s2.id);
  const done = readTask(root, topic);
  assert.equal(done.pending, null);
  assert.equal(done.receipts.filter(x => x.id === id).length, 1);
  assert.equal(done.receipts[0].elapsedMs, 1234);
  // 同编号迟到回执重复恢复结算保持幂等
  const dup = settle(done, id, { status: 'failed', elapsedMs: 9999 });
  assert.equal(dup.elapsedMs, 1234);
  assert.equal(done.receipts.filter(x => x.id === id).length, 1);

  // 对照：从未提交且 missing 过期可按确认未提交结算 elapsedMs=0
  const root2 = tmp('a6control');
  const makeJob2 = deadlineOffset => transact(root2, 'c', undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-c', topic: 'c', revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', planSha: 'plan-c',
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      baseline: null, candidates: [], workers: {}, direction: 'd',
    });
    authorize(st, st.planSha);
    reserve(st, 'reproducing', { seconds: 60, gpus: 1 });
    st.pending.request = writeArtifact(root2, jobDir('c') + '/operations/' + st.pending.id + '.request.json', { channel: 'job', kind: 'scout', spec: { type: 'inspect' } });
    if (deadlineOffset) st.pending.deadline = Date.now() + deadlineOffset;
    return st;
  }, { create: true });
  const sc = makeJob2(-1000);
  let cSubmits = 0;
  await resumeOperation(root2, sc, {}, async req => {
    if (req.action === 'submit') cSubmits++;
    return { task: sc.id, id: sc.pending.id, status: 'missing' };
  }, false);
  const cdone = readTask(root2, 'c');
  assert.equal(cSubmits, 0);
  assert.equal(cdone.receipts.length, 1);
  assert.equal(cdone.receipts[0].elapsedMs, 0);

  // 期限前未提交 missing 会重新提交一次
  const root3 = tmp('a6resubmit');
  const sc2 = transact(root3, 'd', undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-d', topic: 'd', revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', planSha: 'plan-d',
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      baseline: null, candidates: [], workers: {}, direction: 'd',
    });
    authorize(st, st.planSha);
    reserve(st, 'reproducing', { seconds: 60, gpus: 1 });
    st.pending.request = writeArtifact(root3, jobDir('d') + '/operations/' + st.pending.id + '.request.json', { channel: 'job', kind: 'scout', spec: { type: 'inspect' } });
    return st;
  }, { create: true });
  let submits2 = 0;
  await resumeOperation(root3, sc2, {}, async req => {
    if (req.action === 'submit') { submits2++; return { task: sc2.id, id: sc2.pending.id, status: 'failed', elapsedMs: 0 }; }
    return { task: sc2.id, id: sc2.pending.id, status: 'missing' };
  }, false);
  assert.equal(submits2, 1);
  assert.equal(readTask(root3, 'd').receipts.length, 1);

  // unknown 超总期限暂停且保留预留
  const root4 = tmp('a6unknown');
  const su = transact(root4, 'u', undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-u', topic: 'u', revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', planSha: 'plan-u',
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      baseline: null, candidates: [], workers: {}, direction: 'd',
    });
    authorize(st, st.planSha, Date.now() - 4000000);
    reserve(st, 'reproducing', { seconds: 60, gpus: 1 }, Date.now() - 4000000);
    st.pending.request = writeArtifact(root4, jobDir('u') + '/operations/' + st.pending.id + '.request.json', { channel: 'job', kind: 'scout', spec: { type: 'inspect' } });
    st.pending.deadline = Date.now() - 20000;
    return st;
  }, { create: true });
  await resumeOperation(root4, su, {}, async () => ({ task: su.id, id: su.pending.id, status: 'unknown' }), true);
  const udone = readTask(root4, 'u');
  assert.equal(udone.paused, true);
  assert.ok(udone.pending && udone.pending.needsReconcile === true);
  assert.equal(udone.receipts.length, 0);
});

await test('A6 提交响应丢失后 missing 不转为未提交，跨重启保持预留，迟到回执仅结算一次，auto verify 通过', async () => {
  const plannedJob = (root, topic) => transact(root, topic, undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-' + topic, topic, revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', validationVersion, direction: '合成方向',
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      workers: {}, metric: null, paperCount: 5, maxRepairs: 1, configRefs: [], policy: { topK: 1, minConfidence: 0.5 }, pricing: null,
      baseline: null, candidates: [], winners: [], holdouts: [], round: 0, rounds: [], sequence: 0, exclusions: [],
    });
    st.planSha = planDigest(st);
    authorize(st, st.planSha);
    reserve(st, '1-scout', { seconds: 60, gpus: 1 });
    st.pending.request = writeArtifact(root, jobDir(topic) + '/operations/' + st.pending.id + '.request.json', { channel: 'job', kind: 'scout', spec: { type: 'inspect' } });
    return st;
  }, { create: true });
  const verified = (root, topic) => {
    const report = verifyTask(root, readTask(root, topic));
    assert.equal(report.ok, true, JSON.stringify(report));
    return report;
  };

  // 时序一：首次 submit 已发出但响应前断线 → 65s 恢复 missing → 66s 再次恢复 missing → 迟到失败回执
  const root1 = tmp('a6lost');
  const topic1 = 'lost';
  const first = plannedJob(root1, topic1);
  const id1 = first.pending.id;
  let submits1 = 0, queries1 = 0;
  const lost1 = async req => {
    if (req.action === 'submit') { submits1++; throw new Error('connection lost before reply'); }
    queries1++;
    return { task: first.id, id: id1, status: 'missing' };
  };
  await resumeOperation(root1, first, {}, lost1, true);
  let s1 = readTask(root1, topic1);
  assert.equal(submits1, 1); assert.equal(queries1, 0);
  assert.equal(s1.pending.submissionAttempts, 1);
  assert.equal(s1.pending.submitReply, undefined, '断线提交没有回复，不能记为未提交');
  assert.equal(s1.pending.gpuMs, 60000);
  assert.equal(s1.receipts.length, 0);
  assert.equal(s1.usage.gpuMs, 0);
  verified(root1, topic1);

  // 模拟 65 秒后重启恢复：服务端 missing 不能推翻“提交结果未知”
  transact(root1, topic1, undefined, cur => { cur.pending.deadline = Date.now() - 5000; });
  await drive(root1, topic1, { executor: lost1, maxSteps: 1 });
  s1 = readTask(root1, topic1);
  assert.equal(submits1, 1); assert.equal(queries1, 1);
  assert.ok(s1.pending && s1.pending.id === id1, 'missing 不得清除预留');
  assert.equal(s1.pending.gpuMs, 60000);
  assert.equal(s1.usage.gpuMs, 0);
  assert.equal(s1.receipts.length, 0, '提交未知时过期 missing 不得按未提交结算 0');
  assert.equal(s1.pending.needsReconcile, true);
  assert.equal(s1.pending.queryObservation.status, 'missing');
  assert.equal(s1.pending.submitReply, undefined);
  assert.ok(!s1.pending.submitResult);
  verified(root1, topic1);

  // 模拟 66 秒后第二次恢复：重复点击/重启仍不得把不确定提交转成未提交或补交
  await drive(root1, topic1, { executor: lost1, maxSteps: 1 });
  s1 = readTask(root1, topic1);
  assert.equal(submits1, 1); assert.equal(queries1, 2);
  assert.ok(s1.pending && s1.pending.id === id1);
  assert.equal(s1.pending.gpuMs, 60000);
  assert.equal(s1.usage.gpuMs, 0);
  assert.equal(s1.receipts.length, 0);
  assert.equal(s1.pending.needsReconcile, true);
  verified(root1, topic1);

  // 迟到失败回执：只结算一次，按实际耗时计费并释放预留
  const late1 = async () => ({ task: first.id, id: id1, status: 'failed', elapsedMs: 1234, error: '迟到失败回执' });
  await drive(root1, topic1, { executor: late1, maxSteps: 1 });
  s1 = readTask(root1, topic1);
  assert.equal(s1.pending, null);
  assert.equal(s1.receipts.length, 1);
  assert.equal(s1.receipts[0].elapsedMs, 1234);
  assert.equal(s1.receipts[0].gpuMs, 1234);
  assert.equal(s1.usage.gpuMs, 1234);
  const dup1 = settle(s1, id1, { status: 'failed', elapsedMs: 9999 });
  assert.equal(dup1.elapsedMs, 1234);
  assert.equal(s1.receipts.filter(x => x.id === id1).length, 1);
  assert.equal(s1.usage.gpuMs, 1234);
  // 已结算后再次恢复不重派、不二次结算
  await drive(root1, topic1, { executor: async () => { throw new Error('must not query settled job'); }, maxSteps: 1 });
  assert.equal(readTask(root1, topic1).receipts.length, 1);
  verified(root1, topic1);

  // 时序二：首次 submit 断线 → 期限内 20s、21s 恢复查询 missing（两次均不补交）→ 65s 恢复 missing
  const root2 = tmp('a6lost2');
  const topic2 = 'lost2';
  const second = plannedJob(root2, topic2);
  const id2 = second.pending.id;
  let submits2 = 0, queries2 = 0;
  const lost2 = async req => {
    if (req.action === 'submit') { submits2++; throw new Error('connection lost before reply'); }
    queries2++;
    return { task: second.id, id: id2, status: 'missing' };
  };
  await resumeOperation(root2, second, {}, lost2, true);
  let s2 = readTask(root2, topic2);
  assert.equal(submits2, 1); assert.equal(queries2, 0);
  assert.equal(s2.pending.submissionAttempts, 1);
  assert.equal(s2.pending.gpuMs, 60000);

  // 20s：期限尚余 40s
  transact(root2, topic2, undefined, cur => { cur.pending.deadline = Date.now() + 40000; });
  await drive(root2, topic2, { executor: lost2, maxSteps: 1 });
  s2 = readTask(root2, topic2);
  assert.equal(submits2, 1, '已尝试提交且结果未知时，期限内 missing 不得补交');
  assert.equal(queries2, 1);
  assert.equal(s2.receipts.length, 0);
  assert.equal(s2.pending.gpuMs, 60000);
  assert.equal(s2.usage.gpuMs, 0);
  assert.equal(s2.pending.needsReconcile, true);
  assert.equal(s2.pending.queryObservation.status, 'missing');
  verified(root2, topic2);

  // 21s：期限尚余 39s，再次 missing 仍不补交
  transact(root2, topic2, undefined, cur => { cur.pending.deadline = Date.now() + 39000; });
  await drive(root2, topic2, { executor: lost2, maxSteps: 1 });
  s2 = readTask(root2, topic2);
  assert.equal(submits2, 1);
  assert.equal(queries2, 2);
  assert.equal(s2.receipts.length, 0);
  assert.equal(s2.pending.gpuMs, 60000);
  assert.equal(s2.usage.gpuMs, 0);
  verified(root2, topic2);

  // 65s：超过期限后 missing 仍保留预留，不结算 0
  transact(root2, topic2, undefined, cur => { cur.pending.deadline = Date.now() - 5000; });
  await drive(root2, topic2, { executor: lost2, maxSteps: 1 });
  s2 = readTask(root2, topic2);
  assert.equal(submits2, 1, '总尝试次数应保持为 1');
  assert.equal(queries2, 3);
  assert.ok(s2.pending && s2.pending.id === id2);
  assert.equal(s2.pending.gpuMs, 60000);
  assert.equal(s2.usage.gpuMs, 0);
  assert.equal(s2.receipts.length, 0);
  assert.equal(s2.pending.needsReconcile, true);
  verified(root2, topic2);

  // 迟到失败回执仍只结算一次
  const late2 = async () => ({ task: second.id, id: id2, status: 'failed', elapsedMs: 1234, error: '迟到失败回执' });
  await drive(root2, topic2, { executor: late2, maxSteps: 1 });
  s2 = readTask(root2, topic2);
  assert.equal(s2.pending, null);
  assert.equal(s2.receipts.length, 1);
  assert.equal(s2.receipts[0].elapsedMs, 1234);
  assert.equal(s2.usage.gpuMs, 1234);
  const dup2 = settle(s2, id2, { status: 'failed', elapsedMs: 4321 });
  assert.equal(dup2.elapsedMs, 1234);
  assert.equal(s2.receipts.length, 1);
  assert.equal(s2.usage.gpuMs, 1234);
  verified(root2, topic2);
});

await test('B1 带引号键、嵌套对象、模型输入脱敏且不误伤 NLP 变量，脱敏结果保持可解析 JSON', () => {
  const secretObj = { cfg: { api_key: 'placeholderSecret123', nested: { password: 'hunter2secret' } }, token: 'placeholderToken456', pad_token: 0 };
  const masked = maskSecrets(JSON.stringify(secretObj, null, 2));
  assert.ok(!masked.includes('placeholderSecret123'));
  assert.ok(!masked.includes('hunter2secret'));
  assert.ok(!masked.includes('placeholderToken456'));
  assert.ok(!masked.includes('::'), '带引号键不应出现重复冒号');
  assert.deepEqual(JSON.parse(masked), {
    cfg: { api_key: '[REDACTED]', nested: { password: '[REDACTED]' } }, token: '[REDACTED]', pad_token: 0,
  });
  assert.equal(maskSecrets(masked), masked, '重复脱敏应稳定');

  // 单字段（带引号/不带引号键、单行/多行）脱敏后不重复分隔符与标志
  const singleMasked = maskSecrets('{"api_key": "placeholderSecret123", "pad_token": 0}');
  assert.deepEqual(JSON.parse(singleMasked), { api_key: '[REDACTED]', pad_token: 0 });
  assert.equal(maskSecrets(singleMasked), singleMasked);
  const singlePlain = maskSecrets('"api_key": "placeholderSecret123"');
  assert.equal(singlePlain, '"api_key": "[REDACTED]"');
  const unquotedMasked = maskSecrets('{"api_key": placeholderSecret123, "pad_token": 0}');
  assert.equal(unquotedMasked, '{"api_key": [REDACTED], "pad_token": 0}');
  assert.equal((unquotedMasked.match(/\[REDACTED\]/g) || []).length, 1);
  assert.ok(!unquotedMasked.includes('::'));
  const multilineMasked = maskSecrets('{\n  "password": "hunter2secret",\n  "pad_token": 0\n}');
  assert.deepEqual(JSON.parse(multilineMasked), { password: '[REDACTED]', pad_token: 0 });
  assert.equal(maskSecrets('token: int'), 'token: int');
  assert.equal(maskSecrets('password: None'), 'password: None');

  // 执行端 hide 从 job-service 源码独立提取，脱离项目导入运行
  const src = fs.readFileSync(path.resolve(here, '../lib/auto/job-service.mjs'), 'utf8');
  const a = src.indexOf('  const hide=');
  const b = src.indexOf('  const emit=', a);
  const hide = new Function(src.slice(a, b).replace('  const hide=', '  return '))();
  const quoted = '{"cfg":{"api_key":"placeholderSecret123","nested":{"password":"hunter2secret"}}}';
  const hidden = hide(quoted);
  assert.notEqual(hidden, quoted);
  assert.ok(!hidden.includes('placeholderSecret123') && !hidden.includes('hunter2secret'));
  assert.deepEqual(JSON.parse(hidden), { cfg: { api_key: '[hidden]', nested: { password: '[hidden]' } } });
  assert.equal(hide(hidden), hidden, '执行端重复脱敏应稳定');
  const hiddenMulti = hide('{\n  "api_key": "placeholderSecret123",\n  "pad_token": 0\n}');
  assert.deepEqual(JSON.parse(hiddenMulti), { api_key: '[hidden]', pad_token: 0 });
  const hiddenOne = hide('{"password": "hunter2secret"}');
  assert.deepEqual(JSON.parse(hiddenOne), { password: '[hidden]' });
  assert.ok(!hiddenOne.includes('::') && (hiddenOne.match(/\[hidden\]/g) || []).length === 1);
  assert.equal(hide('"api_key": "placeholderSecret123"'), '"api_key": "[hidden]"');
  for (const code of ['pad_token = 0', 'def decode(token: int):', 'max_new_tokens = 128', 'token: int', 'token = None', 'password: None', 'tokenizer = AutoTokenizer.from_pretrained(model)']) {
    assert.equal(hide(code), code, '正常 NLP 变量与安全常量不应被误脱敏: ' + code);
  }
  for (const secret of ['api_key = "placeholderSecret123"', 'password: hunter2secret', '-----BEGIN RSA PRIVATE KEY-----placeholder-----END RSA PRIVATE KEY-----', 'Authorization: Bearer placeholderBearerToken123']) {
    const out = hide(secret);
    assert.notEqual(out, secret, '真实凭据形态仍须隐藏: ' + secret);
    assert.ok(!out.includes('placeholderSecret123') && !out.includes('hunter2secret') && !out.includes('placeholderBearerToken123'));
  }

  // 执行端摘要/摘录：JSON 形态的错误消息与文件摘录脱敏后仍可解析，且敏感值消失
  assert.match(src, /check\(hide\(content\)===content/, '编辑文件凭据检查必须保留');
  const excerpt = hide('{"cfg":{"api_key":"placeholderSecret123"},"pad_token":0}');
  assert.deepEqual(JSON.parse(excerpt), { cfg: { api_key: '[hidden]' }, pad_token: 0 });
  const summaryError = hide('job failed: {"password":"hunter2secret","pad_token":0}');
  assert.ok(!summaryError.includes('hunter2secret'));
  assert.deepEqual(JSON.parse(summaryError.slice(summaryError.indexOf('{'))), { password: '[hidden]', pad_token: 0 });
  // 编辑文件拒绝：干净源码通过同一检查，含合成凭据的 JSON 文本被拒绝
  const cleanSource = 'pad_token = 0\nmax_new_tokens = 128\ntoken: int\ntokenizer = AutoTokenizer.from_pretrained(model)\n';
  assert.equal(hide(cleanSource), cleanSource);
  const secretSource = '{\n  "api_key": "placeholderSecret123",\n  "pad_token": 0\n}\n';
  assert.notEqual(hide(secretSource), secretSource, '含凭据的编辑文件必须触发拒绝');
  const rejectsEditedFile = content => hide(content) !== content || /-----BEGIN (?:\w+ )?PRIVATE KEY-----/.test(content);
  assert.equal(rejectsEditedFile(cleanSource), false);
  assert.equal(rejectsEditedFile(secretSource), true);
  assert.equal(rejectsEditedFile('-----BEGIN RSA PRIVATE KEY-----\nplaceholder\n-----END RSA PRIVATE KEY-----'), true);

  // safeInput：结构化值先脱敏再序列化，结果整体及其中 JSON 片段均可解析
  const input = safeInput({
    config: { api_key: 'placeholderSecret123', nested: { password: 'hunter2secret' } },
    snippet: '{"api_key": "placeholderInsideSnippet789", "nested": {"password": "nestedSecret000"}}',
    arraySnippet: '[{"token": "placeholderArrayToken000", "pad_token": 0}]',
    pad_token: 0, token: 'int', code: 'pad_token = 0\nmax_new_tokens = 128\ntoken: int',
  });
  assert.ok(!input.includes('placeholderSecret123') && !input.includes('hunter2secret'));
  assert.ok(!input.includes('placeholderInsideSnippet789') && !input.includes('nestedSecret000'));
  assert.ok(!input.includes('placeholderArrayToken000'));
  assert.match(input, /max_new_tokens/);
  const parsed = JSON.parse(input);
  assert.deepEqual(parsed.config, { api_key: '[REDACTED]', nested: { password: '[REDACTED]' } });
  assert.equal(parsed.pad_token, 0);
  assert.equal(parsed.token, 'int');
  assert.equal(parsed.code, 'pad_token = 0\nmax_new_tokens = 128\ntoken: int');
  assert.deepEqual(JSON.parse(parsed.snippet), { api_key: '[REDACTED]', nested: { password: '[REDACTED]' } });
  assert.deepEqual(JSON.parse(parsed.arraySnippet), [{ token: '[REDACTED]', pad_token: 0 }]);
  assert.equal(safeInput(parsed), input, 'safeInput 重复脱敏应稳定');

  // designInput：整体可解析、字段名与非敏感值保持，JSON 材料片段仍可解析，重复调用稳定
  const designArgs = {
    direction: '测试方向', target: { interpreter: 'python3', devices: [0], seconds: 60, assets: [] }, workers: {},
  };
  const material = '{"password":"designSecret111","pad_token":0,"token":"int"}';
  const designed = designInput(designArgs, { material });
  assert.ok(!designed.includes('designSecret111'));
  assert.match(designed, /测试方向/);
  const parsedDesign = JSON.parse(designed);
  assert.equal(parsedDesign.direction, '测试方向');
  assert.equal(parsedDesign.interpreter, 'python3');
  assert.deepEqual(parsedDesign.devices, [0]);
  assert.equal(parsedDesign.seconds, 60);
  assert.deepEqual(JSON.parse(parsedDesign.material), { password: '[REDACTED]', pad_token: 0, token: 'int' });
  assert.equal(designInput(designArgs, { material: parsedDesign.material }), designed, 'designInput 重复脱敏应稳定');
});

await test('B5 省略 metric 时采用已验收基线指标拆单，显式冲突报错且不改写计划，score relative 正例通过', () => {
  const root = tmp('b5');
  const bb = '实测复现主指标：latency = 20 ms（原论文报告 25，复现偏差 ±5ms）\n'
    + '- 对照方法：固定随机种子并保持全部评测协议、样本切分、评分器与对照条件一致。\n'
    + '- 测量规则：latency 单位为 ms，目标最小化，容差 ±10 ms，使用独立样本与配对统计。\n'
    + '- 数据和协议：公开数据与固定命令复现，只允许改变研究假设中的单个因素，所有约束相同。\n'
    + '- 补充说明：本基线锚点用于自动拆单与盲审共享口径，确保后续候选与已验收基线指标保持一致。\n';
  put(root, 'baselines/b/BRIEF_BLOCK.md', bb);
  put(root, 'baselines/b/REPRO.md', reproText('latency', 25, 20));
  put(root, 'papers/cards/_pool.md', '# pool\n');
  put(root, 'ideas/t/raw-k1.md', 'raw1\n');
  put(root, 'ideas/t/raw-k2.md', 'raw2\n');
  put(root, 'ideas/t/raw-k3.md', 'raw3\n');
  const body = (readout, judge) => [
    '假设：针对 ' + readout + ' 的候选，通过残差门控独立降低注意力分支计算量，同时保持验证集精度与全部对照条件不变。',
    '做法：固定其他全部设置，仅在相邻层加入可学习门控并在开发集运行配对实验。',
    '最小证伪实验：单次前向测相邻层特征相似度分布与计算量，约三十分钟内完成。',
    '预测：主读数改善至少 5%，同时验证集精度与约束保持稳定，不存在隐藏的数据泄漏或额外训练成本。',
    '主读数：' + readout,
    '判据：' + judge,
    '若失败说明什么：若相邻层余弦相似度中位数低于阈值则冗余机制假设不成立并需回退修改方案。',
  ].join('\n');
  const metric = { field: 'latency', unit: 'ms', goal: 'min', threshold: 2, change: 'absolute', uncertainty: 'paired' };
  const proposals = () => [
    { key: 'k1', title: '匹配候选', body: body('latency -5 ms', '2σ=2 ms'), source: 'ideas/t/raw-k1.md', parent: null },
    { key: 'k2', title: '相对单位冲突', body: body('latency +10%', '2σ=5%'), source: 'ideas/t/raw-k2.md', parent: null },
    { key: 'k3', title: '字段冲突', body: body('score +10%', '2σ=5%'), source: 'ideas/t/raw-k3.md', parent: null },
  ];
  const state = (id, configMetric, baseMetric, topic = 't') => ({
    id, topic, round: 1, target: { seconds: 60 }, metric: configMetric,
    baseline: { dir: 'baselines/b', id: 'b1', ...(baseMetric ? { metric: baseMetric } : {}) },
    literature: { pool: 'papers/cards/_pool.md' }, proposals: proposals(), candidates: [],
  });
  const s1 = state('job1', null, metric);
  const r1 = compileCandidates(root, s1, { groups: [] });
  assert.equal(r1.ids.length, 1, JSON.stringify(r1));
  assert.ok(s1.candidates.some(c => c.title === '匹配候选'));
  assert.ok(r1.rejected.some(x => /metric\.change=absolute/.test(x.reason)), JSON.stringify(r1.rejected));
  assert.ok(r1.rejected.some(x => /metric\.field=latency/.test(x.reason)), JSON.stringify(r1.rejected));

  const s2 = state('job2', { ...metric, change: 'relative' }, metric);
  assert.throws(() => compileCandidates(root, s2, { groups: [] }), /不一致/);
  assert.ok(!fs.existsSync(path.join(root, 'ideas/t/raw-merged-job2-1.md')), '指标不一致不得先写入原始稿');

  // 已登记 score + relative 的正例
  const rootS = tmp('b5score');
  put(rootS, 'baselines/score/BRIEF_BLOCK.md', bb.replace(/latency/g, 'score').replace('20 ms', '70 pts').replace('25', '75').replace('±5ms', '±5pts')
    + '- 补充：该基线用于确认登记 metric 为 score 且 change=relative 时相对百分数候选可以通过拆单。\n');
  put(rootS, 'baselines/score/REPRO.md', reproText('score', 75, 70));
  put(rootS, 'papers/cards/_pool.md', '# pool\n');
  put(rootS, 'ideas/s/raw-k1.md', 'raw1\n');
  const scoreMetric = { field: 'score', unit: 'pts', goal: 'max', threshold: 2, change: 'relative', uncertainty: 'paired' };
  const s3 = {
    id: 'job3', topic: 's', round: 1, target: { seconds: 60 }, metric: null,
    baseline: { dir: 'baselines/score', id: 'b2', metric: scoreMetric },
    literature: { pool: 'papers/cards/_pool.md' },
    proposals: [{ key: 'k1', title: '相对提升', body: body('score +10%', '2σ=5%'), source: 'ideas/s/raw-k1.md', parent: null }],
    candidates: [],
  };
  const r3 = compileCandidates(rootS, s3, { groups: [] });
  assert.equal(r3.ids.length, 1, JSON.stringify(r3));
  assert.ok(r3.rejected.length === 0);
});

await test('B8 仅首次取消复制项目默认值，后续保留用户草稿并提示未复制项', () => {
  const defaults = {
    kind: 'ssh', host: 'lab-host', workDir: '/lab', devices: [0], image: 'img@sha256:abc',
    interpreter: 'python3', seconds: 120, allowGithub: true, allowImagePull: true,
  };
  const initial = {
    kind: 'ssh', host: '', workDir: '', devices: '', image: '', interpreter: 'python3', seconds: 600,
    allowGithub: false, allowImagePull: false, profile: true,
  };
  const first = profileToggleResult(initial, defaults, false, false);
  assert.equal(first.initialized, true);
  assert.equal(first.form.seconds, 120);
  assert.equal(first.form.host, 'lab-host');
  assert.equal(first.form.devices, '0');
  assert.equal(first.form.profile, false);
  assert.equal(first.form.allowGithub, false);
  assert.equal(first.form.allowImagePull, false);
  assert.equal(first.notice, '');

  const draft = { ...first.form, seconds: 180 };
  const checked = profileToggleResult(draft, defaults, true, true);
  assert.equal(checked.form.profile, true);
  assert.equal(checked.form.seconds, 180);
  const second = profileToggleResult(checked.form, defaults, false, true);
  assert.equal(second.form.seconds, 180, '后续取消不得用默认值覆盖用户草稿');
  assert.equal(second.form.host, 'lab-host');
  assert.equal(second.form.allowGithub, false);
  assert.equal(second.form.allowImagePull, false);
  assert.match(second.notice, /单次作业秒数（项目配置 120，保留 180）/);
  assert.match(second.notice, /仍需明确勾选授权/);
});

await test('B1 引号转义、授权头与裸 token 安全常量边界，脱敏保持稳定且无重复括号', () => {
  const escaped = maskSecrets('{"password":"a\\"b\'c","note":"ok"}');
  assert.deepEqual(JSON.parse(escaped), { password: '[REDACTED]', note: 'ok' });
  assert.equal(maskSecrets(escaped), escaped);
  const sourceLike = maskSecrets('const cfg = {password: "a\'b\\\\\\"c", pad_token: 0};');
  assert.ok(!sourceLike.includes('a\'b'));
  assert.ok(!sourceLike.includes('\\"c'));
  assert.match(sourceLike, /\[REDACTED\]/);
  const nestedEscaped = maskSecrets('{"note":"source: \\"password\\": \\"s3cr3t\\""}');
  assert.ok(!nestedEscaped.includes('s3cr3t'));
  assert.match(JSON.parse(nestedEscaped).note, /\[REDACTED\]/);
  assert.equal(maskSecrets(nestedEscaped), nestedEscaped);

  for (const header of ['Authorization: Bearer sk-testabcdefghijk', 'Authorization: Bearer placeholderBearerToken123',
    'Authorization: Bearer [REDACTED]', 'authorization: Bearer [hidden]']) {
    const out = maskSecrets(header);
    assert.equal(out, header.split(':')[0] + ': [REDACTED]', header);
    assert.equal(maskSecrets(out), out);
  }
  assert.equal(maskSecrets('password=123456'), 'password=[REDACTED]');
  assert.equal(maskSecrets('token = ids[i]'), 'token = ids[i]');
  assert.equal(maskSecrets('token = tokenizer.eos_token'), 'token = tokenizer.eos_token');
  assert.equal(maskSecrets('token = user.password'), 'token = [REDACTED]');
  for (const safe of ['token="0"', 'token="int"', 'token="<eos>"']) assert.equal(maskSecrets(safe), safe);
  assert.equal(maskSecrets('token="123456"'), 'token="[REDACTED]"');
});

await test('A3 固定差值容差不把浮点残差当噪声，平移不变且真实小变化仍保留 SE', () => {
  const metric = { field: 'x', unit: 'ms', goal: 'min', threshold: 0.1, change: 'absolute', uncertainty: 'paired' };
  const rec = (arr, shift = 0) => arr.map((x, i) => ({ id: i, x: x - shift }));
  const A = [2048.1, 2049.2, 2050.3, 2051.4];
  const B = [2047.8, 2048.9, 2050.0, 2051.1];
  const fixed = measure(rec(A), rec(B), metric);
  assert.equal(fixed.delta, -0.3);
  assert.equal(fixed.se, 0);
  assert.equal(fixed.status, 'inconclusive', '理论零离散度不得残留为可检验噪声');
  const shifted = measure(rec(A, 2000), rec(B, 2000), metric);
  assert.equal(shifted.delta, -0.3);
  assert.equal(shifted.se, 0);
  assert.equal(shifted.status, 'inconclusive');
  const B2 = [2047.8, 2048.9, 2050.0, 2051.0];
  const varied = measure(rec(A), rec(B2), metric);
  assert.equal(varied.status, 'supported');
  assert.ok(Math.abs(varied.se - 0.025) < 1e-12, '真实差值变化应保留 SE=' + varied.se);
  const variedShift = measure(rec(A, 2000), rec(B2, 2000), metric);
  assert.ok(Math.abs(variedShift.se - 0.025) < 1e-12);
  assert.equal(variedShift.status, 'supported');
});

await test('A4 同行正反序、多分句与复现偏差说明均正确解析，实测不符与歧义仍拒绝', () => {
  const tail = [
    '- 对照方法：固定随机种子并保持全部评测协议、样本切分、评分器与对照条件一致。',
    '- 测量规则：acc 单位为 %，目标最大化，容差 ±2 %，使用独立样本与配对统计。',
    '- 数据和协议：公开数据与固定命令复现，只允许改变研究假设中的单个因素，所有约束相同。',
    '- 补充说明：本基线锚点用于自动拆单与盲审共享口径，确保后续候选与已验收基线指标保持一致。', '',
  ].join('\n');
  const check = line => {
    const root = tmp('a4line');
    put(root, 'baselines/b/REPRO.md', reproText('acc', 80, '79.90'));
    put(root, 'baselines/b/BRIEF_BLOCK.md', line + '\n' + tail);
    return checkAnchor(root, 'baselines/b');
  };
  for (const line of [
    '原论文 acc 80%，我复现 acc 79.90%',
    'acc 80.00（原论文 acc 80%）；实测复现主指标 acc = 79.90%',
    '我复现 acc 79.90%，原论文 acc 80.00%',
    '实测复现主指标：acc = 79.90%（原论文报告 80%）',
    '原论文 acc 80%，我复现 acc 79.90%，论文 acc 80',
  ]) {
    const r = check(line);
    assert.equal(r.ok, true, line + ' => ' + JSON.stringify(r));
  }
  const wrong = check('原论文 acc 80%，我复现 acc 60.00%');
  assert.equal(wrong.ok, false, '实测不符不得通过');
  const ambiguous = check('原论文 acc 80%，我复现 acc 79.90%，我复现 acc 79.80%');
  assert.equal(ambiguous.ok, false, '多个实测候选必须拒绝');
  assert.match(ambiguous.stderr, /多个候选实测值/);
});

await test('A4 异常签字拒绝恢复须显式确认、降回 PENDING 并审计，篡改证据仍拒绝', () => {
  const mk = (root, topic) => transact(root, topic, undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-' + topic, topic, revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', validationVersion, direction: '合成方向', round: 1, rounds: [],
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      workers: {}, metric: null, paperCount: 5, maxRepairs: 1, configRefs: [], policy: { topK: 1, minConfidence: 0.5 }, pricing: null,
      baseline: null, candidates: [], winners: [], holdouts: [], sequence: 0, exclusions: [], receipts: [],
      pending: null, alternatives: [{ paperId: 'p1' }, { paperId: 'p2' }], baseIndex: 0,
    });
    st.planSha = planDigest(st);
    authorize(st, st.planSha);
  }, { create: true });

  const root = tmp('a4reject');
  put(root, 'baselines/b/REPRO.md', reproText('latency', 25, 20, 'python3', 'PENDING'));
  put(root, 'baselines/b/BRIEF_BLOCK.md', bbTemplate);
  const bbRef = reference(root, 'baselines/b/BRIEF_BLOCK.md');
  const reproPending = reference(root, 'baselines/b/REPRO.md');
  const pendingRefs = [bbRef, { ...reproPending }];
  const pendingPath = path.join(root, 'baselines/b/REPRO.md');
  const pendingText = fs.readFileSync(pendingPath, 'utf8');
  put(root, 'baselines/b/REPRO.md', pendingText.replace('SIGNOFF: PENDING\n', 'SIGNOFF: PASS\n'));
  const passText = fs.readFileSync(pendingPath, 'utf8');
  const topic = 'rej';
  let st = mk(root, topic);
  st = transact(root, topic, st.revision, cur => {
    cur.phase = 'awaiting_baseline';
    cur.baseline = { dir: 'baselines/b', id: 'job1', paperId: 'p1', refs: pendingRefs.map(x => ({ ...x })) };
  });
  const confirm = sha(st.baseline.refs);
  assert.equal(checkAnchor(root, 'baselines/b').ok, true, '已签字的漂移文件先被识别');
  assert.throws(() => controlTask(root, topic, 'reject', { revision: st.revision, confirm }),
    /EVIDENCE_CHANGED|发生变化/, '无人工确认不得自动恢复拒绝');
  assert.equal(fs.readFileSync(pendingPath, 'utf8'), passText);
  st = readTask(root, topic);
  assert.equal(st.phase, 'awaiting_baseline');
  assert.equal(st.baselineRejections, undefined);
  assert.throws(() => controlTask(root, topic, 'reject', { revision: st.revision, confirm, recover: 'maybe' }),
    /恢复确认参数无效/, '非法恢复参数必须拒绝');
  const recovered = controlTask(root, topic, 'reject', { revision: st.revision, confirm, recover: true });
  assert.equal(recovered.baseline, null);
  assert.equal(recovered.phase, 'inspecting');
  assert.equal(recovered.exclusions.length, 1);
  assert.equal(recovered.baselineRejections.length, 1);
  assert.equal(recovered.baselineRejections[0].action, 'reject-recover');
  assert.equal(recovered.baselineRejections[0].baselineId, 'job1');
  assert.equal(recovered.baselineRejections[0].dir, 'baselines/b');
  assert.equal(recovered.baselineRejections[0].rejectedSignedRef.sha, sha(passText));
  assert.equal(fs.readFileSync(pendingPath, 'utf8'), pendingText, '恢复拒绝必须降回 PENDING');
  assert.equal(recovered.baselineRejections[0].restoredRef.sha, reference(root, 'baselines/b/REPRO.md').sha);
  assert.equal(checkAnchor(root, 'baselines/b').ok, false, 'PENDING 文件不得再视为已验收');

  const root2 = tmp('a4tamper');
  put(root2, 'baselines/b/REPRO.md', reproText('latency', 25, 20, 'python3', 'PENDING'));
  put(root2, 'baselines/b/BRIEF_BLOCK.md', bbTemplate);
  const bb2 = reference(root2, 'baselines/b/BRIEF_BLOCK.md');
  const repro2 = reference(root2, 'baselines/b/REPRO.md');
  const p2 = path.join(root2, 'baselines/b/REPRO.md');
  put(root2, 'baselines/b/REPRO.md', fs.readFileSync(p2, 'utf8').replace('SIGNOFF: PENDING\n', 'SIGNOFF: PASS\n'));
  const pass2 = fs.readFileSync(p2, 'utf8');
  let t2 = mk(root2, 'tamp');
  t2 = transact(root2, 'tamp', t2.revision, cur => {
    cur.phase = 'awaiting_baseline';
    cur.baseline = { dir: 'baselines/b', id: 'job1', paperId: 'p1', refs: [bb2, { file: repro2.file, sha: '0'.repeat(64) }] };
  });
  const badConfirm = sha(t2.baseline.refs);
  assert.throws(() => controlTask(root2, 'tamp', 'reject', { revision: t2.revision, confirm: badConfirm, recover: true }),
    /EVIDENCE_CHANGED|发生变化/, '篡改指纹不能凭 recover=true 恢复');
  assert.equal(fs.readFileSync(p2, 'utf8'), pass2, '篡改证据拒绝时不得改写 REPRO');
  assert.equal(readTask(root2, 'tamp').baselineRejections, undefined);

  const clientSrc = fs.readFileSync(path.resolve(here, '../src/client/workflow.js'), 'utf8');
  assert.match(clientSrc, /recovery\?\{recover:true\}:undefined/);
  assert.match(clientSrc, /recovery\?'恢复拒绝并换选下一项'/);
  assert.match(clientSrc, /recovery\?'恢复验收基线并继续'/);
  assert.match(clientSrc, /busy\|\|\(!b\.valid&&!recovery\)/);
  assert.match(clientSrc, /篡改证据不允许/);
});

await test('B5 登记指标单位换算、百分点同义、方向/噪声/单位冲突与未登记 metric 正反例', () => {
  const body = (readout, judge) => [
    '假设：针对 ' + readout + ' 的候选，通过残差门控独立降低注意力分支计算量，同时保持验证集精度与全部对照条件不变。',
    '做法：固定其他全部设置，仅在相邻层加入可学习门控并在开发集运行配对实验。',
    '最小证伪实验：单次前向测相邻层特征相似度分布与计算量，约三十分钟内完成。',
    '预测：主读数改善至少 5%，同时验证集精度与约束保持稳定，不存在隐藏的数据泄漏或额外训练成本。',
    '主读数：' + readout,
    '判据：' + judge,
    '若失败说明什么：若相邻层余弦相似度中位数低于阈值则冗余机制假设不成立并需回退修改方案。',
  ].join('\n');
  const repro = (metric, paper, value) => [
    '# 自动复现记录 · p1', '## 0. 来源', 'paper', 'https://example.org/p1 · abc',
    '## 1. 环境', 'sha256:' + '1'.repeat(64) + ' · python3', '## 2. 数据与证据', 'data.json · abcdef123456', '作业 job1 · 1 项',
    '## 3. 关键指标', '| metric | 论文声称 | 我复现 | 容差 | 偏差 |', '| --- | --- | --- | --- | --- |',
    '| ' + metric + ' | ' + paper + ' | ' + value + ' | 1 | 0 |', '## 4. 人工验收', 'SIGNOFF: PASS', '',
  ].join('\n');
  const putBaseline = (root, field, unit, goal, value = '20') => {
    put(root, 'baselines/b/BRIEF_BLOCK.md',
      '实测复现主指标：' + field + ' = ' + value + ' ' + unit + '（原论文报告 25，复现偏差 ±5' + unit + '）\n'
      + '- 对照方法：固定随机种子并保持全部评测协议、样本切分、评分器与对照条件一致。\n'
      + '- 测量规则：' + field + ' 单位为 ' + unit + '，目标' + (goal === 'min' ? '最小化' : '最大化')
      + '，容差 ±10 ' + unit + '，使用独立样本与配对统计。\n'
      + '- 数据和协议：公开数据与固定命令复现，只允许改变研究假设中的单个因素，所有约束相同。\n'
      + '- 补充说明：本基线锚点用于自动拆单与盲审共享口径，确保后续候选与已验收基线指标保持一致。\n');
    put(root, 'baselines/b/REPRO.md', repro(field, 25, value));
    put(root, 'papers/cards/_pool.md', '# pool\n');
  };
  let seq = 0;
  const run = (metric, readout, judge, field, unit, goal) => {
    const root = tmp('b5case');
    const topic = 't' + (++seq);
    const id = 'job' + seq;
    putBaseline(root, metric?.field || field, metric?.unit || unit, metric?.goal || goal);
    put(root, 'ideas/' + topic + '/raw-k1.md', 'raw\n');
    const state = {
      id, topic, round: 1, target: { seconds: 60 }, metric: null,
      baseline: { dir: 'baselines/b', id: 'b1', ...(metric ? { metric } : {}) },
      literature: { pool: 'papers/cards/_pool.md' },
      proposals: [{ key: 'k1', title: '候选', body: body(readout, judge), source: 'ideas/' + topic + '/raw-k1.md', parent: null }],
      candidates: [],
    };
    return compileCandidates(root, state, { groups: [] });
  };
  const M = (field, unit, goal, threshold = 2, change = 'absolute') => ({ field, unit, goal, threshold, change, uncertainty: 'paired' });
  const accept = (metric, readout, judge, field, unit, goal) => {
    const r = run(metric, readout, judge, field, unit, goal);
    assert.equal(r.ids.length, 1, readout + ' | ' + judge + ' => ' + JSON.stringify(r.rejected));
    assert.equal(r.rejected.length, 0);
  };
  const reject = (metric, readout, judge, field, unit, goal, re) => {
    const r = run(metric, readout, judge, field, unit, goal);
    assert.equal(r.ids.length, 0, readout + ' | ' + judge + ' 必须拒绝');
    assert.ok(r.rejected.length > 0);
    assert.match(r.rejected.map(x => x.reason).join('；'), re);
  };

  // 登记 metric：绝对值、百分点同义、最小化与自定义单位正例
  accept(M('l2err', 'm', 'min', 0.01), 'l2err -0.02 m', '2σ=0.005 m', 'l2err', 'm', 'min');
  accept(M('top1acc', 'pp', 'max'), 'top1acc +2.5 pp', '2σ=1 pp', 'top1acc', 'pp', 'max');
  accept(M('top1acc', 'pp', 'max'), 'top1acc +2.5 pp', '2σ=1 百分点', 'top1acc', 'pp', 'max');
  accept(M('acc', 'pp', 'max'), 'acc +3.0 个百分点', '2σ=1 个百分点', 'acc', 'pp', 'max');
  accept(M('acc', 'pp', 'max', 2), 'acc +3.0 pp', '2σ=1 pp', 'acc', 'pp', 'max');
  accept(M('score', 'pts', 'min'), 'score -5.0 pts', '2σ=1 pts', 'score', 'pts', 'min');
  accept(M('score', 'BLEU', 'max'), 'score +5.0 BLEU', '2σ=1 BLEU', 'score', 'BLEU', 'max');
  // 登记 metric：反向、低于噪声/阈值、单位冲突、acc 缺 2σ 均拒绝
  reject(M('l2err', 'm', 'min', 0.01), 'l2err +0.02 m', '2σ=0.005 m', 'l2err', 'm', 'min', /方向相反/);
  reject(M('top1acc', 'pp', 'max'), 'top1acc -2.5 pp', '2σ=1 pp', 'top1acc', 'pp', 'max', /方向相反/);
  reject(M('top1acc', 'pp', 'max', 0.1), 'top1acc +0.5 pp', '2σ=1 pp', 'top1acc', 'pp', 'max', /噪声|2σ|改善/);
  reject(M('top1acc', 'pp', 'max'), 'top1acc +2.5 ms', '2σ=1 ms', 'top1acc', 'pp', 'max', /单位/);
  reject(M('acc', 'pp', 'max'), 'acc +3.0 pp', '无噪声', 'acc', 'pp', 'max', /2σ/);
  reject(M('score', 'BLEU', 'max'), 'score -5.0 BLEU', '2σ=1 BLEU', 'score', 'BLEU', 'max', /方向相反/);
  // 未登记 metric：保持 score/custom 单位，但拒绝反向与 acc 缺噪声
  accept(null, 'score +5.0 BLEU', '2σ=1 BLEU', 'score', 'BLEU', 'max');
  reject(null, 'score -5.0 BLEU', '2σ=1 BLEU', 'score', 'BLEU', 'max', /方向|下降|反向/);
  accept(null, 'acc +3.0 pp', '2σ=1 pp', 'acc', 'pp', 'max');
  reject(null, 'acc +3.0 pp', '无噪声', 'acc', 'pp', 'max', /2σ/);
  accept(null, 'latency -2 ms', '2σ=0.5 ms', 'latency', 'ms', 'min');
});

await test('A6 人工对账：只查询不派工、严格零用量证明、未知永久占用、终态真实结算与幂等', async () => {
  const mkJob = (root, topic) => transact(root, topic, undefined, st => {
    Object.assign(st, {
      schema: 1, id: 'task-' + topic, topic, revision: 0, createdAt: Date.now(), history: [],
      phase: 'preview', validationVersion, direction: '合成方向',
      limits: validateLimits({ modelCalls: 10, gpuHours: 1, wallMinutes: 35, rounds: 1 }),
      target: { kind: 'ssh', host: 'offline', workDir: '/x', image: 'sha256:' + '1'.repeat(64), devices: [0], seconds: 60, interpreter: 'node', assets: [], repositories: [], allowGithub: false, allowImagePull: false },
      workers: {}, metric: null, paperCount: 5, maxRepairs: 1, configRefs: [], policy: { topK: 1, minConfidence: 0.5 }, pricing: null,
      baseline: null, candidates: [], winners: [], holdouts: [], round: 0, rounds: [], sequence: 0, exclusions: [],
    });
    st.planSha = planDigest(st);
    authorize(st, st.planSha);
    reserve(st, '1-scout', { seconds: 60, gpus: 1 });
    st.pending.request = writeArtifact(root, jobDir(topic) + '/operations/' + st.pending.id + '.request.json',
      { channel: 'job', kind: 'scout', spec: { type: 'inspect' } });
    return st;
  }, { create: true });
  const verified = (root, topic) => {
    const report = verifyTask(root, readTask(root, topic));
    assert.equal(report.ok, true, JSON.stringify(report));
    return report;
  };
  const rejectsCode = (p, code) => assert.rejects(p, e => {
    assert.equal(e.code, code, e.message);
    return true;
  });

  // 零用量：错误作业/过期版本/错指纹/运行中/查询断线/驱动占用均拒绝；确认未提交后归零
  const rz = tmp('a6zero');
  const s = mkJob(rz, 'z');
  const id = s.pending.id;
  const base = { revision: s.revision, job: id, request: s.pending.request.sha, usage: 'zero', confirm: reconcileToken(s, s.pending, 'zero') };
  let queryCalls = 0;
  const missing = async req => {
    queryCalls++;
    assert.equal(req.action, 'query', '人工对账永不 submit');
    assert.equal(req.id, id);
    assert.equal(req.task, s.id);
    return { task: s.id, id, status: 'missing' };
  };
  await rejectsCode(reconcileTask(rz, 'z', { ...base, job: 'other' }, { executor: missing }), 'JOB_MISMATCH');
  await rejectsCode(reconcileTask(rz, 'z', { ...base, revision: s.revision - 1 }, { executor: missing }), 'STALE_TASK');
  await rejectsCode(reconcileTask(rz, 'z', { ...base, confirm: 'wrong' }, { executor: missing }), 'EVIDENCE_CHANGED');
  await rejectsCode(reconcileTask(rz, 'z', base, { executor: async () => ({ task: s.id, id, status: 'running' }) }), 'RECONCILE_UNSAFE');
  await rejectsCode(reconcileTask(rz, 'z', base, { executor: async () => { throw new Error('network lost'); } }), 'RECONCILE_UNSAFE');
  const zeroRejected = readTask(rz, 'z');
  assert.ok(zeroRejected.pending, '失败对账不得清空预留');
  assert.equal(zeroRejected.pending.request.sha, s.pending.request.sha, '失败对账不得改动原始请求证据');
  assert.equal(zeroRejected.receipts.length, 0);
  assert.equal(zeroRejected.holds, undefined);
  assert.equal(zeroRejected.reconciliations, undefined);
  assert.equal(remaining(zeroRejected).gpuMs, 3540000, '运行中拒绝结案后预算预留保持占用');
  assert.equal(verified(rz, 'z').ok, true);
  const lockFile = path.join(rz, jobDir('z'), 'driver.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const held = acquireExclusiveLock(lockFile);
  assert.equal(held.ok, true);
  try {
    await rejectsCode(reconcileTask(rz, 'z', base, { executor: missing }), 'DRIVER_BUSY');
  } finally {
    releaseExclusiveLock(lockFile, held.nonce);
  }
  assert.equal(queryCalls, 0);
  const zero = await reconcileTask(rz, 'z', base, { executor: missing });
  assert.equal(queryCalls, 1);
  assert.equal(zero.pending, null);
  assert.equal(zero.receipts.length, 0);
  assert.equal(zero.usage.gpuMs, 0);
  assert.equal(zero.reconciliations.length, 1);
  assert.equal(zero.reconciliations[0].mode, 'zero');
  assert.equal(zero.holds, undefined);
  assert.equal(remaining(zero).gpuMs, 3600000, '零用量应恢复全部预留');
  assert.equal(verified(rz, 'z').ok, true);
  const again = await reconcileTask(rz, 'z', base, { executor: async () => { throw new Error('must not query again'); } });
  assert.equal(again.revision, zero.revision);
  assert.equal(again.reconciliations.length, 1);
  await rejectsCode(reconcileTask(rz, 'z', { ...base, usage: 'unknown' }, { executor: missing }), 'ALREADY_SETTLED');
  await rejectsCode(reconcileTask(rz, 'z', { ...base, confirm: 'bad' }, { executor: missing }), 'EVIDENCE_CHANGED');
  assert.equal(queryCalls, 1);

  // 提交结果未知时即使查询 missing 也不允许按零用量结案
  const rsub = tmp('a6zsub');
  let sub = mkJob(rsub, 'zs');
  sub = transact(rsub, 'zs', sub.revision, cur => {
    cur.pending.submissionAttempted = true;
    cur.pending.submissionAttempts = 1;
  });
  await rejectsCode(reconcileTask(rsub, 'zs', {
    revision: sub.revision, job: sub.pending.id, request: sub.pending.request.sha, usage: 'zero',
    confirm: reconcileToken(sub, sub.pending, 'zero'),
  }, { executor: async () => ({ task: sub.id, id: sub.pending.id, status: 'missing' }) }), 'RECONCILE_UNSAFE');

  // 未知用量：本次查询明确返回 running 时拒绝结案，保留待结算、请求证据与预算
  const ru = tmp('a6unknown');
  const u = mkJob(ru, 'u');
  const uid = u.pending.id;
  const ubase = { revision: u.revision, job: uid, request: u.pending.request.sha, usage: 'unknown', confirm: reconcileToken(u, u.pending, 'unknown') };
  await rejectsCode(reconcileTask(ru, 'u', ubase, { executor: async () => ({ task: u.id, id: uid, status: 'running' }) }), 'RECONCILE_UNSAFE');
  const unknownRejected = readTask(ru, 'u');
  assert.equal(unknownRejected.pending?.id, uid, 'running 拒绝后须保留待结算作业');
  assert.equal(unknownRejected.pending.request.sha, u.pending.request.sha, 'running 拒绝后须保留原始请求证据');
  assert.equal(unknownRejected.receipts.length, 0);
  assert.equal(unknownRejected.usage.gpuMs, 0);
  assert.equal(unknownRejected.holds, undefined, 'running 拒绝后不得新建永久占用');
  assert.equal(unknownRejected.reconciliations, undefined, 'running 拒绝后不得写人工结案记录');
  assert.equal(remaining(unknownRejected).gpuMs, 3540000, 'running 拒绝后预算预留保持占用');
  assert.equal(verified(ru, 'u').ok, true);

  // 曾运行但当前失联：本次查询查不到结果时仍可 unknown 保守关闭并永久占用，重复操作不二次结算
  transact(ru, 'u', undefined, cur => {
    cur.pending.submissionAttempted = true;
    cur.pending.submissionAttempts = 1;
    cur.pending.submittedEvidence = true;
    cur.pending.observedRunning = true;
    cur.pending.lastStatus = 'running';
  });
  const ulive = readTask(ru, 'u');
  const ubase2 = { ...ubase, revision: ulive.revision, confirm: reconcileToken(ulive, ulive.pending, 'unknown') };
  let unknownQueries = 0;
  const unknownMissing = async () => {
    unknownQueries++;
    return { task: u.id, id: uid, status: 'missing' };
  };
  const unknown = await reconcileTask(ru, 'u', ubase2, { executor: unknownMissing });
  assert.equal(unknownQueries, 1);
  assert.equal(unknown.pending, null);
  assert.equal(unknown.receipts.length, 0);
  assert.equal(unknown.usage.gpuMs, 0);
  assert.equal(unknown.reconciliations.length, 1);
  assert.equal(unknown.reconciliations[0].mode, 'unknown');
  assert.equal(unknown.reconciliations[0].evidence.query.status, 'missing');
  assert.equal(unknown.holds.length, 1);
  assert.equal(unknown.holds[0].jobId, uid);
  assert.equal(unknown.holds[0].gpuMs, 60000);
  assert.equal(remaining(unknown).gpuMs, 3540000, '未知用量应永久扣减卡时');
  assert.equal(verified(ru, 'u').ok, true);
  assert.equal(summary(ru, unknown).holds.length, 1);
  assert.equal(summary(ru, unknown).reconciliations.length, 1);
  const unknownAgain = await reconcileTask(ru, 'u', ubase2, { executor: async () => { throw new Error('must not query again'); } });
  assert.equal(unknownAgain.revision, unknown.revision);
  assert.equal(unknownAgain.reconciliations.length, 1);
  assert.equal(unknownAgain.holds.length, 1);
  assert.equal(remaining(unknownAgain).gpuMs, 3540000);
  const lateProjection = await reconcileTask(ru, 'u', ubase2, { executor: async () => ({ task: u.id, id: uid, status: 'failed', elapsedMs: 9000 }) });
  assert.equal(lateProjection.receipts.length, 0, '人工结案后迟到终态不得二次写入回执');
  assert.equal(lateProjection.holds.length, 1);
  assert.equal(lateProjection.reconciliations.length, 1);
  assert.equal(remaining(lateProjection).gpuMs, 3540000);
  await rejectsCode(reconcileTask(ru, 'u', { ...ubase2, usage: 'zero', confirm: 'zero' }, { executor: missing }), 'ALREADY_SETTLED');

  // 运行中反例（独立任务）：zero/unknown 均拒绝；随后取得同编号真实终态按原回执结算一次
  const rr = tmp('a6running');
  const r = mkJob(rr, 'run');
  const rid = r.pending.id;
  const rbase = { revision: r.revision, job: rid, request: r.pending.request.sha, usage: 'unknown', confirm: reconcileToken(r, r.pending, 'unknown') };
  const rzero = { ...rbase, usage: 'zero', confirm: reconcileToken(r, r.pending, 'zero') };
  assert.equal(remaining(r).gpuMs, 3540000, '预留后应剩 3540000 GPU 毫秒');
  await rejectsCode(reconcileTask(rr, 'run', rbase, { executor: async () => ({ task: r.id, id: rid, status: 'running' }) }), 'RECONCILE_UNSAFE');
  await rejectsCode(reconcileTask(rr, 'run', rzero, { executor: async () => ({ task: r.id, id: rid, status: 'running' }) }), 'RECONCILE_UNSAFE');
  const runRejected = readTask(rr, 'run');
  assert.equal(runRejected.pending?.id, rid, 'running 拒绝后两种方式均须保留 pending');
  assert.equal(runRejected.pending.request.sha, r.pending.request.sha);
  assert.equal(runRejected.receipts.length, 0);
  assert.equal(runRejected.usage.gpuMs, 0);
  assert.equal(runRejected.holds, undefined);
  assert.equal(runRejected.reconciliations, undefined);
  assert.equal(remaining(runRejected).gpuMs, 3540000, 'running 拒绝后预算仍被原预留占用');
  assert.equal(verified(rr, 'run').ok, true);
  const runTerminal = await reconcileTask(rr, 'run', rbase, {
    executor: async () => ({ task: r.id, id: rid, status: 'failed', elapsedMs: 25000, error: '运行后失败回执' }),
  });
  assert.equal(runTerminal.pending, null);
  assert.equal(runTerminal.receipts.length, 1);
  assert.equal(runTerminal.receipts[0].id, rid);
  assert.equal(runTerminal.receipts[0].elapsedMs, 25000);
  assert.equal(runTerminal.receipts[0].gpuMs, 25000);
  assert.equal(runTerminal.usage.gpuMs, 25000);
  assert.equal(runTerminal.reconciliations, undefined, '取得真实终态不得写入人工结案记录');
  assert.equal(runTerminal.holds, undefined, '取得真实终态不得新建永久占用');
  assert.equal(remaining(runTerminal).gpuMs, 3575000, '真实结算后应剩 3575000 GPU 毫秒');
  assert.equal(verified(rr, 'run').ok, true);
  await rejectsCode(reconcileTask(rr, 'run', { ...rbase, revision: runTerminal.revision, confirm: 'any' }, { executor: missing }), 'ALREADY_SETTLED');
  const runRepeat = readTask(rr, 'run');
  assert.equal(runRepeat.receipts.length, 1, '重复操作不得二次结算');
  assert.equal(runRepeat.usage.gpuMs, 25000);
  assert.equal(runRepeat.holds, undefined);
  assert.equal(runRepeat.reconciliations, undefined);
  assert.equal(remaining(runRepeat).gpuMs, 3575000);
  assert.equal(verified(rr, 'run').ok, true);

  // 未知用量：查询异常仍可保守结案并永久占用
  const rue = tmp('a6uerr');
  const ue = mkJob(rue, 'ue');
  const uebase = { revision: ue.revision, job: ue.pending.id, request: ue.pending.request.sha, usage: 'unknown', confirm: reconcileToken(ue, ue.pending, 'unknown') };
  const unknownErr = await reconcileTask(rue, 'ue', uebase, { executor: async () => { throw new Error('query timeout'); } });
  assert.equal(unknownErr.pending, null);
  assert.equal(unknownErr.receipts.length, 0);
  assert.equal(unknownErr.holds.length, 1);
  assert.equal(unknownErr.holds[0].gpuMs, 60000);
  assert.equal(unknownErr.reconciliations[0].evidence.queryError, true);
  assert.equal(remaining(unknownErr).gpuMs, 3540000);
  assert.equal(verified(rue, 'ue').ok, true);

  // 查询到终态：忽略人工 usage，按真实耗时结算一次；错误编号/耗时不明拒绝
  const rt = tmp('a6term');
  const t = mkJob(rt, 'term');
  const tid = t.pending.id;
  const tbase = { revision: t.revision, job: tid, request: t.pending.request.sha, usage: 'unknown', confirm: reconcileToken(t, t.pending, 'unknown') };
  await rejectsCode(reconcileTask(rt, 'term', tbase, { executor: async () => ({ task: t.id, id: 'wrong', status: 'failed', elapsedMs: 0 }) }), 'JOB_MISMATCH');
  await rejectsCode(reconcileTask(rt, 'term', tbase, { executor: async () => ({ task: t.id, id: tid, status: 'failed' }) }), 'JOB_MISMATCH');
  assert.ok(readTask(rt, 'term').pending);
  const terminal = await reconcileTask(rt, 'term', tbase, {
    executor: async () => ({ task: t.id, id: tid, status: 'failed', elapsedMs: 1234, error: '迟到失败回执' }),
  });
  assert.equal(terminal.pending, null);
  assert.equal(terminal.receipts.length, 1);
  assert.equal(terminal.receipts[0].elapsedMs, 1234);
  assert.equal(terminal.receipts[0].gpuMs, 1234);
  assert.equal(terminal.usage.gpuMs, 1234);
  assert.equal(terminal.reconciliations, undefined);
  assert.equal(terminal.holds, undefined);
  assert.equal(verified(rt, 'term').ok, true);
  await rejectsCode(reconcileTask(rt, 'term', { ...tbase, revision: terminal.revision, confirm: 'any' }, { executor: missing }), 'ALREADY_SETTLED');

  // 服务入口：reconcile 仅人工对账，不触发后台 drive
  const rf = tmp('a6flow');
  const f = mkJob(rf, 'flow');
  let flowQueries = 0;
  const out = await workflowRequest(rf, {
    op: 'reconcile', topic: 'flow', revision: f.revision, job: f.pending.id, request: f.pending.request.sha,
    usage: 'zero', confirm: reconcileToken(f, f.pending, 'zero'),
  }, { executor: async req => { flowQueries++; assert.equal(req.action, 'query'); return { task: f.id, id: f.pending.id, status: 'missing' }; } });
  assert.equal(flowQueries, 1);
  assert.equal(out.driverActive, false);
  assert.equal(out.pending, null);
  assert.equal(readTask(rf, 'flow').pending, null);
});

console.log(`repair2 selftest passed: ${count} groups`);
