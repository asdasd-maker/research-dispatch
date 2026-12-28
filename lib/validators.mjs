// 纯 Node 内置校验、课题汇总与轻量执行组件（零第三方依赖，Node >= 20）。
//
// 提供独立运行与全链路闭环所需的七项核心能力：
//   1. checkAnchor         —— 基线锚点（REPRO.md 复现值与人工签字）校验
//   2. extractCardVerdict  —— 仅从卡片最后一个 YAML 块做结构化解析提取 verdict
//   3. checkCardFile       —— 评审卡片结构、分值类型、反占位符与尾部散文校验
//   4. scanPendingVerdicts —— 待裁决 / 未汇总 / 无产出 / 未派工孤儿单 / 证据漂移扫描（支持多课题）
//   5. summarizeTopic      —— 跨工单横向对比 Markdown 总表生成（_summary.md）
//   6. maskSecrets         —— 错误日志与诊断文本中的 API 密钥脱敏
//   7. apiChatCompletion   —— 基于原生 fetch 的 OpenAI 兼容 /chat/completions 调用
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {checkGo} from './auto/proof.mjs';
import {usageRecord} from './auto/billing.mjs';
import {redactSecrets, isCredentialKey, safeCredentialValue} from './redact.mjs';
import {taskForTopic, evidenceId, evidenceValid, sha} from './auto/store.mjs';

const DIMS = ['novelty', 'feasibility', 'baseline_fit', 'impl_cost', 'expected_gain'];
const VERDICTS = new Set(['go', 'revise', 'kill']);
const PLACEHOLDERS = new Set([
  'todo', 'tbd', 'n/a', 'na', 'none', 'null', '同上', '同前', '略', '无',
  '-', '?', '待补', '待定', '占位',
]);
const PUNCT_RE = /[\s\-—_.,，。:：;；/\\|()（）[\]【】*、…！!?？~]+/g;
const RESERVED_IDEAS_SUBDIRS = new Set(['briefs', 'cards', 'archive', 'stale', 'rejected', '.superseded']);

// ── 1. 敏感凭据脱敏 ─────────────────────────────────────────────────────────
export function maskSecrets(text) {
  return redactSecrets(text, '[REDACTED]');
}

// ── 路径边界校验（大小写盘符兼容 + 逐段 lstat 防悬空/仓外软链与目录联接越界）──────
export function isInsideRoot(rootDir, targetPath) {
  const base = path.resolve(String(rootDir || '.'));
  const target = path.resolve(targetPath);
  const trailingSepRe = process.platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  const norm = (p) => {
    const clean = path.resolve(p).replace(trailingSepRe, '');
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  const nb = norm(base);
  const nt = norm(target);
  if (nt !== nb && !nt.startsWith(nb + path.sep)) return false;

  // 逐段 lstat 校验：无论已存在节点还是悬空软链，指向仓外或不可解析目标一律拒绝
  let baseExists = false;
  try {
    fs.lstatSync(base);
    baseExists = true;
  } catch (e) {
    if (e && e.code !== 'ENOENT') return false;
  }
  if (baseExists) {
    let realBase;
    try {
      realBase = norm(fs.realpathSync(base));
    } catch {
      return false;
    }
    const rel = path.relative(base, target);
    const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
    const parts = rel ? rel.split(sepRe).filter(Boolean) : [];
    let cur = base;
    let lastVerifiedAncestor = realBase;
    for (const part of parts) {
      if (part === '.' || part === '..') return false;
      const next = path.join(cur, part);
      let lst;
      try {
        lst = fs.lstatSync(next);
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
          if (lastVerifiedAncestor !== realBase && !lastVerifiedAncestor.startsWith(realBase + path.sep)) {
            return false;
          }
          break;
        }
        return false;
      }
      cur = next;
      if (lst.isSymbolicLink()) {
        // 悬空软链（realpathSync 抛 ENOENT）或解析到仓外的软链一律拦截
        try {
          const rp = norm(fs.realpathSync(cur));
          if (rp !== realBase && !rp.startsWith(realBase + path.sep)) return false;
          lastVerifiedAncestor = rp;
        } catch {
          return false;
        }
      } else {
        try {
          const rp = norm(fs.realpathSync(cur));
          if (rp !== realBase && !rp.startsWith(realBase + path.sep)) return false;
          lastVerifiedAncestor = rp;
        } catch (e) {
          // 瞬态普通文件（如并发进程刚释放的 .lock）在 lstatSync 与 realpathSync 之间被移除，不属于符号链接逃逸
          if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) break;
          return false;
        }
      }
    }
  }
  return true;
}

