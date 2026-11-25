// 跨平台安全原子写盘工具（零外部依赖）：
// - 拒绝覆写符号链接或非普通文件目标（防 symlink 逃逸与误踩目录）
// - 同目录临时文件写入后仅通过 fs.renameSync 原子替换，对 Windows 瞬态 EPERM/EACCES/EBUSY 做退避重试
// - 重试耗尽时清理临时文件并显式抛错，绝不回退非原子 copyFileSync
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sleepSyncMs } from './file-lock.mjs';

export function assertDestRegularOrAbsent(destPath) {
  try {
    const st = fs.lstatSync(destPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`目标路径为符号链接或非普通文件，拒绝覆写: ${destPath}`);
    }
    return st;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
    return null;
  }
}

export function writeFileAtomic(destPath, content, { normalizeLf = false, maxAttempts = 5 } = {}) {
  const text = normalizeLf ? String(content ?? '').replace(/\r\n/g, '\n') : String(content ?? '');
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const existingSt = assertDestRegularOrAbsent(destPath);
  const preserveMode = process.platform !== 'win32' && existingSt ? (existingSt.mode & 0o777) : null;
  const tmp = `${destPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const writeOpts = preserveMode !== null
    ? { encoding: 'utf8', flag: 'wx', mode: preserveMode }
    : { encoding: 'utf8', flag: 'wx' };
  try {
    fs.writeFileSync(tmp, text, writeOpts);
    if (preserveMode !== null) {
      try { fs.chmodSync(tmp, preserveMode); } catch { /* 忽略非 POSIX 文件系统 chmod 限制 */ }
    }
  } catch (writeErr) {
    if (!writeErr || writeErr.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    }
    throw writeErr;
  }
  const attempts = Math.max(1, Number(maxAttempts) || 5);
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      assertDestRegularOrAbsent(destPath);
      fs.renameSync(tmp, destPath);
      return;
    } catch (e) {
      lastErr = e;
      const isUnsafeTarget = e && /符号链接|非普通文件/.test(String(e.message || ''));
      const retryable = !isUnsafeTarget && e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY');
      if (!retryable || attempt === attempts) break;
      sleepSyncMs(20 * attempt);
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
  throw lastErr || new Error(`原子写入失败: ${destPath}`);
}

export function writeFileLfAtomic(destPath, content, opts = {}) {
  return writeFileAtomic(destPath, content, { ...opts, normalizeLf: true });
}

export function writeFileExclusive(filePath, content, opts = {}) {
  const { normalizeLf = false, encoding = 'utf8' } = opts || {};
  const text = normalizeLf ? String(content ?? '').replace(/\r\n/g, '\n') : String(content ?? '');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  assertDestRegularOrAbsent(filePath);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding, flag: 'wx' });
  } catch (writeErr) {
    if (!writeErr || writeErr.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    }
    throw writeErr;
  }
  try {
    fs.linkSync(tmp, filePath);
    return { written: true, existed: false };
  } catch (linkErr) {
    if (linkErr && linkErr.code === 'EEXIST') {
      assertDestRegularOrAbsent(filePath);
      return { written: false, existed: true };
    }
    const fallbackAllowed = linkErr && (
      linkErr.code === 'EXDEV'
      || linkErr.code === 'EPERM'
      || linkErr.code === 'ENOTSUP'
      || linkErr.code === 'ENOSYS'
    );
    if (fallbackAllowed) {
      assertDestRegularOrAbsent(filePath);
      let fd = null;
      try {
        fd = fs.openSync(filePath, 'wx');
      } catch (openErr) {
        if (openErr && openErr.code === 'EEXIST') {
          assertDestRegularOrAbsent(filePath);
          return { written: false, existed: true };
        }
        throw openErr;
      }
      try {
        const buf = Buffer.from(text, encoding);
        fs.writeFileSync(fd, buf);
        fs.closeSync(fd);
        fd = null;
        return { written: true, existed: false };
      } catch (wErr) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* 忽略关闭失败 */ }
          fd = null;
        }
        try { fs.unlinkSync(filePath); } catch { /* 忽略半成品清理失败 */ }
        throw wErr;
      }
    }
    throw linkErr;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
  }
}
