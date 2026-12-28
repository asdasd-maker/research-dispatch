// Only used by adapters that implement the historical global settings protocol.
// Project-scoped DSH uses save-panel and never allocates a pending CAS queue.
import path from 'node:path';
import {PANEL_SYNC_KEYS, expandPanelSyncKeys, computeSeatsSha, syncPanelLineupToSeats} from './registry.mjs';

export function createLegacyPanelSync({
  cfgObj, cfgNow, seatsFileOf, repoRootOf, canonicalPathKey, isRepoRootMismatchedWithEnv,
  envLockedRepoRoot, plainValue, readSnapshot, diag, say, log
}) {
  const syncTargetKey = (rootDir, seatsRel) => {
    const normSeats = String(seatsRel || 'dispatch/seats.json').trim().replace(/\\/g, '/').replace(/^\.\//, '') || 'dispatch/seats.json';
    const seatKey = process.platform === 'win32' ? normSeats.toLowerCase() : normSeats;
    return canonicalPathKey(rootDir) + '|' + seatKey;
  };

  let syncSeq = 0;
  const syncStatusByTarget = new Map();
  const lastAttemptedKeysByTarget = new Map();
  const PENDING_CAS_TTL_MS = 30000;
  const PENDING_CAS_GC_MS = 10 * 60 * 1000;
  const MAX_PENDING_CAS_PER_TARGET = 64;
  const PANEL_SYNC_KEY_SET = new Set(PANEL_SYNC_KEYS);
  const pendingCasByTarget = new Map();
  const syncKeysOf = (keys) => {
    if (!Array.isArray(keys)) return [];
    return [...new Set(keys.map((k) => String(k || '').trim()).filter((k) => PANEL_SYNC_KEY_SET.has(k)))].sort();
  };
  const sameKeyList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const isPendingCasExpired = (it, now = Date.now()) => (
    !it || !Number.isFinite(it.at) || (now - it.at) > PENDING_CAS_TTL_MS
  );
  const entryValuesMatch = (it, nextPanelKeys) => {
    if (!it || !it.expectedValues || typeof it.expectedValues !== 'object' || !nextPanelKeys || typeof nextPanelKeys !== 'object') {
      return true;
    }
    const keys = Object.keys(it.expectedValues);
    if (keys.length === 0) return true;
    return keys.every((k) => String(nextPanelKeys[k] ?? '') === String(it.expectedValues[k] ?? ''));
  };
  const armPendingCas = (targetKey, entry) => {
    const now = Date.now();
    const rawQueue = pendingCasByTarget.get(targetKey) || [];
    const entryIsWildcard = !Array.isArray(entry.changedKeys);
    const entrySyncSet = entryIsWildcard ? null : new Set(syncKeysOf(entry.changedKeys));
    const queue = [];
    for (const it of rawQueue) {
      if (!it) continue;
      if (Number.isFinite(it.at) && (now - it.at) > PENDING_CAS_GC_MS) {
        continue;
      }
      if (it.ambiguous === true && isPendingCasExpired(it, now)) {
        if (entryIsWildcard || !Array.isArray(it.changedKeys)) {
          continue;
        }
        const guardSync = syncKeysOf(it.changedKeys);
        if (guardSync.some((k) => entrySyncSet.has(k))) {
          const leftover = guardSync.filter((k) => !entrySyncSet.has(k));
          if (leftover.length > 0) {
            queue.push({ ...it, changedKeys: leftover });
          }
          continue;
        }
      }
      queue.push(it);
    }
    if (entry.token) {
      const idx = queue.findIndex((it) => it && it.ambiguous !== true && it.token === entry.token);
      if (idx >= 0) {
        queue[idx] = entry;
        pendingCasByTarget.set(targetKey, queue);
        return { ok: true };
      }
    }
    if (entry.clientId) {
      const hadSameClient = queue.some((it) => it && it.ambiguous !== true && it.clientId === entry.clientId);
      const nextQueue = queue.filter((it) => !(it && it.ambiguous !== true && it.clientId === entry.clientId));
      if (!hadSameClient && nextQueue.length >= MAX_PENDING_CAS_PER_TARGET) {
        return { ok: false, reason: 'cas-queue-full' };
      }
      nextQueue.push(entry);
      pendingCasByTarget.set(targetKey, nextQueue);
      return { ok: true };
    }
    if (queue.length >= MAX_PENDING_CAS_PER_TARGET) {
      return { ok: false, reason: 'cas-queue-full' };
    }
    queue.push(entry);
    pendingCasByTarget.set(targetKey, queue);
    return { ok: true };
  };
  const disarmPendingCas = (targetKey, reqToken, reqSha) => {
    const queue = pendingCasByTarget.get(targetKey);
    if (!Array.isArray(queue) || queue.length === 0) return false;
    if (!reqToken && reqSha === undefined) return false;
    const idx = queue.findIndex((it) => {
      if (!it || it.ambiguous === true) return false;
      const tokenMatch = it.token ? (reqToken === it.token) : !reqToken;
      const shaMatch = reqSha !== undefined ? (it.expectedSeatsSha === reqSha) : true;
      return tokenMatch && shaMatch;
    });
    if (idx < 0) return false;
    queue.splice(idx, 1);
    if (queue.length === 0) pendingCasByTarget.delete(targetKey);
    return true;
  };
  const removeMatchingPendingCas = (targetKey, expectedSha, onlyKeys, reqToken = '') => {
    const queue = pendingCasByTarget.get(targetKey);
    if (!Array.isArray(queue) || queue.length === 0) return;
    const cleanToken = typeof reqToken === 'string' ? reqToken.trim() : '';
    if (cleanToken) {
      const idx = queue.findIndex((it) => Boolean(
        it && it.ambiguous !== true && it.token === cleanToken && it.expectedSeatsSha === expectedSha
      ));
      if (idx < 0) return;
      queue.splice(idx, 1);
      if (queue.length === 0) pendingCasByTarget.delete(targetKey);
      return;
    }
    const wantSync = Array.isArray(onlyKeys) ? syncKeysOf(onlyKeys) : null;
    const idx = queue.findIndex((it) => {
      if (!it || it.ambiguous === true || it.token || it.expectedSeatsSha !== expectedSha) return false;
      if (wantSync === null) return !Array.isArray(it.changedKeys);
      return Array.isArray(it.changedKeys) && sameKeyList(syncKeysOf(it.changedKeys), wantSync);
    });
    if (idx < 0) return;
    queue.splice(idx, 1);
    if (queue.length === 0) pendingCasByTarget.delete(targetKey);
  };
  const snapshotPanelKeys = (src) => {
    const snap = {};
    for (const k of PANEL_SYNC_KEYS) {
      const raw = plainValue(src && src[k]);
      snap[k] = raw !== undefined && raw !== null ? String(raw) : '';
    }
    return snap;
  };
  let prevPanelCfg = snapshotPanelKeys(cfgObj);
  const consumePendingCas = (targetKey, diffKeys = [], nextPanelKeys = null) => {
    const queue = pendingCasByTarget.get(targetKey);
    if (!Array.isArray(queue) || queue.length === 0) return { status: 'none' };
    const wantSync = syncKeysOf(diffKeys);
    const now = Date.now();
    const isExpired = (it) => isPendingCasExpired(it, now);
    if (wantSync.length === 0) {
      const pickIdx = queue.findIndex((it) => it && it.ambiguous !== true && Array.isArray(it.changedKeys) && syncKeysOf(it.changedKeys).length === 0);
      if (pickIdx < 0) return { status: 'none' };
      const [entry] = queue.splice(pickIdx, 1);
      if (queue.length === 0) pendingCasByTarget.delete(targetKey);
      if (!entry) return { status: 'none' };
      if (isExpired(entry)) {
        return { status: 'expired', entry };
      }
      return {
        status: 'armed',
        expectedSeatsSha: typeof entry.expectedSeatsSha === 'string' ? entry.expectedSeatsSha : undefined,
        changedKeys: Array.isArray(entry.changedKeys) ? entry.changedKeys.slice() : undefined,
        token: typeof entry.token === 'string' ? entry.token : '',
      };
    }
    const wantSet = new Set(wantSync);
    const exactIdxs = [];
    const supersetIdxs = [];
    const overlapIdxs = [];
    const wildcardIdxs = [];
    for (let i = 0; i < queue.length; i += 1) {
      const it = queue[i];
      if (!it) continue;
      if (!Array.isArray(it.changedKeys)) {
        wildcardIdxs.push(i);
        continue;
      }
      const entrySync = syncKeysOf(it.changedKeys);
      if (entrySync.length === 0) continue;
      if (sameKeyList(entrySync, wantSync)) {
        exactIdxs.push(i);
      } else {
        const entrySyncSet = new Set(entrySync);
        if (wantSync.every((k) => entrySyncSet.has(k))) {
          supersetIdxs.push(i);
        } else if (entrySync.some((k) => wantSet.has(k))) {
          overlapIdxs.push(i);
        }
      }
    }
    const allMatchIdxs = [...new Set([...exactIdxs, ...supersetIdxs, ...overlapIdxs, ...wildcardIdxs])];
    if (allMatchIdxs.length === 0) return { status: 'none' };
    const rawMatchedEntries = allMatchIdxs.map((idx) => queue[idx]).filter(Boolean);
    const existingGuards = rawMatchedEntries.filter((it) => it.ambiguous === true);
    const hasAmbiguousGuard = existingGuards.length > 0;
    let effectiveMatchIdxs = allMatchIdxs;
    if (!hasAmbiguousGuard) {
      const valMatchIdxs = [];
      const valMismatchIdxs = [];
      for (const idx of allMatchIdxs) {
        const it = queue[idx];
        if (!it) continue;
        if (entryValuesMatch(it, nextPanelKeys)) valMatchIdxs.push(idx);
        else valMismatchIdxs.push(idx);
      }
      if (valMatchIdxs.length === 0 && valMismatchIdxs.length > 0) {
        return { status: 'value-mismatch' };
      }
      effectiveMatchIdxs = valMatchIdxs;
    }
    const effectiveSet = new Set(effectiveMatchIdxs);
    const effExact = exactIdxs.filter((i) => effectiveSet.has(i));
    const effSuperset = supersetIdxs.filter((i) => effectiveSet.has(i));
    const effOverlap = overlapIdxs.filter((i) => effectiveSet.has(i));
    const effWildcard = wildcardIdxs.filter((i) => effectiveSet.has(i));
    const matchedEntries = effectiveMatchIdxs.map((idx) => queue[idx]).filter(Boolean);
    const distinctShas = new Set(matchedEntries.map((it) => (typeof it.expectedSeatsSha === 'string' ? it.expectedSeatsSha : '')));
    const expiredStates = new Set(matchedEntries.map((it) => isExpired(it)));
    const pickIdx = effExact.length > 0
      ? effExact[0]
      : (effSuperset.length > 0
        ? effSuperset[0]
        : (effOverlap.length > 0 ? effOverlap[0] : effWildcard[0]));
    if (existingGuards.length === 0 && matchedEntries.every(isExpired)) {
      const [entry] = queue.splice(pickIdx, 1);
      if (queue.length === 0) pendingCasByTarget.delete(targetKey);
      return entry ? { status: 'expired', entry } : { status: 'none' };
    }
    if (hasAmbiguousGuard || (matchedEntries.length > 1 && (distinctShas.size > 1 || expiredStates.size > 1))) {
      const totalSlots = matchedEntries.reduce(
        (s, it) => s + (it.ambiguous ? Math.max(1, Number(it.remaining) || 1) : 1),
        0,
      );
      const nextRemaining = totalSlots - 1;
      const dropSet = new Set(effectiveMatchIdxs);
      const remainingQueue = queue.filter((_, idx) => !dropSet.has(idx));
      const onlyExpiredGuards = matchedEntries.every((it) => it.ambiguous === true && isExpired(it));
      if (nextRemaining > 0) {
        const hasWildcard = matchedEntries.some((it) => !Array.isArray(it.changedKeys));
        const unionSyncKeys = hasWildcard
          ? []
          : [...new Set(matchedEntries.flatMap((it) => syncKeysOf(it.changedKeys)))].sort();
        const unionTokens = [...new Set(matchedEntries.flatMap((it) => {
          if (it.ambiguous && Array.isArray(it.tokens)) {
            return it.tokens.map((t) => String(t || '').trim()).filter(Boolean);
          }
          return (typeof it.token === 'string' && it.token.trim()) ? [it.token.trim()] : [];
        }))];
        const existingGuardAts = existingGuards.filter((g) => Number.isFinite(g.at)).map((g) => g.at);
        const guardAt = existingGuardAts.length > 0 ? Math.min(...existingGuardAts) : now;
        remainingQueue.push({
          ambiguous: true,
          remaining: nextRemaining,
          ...(hasWildcard ? {} : { changedKeys: unionSyncKeys }),
          tokens: unionTokens,
          at: guardAt,
        });
      }
      if (remainingQueue.length === 0) pendingCasByTarget.delete(targetKey);
      else pendingCasByTarget.set(targetKey, remainingQueue);
      if (onlyExpiredGuards) {
        return { status: 'expired' };
      }
      return { status: 'ambiguous', entries: matchedEntries };
    }
    const [entry] = queue.splice(pickIdx, 1);
    if (queue.length === 0) pendingCasByTarget.delete(targetKey);
    if (!entry) return { status: 'none' };
    if (isExpired(entry)) {
      return { status: 'expired', entry };
    }
    return {
      status: 'armed',
      expectedSeatsSha: typeof entry.expectedSeatsSha === 'string' ? entry.expectedSeatsSha : undefined,
      changedKeys: Array.isArray(entry.changedKeys) ? entry.changedKeys.slice() : undefined,
      token: typeof entry.token === 'string' ? entry.token : '',
    };
  };
  const syncPanelNow = (maybeNext) => {
    const syncFn = syncPanelLineupToSeats;
    const isMetaObj = Boolean(maybeNext && typeof maybeNext === 'object' && !Array.isArray(maybeNext));
    const isResync = Boolean(isMetaObj && maybeNext.__isResync === true);
    const hasOverrideObj = Boolean(
      isMetaObj
      && (PANEL_SYNC_KEYS.some((k) => k in maybeNext) || 'repoRoot' in maybeNext || 'seatsFile' in maybeNext)
    );
    const explicitExpectedSeatsSha = (isMetaObj && typeof maybeNext.expectedSeatsSha === 'string')
      ? maybeNext.expectedSeatsSha
      : undefined;
    const explicitCasToken = (isMetaObj && typeof maybeNext.casToken === 'string')
      ? maybeNext.casToken.trim()
      : '';
    const explicitOnlyKeys = (isMetaObj && Array.isArray(maybeNext.onlyKeys))
      ? maybeNext.onlyKeys.map((k) => String(k || '').trim()).filter(Boolean)
      : undefined;
    const src = hasOverrideObj ? { ...cfgNow(), ...maybeNext } : cfgNow();
    const nextPanelKeys = snapshotPanelKeys(src);
    const diffKeys = PANEL_SYNC_KEYS.filter((k) => nextPanelKeys[k] !== prevPanelCfg[k]);
    const panelSnapshot = {};
    for (const k of PANEL_SYNC_KEYS) {
      const raw = plainValue(src[k]);
      if (raw !== undefined && raw !== null) {
        panelSnapshot[k] = String(raw);
      }
    }
    const targetRoot = repoRootOf(src);
    const targetSeatsFile = seatsFileOf(src);
    const targetKey = syncTargetKey(targetRoot, targetSeatsFile);
    let expectedSeatsSha = explicitExpectedSeatsSha;
    let armedChangedKeys = undefined;
    let armedCasToken = '';
    const recordSyncStatus = (entry) => {
      const activeCasToken = explicitCasToken || armedCasToken || '';
      syncStatusByTarget.set(targetKey, {
        seq: ++syncSeq,
        repoRoot: path.resolve(targetRoot),
        seatsFile: targetSeatsFile,
        ...(activeCasToken ? { casToken: activeCasToken } : {}),
        ...entry,
        at: Date.now(),
      });
    };
    const rejectSync = (reason, error, diagnostic, code = '', token = '') => {
      const result = {ok:false, synced:false, reason, seatsSha:computeSeatsSha(targetRoot,targetSeatsFile),
        error, ...(code ? {code} : {})};
      recordSyncStatus({...result, code, file:'', ...(token ? {casToken:token} : {})});
      say('面板阵容写穿同步失败：' + error);
      diag('sync-lineup-failed ' + diagnostic + ' ' + error);
      return result;
    };
    const envLocked = envLockedRepoRoot();
    if (envLocked && isRepoRootMismatchedWithEnv(src.repoRoot)) {
      if (!isResync) prevPanelCfg = nextPanelKeys;
      return rejectSync('env-root-mismatch',
        '当前宿主已通过 DSH_DISPATCH_ROOT 锁定为 ' + envLocked + '，拒绝向不一致的项目路径执行写穿同步',
        'env-root-mismatch', 'ENV_REPO_ROOT_LOCKED');
    }
    if (expectedSeatsSha !== undefined) {
      if (!isResync) {
        removeMatchingPendingCas(targetKey, expectedSeatsSha, explicitOnlyKeys, explicitCasToken);
      }
    } else {
      const consumed = consumePendingCas(targetKey, diffKeys, nextPanelKeys);
      if (consumed.status === 'value-mismatch') {
        if (!isResync) prevPanelCfg = nextPanelKeys;
        return rejectSync('seats-changed', '检测到迟到或并发保存与当前待确认配置不匹配，未覆盖 dispatch/seats.json，请刷新后再试',
          'cas-value-mismatch', '', 'unmatched-late-callback');
      }
      if (consumed.status === 'ambiguous') {
        if (!isResync) prevPanelCfg = nextPanelKeys;
        const ambiguousKeys = diffKeys.length > 0 ? diffKeys.slice() : diffKeys;
        if (syncKeysOf(ambiguousKeys).length > 0) {
          lastAttemptedKeysByTarget.set(targetKey, ambiguousKeys);
        }
        return rejectSync('seats-changed', '检测到多标签页并发保存冲突，未覆盖 dispatch/seats.json，请刷新后再试', 'cas-ambiguous');
      }
      if (consumed.status === 'expired') {
        if (!isResync) prevPanelCfg = nextPanelKeys;
        armedCasToken = (consumed.entry && typeof consumed.entry.token === 'string') ? consumed.entry.token.trim() : '';
        const expiredKeys = diffKeys.length > 0
          ? diffKeys.slice()
          : ((consumed.entry && Array.isArray(consumed.entry.changedKeys))
            ? consumed.entry.changedKeys.slice()
            : diffKeys);
        if (syncKeysOf(expiredKeys).length > 0) {
          lastAttemptedKeysByTarget.set(targetKey, expiredKeys);
        }
        return rejectSync('cas-expired', '保存超时，未覆盖 dispatch/seats.json，请刷新后再试', 'cas-expired');
      }
      if (consumed.status === 'armed') {
        expectedSeatsSha = consumed.expectedSeatsSha;
        armedChangedKeys = consumed.changedKeys;
        armedCasToken = typeof consumed.token === 'string' ? consumed.token : '';
      }
    }
    if (!isResync) {
      prevPanelCfg = nextPanelKeys;
    }
    const effectiveOnlyKeys = explicitOnlyKeys !== undefined
      ? explicitOnlyKeys
      : (isResync
        ? lastAttemptedKeysByTarget.get(targetKey)
        : (diffKeys.length > 0
          ? ((Array.isArray(armedChangedKeys) && armedChangedKeys.length > 0 && diffKeys.every((k) => armedChangedKeys.includes(k)))
            ? [...new Set([...diffKeys, ...armedChangedKeys])]
            : diffKeys)
          : (armedChangedKeys !== undefined ? armedChangedKeys : diffKeys)));
    if (Array.isArray(effectiveOnlyKeys) && syncKeysOf(effectiveOnlyKeys).length > 0) {
      lastAttemptedKeysByTarget.set(targetKey, effectiveOnlyKeys.slice());
    }
    const shouldAlwaysClearResyncCas = Boolean(
      isResync && maybeNext.__clearArmedToken === true && expectedSeatsSha !== undefined
    );
    try {
      const syncOpts = {};
      if (expectedSeatsSha !== undefined) syncOpts.expectedSeatsSha = expectedSeatsSha;
      if (effectiveOnlyKeys !== undefined) syncOpts.onlyKeys = effectiveOnlyKeys;
      const res = Object.keys(syncOpts).length > 0
        ? syncFn(targetRoot, targetSeatsFile, panelSnapshot, syncOpts)
        : syncFn(targetRoot, targetSeatsFile, panelSnapshot);
      if (!res || res.ok === false) {
        const reason = (res && res.reason) || 'sync-failed';
        const errText = (res && res.error) || ('未能同步项目配置（原因：' + reason + '）');
        recordSyncStatus({
          ok: false,
          synced: false,
          reason,
          code: (res && res.code) || '',
          file: (res && res.file) || '',
          ...(res && typeof res.seatsSha === 'string' ? { seatsSha: res.seatsSha } : {}),
          error: errText,
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed ' + reason + ' ' + errText);
        return res;
      }
      if (res.reason === 'no-changes') {
        const prevStatus = syncStatusByTarget.get(targetKey);
        if (!(prevStatus && prevStatus.ok === false) && !lastAttemptedKeysByTarget.has(targetKey)) {
          recordSyncStatus({
            ok: true,
            synced: false,
            reason: 'no-changes',
            code: '',
            file: res.file || '',
            ...(typeof res.seatsSha === 'string' ? { seatsSha: res.seatsSha } : {}),
            error: '',
          });
        }
        return res;
      }
      if (isResync) {
        const sameCfgTarget = syncTargetKey(repoRootOf(cfgNow()), seatsFileOf(cfgNow())) === targetKey;
        const curCfgKeys = sameCfgTarget ? snapshotPanelKeys(cfgNow()) : null;
        const syncedKeys = effectiveOnlyKeys !== undefined
          ? expandPanelSyncKeys(effectiveOnlyKeys)
          : new Set(PANEL_SYNC_KEYS);
        let allSyncedKeysMatchCfg = Boolean(sameCfgTarget && curCfgKeys);
        if (sameCfgTarget && curCfgKeys) {
          for (const k of syncedKeys) {
            if (curCfgKeys[k] === nextPanelKeys[k]) {
              prevPanelCfg[k] = curCfgKeys[k];
            } else {
              allSyncedKeysMatchCfg = false;
            }
          }
        }
        if (expectedSeatsSha !== undefined && sameCfgTarget && allSyncedKeysMatchCfg) {
          removeMatchingPendingCas(targetKey, expectedSeatsSha, effectiveOnlyKeys, explicitCasToken);
        }
      }
      lastAttemptedKeysByTarget.delete(targetKey);
      recordSyncStatus({
        ok: true,
        synced: Boolean(res.synced),
        reason: res.reason || '',
        code: '',
        file: res.file || '',
        ...(typeof res.seatsSha === 'string' ? { seatsSha: res.seatsSha } : {}),
        error: '',
      });
      if (res.synced) {
        log('面板阵容已写穿同步至 ' + res.file);
        diag('synced-lineup ' + res.file);
      }
      return res;
    } catch (e) {
      const errText = String((e && e.message) || e);
      recordSyncStatus({
        ok: false,
        synced: false,
        reason: 'exception',
        code: (e && e.code) || '',
        file: '',
        error: errText,
      });
      say('面板阵容写穿同步失败：' + errText);
      diag('sync-lineup-error ' + errText);
      return null;
    } finally {
      if (shouldAlwaysClearResyncCas) {
        removeMatchingPendingCas(targetKey, expectedSeatsSha, effectiveOnlyKeys, explicitCasToken);
      }
    }
  };

  async function executors(body,targetRoot,seatsFile) {
    const targetKey = syncTargetKey(targetRoot, seatsFile);
    if (body.disarmCas === true) {
      const reqToken = typeof body.casToken === 'string' ? body.casToken.trim() : '';
      const reqSha = typeof body.expectedSeatsSha === 'string' ? body.expectedSeatsSha.trim() : undefined;
      const disarmed = disarmPendingCas(targetKey, reqToken, reqSha);
      return {
        ok: true,
        bridge: 'research-dispatch',
        disarmed,
        value: { disarmed },
      };
    }
    const wantArmCas = body.armCas === true && typeof body.expectedSeatsSha === 'string';
    const wantSha = wantArmCas ? body.expectedSeatsSha.trim() : '';
    const casToken = wantArmCas && typeof body.casToken === 'string' ? body.casToken.trim() : '';
    const casClientId = wantArmCas && typeof body.clientId === 'string' ? body.clientId.trim() : '';
    const armChangedKeys = wantArmCas && Array.isArray(body.changedKeys)
      ? body.changedKeys.map((k) => String(k || '').trim()).filter(Boolean)
      : undefined;
    let armExpectedValues = undefined;
    if (wantArmCas && body.expectedValues && typeof body.expectedValues === 'object' && !Array.isArray(body.expectedValues)) {
      const ev = {};
      for (const [k, v] of Object.entries(body.expectedValues)) {
        const cleanKey = String(k || '').trim();
        if (!PANEL_SYNC_KEY_SET.has(cleanKey)) continue;
        const pv = plainValue(v);
        ev[cleanKey] = pv !== undefined && pv !== null ? String(pv) : '';
      }
      if (Object.keys(ev).length > 0) {
        armExpectedValues = ev;
      }
    }
    const conflictErr = 'dispatch/seats.json 已被外部修改（如 CLI lineup），请刷新后再保存';
    if (wantArmCas) {
      const liveSha = computeSeatsSha(targetRoot, seatsFile);
      if (liveSha !== wantSha) {
        const snap = await readSnapshot(body,targetRoot,seatsFile);
        const matchedSyncStatus = syncStatusByTarget.get(targetKey) || null;
        return {
          ok: true,
          bridge: 'research-dispatch',
          casConflict: true,
          seatsSha: liveSha,
          error: conflictErr,
          value: {
            ...snap,
            seatsSha: liveSha,
            casConflict: true,
            error: conflictErr,
            lastSyncStatus: matchedSyncStatus,
          },
        };
      }
    } else if (body.resync === true) {
      const expectedSeatsSha = typeof body.expectedSeatsSha === 'string' ? body.expectedSeatsSha : undefined;
      const resyncCasToken = typeof body.casToken === 'string' ? body.casToken.trim() : '';
      const resyncKeys = Array.isArray(body.changedKeys)
        ? body.changedKeys.map((k) => String(k || '').trim()).filter(Boolean)
        : undefined;
      const cfgTargetKey = syncTargetKey(repoRootOf(cfgNow()), seatsFileOf(cfgNow()));
      const isSameCfgTarget = cfgTargetKey === targetKey;
      const hasRawPanelValues = Boolean(body.panelValues && typeof body.panelValues === 'object' && !Array.isArray(body.panelValues));
      let resyncPanelValues = null;
      if (hasRawPanelValues) {
        resyncPanelValues = {};
        for (const k of PANEL_SYNC_KEYS) {
          if (Object.prototype.hasOwnProperty.call(body.panelValues, k)) {
            const rawVal = plainValue(body.panelValues[k]);
            resyncPanelValues[k] = rawVal !== undefined && rawVal !== null ? String(rawVal) : '';
          }
        }
      }
      const recordStalePanelSnapshot = () => {
        if (body.clearArmedToken === true && expectedSeatsSha !== undefined) {
          removeMatchingPendingCas(targetKey, expectedSeatsSha, resyncKeys, resyncCasToken);
        }
        const liveSha = computeSeatsSha(targetRoot, seatsFile);
        const errText = '全局面板已切换至其他项目且重试请求缺少原配置快照，未覆盖 dispatch/seats.json，请刷新后再试';
        syncStatusByTarget.set(targetKey, {
          seq: ++syncSeq,
          repoRoot: path.resolve(targetRoot),
          seatsFile,
          ...(resyncCasToken ? { casToken: resyncCasToken } : {}),
          ok: false,
          synced: false,
          reason: 'stale-panel-snapshot',
          code: '',
          file: '',
          seatsSha: liveSha,
          error: errText,
          at: Date.now(),
        });
        say('面板阵容写穿同步失败：' + errText);
        diag('sync-lineup-failed stale-panel-snapshot ' + errText);
      };
      const requiredKeys = resyncKeys !== undefined ? expandPanelSyncKeys(resyncKeys) : new Set(PANEL_SYNC_KEYS);
      if (!isSameCfgTarget && (!resyncPanelValues || [...requiredKeys].some(k=>!Object.hasOwn(resyncPanelValues,k)))) {
        recordStalePanelSnapshot();
      } else {
        syncPanelNow({
          ...(resyncPanelValues || {}),
          repoRoot: targetRoot, seatsFile, __isResync: true,
          __clearArmedToken: body.clearArmedToken === true,
          ...(expectedSeatsSha !== undefined ? { expectedSeatsSha } : {}),
          ...(resyncCasToken ? { casToken: resyncCasToken } : {}),
          ...(resyncKeys !== undefined ? { onlyKeys: resyncKeys } : {}),
        });
      }
    }
    const snap = await readSnapshot(body,targetRoot,seatsFile);
    const matchedSyncStatus = syncStatusByTarget.get(targetKey) || null;
    if (wantArmCas) {
      const postSha = typeof snap.seatsSha === 'string'
        ? snap.seatsSha
        : (computeSeatsSha(targetRoot, seatsFile));
      if (postSha !== wantSha) {
        return {
          ok: true,
          bridge: 'research-dispatch',
          casConflict: true,
          seatsSha: postSha,
          error: conflictErr,
          value: {
            ...snap,
            seatsSha: postSha,
            casConflict: true,
            error: conflictErr,
            lastSyncStatus: matchedSyncStatus,
          },
        };
      }
      const armRes = armPendingCas(targetKey, {
        expectedSeatsSha: wantSha,
        token: casToken,
        ...(casClientId ? { clientId: casClientId } : {}),
        ...(armChangedKeys !== undefined ? { changedKeys: armChangedKeys } : {}),
        ...(armExpectedValues ? { expectedValues: armExpectedValues } : {}),
        at: Date.now(),
      });
      if (!armRes || !armRes.ok) {
        return {
          ok: false,
          statusCode: 429,
          code: 'CAS_QUEUE_FULL',
          casArmed: false,
          bridge: 'research-dispatch',
          error: '当前项目待确认保存队列已满，请稍后刷新再试',
        };
      }
    }
    const armReceipt = wantArmCas
      ? {
        casArmed: true,
        casConflict: false,
        casToken,
        casExpectedSeatsSha: wantSha,
      }
      : {};
    return {
      ok: true,
      bridge: 'research-dispatch',
      ...armReceipt,
      value: {
        ...snap,
        ...armReceipt,
        lastSyncStatus: matchedSyncStatus,
      },
    };
  }

  return {
    syncPanelNow, executors,
    dispose(){
      pendingCasByTarget.clear();
      lastAttemptedKeysByTarget.clear();
      syncStatusByTarget.clear();
    }
  };
}
