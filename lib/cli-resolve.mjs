// 跨平台 CLI 可执行文件解析器（v2.3.2）：
// 统一供 run.mjs / registry.mjs / models.mjs 共享，严格按以下优先级解析：
//   1. 显式路径（命令本身含 `/` 或 `\`）
//   2. 显式环境变量覆盖（CODEX_BIN / DSH_BIN / CLAUDE_BIN / AGY_BIN / KIMI_BIN）
//   3. 系统 PATH（PATH 始终优先于桌面端安装位，确保新版本 CLI 不被旧桌面内嵌二进制遮蔽）
//   4. Windows 受限桌面端纯 fs 兜底（仅 win32；可由 RESEARCH_DISPATCH_NO_DESKTOP_FALLBACK=1 关闭；
//      严格只读 env.LOCALAPPDATA / env.ProgramFiles / env.USERPROFILE，绝不回落 os.homedir() 以保障单测隔离）
import fs from 'node:fs';
import path from 'node:path';

export const SEAT_BIN_ENV_VARS = Object.freeze({
  codex: 'CODEX_BIN',
  dsh: 'DSH_BIN',
  claude: 'CLAUDE_BIN',
  agy: 'AGY_BIN',
  kimi: 'KIMI_BIN',
});

function isFileSafe(p, platform = process.platform) {
  if (!p) return false;
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (platform !== 'win32' && process.platform !== 'win32') {
      fs.accessSync(p, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function baseCommandId(cmd) {
  return String(cmd || '').trim().replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

export function findOnPathOnly(cmd, opts = {}) {
  const rawCmd = String(cmd || '').trim();
  if (!rawCmd) return null;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const rawPath = String((env && (env.PATH || env.Path)) || '');
  const dirs = rawPath.split(isWin ? ';' : ':');
  const exts = isWin
    ? (/\.[A-Za-z0-9]+$/.test(rawCmd) ? [''] : ['.exe', '.cmd', '.bat', ''])
    : [''];
  for (const d of dirs) {
    const dir = d.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      const cand = path.join(dir, rawCmd + ext);
      if (isWin && rawCmd.toLowerCase() === 'bash' && /[\\/](?:system32|syswow64|sysnative)[\\/]/i.test(cand)) {
        continue;
      }
      if (isFileSafe(cand, platform)) return path.resolve(cand);
    }
  }
  return null;
}

export function findDirectOrEnvExecutable(cmd, opts = {}) {
  const rawCmd = String(cmd || '').trim();
  if (!rawCmd) return null;
  const platform = opts.platform || process.platform;
  if (/[/\\]/.test(rawCmd)) {
    return isFileSafe(rawCmd, platform) ? path.resolve(rawCmd) : null;
  }
  const env = opts.env || process.env;
  const base = baseCommandId(rawCmd);
  const envKey = SEAT_BIN_ENV_VARS[base];
  if (envKey && env && env[envKey]) {
    const override = String(env[envKey]).trim().replace(/^"|"$/g, '');
    if (override) {
      if (/[/\\]/.test(override)) {
        if (isFileSafe(override, platform)) return path.resolve(override);
      } else {
        const hit = findOnPathOnly(override, opts);
        if (hit) return hit;
      }
    }
  }
  return null;
}

export function findWindowsDesktopFallback(cmd, opts = {}) {
  const rawCmd = String(cmd || '').trim();
  if (!rawCmd) return null;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return null;
  if (opts.allowDesktopFallback === false) return null;
  if (String((env && env.RESEARCH_DISPATCH_NO_DESKTOP_FALLBACK) || '').trim() === '1') return null;

  const base = baseCommandId(rawCmd);
  const localAppData = String((env && env.LOCALAPPDATA) || '').trim();
  const programFiles = String((env && env.ProgramFiles) || '').trim();
  const userProfile = String((env && env.USERPROFILE) || '').trim();
  const execPath = opts.execPath !== undefined ? String(opts.execPath || '').trim() : process.execPath;

  if (base === 'codex') {
    if (!localAppData) return null;
    const binRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    let entries;
    try {
      entries = fs.readdirSync(binRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    let best = null;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const cand = path.resolve(path.join(binRoot, ent.name, 'codex.exe'));
      try {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        if (!best || st.mtimeMs > best.mtimeMs || (st.mtimeMs === best.mtimeMs && cand > best.path)) {
          best = { path: cand, mtimeMs: st.mtimeMs };
        }
      } catch { /* 忽略单个子目录 */ }
    }
    return best ? best.path : null;
  }

  if (base === 'dsh') {
    const cands = [];
    if (execPath) {
      cands.push(path.join(path.dirname(path.resolve(execPath)), 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    }
    if (localAppData) {
      cands.push(path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    }
    if (programFiles) {
      cands.push(path.join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    }
    for (const c of cands) {
      if (isFileSafe(c, platform)) return path.resolve(c);
    }
    return null;
  }

  if (base === 'agy') {
    if (!localAppData) return null;
    const cand = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    return isFileSafe(cand, platform) ? path.resolve(cand) : null;
  }

  if (base === 'claude' || base === 'kimi') {
    if (!userProfile) return null;
    const cand = path.join(userProfile, '.local', 'bin', base + '.exe');
    return isFileSafe(cand, platform) ? path.resolve(cand) : null;
  }

  return null;
}

export function resolveCliExecutable(cmd, opts = {}) {
  const rawCmd = String(cmd || '').trim();
  if (!rawCmd) return null;
  const platform = opts.platform || process.platform;
  if (/[/\\]/.test(rawCmd)) {
    return isFileSafe(rawCmd, platform) ? path.resolve(rawCmd) : null;
  }
  const envHit = findDirectOrEnvExecutable(rawCmd, opts);
  if (envHit) return envHit;
  const pathHit = findOnPathOnly(rawCmd, opts);
  if (pathHit) return pathHit;
  return findWindowsDesktopFallback(rawCmd, opts);
}

export function resolveWinPowershellBin(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return 'pwsh';
  const sysRoot = String((env && (env.SystemRoot || env.WINDIR)) || '').trim();
  if (sysRoot) {
    const cand = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (isFileSafe(cand, platform)) return path.resolve(cand);
  }
  const psHit = findOnPathOnly('powershell.exe', { env, platform });
  if (psHit) return psHit;
  const pwshHit = findOnPathOnly('pwsh.exe', { env, platform });
  if (pwshHit) return pwshHit;
  return 'powershell.exe';
}

export function resolveWinPs1Entrypoint(cmdPath, opts = {}) {
  const raw = String(cmdPath || '').trim();
  const platform = opts.platform || process.platform;
  if (!raw || platform !== 'win32' || !/\.ps1$/i.test(raw)) {
    return { kind: 'direct', path: raw };
  }
  const stem = raw.slice(0, -4);
  for (const ext of ['.exe', '.cmd', '.bat']) {
    const sibling = stem + ext;
    if (isFileSafe(sibling, platform)) {
      return { kind: 'sibling', path: path.resolve(sibling) };
    }
  }
  return { kind: 'ps1', path: path.resolve(raw), launcher: resolveWinPowershellBin(opts) };
}