// ── 仓内受限文件读取（统一 realpath 校验 + 可选字节上限，防软链越界）──────────
export function readFileInsideRoot(rootDir, targetPath, { maxBytes = 0, encoding = 'utf8' } = {}) {
  const base = path.resolve(String(rootDir || '.'));
  const target = path.isAbsolute(String(targetPath || ''))
    ? path.resolve(String(targetPath))
    : path.resolve(base, String(targetPath || ''));
  if (!isInsideRoot(base, target)) {
    return { ok: false, code: 'OUTSIDE_ROOT', error: '路径越出仓库根目录：' + targetPath };
  }
  let realBase;
  let realTarget;
  try {
    realBase = fs.realpathSync(base);
    realTarget = fs.realpathSync(target);
  } catch (e) {
    return {
      ok: false,
      code: (e && e.code) || 'ENOENT',
      error: '无法解析真实路径：' + ((e && e.message) || e),
    };
  }
  const trailingSepRe = process.platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  const norm = (p) => {
    const clean = path.resolve(p).replace(trailingSepRe, '');
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  const nb = norm(realBase);
  const nt = norm(realTarget);
  if (nt !== nb && !nt.startsWith(nb + path.sep)) {
    return { ok: false, code: 'SYMLINK_ESCAPE', error: '真实路径越出仓库根目录：' + targetPath };
  }
  let st;
  try {
    st = fs.statSync(realTarget);
  } catch (e) {
    return { ok: false, code: (e && e.code) || 'EIO', error: '读取文件状态失败：' + ((e && e.message) || e) };
  }
  if (!st.isFile()) {
    return { ok: false, code: 'NOT_FILE', error: '目标不是普通文件：' + targetPath };
  }
  try {
    let buf;
    if (maxBytes > 0 && st.size > maxBytes) {
      const fd = fs.openSync(realTarget, 'r');
      try {
        buf = Buffer.allocUnsafe(maxBytes);
        const n = fs.readSync(fd, buf, 0, maxBytes, 0);
        buf = buf.subarray(0, n);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      buf = fs.readFileSync(realTarget);
    }
    return {
      ok: true,
      realPath: realTarget,
      size: st.size,
      truncated: maxBytes > 0 && st.size > maxBytes,
      buf,
      text: encoding ? buf.toString(encoding) : null,
    };
  } catch (e) {
    return { ok: false, code: (e && e.code) || 'EIO', error: '读取文件失败：' + ((e && e.message) || e) };
  }
}

function parseNums(s) {
  const m = String(s || '').match(/-?\d+(?:\.\d+)?/g);
  return m ? m.map(Number).filter(Number.isFinite) : [];
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── 2. 锚点校验（对齐 anchor_check 退出码契约：0 通过 / 1 未签字或数值不符 / 2 越界或格式损坏 / 4 缺失）──
// Extract only the measured/reproduced field for a metric from BRIEF_BLOCK.
// Paper values, deviations, sample counts and noise lines are never fallbacks.
function normalizeMetricLabel(value) {
  return String(value || '').replace(/[`*]/g, '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '').toLowerCase();
}

function extractMeasuredBriefCandidates(bbText, metric) {
  const normalized = normalizeMetricLabel(metric);
  if (!normalized) return { values: [], ambiguous: false };
  const pat = [...normalized].map(escapeRegExp).join('\\s*');
  const re = new RegExp('(?<![A-Za-z0-9_])\\s*[\x60*]*\\s*' + pat + '\\s*[\x60*]*\\s*(?![A-Za-z0-9_])', 'gi');
  const afterMarkRe = /(?:实测(?:复现)?|已验收|我复现|复现值|复现结果|复现主指标|measured|mine)/i;
  const paperBeforeRe = /(?:原论文|论文(?:报告|值)?|paper|参考文献)/i;
  const sepRe = /^\s*[\x60*]*\s*(?:[（(][^）)]*[）)])?\s*[\x60*]*\s*(?:->|[|:：=])[ \t]*/;
  const leadValueRe = /^\s*[\x60*]*\s*(?:≈|~)?\s*(-?\d+(?:\.\d+)?)/;
  const values = [];
  // Each clause carries its own local label: a paper value earlier on the
  // same line must not hide a reproduced value later in that line.
  for (const line of String(bbText || '').split(/\r?\n/)) {
    for (const clause of line.split(/[，,；;。]/)) {
      re.lastIndex = 0;
      for (let m = re.exec(clause); m; m = re.exec(clause)) {
        const before = clause.slice(0, m.index);
        const after = clause.slice(m.index + m[0].length);
        const hadBefore = afterMarkRe.test(before);
        const markAfter = after.match(afterMarkRe);
        const paperBefore = paperBeforeRe.test(before);
        const sep = after.match(sepRe);
        if (paperBefore && !hadBefore) continue;
        if (!hadBefore && !markAfter && !sep) continue;
        let seg;
        if (sep) seg = after.slice(sep[0].length);
        else if (!hadBefore && markAfter) seg = after.slice(markAfter.index + markAfter[0].length);
        else seg = after;
        const lead = seg.match(leadValueRe);
        if (!lead) continue;
        const n = Number(lead[1]);
        if (Number.isFinite(n)) values.push(n);
      }
    }
  }
  const uniq = [];
  for (const v of values) if (!uniq.some(x => Math.abs(x - v) <= 1e-9)) uniq.push(v);
  return { values: uniq, ambiguous: uniq.length > 1 };
}

export function checkAnchor(rootDir, anchorRel, { briefId = '', calibration = false, reproTextOverride = null } = {}) {
  if (calibration && /^(?:smoke|calib)_/.test(String(briefId || ''))) {
    return {
      ok: true,
      rc: 0,
      stdout: '== [calibration] smoke 工单豁免锚点签字检查\n',
      stderr: '',
    };
  }

  const rawRel = String(anchorRel ?? '').trim();
  if (!rawRel || rawRel === 'none') {
    return {
      ok: true,
      rc: 0,
      stdout: '== 无锚点独立工单\n',
      stderr: '',
    };
  }

  const base = path.resolve(String(rootDir || '.'));
  if (path.isAbsolute(rawRel) && !isInsideRoot(base, rawRel)) {
    const msg = '!! 锚点路径越出仓库根：' + rawRel + '\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }

  const directDir = path.resolve(base, rawRel);
  if (!isInsideRoot(base, directDir)) {
    const msg = '!! 锚点路径越出仓库根：' + rawRel + '\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }

  let anchorDir = directDir;
  if (!fs.existsSync(anchorDir) && !/^baselines[\\/]/i.test(rawRel)) {
    const alt = path.resolve(base, 'baselines', rawRel);
    if (isInsideRoot(base, alt) && fs.existsSync(alt)) anchorDir = alt;
  }
  if (!isInsideRoot(base, anchorDir)) {
    const msg = '!! 锚点路径越出仓库根：' + rawRel + '\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }

  let dirStat = null;
  try {
    dirStat = fs.statSync(anchorDir);
  } catch {
    dirStat = null;
  }
  if (!dirStat || !dirStat.isDirectory()) {
    const msg = '!! ' + rawRel + ' 不存在 —— 锚点路径写错或被截断，不是"还没复现"\n';
    return { ok: false, rc: 4, stdout: msg, stderr: msg };
  }

  const reproPath = path.join(anchorDir, 'REPRO.md');
  if (!isInsideRoot(base, reproPath)) {
    const msg = '!! REPRO.md 软链越出仓库根：' + rawRel + '\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }
  const reproRead = readFileInsideRoot(base, reproPath);
  if (!reproRead.ok) {
    if (reproRead.code === 'ENOENT' || reproRead.code === 'NOT_FILE') {
      const msg = '!! 找不到 ' + rawRel + '/REPRO.md —— 这个 baseline 还没复现证据，不能当锚点\n';
      return { ok: false, rc: 4, stdout: msg, stderr: msg };
    }
    const msg = '!! 无法读取 ' + rawRel + '/REPRO.md：' + reproRead.error + '\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }
  const reproText = typeof reproTextOverride === 'string' ? reproTextOverride.replace(/\r\n/g, '\n') : reproRead.text;

  const lines = reproText.split(/\r?\n/);
  let s3Start = -1;
  let s4Start = -1;
  let s4End = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (s3Start < 0 && /^##\s*(?:§\s*)?3(?:\.|\b)/.test(lines[i])) s3Start = i;
    else if (s3Start >= 0 && s4Start < 0 && /^##\s*(?:§\s*)?4(?:\.|\b)/.test(lines[i])) s4Start = i;
    else if (s4Start >= 0 && i > s4Start && /^#{1,2}\s+/.test(lines[i])) {
      s4End = i;
      break;
    }
  }
  if (s3Start < 0) {
    const msg = '!! ' + rawRel + '/REPRO.md 格式损坏：缺少 "## 3." 关键指标章节\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }

  const s3Lines = lines.slice(s3Start, s4Start >= 0 ? s4Start : lines.length);
  let headerParsed = false;
  let mineCol = -1;
  let dupMineCol = false;
  let tolCol = -1;
  const pairs = [];

  for (const rawLine of s3Lines) {
    if (!/^\s*\|/.test(rawLine)) continue;
    const cells = rawLine.split('|');
    if (!headerParsed) {
      for (let i = 0; i < cells.length; i++) {
        const key = cells[i].replace(/[\s\u3000]+/g, '');
        if (key === '我复现') {
          if (mineCol >= 0) dupMineCol = true;
          else mineCol = i;
        }
        if (key === '容差') tolCol = i;
      }
      headerParsed = true;
      continue;
    }
    if (rawLine.replace(/[|:\s-]+/g, '') === '') continue;
    const metric = (cells[1] || '').replace(/[\s\u3000]+/g, '');
    if (!metric || metric.toLowerCase() === 'metric') continue;
    const mine = mineCol >= 0 ? (cells[mineCol] || '').replace(/[\s\u3000]+/g, '') : '';
    const tol = tolCol >= 0 ? (cells[tolCol] || '').replace(/[\s\u3000]+/g, '') : '';
    pairs.push({ metric, mine, tol });
  }

  if (!headerParsed || mineCol < 0) {
    const msg = '!! ' + rawRel + '/REPRO.md 格式损坏：§3 缺少包含「我复现」列的指标表格\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }
  if (dupMineCol) {
    const msg = '!! ' + rawRel + '/REPRO.md 格式损坏：§3 表头存在重复的「我复现」列\n';
    return { ok: false, rc: 2, stdout: msg, stderr: msg };
  }

  const numericPairs = pairs.filter((p) => /\d/.test(p.mine) && parseNums(p.mine).length > 0);
  if (numericPairs.length === 0) {
    const msg = '!! ' + rawRel + '/REPRO.md §3 的「我复现」列没有任何数值 —— 尚未完成基线复现\n';
    return { ok: false, rc: 1, stdout: msg, stderr: msg };
  }

  if (s4Start < 0) {
    const msg = '!! ' + rawRel + '/REPRO.md 缺少 §4 签字段 —— 未签字的基线不得用于评审\n';
    return { ok: false, rc: 1, stdout: msg, stderr: msg };
  }
  const signoffSlice = lines.slice(s4Start, s4End).join('\n');
  if (!/^[ \t]*SIGNOFF:[ \t]*PASS(?:\b|\s|$)/m.test(signoffSlice)) {
    const msg = '!! ' + rawRel + '/REPRO.md §4 未见 "SIGNOFF: PASS" —— 未签字的基线不得用于评审\n';
    return { ok: false, rc: 1, stdout: msg, stderr: msg };
  }

  // 若存在 BRIEF_BLOCK.md，通过统一安全入口校验其真实路径仍在仓内并单次读取，再核对指标复现值与容差一致性
  const bbPath = path.join(anchorDir, 'BRIEF_BLOCK.md');
  if (fs.existsSync(bbPath)) {
    const bbRead = readFileInsideRoot(base, bbPath);
    if (!bbRead.ok) {
      const msg = '!! ' + rawRel + '/BRIEF_BLOCK.md 读取失败或指向仓库外部：' + bbRead.error + '\n';
      return { ok: false, rc: 2, stdout: msg, stderr: msg };
    }
    const bbText = bbRead.text;
    const bbLines = bbText.split(/\r?\n/);
    for (const p of numericPairs) {
      const val = parseNums(p.mine)[0];
      const tolNums = parseNums(p.tol);
      const tolerance = tolNums.length > 0 ? Math.abs(tolNums[0]) : 1e-9;
      const candidates = extractMeasuredBriefCandidates(bbText, p.metric);
      if (candidates.ambiguous) {
        const msg = '!! BRIEF_BLOCK.md 的字段「' + p.metric + '」存在多个候选实测值（' + candidates.values.join('、') + '），无法判定实测复现值；请核对该指标的实测字段与单位\n';
        return { ok: false, rc: 1, stdout: msg, stderr: msg };
      }
      const measured = candidates.values[0];
      if (measured === undefined || Math.abs(measured - val) > tolerance + 1e-12) {
        const detail = measured === undefined
          ? '未在 BRIEF_BLOCK.md 找到字段「' + p.metric + '」的明确实测复现字段（已排除论文值/偏差/样本数/噪声线）'
          : '字段「' + p.metric + '」实测复现值 ' + measured + ' 与 REPRO.md 复现值 ' + val + ' 不一致（容差 ' + tolerance + '）';
        const msg = '!! BRIEF_BLOCK.md 与 REPRO.md 的锚点数值不一致：' + detail + '；请核对实测字段与单位\n';
        return { ok: false, rc: 1, stdout: msg, stderr: msg };
      }
    }
  }

  return {
    ok: true,
    rc: 0,
    stdout: '✓ ' + rawRel + ' 锚点就绪：REPRO.md §3 有复现值、§4 已签字\n',
    stderr: '',
  };
}

// ── 纯 Node 严谨 YAML 子集解析器（支持常规映射、单双引号、# 注释、|/> 块标量、列表、流式 {} / []）──
function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'" && raw[i + 1] === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{' || ch === '[') { depth++; continue; }
    if (ch === '}' || ch === ']') { if (depth > 0) depth--; continue; }
    if (ch === '#' && depth === 0 && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  if (inSingle || inDouble) throw new SyntaxError('YAML 字符串引号未闭合');
  if (depth !== 0) throw new SyntaxError('YAML 流式括号未闭合');
  return raw.trimEnd();
}

function unquoteDouble(inner) {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') { out += ch; continue; }
    i++;
    if (i >= inner.length) throw new SyntaxError('YAML 转义序列不完整');
    const esc = inner[i];
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === '"') out += '"';
    else if (esc === '\\') out += '\\';
    else if (esc === '/') out += '/';
    else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(inner.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(inner.slice(i + 1, i + 5), 16));
      i += 4;
    } else out += esc;
  }
  return out;
}

function splitTopLevel(text, sepChar) {
  const parts = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{' || ch === '[') { depth++; continue; }
    if (ch === '}' || ch === ']') {
      depth--;
      if (depth < 0) throw new SyntaxError('YAML 括号不匹配');
      continue;
    }
    if (ch === sepChar && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (inSingle || inDouble) throw new SyntaxError('YAML 引号未闭合');
  if (depth !== 0) throw new SyntaxError('YAML 流式结构未闭合');
  parts.push(text.slice(start));
  return parts;
}

function findMappingColon(line, allowCompact = false) {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'" && line[i + 1] === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{' || ch === '[') { depth++; continue; }
    if (ch === '}' || ch === ']') { if (depth > 0) depth--; continue; }
    if (ch === ':' && depth === 0) {
      const next = line[i + 1];
      if (next === undefined || /\s/.test(next) || (allowCompact && !/[/:\\]/.test(next))) {
        return i;
      }
    }
  }
  return -1;
}

function parseKeyToken(rawKey) {
  const k = rawKey.trim();
  if (!k) throw new SyntaxError('YAML 映射键名为空');
  if (k.startsWith('"') && k.endsWith('"') && k.length >= 2) return unquoteDouble(k.slice(1, -1));
  if (k.startsWith("'") && k.endsWith("'") && k.length >= 2) return k.slice(1, -1).replace(/''/g, "'");
  return k;
}

function parseFlowMapping(inner) {
  const obj = {};
  const trimmed = inner.trim();
  if (!trimmed) return obj;
  const entries = splitTopLevel(trimmed, ',');
  for (const rawEntry of entries) {
    const entry = stripInlineComment(rawEntry).trim();
    if (!entry) continue;
    const colonIdx = findMappingColon(entry, true);
    if (colonIdx < 0) throw new SyntaxError('YAML 流式映射缺少冒号: ' + entry);
    const key = parseKeyToken(entry.slice(0, colonIdx));
    const valStr = entry.slice(colonIdx + 1).trim();
    obj[key] = parseInlineValue(valStr);
  }
  return obj;
}

function parseFlowSequence(inner) {
  const arr = [];
  const trimmed = inner.trim();
  if (!trimmed) return arr;
  const items = splitTopLevel(trimmed, ',');
  for (const rawItem of items) {
    const item = stripInlineComment(rawItem).trim();
    if (!item && items.length > 1 && rawItem.trim() === '') continue;
    arr.push(parseInlineValue(item));
  }
  return arr;
}

function parseInlineValue(rawVal) {
  const cleaned = stripInlineComment(rawVal).trim();
  if (cleaned === '' || /^(?:null|~)$/i.test(cleaned)) return null;
  if (cleaned.startsWith('{')) {
    if (!cleaned.endsWith('}')) throw new SyntaxError('YAML 流式对象未闭合');
    return parseFlowMapping(cleaned.slice(1, -1));
  }
  if (cleaned.startsWith('[')) {
    if (!cleaned.endsWith(']')) throw new SyntaxError('YAML 流式数组未闭合');
    return parseFlowSequence(cleaned.slice(1, -1));
  }
  if (cleaned.startsWith('"')) {
    if (cleaned.length < 2 || !cleaned.endsWith('"')) throw new SyntaxError('YAML 双引号未闭合');
    return unquoteDouble(cleaned.slice(1, -1));
  }
  if (cleaned.startsWith("'")) {
    if (cleaned.length < 2 || !cleaned.endsWith("'")) throw new SyntaxError('YAML 单引号未闭合');
    return cleaned.slice(1, -1).replace(/''/g, "'");
  }
  if (/^(?:true|yes|on)$/i.test(cleaned)) return true;
  if (/^(?:false|no|off)$/i.test(cleaned)) return false;
  if (/^-?(?:0|[1-9]\d*)$/.test(cleaned)) {
    const n = Number(cleaned);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?(?:(?:0|[1-9]\d*)\.\d+|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned) || /^-?(?:0|[1-9]\d*)[eE][+-]?\d+$/.test(cleaned)) {
    const f = Number(cleaned);
    if (Number.isFinite(f)) return f;
  }
  return cleaned;
}

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  if (line[n] === '\t') throw new SyntaxError('YAML 缩进不允许使用 Tab 字符');
  return n;
}

function isIgnorableLine(line) {
  const t = line.trim();
  return t === '' || t.startsWith('#');
}

function nextMeaningfulIdx(lines, fromIdx) {
  let i = fromIdx;
  while (i < lines.length && isIgnorableLine(lines[i])) i++;
  return i;
}

// 若流式 { 或 [ 跨越多行，合并直到括号闭合
function consumeMultilineFlow(lines, startIdx, initialText) {
  let combined = stripInlineComment(initialText);
  let idx = startIdx;
  const checkBalanced = (s) => {
    let inS = false;
    let inD = false;
    let d = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inS) { if (ch === "'" && s[i + 1] === "'") { i++; continue; } if (ch === "'") inS = false; continue; }
      if (inD) { if (ch === '\\') { i++; continue; } if (ch === '"') inD = false; continue; }
      if (ch === "'") { inS = true; continue; }
      if (ch === '"') { inD = true; continue; }
      if (ch === '{' || ch === '[') d++;
      else if (ch === '}' || ch === ']') d--;
    }
    return !inS && !inD && d === 0;
  };
  while (!checkBalanced(combined)) {
    idx++;
    if (idx >= lines.length) throw new SyntaxError('跨行流式 YAML 结构未闭合');
    if (isIgnorableLine(lines[idx])) continue;
    combined += ' ' + stripInlineComment(lines[idx].trim());
  }
  return { value: parseInlineValue(combined), nextIdx: idx + 1 };
}

function parseBlockScalar(lines, startIdx, parentIndent, header) {
  const m = header.match(/^([|>])(?:([+-])(\d+)?|(\d+)?([+-])?)\s*(?:#.*)?$/);
  if (!m) throw new SyntaxError('非法的块标量头: ' + header);
  const style = m[1];
  const chomp = m[2] || m[5] || '';
  const explicitIndent = m[3] || m[4] ? Number(m[3] || m[4]) : 0;

  const rawChunk = [];
  let idx = startIdx;
  let contentIndent = explicitIndent > 0 ? parentIndent + explicitIndent : -1;

  while (idx < lines.length) {
    const line = lines[idx];
    if (line.trim() === '') {
      rawChunk.push({ empty: true, raw: line });
      idx++;
      continue;
    }
    const ind = indentOf(line);
    if (ind <= parentIndent) break;
    if (contentIndent < 0) contentIndent = ind;
    if (ind < contentIndent) break;
    rawChunk.push({ empty: false, text: line.slice(contentIndent) });
    idx++;
  }

  if (contentIndent < 0) return { value: '', nextIdx: idx };
  const stripped = rawChunk.map((item) => (item.empty ? '' : item.text));
  let trailingEmpty = 0;
  while (stripped.length > 0 && stripped[stripped.length - 1] === '') {
    stripped.pop();
    trailingEmpty++;
  }

  let body = '';
  if (style === '|') {
    body = stripped.join('\n');
  } else {
    const parts = [];
    for (let i = 0; i < stripped.length; i++) {
      const cur = stripped[i];
      if (cur === '') {
        parts.push('\n');
      } else if (parts.length === 0 || parts[parts.length - 1] === '\n') {
        parts.push(cur);
      } else {
        parts.push(' ' + cur);
      }
    }
    body = parts.join('');
  }

  if (chomp === '-') {
    // 去尾换行
  } else if (chomp === '+') {
    body += '\n'.repeat(trailingEmpty + 1);
  } else if (body.length > 0) {
    body += '\n';
  }
  return { value: body, nextIdx: idx };
}

function parseBlockSequence(lines, startIdx, seqIndent) {
  const arr = [];
  let idx = startIdx;
  while (idx < lines.length) {
    idx = nextMeaningfulIdx(lines, idx);
    if (idx >= lines.length) break;
    const line = lines[idx];
    const ind = indentOf(line);
    if (ind < seqIndent) break;
    if (ind > seqIndent) throw new SyntaxError('YAML 列表缩进不一致');
    const rest = line.slice(seqIndent);
    if (!(rest === '-' || rest.startsWith('- ') || rest.startsWith('-\t'))) break;
    const afterDash = rest.slice(1).trim();
    if (!afterDash) {
      const nextIdx = nextMeaningfulIdx(lines, idx + 1);
      if (nextIdx >= lines.length || indentOf(lines[nextIdx]) <= seqIndent) {
        arr.push(null);
        idx = nextIdx;
      } else {
        const childRes = parseBlockNode(lines, nextIdx, indentOf(lines[nextIdx]));
        arr.push(childRes.value);
        idx = childRes.nextIdx;
      }
      continue;
    }
    if (afterDash.startsWith('{') || afterDash.startsWith('[')) {
      const flowRes = consumeMultilineFlow(lines, idx, afterDash);
      arr.push(flowRes.value);
      idx = flowRes.nextIdx;
      continue;
    }
    const colonIdx = findMappingColon(afterDash, false);
    if (colonIdx >= 0) {
      const virtualIndent = seqIndent + 2;
      const virtualFirst = ' '.repeat(virtualIndent) + afterDash;
      const cloned = lines.slice();
      cloned[idx] = virtualFirst;
      const subRes = parseBlockMapping(cloned, idx, virtualIndent);
      arr.push(subRes.value);
      idx = subRes.nextIdx;
      continue;
    }
    arr.push(parseInlineValue(afterDash));
    idx++;
  }
  return { value: arr, nextIdx: idx };
}

function parseBlockMapping(lines, startIdx, mapIndent) {
  const obj = {};
  let idx = startIdx;
  while (idx < lines.length) {
    idx = nextMeaningfulIdx(lines, idx);
    if (idx >= lines.length) break;
    const line = lines[idx];
    const ind = indentOf(line);
    if (ind < mapIndent) break;
    if (ind > mapIndent) throw new SyntaxError('YAML 映射缩进异常: ' + line.trim());

    const content = line.slice(mapIndent);
    if (content === '-' || content.startsWith('- ')) {
      throw new SyntaxError('YAML 映射层出现未归属列表项: ' + content);
    }
    const colonIdx = findMappingColon(content, false);
    if (colonIdx < 0) {
      throw new SyntaxError('YAML 映射行缺少合法键值冒号: ' + content);
    }

    const key = parseKeyToken(content.slice(0, colonIdx));
    const rawRest = content.slice(colonIdx + 1).trim();

    if (!rawRest || rawRest.startsWith('#')) {
      const nextIdx = nextMeaningfulIdx(lines, idx + 1);
      if (nextIdx >= lines.length) {
        obj[key] = null;
        idx = nextIdx;
        continue;
      }
      const nextInd = indentOf(lines[nextIdx]);
      const nextTrim = lines[nextIdx].slice(nextInd);
      const isSeqAtSameIndent = nextInd === mapIndent && (nextTrim === '-' || nextTrim.startsWith('- '));
      if (nextInd > mapIndent || isSeqAtSameIndent) {
        const childRes = isSeqAtSameIndent
          ? parseBlockSequence(lines, nextIdx, nextInd)
          : parseBlockNode(lines, nextIdx, nextInd);
        obj[key] = childRes.value;
        idx = childRes.nextIdx;
      } else {
        obj[key] = null;
        idx = nextIdx;
      }
      continue;
    }

    if (/^[|>](?:[+-]|\d|$|\s|#)/.test(rawRest)) {
      const bs = parseBlockScalar(lines, idx + 1, mapIndent, rawRest);
      obj[key] = bs.value;
      idx = bs.nextIdx;
      continue;
    }

    if (rawRest.startsWith('{') || rawRest.startsWith('[')) {
      const flowRes = consumeMultilineFlow(lines, idx, rawRest);
      obj[key] = flowRes.value;
      idx = flowRes.nextIdx;
      continue;
    }

    obj[key] = parseInlineValue(rawRest);
    idx++;
  }
  return { value: obj, nextIdx: idx };
}

function parseBlockNode(lines, startIdx, baseIndent) {
  const rest = lines[startIdx].slice(baseIndent);
  if (rest === '-' || rest.startsWith('- ')) {
    return parseBlockSequence(lines, startIdx, baseIndent);
  }
  return parseBlockMapping(lines, startIdx, baseIndent);
}

function dedentBlock(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let minPad = Infinity;
  for (const l of lines) {
    if (!l.trim()) continue;
    const pad = l.match(/^ */)[0].length;
    if (pad < minPad) minPad = pad;
  }
  if (!Number.isFinite(minPad) || minPad === 0) return lines;
  return lines.map((l) => (l.length >= minPad ? l.slice(minPad) : l.trimStart()));
}

export function parseYamlCardMapping(yamlText) {
  const lines = dedentBlock(yamlText);
  let firstIdx = nextMeaningfulIdx(lines, 0);
  if (firstIdx < lines.length && /^---(?:\s+#.*|\s*)$/.test(lines[firstIdx].trim())) {
    firstIdx = nextMeaningfulIdx(lines, firstIdx + 1);
  }
  for (let k = lines.length - 1; k >= firstIdx; k--) {
    if (isIgnorableLine(lines[k])) continue;
    if (/^\.\.\.(?:\s+#.*|\s*)$/.test(lines[k].trim())) lines[k] = '';
    break;
  }
  if (firstIdx >= lines.length) throw new SyntaxError('YAML 内容为空');

  const firstTrim = lines[firstIdx].trim();
  if (firstTrim.startsWith('{')) {
    const flowRes = consumeMultilineFlow(lines, firstIdx, firstTrim);
    const trailing = nextMeaningfulIdx(lines, flowRes.nextIdx);
    if (trailing < lines.length) {
      throw new SyntaxError('流式 YAML 映射之后存在多余内容: ' + lines[trailing].trim());
    }
    if (!flowRes.value || typeof flowRes.value !== 'object' || Array.isArray(flowRes.value)) {
      throw new SyntaxError('YAML 根节点不是对象映射');
    }
    return flowRes.value;
  }

  const baseIndent = indentOf(lines[firstIdx]);
  const res = parseBlockMapping(lines, firstIdx, baseIndent);
  const trailing = nextMeaningfulIdx(lines, res.nextIdx);
  if (trailing < lines.length) {
    throw new SyntaxError('YAML 块未完全解析，停在第 ' + (trailing + 1) + ' 行: ' + lines[trailing].trim());
  }
  if (!res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
    throw new SyntaxError('YAML 根节点不是对象映射');
  }
  return res.value;
}

// 提取卡片中的最后一个 YAML 块与前后缀散文
export function locateCardYaml(rawText, { bareKeyPattern = null } = {}) {
  const body = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '');

  // 1) 优先匹配显式标注 ```yaml / ```yml 的最后一个闭合围栏块
  const taggedMatches = [...body.matchAll(/```(?:yaml|yml)[ \t]*\r?\n([\s\S]*?)```/gi)];
  if (taggedMatches.length > 0) {
    const first = taggedMatches[0];
    const last = taggedMatches[taggedMatches.length - 1];
    const prefix = body.slice(0, first.index);
    const suffix = body.slice(last.index + last[0].length);
    if (/```/.test(suffix)) {
      return {
        found: false,
        fenced: true,
        yamlText: '',
        prefix: '',
        suffix: '',
        error: 'YAML 代码围栏之后存在未闭合的代码块，疑似输出截断',
      };
    }
    return {
      found: true,
      fenced: true,
      yamlText: last[1],
      prefix,
      suffix,
      error: null,
    };
  }

  // 2) 其次匹配无语言标签 ``` 的最后一个闭合围栏块
  const bareMatches = [...body.matchAll(/```[ \t]*\r?\n([\s\S]*?)```/g)];
  if (bareMatches.length > 0) {
    const first = bareMatches[0];
    const last = bareMatches[bareMatches.length - 1];
    const prefix = body.slice(0, first.index);
    const suffix = body.slice(last.index + last[0].length);
    if (/```/.test(suffix)) {
      return {
        found: false,
        fenced: true,
        yamlText: '',
        prefix: '',
        suffix: '',
        error: '代码围栏之后存在未闭合的代码块，疑似输出截断',
      };
    }
    return {
      found: true,
      fenced: true,
      yamlText: last[1],
      prefix,
      suffix,
      error: null,
    };
  }

  // 若存在未闭合的 ``` 围栏，直接报截断错误，绝不回退抓取残缺文本
  if (/```(?:yaml|yml)?[ \t]*\r?\n/i.test(body)) {
    return {
      found: false,
      fenced: true,
      yamlText: '',
      prefix: '',
      suffix: '',
      error: 'YAML 代码围栏未闭合，疑似输出截断',
    };
  }

  // 3) 兼容无围栏裸 YAML 卡片（从起始键匹配最长合法 YAML 前缀）
  const keyRe = bareKeyPattern || /(?:^\s*idea_id\s*:|^\s*\{.*?\bidea_id\s*:)/;
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => keyRe.test(l));
  if (start < 0) {
    return {
      found: false,
      fenced: false,
      yamlText: '',
      prefix: '',
      suffix: '',
      error: '找不到 ```yaml 围栏或合法 YAML 起始行',
    };
  }

  const prefix = lines.slice(0, start).join('\n');
  let end = lines.length;
  while (end > start && lines[end - 1].trim() === '') end--;
  for (let cur = end; cur > start; cur--) {
    try {
      parseYamlCardMapping(lines.slice(start, cur).join('\n'));
      return {
        found: true,
        fenced: false,
        yamlText: lines.slice(start, cur).join('\n'),
        prefix,
        suffix: lines.slice(cur).join('\n'),
        error: null,
      };
    } catch {
      // 回退一行重试，剥离紧随裸 YAML 之后的散文尾巴
    }
  }

  return {
    found: true,
    fenced: false,
    yamlText: lines.slice(start).join('\n'),
    prefix,
    suffix: '',
    error: null,
  };
}

// ── 3. 结构化提取卡片 verdict（修复全文行首正则误抓）─────────────────────────
export function extractCardVerdict(cardText) {
  const loc = locateCardYaml(cardText);
  if (!loc.found) {
    return { found: false, data: null, verdict: null, error: loc.error };
  }
  try {
    const data = parseYamlCardMapping(loc.yamlText);
    const rawV = data.verdict;
    const verdict = typeof rawV === 'string' && rawV.trim() ? rawV.trim().toLowerCase() : null;
    return { found: true, data, verdict, error: null };
  } catch (e) {
    return { found: false, data: null, verdict: null, error: String((e && e.message) || e) };
  }
}

export function tooThinReason(reason) {
  const t = String(reason || '').replace(PUNCT_RE, '');
  if (!t) return true;
  if (PLACEHOLDERS.has(t.toLowerCase())) return true;
  return [...t].length < 2;
}

function inferIdeaIdFromPath(cardPath) {
  let stem = path.basename(String(cardPath || ''));
  stem = stem.replace(/\.(?:rejected|void|unknown-seat|no-sha)$/i, '');
  stem = stem.replace(/\.md$/i, '');
  const parts = stem.split('.');
  return parts.length >= 2 ? parts.slice(0, -1).join('.') : null;
}

// ── 4. 评审卡内容与文件校验（rc: 0 合格 / 1 卡片不合规 / 2 文件不存在或不可读）──
export function checkCardText(raw, { name = 'card.md', expectedIdeaId = null, minBytes = 200 } = {}) {
  const failCard = (probs, data = null) => ({
    ok: false,
    rc: 1,
    verdict: null,
    data,
    stderr: '  ✗ ' + name + '\n' + probs.map((p) => '      · ' + p).join('\n') + '\n\n1 张卡不合格 —— 不合格不算票\n',
  });

  const body = String(raw || '').replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '');
  const trimmedBytes = Buffer.byteLength(body.trim(), 'utf8');
  const threshold = Number.isFinite(Number(minBytes)) && Number(minBytes) > 0 ? Number(minBytes) : 200;
  if (trimmedBytes < threshold) {
    return failCard(['正文只有 ' + trimmedBytes + ' 字节（阈值 ' + threshold + '），疑似被截断']);
  }

  const loc = locateCardYaml(body);
  if (!loc.found) {
    return failCard([loc.error || '找不到合法的 YAML 评审块']);
  }

  let data;
  try {
    data = parseYamlCardMapping(loc.yamlText);
  } catch (e) {
    return failCard(['YAML 解析失败: ' + ((e && e.message) || e)]);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return failCard(['解析结果不是映射，卡片结构不对']);
  }

  const probs = [];
  const want = expectedIdeaId !== null && expectedIdeaId !== undefined
    ? String(expectedIdeaId).trim()
    : inferIdeaIdFromPath(name);
  const got = data.idea_id === undefined || data.idea_id === null || typeof data.idea_id === 'boolean'
    ? ''
    : String(data.idea_id).trim();

  if (want && !got) {
    probs.push('缺 idea_id（应为 ' + want + '）—— 票无法归属到对象，不算票');
  } else if (want && got !== want) {
    probs.push('idea_id 与文件名不符：期望 ' + want + '，卡里写 ' + got + ' —— 评错对象，这张不算票');
  } else if (!want && !got) {
    probs.push('缺 idea_id —— 票无法归属到对象，不算票');
  }

  for (const d of DIMS) {
    const v = data[d];
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      probs.push(d + ' 缺失或不是 {score, reason} 结构');
      continue;
    }
    const s = v.score;
    if (typeof s === 'boolean' || typeof s !== 'number' || !Number.isInteger(s) || s < 1 || s > 5) {
      probs.push(d + '.score 非法: ' + JSON.stringify(s) + '（要求 1-5 整数，不接受布尔值）');
    }
    const rawWhy = v.reason;
    const why = rawWhy === undefined || rawWhy === null || typeof rawWhy === 'boolean' ? '' : String(rawWhy).trim();
    if (!why) {
      probs.push(d + '.reason 为空');
    } else if (tooThinReason(why)) {
      probs.push(d + '.reason 只是占位符/空骨架（' + JSON.stringify(why) + '）—— 有分无据不算一票');
    }
  }

  const rawVerdict = data.verdict;
  const verdict = typeof rawVerdict === 'string' ? rawVerdict.trim().toLowerCase() : '';
  if (!VERDICTS.has(verdict)) {
    probs.push('verdict 非法: ' + JSON.stringify(rawVerdict) + '（要求 go/revise/kill）');
  }

  const rawKr = data.kill_reason;
  const kr = rawKr === undefined || rawKr === null || typeof rawKr === 'boolean' ? '' : String(rawKr).trim();
  if (verdict === 'kill' && (!kr || kr.toLowerCase() === 'null' || kr.toLowerCase() === 'none' || tooThinReason(kr))) {
    probs.push('verdict=kill 但 kill_reason 为空或只是占位符 —— 无据的 kill 不算一票');
  }

  const confRaw = data.confidence;
  let conf = null;
  if (typeof confRaw === 'boolean') {
    probs.push('confidence 非法: ' + JSON.stringify(confRaw) + '（要求 0-1 数值，不接受布尔值）');
  } else {
    const num = typeof confRaw === 'number'
      ? confRaw
      : (typeof confRaw === 'string' && confRaw.trim() !== '' ? Number(confRaw) : NaN);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      probs.push('confidence 非法: ' + JSON.stringify(confRaw) + '（要求 0-1）');
    } else {
      conf = num;
    }
  }
  if (verdict === 'go' && conf !== null && conf < 0.5) {
    probs.push('go 却只有 confidence=' + conf + ' —— 自相矛盾');
  }

  const tail = loc.suffix.trim().replace(/^[\s\-*#>.`]*/gm, '').trim();
  const tailChars = [...tail].length;
  if (tailChars > 30) {
    probs.push(
      'YAML 之后还有 ' + tailChars + ' 字额外正文（阈值 30，契约要求只输出 YAML）：' +
      tail.slice(0, 50).replace(/\r?\n/g, ' ') + '…'
    );
  }

  if (probs.length > 0) return failCard(probs, data);
  return { ok: true, rc: 0, verdict, data, stderr: '' };
}

export function checkCardFile(cardPath, { expectedIdeaId = null, minBytes = 200 } = {}) {
  let stat = null;
  try {
    stat = fs.statSync(cardPath);
  } catch {
    return { ok: false, rc: 2, verdict: null, data: null, stderr: '找不到文件: ' + cardPath + '\n' };
  }
  if (!stat.isFile()) {
    return { ok: false, rc: 2, verdict: null, data: null, stderr: '不是普通文件: ' + cardPath + '\n' };
  }

  let raw = '';
  try {
    raw = fs.readFileSync(cardPath, 'utf8');
  } catch (e) {
    return { ok: false, rc: 2, verdict: null, data: null, stderr: '无法读取文件: ' + cardPath + '（' + ((e && e.message) || e) + '）\n' };
  }

  return checkCardText(raw, {
    name: path.basename(cardPath),
    expectedIdeaId,
    minBytes,
  });
}

// ── 5. 纯 Node 待裁决盘面扫描（支持 topic 命名空间、子课题自动枚举与孤儿 brief 识别）──
function sha12TextLf(text) {
  return crypto.createHash('sha256').update(String(text || '').replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 12);
}

// Keep the evidence revision independent from the verdict revision. In manual
// mode a later vote, changed anchor or updated novelty report also invalidates a draft.
function parseBriefMetaLine(text) {
  const first = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] || '';
  const m = first.match(/^<!--\s*(?:meta|manifest)\s+([\s\S]*?)\s*-->/);
  const out = {};
  if (!m) return out;
  for (const tok of m[1].trim().split(/\s+(?=[A-Za-z_][A-Za-z0-9_-]*=)/)) {
    const eq = tok.indexOf('=');
    if (eq > 0) out[tok.slice(0, eq).trim()] = tok.slice(eq + 1).trim();
  }
  return out;
}

function briefAnchorOf(text) {
  const meta = parseBriefMetaLine(text);
  return meta.anchor || 'none';
}

// A brief replaced with different canonical content leaves an archive under
// briefs/.superseded. Historical files never replaced keep their legacy no-hash
// verdicts; once a replacement is recorded the verdict must bind the new brief_sha.
export function briefHasVersionHistory(root, dir, id) {
  const current = readFileInsideRoot(root, path.join(root, dir, 'briefs', id + '.md'));
  if (current.ok && !current.truncated && /^[0-9a-f]{12}$/i.test(parseBriefMetaLine(current.text).revised || '')) return true;
  const supDir = path.join(root, dir, 'briefs', '.superseded');
  if (!isInsideRoot(root, supDir) || !fs.existsSync(supDir)) return false;
  let entries;
  try { entries = fs.readdirSync(supDir); } catch { return false; }
  const cur = readFileInsideRoot(root, path.join(root, dir, 'briefs', id + '.md'));
  if (!cur.ok || cur.truncated) return false;
  const curSha = sha12TextLf(cur.text);
  for (const name of entries) {
    if (!new RegExp('^' + escapeRegExp(id) + '\\.[0-9a-f]{12}\\.md$', 'i').test(name)) continue;
    const rd = readFileInsideRoot(root, path.join(supDir, name), { maxBytes: 4 * 1024 * 1024 });
    if (!rd.ok || rd.truncated) continue;
    if (sha12TextLf(rd.text) !== curSha) return true;
  }
  return false;
}

function noveltyMetaOf(raw) {
  const first = String(raw || '').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] || '';
  const m = first.match(/^\s*<!--\s*meta\s+([\s\S]*?)\s*-->\s*$/i);
  const out = {};
  if (!m) return out;
  for (const tok of m[1].trim().split(/\s+(?=[A-Za-z_][A-Za-z0-9_-]*=)/)) {
    const eq = tok.indexOf('=');
    if (eq > 0) out[tok.slice(0, eq).trim().toLowerCase()] = tok.slice(eq + 1).trim();
  }
  return out;
}

function sameBriefSha(meta, briefSha, rawSha) {
  if (!meta.brief_sha && !meta.sha) return true;
  const got = String(meta.brief_sha || meta.sha || '').toLowerCase();
  return got === briefSha || (!!rawSha && got === rawSha);
}

// Shared attribution rule for save, display and review: a topic report wins;
// a legacy root report must name the brief path or match a unique brief fingerprint.
export function resolveNoveltyReport(root, dir, id, briefRel, briefSha, rawSha = '') {
  const cleanBriefRel = String(briefRel || (dir + '/briefs/' + id + '.md')).replace(/\\/g, '/');
  const topic = dir.startsWith('ideas/') && dir !== 'ideas' ? dir.slice(6) : '_flat';
  const tryReport = (rel, topicOwned) => {
    const rd = readFileInsideRoot(root, path.join(root, rel), { maxBytes: 4 * 1024 * 1024 });
    if (!rd.ok || rd.truncated) return { exists: false, valid: false };
    const meta = noveltyMetaOf(rd.text);
    const briefRel = String(meta.brief || '').replace(/\\/g, '/');
    if (briefRel) return { exists: true, valid: briefRel === cleanBriefRel && sameBriefSha(meta, briefSha, rawSha) };
    if (topicOwned) return { exists: true, valid: sameBriefSha(meta, briefSha, rawSha) };
    if (!sameBriefSha(meta, briefSha, rawSha)) return { exists: true, valid: false };
    // A shared report without brief= is safe only when its brief fingerprint is unique.
    const sha = String(meta.brief_sha || meta.sha || '').toLowerCase();
    if (!sha) return { exists: true, valid: false };
    let owners = 0;
    const ideasDir = path.join(root, 'ideas');
    if (isInsideRoot(root, ideasDir) && fs.existsSync(ideasDir)) {
      for (const name of fs.readdirSync(ideasDir)) {
        const b = path.join(ideasDir, name, 'briefs', id + '.md');
        const br = readFileInsideRoot(root, b);
        if (br.ok && !br.truncated && (sha12TextLf(br.text) === sha || sha12TextLf(br.text) === rawSha)) owners++;
      }
    }
    const flat = path.join(ideasDir, 'briefs', id + '.md');
    const fr = readFileInsideRoot(root, flat);
    if (fr.ok && !fr.truncated && (sha12TextLf(fr.text) === sha || sha12TextLf(fr.text) === rawSha)) owners++;
    return { exists: true, valid: owners === 1 };
  };
  const topicRels = [];
  if (topic !== '_flat') topicRels.push('papers/novelty/' + topic + '/' + id + '.md');
  topicRels.push('papers/novelty/_flat/' + id + '.md');
  const legacyRels = ['papers/novelty/' + id + '.md', 'papers/novelty/novelty-' + id + '.md'];
  for (const rel of topicRels) {
    const r = tryReport(rel, true);
    if (r.exists) return r.valid ? rel : '';
  }
  for (const rel of legacyRels) {
    const r = tryReport(rel, false);
    if (r.exists) return r.valid ? rel : '';
  }
  return '';
}

export function manualEvidence(root, dir, id, anchor, briefSha) {
  const briefRel = dir + '/briefs/' + id + '.md';
  const briefRead = readFileInsideRoot(root, path.join(root, briefRel), { maxBytes: 4 * 1024 * 1024 });
  const rawSha = briefRead.ok && !briefRead.truncated
    ? crypto.createHash('sha256').update(briefRead.buf).digest('hex').slice(0, 12) : '';
  const files = [dir + '/cards/' + id + '.manifest'];
  const novRel = resolveNoveltyReport(root, dir, id, briefRel, briefSha, rawSha);
  if (novRel) files.push(novRel);
  if (anchor && anchor !== 'none' && !path.isAbsolute(anchor) && !anchor.split(/[\\/]/).includes('..')) {
    files.push(anchor + '/BRIEF_BLOCK.md', anchor + '/REPRO.md');
  }
  const cardDir = path.join(root, dir, 'cards');
  if (isInsideRoot(root, cardDir) && fs.existsSync(cardDir)) {
    for (const f of fs.readdirSync(cardDir).sort()) {
      if (f.startsWith(id + '.') && f.endsWith('.md')) files.push(dir + '/cards/' + f);
    }
  }
  const fingerprints = files.map(f => {
    const r = readFileInsideRoot(root, path.join(root, f), { maxBytes: 4 * 1024 * 1024 });
    return [f, r.ok && !r.truncated ? sha12TextLf(r.text) : null];
  });
  return sha([dir, id, briefSha, fingerprints]).slice(0, 20);
}

// Historical hand-written verdicts remain readable. For a managed task the
// evidence field and the corresponding recorded human decision are both required.
// Once a brief has a recorded replacement, a verdict must bind the current brief_sha.
export function currentVerdictEvidence(root, verdictPath, raw) {
  const id = path.basename(verdictPath).match(/^verdict-(.+)\.md$/)?.[1];
  if (!id) return false;
  const dir = path.relative(root, path.dirname(verdictPath)).replace(/\\/g, '/');
  const topic = dir.startsWith('ideas/') ? dir.slice(6) : '';
  const task = topic ? taskForTopic(root, topic) : null;
  const fields = String(raw).split(/\r?\n/).filter(l => /^evidence_sha\s*:/i.test(l));
  const versioned = briefHasVersionHistory(root, dir, id);
  if (!fields.length) {
    if (task) return false;
    if (versioned) {
      const rd = readFileInsideRoot(root, path.join(root, dir, 'briefs', id + '.md'), { maxBytes: 4 * 1024 * 1024 });
      if (!rd.ok || rd.truncated) return false;
      const vp = parseVerdictText(raw, {
        expectedBriefSha: sha12TextLf(rd.text),
        requireBriefSha: true,
      });
      return Boolean(vp.decision && !vp.stale && vp.recordedBriefSha);
    }
    return true;
  }
  if (fields.length !== 1) return false;
  const recorded = fields[0].match(/^evidence_sha:\s*([a-f0-9]{20})\s*$/i)?.[1];
  if (!recorded) return false;
  if (task) {
    const c = task.candidates?.find(x => x.id === id);
    const saved = task.decisions?.[id] || (task.decision?.idea === id ? task.decision : null);
    return Boolean(c && saved && saved.evidence === recorded && saved.verdictSha === sha12TextLf(raw)
      && evidenceId(task, c) === recorded && evidenceValid(root, task, c) && (saved.verdict !== 'go' || checkGo(root, task, c).canGo));
  }
  const rd = readFileInsideRoot(root, path.join(root, dir, 'briefs', id + '.md'), { maxBytes: 4 * 1024 * 1024 });
  if (!rd.ok || rd.truncated) return false;
  const anchor = briefAnchorOf(rd.text);
  return manualEvidence(root, dir, id, anchor, sha12TextLf(rd.text)) === recorded;
}

function sha12CardLf(text) {
  return crypto.createHash('sha256')
    .update(Buffer.from(String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), 'utf8'))
    .digest('hex')
    .slice(0, 12);
}

const HUMAN_DECISION_SET = new Set(['go', 'revise', 'kill', 'keep', 'drop', 'rewrite', 'defer']);

function stripHtmlCommentsFromLine(ln, state) {
  let out = '';
  let i = 0;
  const n = ln.length;
  let tickLen = 0;
  while (i < n) {
    if (state.inComment) {
      const endIdx = ln.indexOf('-->', i);
      if (endIdx === -1) return out;
      state.inComment = false;
      i = endIdx + 3;
      continue;
    }
    if (ln[i] === '`') {
      let j = i;
      while (j < n && ln[j] === '`') j += 1;
      const run = j - i;
      if (tickLen === 0) {
        const closer = '`'.repeat(run);
        if (ln.indexOf(closer, j) !== -1) tickLen = run;
      } else if (run === tickLen) {
        tickLen = 0;
      }
      out += ln.slice(i, j);
      i = j;
      continue;
    }
    if (tickLen === 0 && ln.startsWith('<!--', i)) {
      state.inComment = true;
      i += 4;
      continue;
    }
    out += ln[i];
    i += 1;
  }
  return out;
}

export function parseVerdictText(text, { expectedBriefSha = '', expectedRawSha = '', briefMissing = false, requireBriefSha = false } = {}) {
  const rawLines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');

  // 收集各区间行：
  //   - headerLines：首个 ## 之前（剥除全部代码块与 HTML 注释）
  //   - decisionSecLines：显式 `## 决定` / `## Decision` / `## VERDICT` 章节（仅兼容无语言标记的裸围栏，忽略带语言如 ```text/```md/```yaml 示例块）
  //   - finalSecBlocks：显式终裁章节（`## 终裁` / `## 最终裁决` / `## Final Verdict` 等），若存在则以最后一个终裁章节为准取代前序初裁
  //   - shaScanLines：全部非代码围栏行 + 决定/终裁章节内的裸围栏行（捕获裸围栏内损坏/空的 brief_sha）
  const headerLines = [];
  const decisionSecLines = [];
  const finalSecBlocks = [];
  const shaScanLines = [];
  let curFinalBlock = null;
  let inHeader = true;
  let inDecisionSec = false;
  let inFinalSec = false;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceIsBare = false;
  const commentState = { inComment: false };

  const FINAL_SEC_RE = /^##+[ \t]*(?:终裁|最终裁决|最终决定|Final[ \t]+(?:Verdict|Decision))(?=$|[ \t:：—–\-（(])/i;
  const DECISION_SEC_RE = /^##+[ \t]*(?:决定|Decision|VERDICT)(?=$|[ \t:：—–\-（(])/i;

  for (const rawLn of rawLines) {
    if (!inFence) {
      // 未处于多行 HTML 注释中且本行直接以围栏开头时，先按围栏开启处理，
      // 防止围栏信息串中的 `<!--`（如 ```md <!-- note）把未闭合注释状态泄露到围栏之外
      if (!commentState.inComment) {
        const rawFm = rawLn.trimStart().match(/^(`{3,}|~{3,})[ \t]*([^\s]*)/);
        if (rawFm) {
          inFence = true;
          fenceChar = rawFm[1][0];
          fenceLen = rawFm[1].length;
          // 仅允许完全无语言标记的裸围栏（不放行 ```text / ```md / ```yaml 等带语言示例块）
          fenceIsBare = !rawFm[2];
          continue;
        }
      }
      // 引用行内部若未处于跨行 HTML 注释中，不令其未闭合 `<!--` 污染后续非引用正文
      const ln = (!commentState.inComment && /^[ \t]*>/.test(rawLn))
        ? rawLn
        : stripHtmlCommentsFromLine(rawLn, commentState);
      const trimmed = ln.trimStart();
      const fm = trimmed.match(/^(`{3,}|~{3,})[ \t]*([^\s]*)/);
      if (fm) {
        inFence = true;
        fenceChar = fm[1][0];
        fenceLen = fm[1].length;
        // 仅允许完全无语言标记的裸围栏（不放行 ```text / ```md / ```yaml 等带语言示例块）
        fenceIsBare = !fm[2];
        // 若同行围栏前有内联注释（如 `<!-- c --> ```md <!-- note`），围栏后文本属信息串而非多行注释
        commentState.inComment = false;
        continue;
      }
      if (!/^[ \t]*>/.test(ln)) {
        shaScanLines.push(ln);
      }
      if (/^##+[ \t]+/.test(ln)) {
        inHeader = false;
        inFinalSec = FINAL_SEC_RE.test(ln);
        inDecisionSec = !inFinalSec && DECISION_SEC_RE.test(ln);
        if (inFinalSec) {
          curFinalBlock = [ln];
          finalSecBlocks.push(curFinalBlock);
        } else {
          curFinalBlock = null;
          if (inDecisionSec) decisionSecLines.push(ln);
        }
        continue;
      }
      if (inHeader) headerLines.push(ln);
      else if (inFinalSec && curFinalBlock) curFinalBlock.push(ln);
      else if (inDecisionSec) decisionSecLines.push(ln);
    } else {
      const trimmed = rawLn.trimStart();
      const closeRe = new RegExp('^' + fenceChar + '{' + fenceLen + ',}[ \\t]*$');
      if (closeRe.test(trimmed)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceIsBare = false;
        continue;
      }
      // 仅在显式决定/终裁章节内、且为无语言标记裸围栏时读入（同时纳入 brief_sha 核验）
      if (fenceIsBare && (inDecisionSec || inFinalSec)) {
        shaScanLines.push(rawLn);
        if (inFinalSec && curFinalBlock) curFinalBlock.push(rawLn);
        else if (inDecisionSec) decisionSecLines.push(rawLn);
      }
    }
  }

  // 1) 提取并严格核验所有 brief_sha 行（含裸围栏内与空值 `brief_sha:`）：格式损坏、空值或冲突一律判 corruptSha
  const validShas = new Set();
  let corruptSha = false;
  for (const ln of shaScanLines) {
    const sm = ln.match(/^[ \t]*(?:[-*+][ \t]*)?(?:\*\*)?brief_sha(?:\*\*)?[ \t]*[:：][ \t]*(.*)$/i);
    if (!sm) continue;
    const rawVal = sm[1].replace(/^`|`$/g, '').trim().toLowerCase();
    if (/^[0-9a-f]{12}$/.test(rawVal)) {
      validShas.add(rawVal);
    } else {
      corruptSha = true;
    }
  }
  if (validShas.size > 1) corruptSha = true;
  const recordedBriefSha = (!corruptSha && validShas.size === 1) ? [...validShas][0] : '';

  // 2) 从有效决定区域提取决定：若存在终裁章节（如 verdict-idea_15.md 的《终裁》），以最后一段终裁为准；否则合并顶栏与决定章节
  const extractDecisionFromLines = (targetLines) => {
    const activeLines = targetLines.filter((ln) => !/^[ \t]*>/.test(ln));
    const targetText = activeLines.join('\n');
    const hasUnfilledTemplate = /^[ \t]*(?:#+[ \t]*|[-*+][ \t]*)?(?:\*\*)?(?:决定|Decision|VERDICT)(?:\*\*)?[ \t]*[:：][ \t]*.*\|/im.test(targetText);
    if (hasUnfilledTemplate) return null;
    const found = new Set();
    for (const ln of activeLines) {
      const m1 = ln.match(/^[ \t]*(?:#+[ \t]*|[-*+][ \t]*)?(?:\*\*)?(?:决定|Decision|VERDICT)(?:\*\*)?[ \t]*[:：][ \t]*(?:\*\*)?(go|revise|kill|keep|drop|rewrite|defer)(?:\*\*)?[ \t]*(?:[（(#].*)?$/i);
      if (m1 && m1[1]) {
        found.add(m1[1].toLowerCase());
      }
      // 始终同时扫描复选框（含 ☐/☑/☒ 与 Markdown `[ ]`/`[x]`）：用词法 token 流按本行主方向（前缀式 `☐ go ☑ kill` vs 后缀式 `go ☑ kill ☐`）成对归属，
      // 既准确解析反向勾选 `go ☑  kill ☐` → `go`，又严格拦截同词双框冲突（如 `☐ go ☑` / `☑ go ☐`）与多选冲突。
      if (/(?:☐|☑|☒|\[[ xX]\])/.test(ln)) {
        const tokRe = /(☐|\[[ \t]\])|(☑|☒|\[[xX]\])|\b(go|revise|kill|keep|drop|rewrite|defer)\b/gi;
        const toks = [];
        for (const tm of ln.matchAll(tokRe)) {
          const start = tm.index;
          const end = start + tm[0].length;
          if (tm[1]) toks.push({ kind: 'box', checked: false, start, end });
          else if (tm[2]) toks.push({ kind: 'box', checked: true, start, end });
          else if (tm[3]) toks.push({ kind: 'word', val: tm[3].toLowerCase(), start, end });
        }
        const isAdjacent = (a, b) => /^[ \t*`_]*$/.test(ln.slice(a.end, b.start));
        let preferPrefix = null;
        for (let i = 0; i + 1 < toks.length; i += 1) {
          if (!isAdjacent(toks[i], toks[i + 1])) continue;
          if (toks[i].kind === 'box' && toks[i + 1].kind === 'word') {
            preferPrefix = true;
            break;
          }
          if (toks[i].kind === 'word' && toks[i + 1].kind === 'box') {
            preferPrefix = false;
            break;
          }
        }
        if (preferPrefix !== null) {
          let i = 0;
          while (i < toks.length) {
            const cur = toks[i];
            const nxt = toks[i + 1];
            const nxt2 = toks[i + 2];
            const nxt3 = toks[i + 3];
            const consumePrefix = () => {
              if (cur.kind === 'box' && nxt && nxt.kind === 'word' && isAdjacent(cur, nxt)) {
                if (nxt2 && nxt2.kind === 'box' && isAdjacent(nxt, nxt2)
                  && !(nxt3 && nxt3.kind === 'word' && isAdjacent(nxt2, nxt3))) {
                  if (nxt2.checked !== cur.checked) return 'conflict';
                  if (cur.checked) found.add(nxt.val);
                  i += 3;
                  return 'consumed';
                }
                if (cur.checked) found.add(nxt.val);
                i += 2;
                return 'consumed';
              }
              return 'none';
            };
            const consumeSuffix = () => {
              if (cur.kind === 'word' && nxt && nxt.kind === 'box' && isAdjacent(cur, nxt)) {
                if (nxt2 && nxt2.kind === 'box' && isAdjacent(nxt, nxt2)
                  && !(nxt3 && nxt3.kind === 'word' && isAdjacent(nxt2, nxt3))) {
                  if (nxt2.checked !== nxt.checked) return 'conflict';
                  if (nxt.checked) found.add(cur.val);
                  i += 3;
                  return 'consumed';
                }
                if (nxt.checked) found.add(cur.val);
                i += 2;
                return 'consumed';
              }
              return 'none';
            };
            const r1 = preferPrefix ? consumePrefix() : consumeSuffix();
            if (r1 === 'conflict') return null;
            if (r1 === 'consumed') continue;
            const r2 = preferPrefix ? consumeSuffix() : consumePrefix();
            if (r2 === 'conflict') return null;
            if (r2 === 'consumed') continue;
            i += 1;
          }
        }
      }
    }
    return found.size === 1 ? [...found][0] : null;
  };

  let decision = null;
  if (finalSecBlocks.length > 0) {
    decision = extractDecisionFromLines(finalSecBlocks[finalSecBlocks.length - 1]);
  } else {
    decision = extractDecisionFromLines([...headerLines, ...decisionSecLines]);
  }

  const exp1 = String(expectedBriefSha || '').trim().toLowerCase();
  const exp2 = String(expectedRawSha || '').trim().toLowerCase();
  const shaMismatch = Boolean(
    decision
    && recordedBriefSha
    && (exp1 || exp2)
    && recordedBriefSha !== exp1
    && recordedBriefSha !== exp2,
  );
  const stale = Boolean(decision && (corruptSha || shaMismatch || briefMissing || (requireBriefSha && !recordedBriefSha)));
  return {
    decision: stale ? null : decision,
    rawDecision: decision,
    recordedBriefSha,
    corruptSha,
    stale,
  };
}

function enumerateTopicScopes(base, { topic = null, briefsDir, cardsDir, ideasDir } = {}) {
  const topicTrim = topic !== null && topic !== undefined ? String(topic).trim() : '';
  const hasExplicitDirs = Boolean(briefsDir || cardsDir || ideasDir);
  const scopeErrors = [];

  if (topicTrim) {
    const relIdeas = ideasDir || path.posix.join('ideas', topicTrim);
    const relBriefs = briefsDir || path.posix.join(relIdeas.replace(/\\/g, '/'), 'briefs');
    const relCards = cardsDir || path.posix.join(relIdeas.replace(/\\/g, '/'), 'cards');
    return {
      scopes: [{
        topic: topicTrim,
        prefix: '',
        ideasDir: relIdeas,
        briefsDir: relBriefs,
        cardsDir: relCards,
      }],
      scopeErrors,
    };
  }

  if (hasExplicitDirs) {
    return {
      scopes: [{
        topic: '',
        prefix: '',
        ideasDir: ideasDir || 'ideas',
        briefsDir: briefsDir || 'ideas/briefs',
        cardsDir: cardsDir || 'ideas/cards',
      }],
      scopeErrors,
    };
  }

  const scopes = [{
    topic: '',
    prefix: '',
    ideasDir: 'ideas',
    briefsDir: 'ideas/briefs',
    cardsDir: 'ideas/cards',
  }];

  const absRootIdeas = path.resolve(base, 'ideas');
  let ideasExists = false;
  try {
    fs.lstatSync(absRootIdeas);
    ideasExists = true;
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      scopeErrors.push({ target: 'ideas', reason: '无法检查 ideas 目录状态（' + (e.code || e.message || 'EIO') + '）', fatal: true });
    }
  }
  if (ideasExists) {
    if (!isInsideRoot(base, absRootIdeas)) {
      scopeErrors.push({ target: 'ideas', reason: 'ideas 目录指向仓外联接/软链，已拒绝扫描', fatal: true });
    } else {
      let entries = null;
      try {
        entries = fs.readdirSync(absRootIdeas, { withFileTypes: true });
      } catch (e) {
        scopeErrors.push({ target: 'ideas', reason: '无法读取 ideas 目录（' + (e && e.code ? e.code : (e && e.message) || 'EIO') + '）', fatal: true });
      }
      if (Array.isArray(entries)) {
        const subNames = entries
          .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.') && !RESERVED_IDEAS_SUBDIRS.has(d.name))
          .map((d) => d.name)
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

        for (const sub of subNames) {
          const subAbs = path.join(absRootIdeas, sub);
          if (!isInsideRoot(base, subAbs)) {
            scopeErrors.push({ target: 'ideas/' + sub, reason: '子课题目录指向仓外联接/软链，已跳过扫描', fatal: false });
            continue;
          }
          let isDir = false;
          try { isDir = fs.statSync(subAbs).isDirectory(); } catch { isDir = false; }
          if (!isDir) continue;
          const hasBriefs = fs.existsSync(path.join(subAbs, 'briefs'));
          const hasCards = fs.existsSync(path.join(subAbs, 'cards'));
          if (hasBriefs || hasCards) {
            scopes.push({
              topic: sub,
              prefix: sub + '/',
              ideasDir: path.posix.join('ideas', sub),
              briefsDir: path.posix.join('ideas', sub, 'briefs'),
              cardsDir: path.posix.join('ideas', sub, 'cards'),
            });
          }
        }
      }
    }
  }

  return { scopes, scopeErrors };
}

function collectBriefIds(absBriefs) {
  if (!fs.existsSync(absBriefs)) return [];
  try {
    if (!fs.statSync(absBriefs).isDirectory()) return [];
    return fs.readdirSync(absBriefs)
      .filter((f) => f.endsWith('.md') && !f.startsWith('.') && !f.includes('_pool') && f !== 'dead-ends.md' && f !== '_summary.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch {
    return [];
  }
}

export function scanPendingVerdicts(rootDir, opts = {}) {
  const { topic = null, briefsDir, cardsDir, ideasDir } = opts || {};
  const topicTrim = topic !== null && topic !== undefined ? String(topic).trim() : '';
  if (topicTrim && (!/^[A-Za-z0-9._-]+$/.test(topicTrim) || topicTrim === '.' || topicTrim === '..')) {
    const msg = `scanPendingVerdicts: 非法的 topic 名称（仅允许字母、数字、点、下划线与连字符）: ${JSON.stringify(topicTrim)}`;
    return { ok: false, rc: 2, has_pending: false, error: msg, stdout: '', stderr: msg + '\n' };
  }
  const base = path.resolve(String(rootDir || '.'));
  const { scopes, scopeErrors } = enumerateTopicScopes(base, { topic: topicTrim || null, briefsDir, cardsDir, ideasDir });

  const buckets = {
    pending: [],
    unsummarized: [],
    cal_unsummarized: [],
    decided: [],
    voided: [],
    no_output: [],
    calibrated: [],
    drifted: [],
    unchecked: [],
    unrun: [],
  };

  let anyCardsDirExists = false;
  const lines = ['轮次                   status                     等待'];
  const driftRows = [];
  const uncheckedRows = [];
  const unrunRows = [];
  const nowMs = Date.now();

  for (const se of scopeErrors) {
    buckets.unchecked.push(se.target);
    uncheckedRows.push('  ' + se.target + '  ' + se.reason);
  }

  for (const sc of scopes) {
    const absBriefs = path.resolve(base, sc.briefsDir);
    const absCards = path.resolve(base, sc.cardsDir);
    const absIdeas = path.resolve(base, sc.ideasDir);
    const cardsSafe = isInsideRoot(base, absCards);
    const briefsSafe = isInsideRoot(base, absBriefs);
    const probeLstat = (p) => {
      try { fs.lstatSync(p); return { exists: true, err: null }; } catch (e) {
        if (e && e.code === 'ENOENT') return { exists: false, err: null };
        return { exists: false, err: e };
      }
    };
    const cardsProbe = probeLstat(absCards);
    const briefsProbe = probeLstat(absBriefs);
    const cardsExists = cardsProbe.exists;
    const briefsExists = briefsProbe.exists;
    if (cardsProbe.err) {
      const dispDir = sc.prefix + sc.cardsDir;
      buckets.unchecked.push(dispDir);
      uncheckedRows.push('  ' + dispDir + '  cards 目录不可访问（' + (cardsProbe.err.code || 'EIO') + '）');
    }
    if (briefsProbe.err) {
      const dispDir = sc.prefix + sc.briefsDir;
      buckets.unchecked.push(dispDir);
      uncheckedRows.push('  ' + dispDir + '  briefs 目录不可访问（' + (briefsProbe.err.code || 'EIO') + '）');
    }
    let hasCardsDir = false;
    if (cardsSafe && cardsExists) {
      try { hasCardsDir = fs.statSync(absCards).isDirectory(); } catch (e) {
        const dispDir = sc.prefix + sc.cardsDir;
        buckets.unchecked.push(dispDir);
        uncheckedRows.push('  ' + dispDir + '  cards 目录不可访问（' + (e && e.code ? e.code : 'EIO') + '）');
      }
    }
    if (hasCardsDir) anyCardsDirExists = true;
    if (!cardsSafe && cardsExists) {
      const dispDir = sc.prefix + sc.cardsDir;
      buckets.unchecked.push(dispDir);
      uncheckedRows.push('  ' + dispDir + '  cards 目录指向仓外联接/软链，已跳过扫描');
    }

    let entries = [];
    if (hasCardsDir) {
      try {
        entries = fs.readdirSync(absCards).sort();
      } catch (e) {
        const dispDir = sc.prefix + sc.cardsDir;
        buckets.unchecked.push(dispDir);
        uncheckedRows.push('  ' + dispDir + '  cards 目录无法读取（' + (e && e.code ? e.code : 'EIO') + '）');
        hasCardsDir = false;
      }
    }
    const manifests = entries.filter((f) => f.endsWith('.manifest'));
    const manifestIdSet = new Set(manifests.map((f) => f.slice(0, -'.manifest'.length)));
    const cardIdSet = new Set();

    for (const f of entries) {
      if (!f.endsWith('.md') || f.includes('_pool') || f === '_summary.md') continue;
      const stem = f.slice(0, -3);
      const lastDot = stem.lastIndexOf('.');
      if (lastDot > 0) cardIdSet.add(stem.slice(0, lastDot));
    }

    // 扫描“有 brief 但尚未跑出 .manifest 或卡片”的未派工孤儿单（同时拦截目录联接与悬空 brief 软链）
    if (!briefsSafe && briefsExists) {
      const dispDir = sc.prefix + sc.briefsDir;
      buckets.unchecked.push(dispDir);
      uncheckedRows.push('  ' + dispDir + '  briefs 目录指向仓外联接/软链，已跳过扫描');
    }
    let briefIds = [];
    if (briefsSafe && briefsExists) {
      try {
        if (fs.statSync(absBriefs).isDirectory()) {
          briefIds = fs.readdirSync(absBriefs)
            .filter((f) => f.endsWith('.md') && !f.startsWith('.') && !f.includes('_pool') && f !== 'dead-ends.md' && f !== '_summary.md')
            .map((f) => f.slice(0, -3))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        }
      } catch (e) {
        const dispDir = sc.prefix + sc.briefsDir;
        buckets.unchecked.push(dispDir);
        uncheckedRows.push('  ' + dispDir + '  briefs 目录无法读取（' + (e && e.code ? e.code : 'EIO') + '）');
      }
    }
    for (const bid of briefIds) {
      if (!manifestIdSet.has(bid) && !cardIdSet.has(bid)) {
        const disp = sc.prefix + bid;
        const bPath = path.join(absBriefs, bid + '.md');
        const bRd = readFileInsideRoot(base, bPath, { maxBytes: 1 });
        if (!bRd.ok) {
          buckets.unchecked.push(disp);
          uncheckedRows.push('  ' + disp + '  工单不可安全读取或为悬空/仓外软链（' + (bRd.code || 'EIO') + '）');
        } else {
          buckets.unrun.push(disp);
          unrunRows.push('  ' + disp + '  （已有工单 ' + path.posix.join(sc.briefsDir.replace(/\\/g, '/'), bid + '.md') + '，尚未派工出票）');
        }
      }
    }

    if (!hasCardsDir) continue;

    for (const mfName of manifests) {
      const id = mfName.slice(0, -'.manifest'.length);
      const disp = sc.prefix + id;
      const mfPath = path.join(absCards, mfName);
      const mfRead = readFileInsideRoot(base, mfPath);
      if (!mfRead.ok) {
        buckets.unchecked.push(disp);
        uncheckedRows.push('  ' + disp + '  manifest 无法安全读取或指向仓外（' + (mfRead.code || 'EIO') + '）');
        continue;
      }
      const mfText = mfRead.text;
      const stMatch = mfText.match(/ status=(.*?) -->/);
      const st = stMatch && stMatch[1] ? stMatch[1].trim() : '未记录';
      const isCal = /^(?:smoke|calib)_/.test(id);

      if (isCal) {
        buckets.calibrated.push(disp);
        lines.push('  校准 ' + disp.padEnd(18) + ' ' + st);
      }
      if (st.startsWith('VOID')) {
        buckets.voided.push(disp);
        lines.push('  作废 ' + disp.padEnd(18) + ' ' + st + '（不必裁决）');
        continue;
      }
      if (st.startsWith('NO-OUTPUT')) {
        buckets.no_output.push(disp);
        lines.push('  无产出 ' + disp.padEnd(18) + ' ' + st + '（不必裁决：修好后端后重跑）');
        continue;
      }

      const shaMatch = mfText.match(/\bsha=([0-9a-f]+)/);
      const msha = shaMatch ? shaMatch[1] : '';
      const briefPath = path.join(absBriefs, id + '.md');
      const driftReasons = [];
      const uncheckedReasons = [];

      if (!msha) {
        uncheckedReasons.push('manifest 缺 sha=，指纹无法核对');
      } else {
        const bRdCheck = fs.existsSync(briefPath) ? readFileInsideRoot(base, briefPath) : { ok: false, code: 'ENOENT' };
        if (!bRdCheck.ok) {
          uncheckedReasons.push(bRdCheck.code === 'ENOENT'
            ? ('工单不在盘上（' + path.posix.join(sc.briefsDir.replace(/\\/g, '/'), id + '.md') + '），漂移无法核对')
            : ('工单无法安全读取或指向仓外（' + (bRdCheck.code || 'EIO') + '），漂移无法核对'));
        } else {
          const bsha = crypto.createHash('sha256').update(bRdCheck.buf).digest('hex').slice(0, 12);
          const bLfSha = sha12TextLf(bRdCheck.text);
          if (bsha !== msha && bLfSha !== msha) {
            driftReasons.push('工单已改（记 ' + msha + '，现 ' + bsha + '，本轮未重跑）');
          }
        }
      }

      const mfParsed = readManifest(mfText);
      if (mfParsed.invalid) {
        uncheckedReasons.push(
          mfParsed.schemaInvalid
            ? 'manifest 的 schema= 版本声明非法或存在多行冲突，证据链无法核对'
            : 'manifest 的 votes:/seats: 记录缺失、非法或存在多行冲突，票源无法核对',
        );
      } else {
        const votes = [...mfParsed.seats];
        const missingVotes = [];
        const mismatchedCardShas = [];
        const reportedMissingCardShaSeats = new Set();
        for (const v of votes) {
          const cardPath = path.join(absCards, id + '.' + v + '.md');
          const hasCardShaEntry = Boolean(
            mfParsed.cardShas !== null
            && Object.prototype.hasOwnProperty.call(mfParsed.cardShas, v)
            && /^[0-9a-f]{12}$/.test(mfParsed.cardShas[v] || ''),
          );
          if (!fs.existsSync(cardPath)) {
            missingVotes.push(v);
            if (mfParsed.cardShas !== null && !hasCardShaEntry) {
              reportedMissingCardShaSeats.add(v);
              uncheckedReasons.push('manifest 的 card_shas 缺少座位 ' + v);
            }
            continue;
          }
          if (mfParsed.cardShas !== null) {
            if (!hasCardShaEntry) {
              reportedMissingCardShaSeats.add(v);
              uncheckedReasons.push('manifest 的 card_shas 缺少座位 ' + v);
            } else {
              const expCardSha = mfParsed.cardShas[v];
              const cRd = readFileInsideRoot(base, cardPath);
              if (!cRd.ok) {
                uncheckedReasons.push('卡片 ' + id + '.' + v + '.md 无法安全读取或指向仓外');
              } else if (sha12CardLf(cRd.text) !== expCardSha) {
                mismatchedCardShas.push(v);
              }
            }
          }
        }
        if (missingVotes.length > 0) {
          driftReasons.push('votes 里的卡不在盘上: ' + missingVotes.join(' '));
        }
        if (mismatchedCardShas.length > 0) {
          driftReasons.push('卡片内容与 manifest card_shas 不符: ' + mismatchedCardShas.join(' '));
        }
        if (mfParsed.cardShasMissing) {
          uncheckedReasons.push('manifest (schema=' + mfParsed.schema + ') 缺少必填的 card_shas: 行，卡片一致性无法核对');
        } else if (mfParsed.cardShasInvalid && reportedMissingCardShaSeats.size === 0) {
          uncheckedReasons.push('manifest 的 card_shas: 格式非法或存在多行冲突，卡片一致性无法核对');
        }
      }
      if (mfParsed.invalid && mfParsed.cardShasInvalid && !mfParsed.cardShasMissing && mfParsed.cardShasMissingSeats.length === 0) {
        uncheckedReasons.push('manifest 的 card_shas: 格式非法或存在多行冲突，卡片一致性无法核对');
      }

      if (driftReasons.length > 0) {
        buckets.drifted.push(disp);
        driftRows.push('  ' + disp + '  ' + driftReasons.join('；'));
      }
      if (uncheckedReasons.length > 0) {
        buckets.unchecked.push(disp);
        uncheckedRows.push('  ' + disp + '  ' + uncheckedReasons.join('；'));
      }

      if (isCal) continue;

      const verdictPath = path.join(absIdeas, 'verdict-' + id + '.md');
      if (fs.existsSync(verdictPath)) {
        const bRd = fs.existsSync(briefPath) ? readFileInsideRoot(base, briefPath) : { ok: false };
        const curBriefRawSha = bRd.ok ? crypto.createHash('sha256').update(bRd.buf).digest('hex').slice(0, 12) : '';
        const curBriefLfSha = bRd.ok ? sha12TextLf(bRd.text) : '';
        const vRd = readFileInsideRoot(base, verdictPath);
        const vParsed = vRd.ok
          ? parseVerdictText(vRd.text, {
              expectedBriefSha: curBriefLfSha,
              expectedRawSha: curBriefRawSha,
              briefMissing: !bRd.ok,
            })
          : { decision: null, stale: true };
        if (vParsed.decision && !currentVerdictEvidence(base,verdictPath,vRd.text)) {
          buckets.pending.push(disp);
          lines.push(disp.padEnd(22)+' 裁决依据已过期（需重新核对实验、评审和基线版本）');
          continue;
        }
        if (vParsed.decision) {
          buckets.decided.push(disp);
          continue;
        }
        buckets.pending.push(disp);
        if (vParsed.stale) {
          lines.push(disp.padEnd(22) + ' ' + '裁决绑定旧版或已删工单'.padEnd(26) + ' （brief_sha 漂移/损坏或工单缺失，需核对）');
        } else {
          lines.push(disp.padEnd(22) + ' ' + '决定栏仍是模板态'.padEnd(26) + ' （文件在，结论未填）');
        }
        continue;
      }

      let days = 0;
      try {
        days = Math.max(0, Math.floor((nowMs - fs.statSync(mfPath).mtimeMs) / 86400000));
      } catch {
        days = 0;
      }
      buckets.pending.push(disp);
      lines.push(disp.padEnd(22) + ' ' + st.padEnd(26) + ' ' + days + ' 天');
    }

    // 扫描有卡无 manifest 的轮次（按轮次 ID 去重）
    const seenUnsum = new Set();
    for (const f of entries) {
      if (!f.endsWith('.md') || f.includes('_pool') || f === '_summary.md') continue;
      const stem = f.slice(0, -3);
      const lastDot = stem.lastIndexOf('.');
      if (lastDot <= 0) continue;
      const cid = stem.slice(0, lastDot);
      if (seenUnsum.has(cid)) continue;
      if (fs.existsSync(path.join(absCards, cid + '.manifest'))) continue;
      seenUnsum.add(cid);
      const disp = sc.prefix + cid;
      if (/^(?:smoke|calib)_/.test(cid)) {
        buckets.cal_unsummarized.push(disp);
        lines.push(disp.padEnd(22) + ' 无 manifest（校准轮，没汇总完）');
      } else {
        buckets.unsummarized.push(disp);
        lines.push(disp.padEnd(22) + ' 无 manifest（这轮没汇总完）');
      }
    }
  }

  const primaryScope = scopes[0];
  if (!anyCardsDirExists && buckets.unrun.length === 0 && buckets.unchecked.length === 0) {
    const report = '尚未产生评审卡片记录（' + primaryScope.cardsDir + ' 不存在）\n✓ 没有悬空的轮次\n';
    return { ok: true, rc: 0, pendingCount: 0, buckets, report };
  }

  lines.push('');
  lines.push(
    '待裁决 ' + buckets.pending.length +
    ' ／ 未汇总 ' + buckets.unsummarized.length +
    ' ／ 校准轮未汇总 ' + buckets.cal_unsummarized.length +
    ' ／ 已裁决 ' + buckets.decided.length +
    ' ／ 作废 ' + buckets.voided.length +
    ' ／ 无产出 ' + buckets.no_output.length +
    ' ／ 未派工 ' + buckets.unrun.length +
    ' ／ 校准轮 ' + buckets.calibrated.length +
    ' ／ 证据漂移 ' + buckets.drifted.length +
    ' ／ 无法核对 ' + buckets.unchecked.length
  );

  if (buckets.unrun.length > 0) {
    lines.push('→ 未派工孤儿单 ' + buckets.unrun.length + ' 单：已有工单但尚未跑出 .manifest 或评审卡片');
    lines.push(...unrunRows);
  }
  if (buckets.voided.length > 0) {
    lines.push('→ 作废的 ' + buckets.voided.length + ' 轮不必裁决，但等于未跑过：换不同源的模型重跑');
  }
  if (buckets.no_output.length > 0) {
    lines.push('→ 无产出的 ' + buckets.no_output.length + ' 轮：一票都未产出（status=NO-OUTPUT*），修好后端重跑');
  }
  if (buckets.drifted.length > 0) {
    lines.push('→ 证据漂移 ' + buckets.drifted.length + ' 轮：工单指纹或卡片与 manifest 记录不符');
    lines.push(...driftRows);
  }
  if (buckets.unchecked.length > 0) {
    lines.push('→ 无法核对 ' + buckets.unchecked.length + ' 轮：工单或指纹缺失，证据链状态未知');
    lines.push(...uncheckedRows);
  }
  if (buckets.cal_unsummarized.length > 0) {
    lines.push('→ 校准轮未汇总 ' + buckets.cal_unsummarized.length + ' 轮：有卡但无 manifest');
  }

  const needsAttention =
    buckets.pending.length > 0 ||
    buckets.unsummarized.length > 0 ||
    buckets.no_output.length > 0 ||
    buckets.unchecked.length > 0;

  if (needsAttention) {
    lines.push('→ 读 ' + primaryScope.cardsDir + '/<id>.manifest 与各票，由人撰写 ' + primaryScope.ideasDir + '/verdict-<id>.md');
    return {
      ok: true,
      rc: 1,
      pendingCount: buckets.pending.length,
      buckets,
      report: lines.join('\n') + '\n',
    };
  }

  if (buckets.cal_unsummarized.length === 0) {
    lines.push('✓ 没有悬空的轮次');
  }
  return {
    ok: true,
    rc: 0,
    pendingCount: 0,
    buckets,
    report: lines.join('\n') + '\n',
  };
}

// ── 6. 跨工单横向评审总表（解决 20 单逐张翻卡疲劳）──────────────────────────
function extractCardMetaHeader(rawText, fallbackSeat) {
  const firstLine = String(rawText || '').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] || '';
  if (!firstLine.startsWith('<!--')) {
    return { agent: fallbackSeat, model: 'unknown', declared: '', sha: '' };
  }
  const be = (firstLine.match(/\bbackend=([^\s>]+)/) || [])[1] || fallbackSeat;
  const mdl = (firstLine.match(/\bmodel=([^\s>]+)/) || [])[1] || 'unknown';
  const dec = (firstLine.match(/\bdeclared=([^\s>]+)/) || [])[1] || '';
  const sha = ((firstLine.match(/\b(?:brief_sha|sha)=([0-9a-f]{12})\b/i) || [])[1] || '').toLowerCase();
  return { agent: be, model: dec || mdl, declared: dec, sha };
}

function isVerifiedOkManifestStatus(st) {
  const s = String(st || '').trim();
  return s === 'OK' || /^OK\([^()]+\)$/.test(s);
}

const MANIFEST_EXPLICIT_NONE = Symbol('MANIFEST_EXPLICIT_NONE');

function parseManifestSchema(mfText) {
  const txt = String(mfText || '').replace(/^\uFEFF/, '');
  const headers = [...txt.matchAll(/<!--\s*manifest\b([^\r\n]*?)(?:-->|$)/gim)];
  const schemas = new Set();
  let invalid = false;
  for (const h of headers) {
    const attrs = String(h[1] || '');
    for (const m of attrs.matchAll(/\bschema=([^\s>]+)/gi)) {
      const raw = String(m[1] || '').trim();
      if (!/^[1-9]\d*$/.test(raw)) {
        invalid = true;
      } else {
        schemas.add(Number(raw));
      }
    }
  }
  if (schemas.size > 1) invalid = true;
  const schema = (!invalid && schemas.size === 1) ? [...schemas][0] : 1;
  return { schema, explicit: schemas.size > 0, invalid };
}

function parseManifestSeatSet(mfText, schemaInfo = null) {
  const seatSet = new Set();
  const txt = String(mfText || '').replace(/^\uFEFF/, '');
  // 扫描全部 manifest 头部注释（不限于物理第 1 行，防前置空行绕过 schema>=2 强校验）
  const sInfo = schemaInfo || parseManifestSchema(txt);
  const requireVotes = sInfo.invalid || sInfo.schema >= 2;
  const votesMatches = [...txt.matchAll(/^votes:[ \t]*(.*)$/gm)];
  if (votesMatches.length > 0) {
    // 扫描全部 votes: 行：schema>=2 中 votes: 为唯一票源，若出现多行互相冲突（如 votes: codex 与 votes: none）一律按损坏拒票
    let canonicalKey = null;
    let explicitNone = false;
    for (const vm of votesMatches) {
      const raw = String(vm[1] || '').trim();
      if (!raw || raw.toLowerCase() === 'none') {
        if (canonicalKey !== null && canonicalKey !== MANIFEST_EXPLICIT_NONE) {
          return { seats: new Set(), explicitNone: false, invalid: true };
        }
        canonicalKey = MANIFEST_EXPLICIT_NONE;
        explicitNone = true;
        continue;
      }
      const lineSeats = new Set();
      for (const tok of raw.split(/\s+/)) {
        const clean = tok.trim();
        if (!clean) continue;
        if (!/^[A-Za-z0-9_-]+$/.test(clean)) {
          return { seats: new Set(), explicitNone: false, invalid: true };
        }
        lineSeats.add(clean);
      }
      if (lineSeats.size === 0) {
        return { seats: new Set(), explicitNone: false, invalid: true };
      }
      const lineKey = [...lineSeats].sort().join(' ');
      if (canonicalKey !== null && canonicalKey !== lineKey) {
        return { seats: new Set(), explicitNone: false, invalid: true };
      }
      canonicalKey = lineKey;
      for (const s of lineSeats) seatSet.add(s);
    }
    return { seats: seatSet, explicitNone, invalid: !explicitNone && seatSet.size === 0 };
  }
  // schema>=2 强制要求存在 votes: 行，缺失即判证据不完整，绝不回退 seats:
  if (requireVotes) {
    return { seats: seatSet, explicitNone: false, invalid: true };
  }
  // 仅兼容 schema=1 / 无 schema 标记的历史旧格式（读取 seats:，绝不回退到自由诊断行 `seat → verdict:`）
  const seatsM = txt.match(/^seats:[ \t]*(.+)$/m);
  if (seatsM && seatsM[1]) {
    for (const part of seatsM[1].split(/[,\s]+/)) {
      const clean = part.trim();
      if (!clean) continue;
      const eq = clean.indexOf('=');
      const tag = eq > 0 ? clean.slice(0, eq).trim() : clean;
      if (!/^[A-Za-z0-9_-]+$/.test(tag)) {
        return { seats: new Set(), explicitNone: false, invalid: true };
      }
      seatSet.add(tag);
    }
    return { seats: seatSet, explicitNone: false, invalid: seatSet.size === 0 };
  }
  return { seats: seatSet, explicitNone: false, invalid: true };
}

function parseManifestCardShas(mfText) {
  const txt = String(mfText || '').replace(/^\uFEFF/, '');
  const matches = [...txt.matchAll(/^card_shas:[ \t]*(.*)$/gm)];
  if (matches.length === 0) {
    return { cardShas: null, invalid: false };
  }
  let canonicalKey = null;
  let finalMap = null;
  for (const m of matches) {
    const raw = String(m[1] || '').trim();
    if (!raw) {
      return { cardShas: null, invalid: true };
    }
    const curMap = Object.create(null);
    if (raw.toLowerCase() !== 'none') {
      const toks = raw.split(/\s+/).filter(Boolean);
      if (toks.length === 0) {
        return { cardShas: null, invalid: true };
      }
      for (const tok of toks) {
        const kv = tok.match(/^([A-Za-z0-9_-]+)=([0-9a-f]{12})$/i);
        if (!kv) {
          return { cardShas: null, invalid: true };
        }
        const seat = kv[1];
        const sha = kv[2].toLowerCase();
        if (curMap[seat] && curMap[seat] !== sha) {
          return { cardShas: null, invalid: true };
        }
        curMap[seat] = sha;
      }
    }
    const key = Object.keys(curMap).sort().map((k) => k + '=' + curMap[k]).join(' ');
    if (canonicalKey !== null && canonicalKey !== key) {
      return { cardShas: null, invalid: true };
    }
    canonicalKey = key;
    finalMap = { ...curMap };
  }
  return { cardShas: finalMap, invalid: false };
}

export function readManifest(mfText) {
  const txt = String(mfText || '').replace(/^\uFEFF/, '');
  const stMatch = txt.match(/ status=(.*?) -->/);
  const status = stMatch && stMatch[1] ? stMatch[1].trim() : 'UNKNOWN';
  const shaMatch = txt.match(/\bsha=([0-9a-f]{12})\b/i);
  const sha = shaMatch && shaMatch[1] ? shaMatch[1].toLowerCase() : '';
  const schemaInfo = parseManifestSchema(txt);
  const seatsParsed = parseManifestSeatSet(txt, schemaInfo);
  const cardShasParsed = parseManifestCardShas(txt);
  const requireCardShas = !schemaInfo.invalid && schemaInfo.schema >= 3 && !seatsParsed.invalid && seatsParsed.seats.size > 0;
  const cardShasMissing = requireCardShas && !cardShasParsed.invalid && cardShasParsed.cardShas === null;
  const cardShasMissingSeats = (!cardShasParsed.invalid && cardShasParsed.cardShas !== null && !seatsParsed.invalid)
    ? [...seatsParsed.seats].filter((s) => !(
        Object.prototype.hasOwnProperty.call(cardShasParsed.cardShas, s)
        && /^[0-9a-f]{12}$/.test(cardShasParsed.cardShas[s] || '')
      ))
    : [];
  const cardShasInvalid = Boolean(
    cardShasParsed.invalid
    || cardShasMissing
    || (requireCardShas && cardShasMissingSeats.length > 0),
  );
  const smMatch = txt.match(/^shared_models:\s*(.+)$/m);
  const sharedModels = smMatch ? smMatch[1].trim() : '';
  return {
    schema: schemaInfo.schema,
    schemaInvalid: schemaInfo.invalid,
    status,
    sha,
    seats: seatsParsed.seats,
    explicitNone: seatsParsed.explicitNone,
    invalid: seatsParsed.invalid || schemaInfo.invalid,
    cardShas: cardShasParsed.cardShas,
    cardShasInvalid,
    cardShasMissing,
    cardShasMissingSeats,
    sharedModels,
  };
}

function summarizeCardCoreReason(data, verdict) {
  if (!data || typeof data !== 'object') return 'YAML 解析失败';
  if (verdict === 'kill' && data.kill_reason && typeof data.kill_reason !== 'boolean') {
    const kr = String(data.kill_reason).replace(/\s+/g, ' ').trim();
    if (kr && kr.toLowerCase() !== 'null' && kr.toLowerCase() !== 'none') return kr;
  }
  if (verdict === 'revise' && Array.isArray(data.missing_info) && data.missing_info.length > 0) {
    const firstMiss = String(data.missing_info[0] ?? '').replace(/\s+/g, ' ').trim();
    if (firstMiss) return '需补信息: ' + firstMiss;
  }

  const scored = [];
  for (const d of DIMS) {
    const obj = data[d];
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const s = typeof obj.score === 'number' ? obj.score : NaN;
      const r = obj.reason ? String(obj.reason).replace(/\s+/g, ' ').trim() : '';
      if (r) scored.push({ dim: d, score: Number.isFinite(s) ? s : 3, reason: r });
    }
  }
  if (scored.length === 0) return '—';
  if (verdict === 'go') {
    scored.sort((a, b) => b.score - a.score);
  } else {
    scored.sort((a, b) => a.score - b.score);
  }
  return scored[0].dim + '(' + scored[0].score + '): ' + scored[0].reason;
}

function extractBriefOneLiner(briefPath) {
  try {
    const text = fs.readFileSync(briefPath, 'utf8').replace(/\r\n/g, '\n');
    const titleInline = text.match(/^\*\*ID\*\*\s*:\s*idea_\d+\s*(?:[—\-:：]\s*(.+))?$/m);
    const titleLine = text.match(/^\*\*标题\*\*\s*[：:]\s*(.+)$/m);
    const title = (titleInline && titleInline[1] ? titleInline[1].trim() : '')
      || (titleLine && titleLine[1] ? titleLine[1].trim() : '');

    const lines = text.split('\n');
    const hypHeaderRe = /^([ \t]*)(?:([-*+])[ \t]*)?(?:\*\*[ \t]*(?:假设|Hypothesis)[ \t]*(?:\*\*[ \t]*[：:]|[：:][ \t]*\*\*)|(?:假设|Hypothesis)[ \t]*[：:])[ \t]*(.*)$/i;
    const stopFieldRe = /^[ \t]*(?:[-*+][ \t]*)?(?:\*\*[ \t]*(?:假设|做法|最小证伪实验|预测|主读数|判据|若失败说明什么|读数定义|Hypothesis|Method|Prediction)[ \t]*(?:\*\*[ \t]*[：:]|[：:][ \t]*\*\*)|(?:假设|做法|最小证伪实验|预测|主读数|判据|若失败说明什么|读数定义|Hypothesis|Method|Prediction)[ \t]*[：:])/i;
    let hyp = '';
    for (let i = 0; i < lines.length; i += 1) {
      const hm = lines[i].match(hypHeaderRe);
      if (!hm) continue;
      const inline = (hm[3] || '').trim();
      if (inline) {
        hyp = inline;
      } else {
        const hdrInd = (hm[1] || '').replace(/\t/g, '    ').length;
        const hasBul = Boolean(hm[2]);
        for (let j = i + 1; j < lines.length; j += 1) {
          const t = lines[j].trim();
          if (!t) continue;
          if (/^#{1,6}[ \t]/.test(t) || /^(?:[-*_][ \t]*){3,}$/.test(t)) break;
          const ind = lines[j].match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
          if (ind <= hdrInd && stopFieldRe.test(lines[j])) break;
          if (hasBul && ind <= hdrInd && /^[-*+][ \t]+/.test(t)) break;
          hyp = t.replace(/^(?:[-*+]|\d+[.)、])\s+/, '').trim();
          break;
        }
      }
      break;
    }

    if (title && hyp) return title + ' —— ' + hyp;
    return title || hyp || '';
  } catch {
    return '';
  }
}

function sanitizeMdInlinePlain(s) {
  return String(s ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/([*`])/g, '\\$1')
    .trim();
}

function formatPerVoteSummaryCell(votes, maxChars = 320) {
  if (!Array.isArray(votes) || votes.length === 0) return '—';
  const tokens = votes.map((v) => {
    const scTag = v.sum5d !== null
      ? '[' + (Number.isInteger(v.sum5d) ? String(v.sum5d) : v.sum5d.toFixed(1)) + '/25]'
      : '';
    return sanitizeMdInlinePlain(v.seat)
      + '(' + sanitizeMdInlinePlain(v.model) + ')→**'
      + sanitizeMdInlinePlain(v.verdict) + '**' + scTag;
  });
  const full = tokens.join('; ');
  if ([...full].length <= maxChars || tokens.length === 1) return full;
  const kept = [];
  let usedLen = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const remainingAfter = tokens.length - (i + 1);
    const suffixReserve = remainingAfter > 0 ? ('; …(+' + remainingAfter + '票)').length : 0;
    const addLen = (kept.length > 0 ? 2 : 0) + [...tok].length;
    if (kept.length > 0 && usedLen + addLen + suffixReserve > maxChars) {
      break;
    }
    kept.push(tok);
    usedLen += addLen;
  }
  const omitted = tokens.length - kept.length;
  return omitted > 0 ? kept.join('; ') + '; …(+' + omitted + '票)' : kept.join('; ');
}

function balanceTruncatedInlineMd(cut) {
  let out = String(cut || '').replace(/\\+$/, '');
  // 1) 先平衡未闭合的行内反引号 `` ` ``，防止后续补全的 `**` 被吞进代码跨度
  const tickCount = (out.match(/`/g) || []).length;
  if (tickCount % 2 === 1) {
    if (out.endsWith('`')) out = out.slice(0, -1);
    else out += '`';
  }
  const stripCodeSpans = (s) => s.replace(/`[^`]*`/g, '');
  // 2) 若截断落在代码跨度外的 `**` 中间，先处理末尾孤立 `*`（避免形成 `**go*…` 或 `→*…`）
  if (/(?<!\*)\*$/.test(out)) {
    const before = out.slice(0, -1);
    const boldCountBefore = (stripCodeSpans(before).match(/\*\*/g) || []).length;
    if (boldCountBefore % 2 === 1) {
      const trimmedBefore = before.trimEnd();
      if (trimmedBefore.endsWith('**')) out = trimmedBefore.slice(0, -2).trimEnd();
      else out = trimmedBefore + '**';
    } else {
      const loneStars = (stripCodeSpans(out).replace(/\*\*/g, '').match(/\*/g) || []).length;
      if (loneStars % 2 === 1) out = before;
    }
  }
  // 3) 仅统计代码跨度外的 `**`，并在闭合前剥除尾随空白以满足 CommonMark right-flanking 规则
  const boldCount = (stripCodeSpans(out).match(/\*\*/g) || []).length;
  if (boldCount % 2 === 1) {
    const trimmed = out.trimEnd();
    if (trimmed.endsWith('**')) out = trimmed.slice(0, -2).trimEnd();
    else out = trimmed + '**';
  }
  return out;
}

export function escapeMdCell(s, maxLen = 96) {
  const normalized = String(s ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '—';
  const chars = [...normalized];
  if (chars.length <= maxLen) {
    return normalized.replace(/\|/g, '\\|');
  }
  const cut = balanceTruncatedInlineMd(chars.slice(0, Math.max(1, maxLen - 1)).join(''));
  return cut.replace(/\|/g, '\\|') + '…';
}

export function summarizeTopic(rootDir, opts = {}) {
  const {
    topic = null,
    writeFile = true,
    briefsDir = null,
    cardsDir = null,
    ideasDir = null,
    outPath: explicitOut = null,
    sortBy = undefined,
    sort = undefined,
  } = opts || {};

  const rawSort = sortBy !== undefined && sortBy !== null
    ? sortBy
    : (sort !== undefined && sort !== null ? sort : 'rank');
  const sortMode = String(rawSort).trim().toLowerCase() || 'rank';
  if (sortMode !== 'rank' && sortMode !== 'id') {
    const msg = `summarizeTopic: --sort 仅支持 rank 或 id（当前: ${rawSort}）`;
    return { ok: false, rc: 1, error: msg, stderr: msg + '\n' };
  }

  const base = path.resolve(String(rootDir || '.'));
  const topicTrim = topic !== null && topic !== undefined ? String(topic).trim() : '';
  if (topicTrim && (!/^[A-Za-z0-9._-]+$/.test(topicTrim) || topicTrim === '.' || topicTrim === '..')) {
    const msg = `summarizeTopic: 非法的 topic 名称（仅允许字母、数字、点、下划线与连字符）: ${JSON.stringify(topicTrim)}`;
    return { ok: false, rc: 1, error: msg, stderr: msg + '\n' };
  }
  const { scopes, scopeErrors } = enumerateTopicScopes(base, { topic: topicTrim || null, briefsDir, cardsDir, ideasDir });
  const fatalScopeErr = scopeErrors.find((e) => e.fatal);
  if (fatalScopeErr) {
    const msg = `summarizeTopic: ${fatalScopeErr.target}: ${fatalScopeErr.reason}`;
    return { ok: false, rc: 2, error: msg, stderr: msg + '\n' };
  }

  const defaultRelOut = topicTrim
    ? path.posix.join('ideas', topicTrim, '_summary.md')
    : path.posix.join(ideasDir || 'ideas', '_summary.md');
  const resolvedOutPath = explicitOut
    ? (path.isAbsolute(explicitOut) ? explicitOut : path.resolve(base, explicitOut))
    : path.resolve(base, defaultRelOut);
  if (writeFile !== false && !isInsideRoot(base, resolvedOutPath)) {
    const msg = `summarizeTopic: 输出路径越出项目根目录: ${resolvedOutPath}`;
    return { ok: false, rc: 2, error: msg, stderr: msg + '\n' };
  }

  const items = [];

  for (const sc of scopes) {
    const absBriefs = path.resolve(base, sc.briefsDir);
    const absCards = path.resolve(base, sc.cardsDir);
    const absIdeas = path.resolve(base, sc.ideasDir);
    if (!isInsideRoot(base, absBriefs) || !isInsideRoot(base, absCards)) {
      const msg = `summarizeTopic: 扫描目录越出项目根目录（briefsDir=${sc.briefsDir}, cardsDir=${sc.cardsDir}）`;
      return { ok: false, rc: 2, error: msg, stderr: msg + '\n' };
    }

    const idSet = new Set(collectBriefIds(absBriefs));
    const cardFilesByIdea = new Map();

    if (fs.existsSync(absCards) && fs.statSync(absCards).isDirectory()) {
      for (const f of fs.readdirSync(absCards).sort()) {
        if (f.endsWith('.manifest')) {
          idSet.add(f.slice(0, -'.manifest'.length));
          continue;
        }
        if (!f.endsWith('.md') || f.includes('_pool') || f === '_summary.md') continue;
        const stem = f.slice(0, -3);
        const dotIdx = stem.lastIndexOf('.');
        if (dotIdx <= 0) continue;
        const iid = stem.slice(0, dotIdx);
        const seat = stem.slice(dotIdx + 1);
        idSet.add(iid);
        if (!cardFilesByIdea.has(iid)) cardFilesByIdea.set(iid, []);
        cardFilesByIdea.get(iid).push({ seat, filePath: path.join(absCards, f) });
      }
    }

    const sortedIds = [...idSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const id of sortedIds) {
      const dispId = sc.prefix + id;
      const briefPath = path.join(absBriefs, id + '.md');
      const briefRead = fs.existsSync(briefPath) ? readFileInsideRoot(base, briefPath) : { ok: false };
      const hasBrief = briefRead.ok;
      const briefSha12 = hasBrief
        ? crypto.createHash('sha256').update(briefRead.buf).digest('hex').slice(0, 12)
        : null;
      const briefLfSha12 = hasBrief ? sha12TextLf(briefRead.text) : null;
      const shaMatchesBrief = (cand) => Boolean(
        hasBrief && cand && (cand === briefSha12 || cand === briefLfSha12),
      );
      const oneLiner = hasBrief ? extractBriefOneLiner(briefRead.realPath) : '';

      const mfPath = path.join(absCards, id + '.manifest');
      let manifestSchema = 1;
      let manifestStatus = 'UNRUN';
      let manifestSha = '';
      let manifestSeatSet = new Set();
      let manifestCardShas = null;
      let sharedModels = '';
      let manifestBriefMismatch = false;
      let manifestCardShaMismatch = false;
      let manifestEvidenceMissing = false;
      if (fs.existsSync(mfPath)) {
        const mfRead = readFileInsideRoot(base, mfPath);
        if (mfRead.ok) {
          const mfParsed = readManifest(mfRead.text);
          manifestSchema = mfParsed.schema;
          manifestStatus = mfParsed.status;
          manifestSha = mfParsed.sha;
          manifestSeatSet = mfParsed.seats;
          manifestCardShas = mfParsed.cardShas;
          sharedModels = mfParsed.sharedModels;
          if (!hasBrief) {
            manifestEvidenceMissing = true;
          } else if (!manifestSha) {
            manifestEvidenceMissing = true;
          } else if (!shaMatchesBrief(manifestSha)) {
            manifestBriefMismatch = true;
          }
          if (mfParsed.invalid || mfParsed.explicitNone || manifestSeatSet.size === 0 || mfParsed.cardShasInvalid) {
            manifestEvidenceMissing = true;
          }
        } else {
          manifestStatus = 'UNKNOWN';
          manifestEvidenceMissing = true;
        }
      } else if ((cardFilesByIdea.get(id) || []).length > 0) {
        manifestStatus = 'UNSUMMARIZED';
      }
      const isStatusVerifiedOk = isVerifiedOkManifestStatus(manifestStatus);

      const readableCards = [];
      const diskCardBySeat = new Map();
      for (const cEntry of (cardFilesByIdea.get(id) || [])) {
        const cardRead = readFileInsideRoot(base, cEntry.filePath);
        if (!cardRead.ok) continue;
        readableCards.push({ cEntry, cardRead });
        diskCardBySeat.set(cEntry.seat, cardRead);
      }

      const cardShaMismatchSeats = new Set();
      if (isStatusVerifiedOk && manifestSeatSet.size > 0) {
        if (manifestSchema >= 3 && manifestCardShas === null) {
          manifestEvidenceMissing = true;
        }
        for (const reqSeat of manifestSeatSet) {
          const diskCard = diskCardBySeat.get(reqSeat);
          if (!diskCard) {
            manifestEvidenceMissing = true;
            continue;
          }
          if (manifestCardShas !== null) {
            const hasExpected = Object.prototype.hasOwnProperty.call(manifestCardShas, reqSeat)
              && /^[0-9a-f]{12}$/.test(manifestCardShas[reqSeat] || '');
            if (!hasExpected) {
              manifestEvidenceMissing = true;
            } else if (sha12CardLf(diskCard.text) !== manifestCardShas[reqSeat]) {
              manifestCardShaMismatch = true;
              cardShaMismatchSeats.add(reqSeat);
            }
          }
        }
      }

      const votes = [];
      let goCount = 0;
      let reviseCount = 0;
      let killCount = 0;
      const validScaled25 = [];
      const validMean5 = [];
      const validConfs = [];

      for (const { cEntry, cardRead } of readableCards) {
        const rawCard = cardRead.text;
        const meta = extractCardMetaHeader(rawCard, cEntry.seat);
        const ex = extractCardVerdict(rawCard);
        const cardChk = checkCardText(rawCard, { name: path.basename(cEntry.filePath), expectedIdeaId: id });
        let excludedReason = '';
        if (!hasBrief) {
          excludedReason = 'brief-missing';
        } else if (!isStatusVerifiedOk) {
          excludedReason = 'manifest-status-not-ok:' + manifestStatus;
        } else if (manifestBriefMismatch) {
          excludedReason = 'manifest-brief-sha-mismatch';
        } else if (cardShaMismatchSeats.has(cEntry.seat)) {
          excludedReason = 'card-content-sha-mismatch';
        } else if (manifestCardShaMismatch) {
          excludedReason = 'manifest-card-sha-mismatch';
        } else if (manifestEvidenceMissing) {
          excludedReason = 'manifest-evidence-missing';
        } else if (!manifestSeatSet.has(cEntry.seat)) {
          excludedReason = 'not-in-manifest';
        } else if (!meta.sha) {
          excludedReason = 'card-sha-missing';
        } else if (!shaMatchesBrief(meta.sha)) {
          excludedReason = 'card-brief-sha-mismatch';
        } else if (!cardChk.ok) {
          excludedReason = 'card-check-failed';
        }

        const rawVerdict = ex.found && ex.verdict ? ex.verdict : 'invalid';
        const isVerifiedVote = !excludedReason && (rawVerdict === 'go' || rawVerdict === 'revise' || rawVerdict === 'kill');
        const v = isVerifiedVote ? rawVerdict : 'invalid';

        const dimScores = {};
        if (ex.found && ex.data) {
          for (const d of DIMS) {
            if (ex.data[d] && typeof ex.data[d].score === 'number' && Number.isFinite(ex.data[d].score)
              && ex.data[d].score >= 1 && ex.data[d].score <= 5) {
              dimScores[d] = ex.data[d].score;
            }
          }
        }
        const dimVals = Object.values(dimScores);
        let voteSum5d = null;
        let voteAvg5d = null;
        if (isVerifiedVote && dimVals.length === DIMS.length) {
          if (v === 'go') goCount++;
          else if (v === 'revise') reviseCount++;
          else if (v === 'kill') killCount++;
          const rawSum = dimVals.reduce((acc, x) => acc + x, 0);
          const rawMean = rawSum / DIMS.length;
          voteSum5d = Math.round(rawSum * 100) / 100;
          voteAvg5d = Math.round(rawMean * 100) / 100;
          validScaled25.push(rawSum);
          validMean5.push(rawMean);
        }
        const confVal = (ex.found && ex.data && typeof ex.data.confidence === 'number' && Number.isFinite(ex.data.confidence))
          ? ex.data.confidence
          : null;
        if (isVerifiedVote && dimVals.length === DIMS.length && confVal !== null) {
          validConfs.push(confVal);
        }
        const coreReason = isVerifiedVote
          ? summarizeCardCoreReason(ex.data, v)
          : (excludedReason === 'card-check-failed'
            ? (String(cardChk.stderr || '').split(/\r?\n/).find((l) => l.trim()) || '卡片校验未通过')
            : (excludedReason || ex.error || '解析失败'));
        votes.push({
          seat: cEntry.seat,
          agent: meta.agent,
          model: meta.model,
          verdict: v,
          valid: isVerifiedVote && dimVals.length === DIMS.length,
          excludedReason: excludedReason || null,
          confidence: confVal,
          scores: dimScores,
          sum5d: voteSum5d,
          avg5d: voteAvg5d,
          reason: coreReason,
        });
      }

      const avgTotal25 = validScaled25.length > 0
        ? Math.round((validScaled25.reduce((acc, x) => acc + x, 0) / validScaled25.length) * 100) / 100
        : null;
      const avg5d = validMean5.length > 0
        ? Math.round((validMean5.reduce((acc, x) => acc + x, 0) / validMean5.length) * 100) / 100
        : null;
      const avgConfidence = validConfs.length > 0
        ? Math.round((validConfs.reduce((acc, x) => acc + x, 0) / validConfs.length) * 10000) / 10000
        : null;

      const verdictPath = path.join(absIdeas, 'verdict-' + id + '.md');
      let humanVerdict = '待裁决';
      if (/^(?:smoke|calib)_/.test(id)) {
        humanVerdict = '校准轮';
      } else if (manifestStatus === 'UNRUN') {
        humanVerdict = '未派工';
      } else if (manifestStatus.startsWith('VOID')) {
        humanVerdict = '已作废';
      } else if (fs.existsSync(verdictPath)) {
        const vRead = readFileInsideRoot(base, verdictPath);
        if (vRead.ok) {
          const vp = parseVerdictText(vRead.text, {
            expectedBriefSha: briefLfSha12 || '',
            expectedRawSha: briefSha12 || '',
            briefMissing: !hasBrief,
          });
          humanVerdict = vp.decision && currentVerdictEvidence(base,verdictPath,vRead.text)
            ? vp.decision : (vp.stale || vp.decision ? '旧版已过期' : '模板未填');
        }
      }

      const evidenceStatus = !isStatusVerifiedOk
        ? 'invalid-status'
        : ((manifestBriefMismatch || manifestCardShaMismatch)
          ? 'mismatch'
          : (manifestEvidenceMissing ? 'unverifiable' : 'verified'));

      items.push({
        id: dispId,
        rawId: id,
        topic: sc.topic,
        rank: null,
        oneLiner,
        manifestStatus,
        manifestSha,
        briefSha: briefSha12 || '',
        manifestBriefMismatch,
        manifestCardShaMismatch,
        manifestEvidenceMissing,
        evidenceStatus,
        sharedModels,
        counts: { go: goCount, revise: reviseCount, kill: killCount },
        avgTotal25,
        avg5d,
        avgConfidence,
        votes,
        humanVerdict,
      });
    }
  }

  const isManifestStatusOk = (st) => isVerifiedOkManifestStatus(st);
  const isRankable = (it) => {
    if (/^(?:smoke|calib)_/.test(it.rawId)) return false;
    if (!isManifestStatusOk(it.manifestStatus)) return false;
    if (it.manifestBriefMismatch || it.manifestCardShaMismatch || it.manifestEvidenceMissing) return false;
    if (it.avgTotal25 === null) return false;
    return (it.counts.go + it.counts.revise + it.counts.kill) > 0;
  };

  const compareRank = (a, b) => {
    const aTot = a.avgTotal25 ?? -1;
    const bTot = b.avgTotal25 ?? -1;
    if (bTot !== aTot) return bTot - aTot;
    if (b.counts.go !== a.counts.go) return b.counts.go - a.counts.go;
    if (a.counts.kill !== b.counts.kill) return a.counts.kill - b.counts.kill;
    if (b.counts.revise !== a.counts.revise) return b.counts.revise - a.counts.revise;
    const aConf = a.avgConfidence ?? -1;
    const bConf = b.avgConfidence ?? -1;
    if (bConf !== aConf) return bConf - aConf;
    return a.id.localeCompare(b.id, undefined, { numeric: true });
  };

  const rankedItems = items.filter(isRankable).sort(compareRank);
  rankedItems.forEach((it, idx) => {
    it.rank = idx + 1;
  });

  const unrankedBucket = (it) => {
    if (/^(?:smoke|calib)_/.test(it.rawId)) return 3;
    if (it.manifestStatus.startsWith('VOID')) return 2;
    return 1;
  };

  if (sortMode === 'rank') {
    const unrankedItems = items
      .filter((it) => it.rank === null)
      .sort((a, b) => {
        const ba = unrankedBucket(a);
        const bb = unrankedBucket(b);
        if (ba !== bb) return ba - bb;
        return a.id.localeCompare(b.id, undefined, { numeric: true });
      });
    items.length = 0;
    items.push(...rankedItems, ...unrankedItems);
  } else {
    items.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  }

  let pendingN = 0;
  let decidedN = 0;
  let unrunN = 0;
  for (const it of items) {
    if (it.humanVerdict === '未派工') unrunN++;
    else if (HUMAN_DECISION_SET.has(String(it.humanVerdict).toLowerCase())) decidedN++;
    else if (it.humanVerdict === '待裁决' || it.humanVerdict === '模板未填' || it.humanVerdict === '旧版已过期') pendingN++;
  }

  const headerLabel = topicTrim || '全盘课题';
  const sortLabel = sortMode === 'rank' ? '综合推荐度降序 (rank)' : '工单编号顺序 (id)';
  const mdLines = [
    '# 课题评审横向汇总 · ' + headerLabel,
    '',
    '> 自动生成：共 **' + items.length + '** 单 · 待裁决 **' + pendingN + '** · 已裁决 **' + decidedN + '** · 未派工 **' + unrunN + '** · 排序：**' + sortLabel + '**',
    '',
    '| 排名 | 工单 ID | 轮次状态 | 五维均分 (/25) | 票型 (G/R/K) | 各票判定 (agent / model → verdict) | 核心一句话理由 / 致命质疑 | 人工裁决 |',
    '|---|---|---|---|---|---|---|---|',
  ];

  if (items.length === 0) {
    mdLines.push('| — | — | — | — | 0/0/0 | 暂无工单或评审卡片 | — | — |');
  } else {
    for (const it of items) {
      const rankCell = it.rank !== null ? '#' + it.rank : '—';
      const scoreCell = it.avgTotal25 !== null && it.avg5d !== null
        ? '**' + it.avgTotal25.toFixed(2) + '** (' + it.avg5d.toFixed(2) + '/5)'
        : '—';
      const voteRatio = it.counts.go + '/' + it.counts.revise + '/' + it.counts.kill;
      const perVoteSummaryCell = formatPerVoteSummaryCell(it.votes);
      const primaryCritique = it.votes.length > 0
        ? it.votes.map((v) => '[' + v.seat + '] ' + v.reason).join(' / ')
        : (it.oneLiner || '尚未出票');
      const statusCell = it.sharedModels
        ? it.manifestStatus + ' (shared:' + it.sharedModels + ')'
        : it.manifestStatus;

      mdLines.push(
        '| ' + rankCell +
        ' | `' + escapeMdCell(it.id, 40) + '`' +
        ' | ' + escapeMdCell(statusCell, 40) +
        ' | ' + scoreCell +
        ' | ' + voteRatio +
        ' | ' + perVoteSummaryCell +
        ' | ' + escapeMdCell(primaryCritique, 140) +
        ' | ' + escapeMdCell(it.humanVerdict, 20) + ' |'
      );
    }
  }

  const votedItems = items.filter((it) => it.votes.length > 0);
  if (votedItems.length > 0) {
    mdLines.push('');
    mdLines.push('## 逐单票面速览');
    for (const it of votedItems) {
      mdLines.push('');
      const rankPrefix = it.rank !== null ? '#' + it.rank + ' ' : '';
      mdLines.push('### ' + rankPrefix + it.id + (it.oneLiner ? ' · ' + it.oneLiner : ''));
      const scoreMeta = it.avgTotal25 !== null && it.avg5d !== null
        ? ' · 五维均分：**' + it.avgTotal25.toFixed(2) + '/25** (' + it.avg5d.toFixed(2) + '/5)'
        : '';
      const confMeta = it.avgConfidence !== null
        ? ' · 平均置信度：`' + it.avgConfidence.toFixed(2) + '`'
        : '';
      mdLines.push('- 轮次状态：`' + it.manifestStatus + '`' + scoreMeta + confMeta + ' · 人工裁决：**' + it.humanVerdict + '**');
      for (const v of it.votes) {
        const scParts = DIMS.filter((d) => v.scores[d] !== undefined).map((d) => d[0].toUpperCase() + ':' + v.scores[d]);
        const sumPart = v.sum5d !== null
          ? ' Σ=' + (Number.isInteger(v.sum5d) ? String(v.sum5d) : v.sum5d.toFixed(1)) + '/25'
          : '';
        const scText = scParts.length > 0 ? ' [' + scParts.join(' ') + sumPart + ']' : '';
        const confText = v.confidence !== null && v.confidence !== undefined ? ' (conf=' + v.confidence + ')' : '';
        mdLines.push('  - `' + v.seat + '` (`' + v.model + '`) → **' + v.verdict + '**' + confText + scText + '：' + v.reason);
      }
    }
  }

  const markdown = mdLines.join('\n') + '\n';
  if (writeFile !== false) {
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, markdown, 'utf8');
  }

  return {
    ok: true,
    rc: 0,
    outPath: resolvedOutPath,
    count: items.length,
    sortBy: sortMode,
    items,
    markdown,
  };
}

// ── 7. 纯 Node OpenAI 兼容 /chat/completions 客户端 ─────────────────────────
function normalizeChatEndpoint(baseUrl) {
  const b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (b.endsWith('/chat/completions')) return b;
  if (/\/v[1-9]\d*$/i.test(b) || /\/openai$/i.test(b)) return b + '/chat/completions';
  return b + '/v1/chat/completions';
}

export async function apiChatCompletion({
  baseUrl,
  apiKey,
  model,
  payload,
  timeoutMs = 180000,
  maxTokens = 4096,
  temperature = null,
  onUsage,
} = {}) {
  const redact = (msg) => {
    let s = maskSecrets(msg);
    if (apiKey && String(apiKey).length >= 6) {
      s = s.split(String(apiKey)).join('[REDACTED]');
    }
    return s;
  };

  if (!baseUrl || !apiKey || !model) {
    return {
      ok: false,
      rc: 3,
      content: '',
      stderr: redact('API 座缺少必填配置（baseUrl / apiKey / model）') + '\n',
    };
  }

  const url = normalizeChatEndpoint(baseUrl);
  const bodyObj = {
    model: String(model),
    max_tokens: Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Number(maxTokens) : 4096,
    messages: [{ role: 'user', content: String(payload ?? '') }],
  };
  if (temperature !== null && temperature !== undefined && temperature !== '' && Number.isFinite(Number(temperature))) {
    bodyObj.temperature = Number(temperature);
  }

  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 180000;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + String(apiKey),
      },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    return {
      ok: false,
      rc: 7,
      content: '',
      stderr: redact('API 请求网络或超时错误: ' + ((e && e.message) || String(e))) + '\n',
    };
  }

  if (!resp.ok) {
    let errText = '';
    try {
      errText = await resp.text();
      if(onUsage) {
        let detail;
        try {detail=JSON.parse(errText);}catch{}
        onUsage(usageRecord(detail,model));
      }
    } catch {
      errText = '';
    }
    return {
      ok: false,
      rc: 5,
      content: '',
      stderr: redact('HTTP ' + resp.status + ': ' + errText.slice(0, 500)) + '\n',
    };
  }

  let data;
  try {
    data = await resp.json();
  } catch (e) {
    return {
      ok: false,
      rc: 6,
      content: '',
      stderr: redact('API 响应不是合法 JSON: ' + ((e && e.message) || String(e))) + '\n',
    };
  }

  // Account for provider usage even when a truncated or malformed response
  // is rejected as a research result.
  if(onUsage)onUsage(usageRecord(data,model));
  if (
    !data ||
    typeof data !== 'object' ||
    !Array.isArray(data.choices) ||
    data.choices.length === 0 ||
    !data.choices[0] ||
    typeof data.choices[0] !== 'object' ||
    !data.choices[0].message ||
    typeof data.choices[0].message !== 'object'
  ) {
    return {
      ok: false,
      rc: 6,
      content: '',
      stderr: redact('API 响应结构异常（choices/message 为空或缺失）: ' + JSON.stringify(data).slice(0, 300)) + '\n',
    };
  }

  const choice = data.choices[0];
  const msg = choice.message;
  const rawContent = Array.isArray(msg.content)
    ? msg.content.map((p) => (p && typeof p === 'object' ? (p.text || '') : String(p || ''))).join('')
    : (typeof msg.content === 'string' ? msg.content : '');
  const content = rawContent.trim();

  if (choice.finish_reason === 'length') {
    return {
      ok: false,
      rc: 6,
      content: '',
      stderr: 'API 回复因达到 max_tokens 上限被截断（finish_reason=length，正文 ' + content.length + ' 字）\n',
    };
  }

  if (!content) {
    return {
      ok: false,
      rc: 6,
      content: '',
      stderr: 'API 回复 content 为空（finish_reason=' + String(choice.finish_reason ?? 'unknown') + '）\n',
    };
  }

  return { ok: true, rc: 0, content, stderr: '' };
}
