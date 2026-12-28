// 宿主桥接：Electron connection.rpc / HTTP fetch 双栈、快照订阅、动作代次与运行时生命周期。
// 状态归属本实例；React 与 DOM 不进入本模块。
import { createLifecycle } from "./lifecycle.js";

export function createBridge({ diag, lifecycle, projectAccess }) {
    const gate = lifecycle || createLifecycle();
  const RPC_CHANNEL = "/api";
  const RPC_EXEC_METHOD = "research-dispatch/executors";
  const RPC_SWARM_METHOD = "research-dispatch/swarm-state";
  const RPC_ACTION_METHOD = "research-dispatch/action";
  const BRIDGE_EXEC_PATH = "/api/research-dispatch/executors";
  const BRIDGE_SWARM_PATH = "/api/research-dispatch/swarm-state";
  const BRIDGE_ACTION_PATH = "/api/research-dispatch/action";
    // ── 实时执行者探测桥与 /swarm 拓扑快照存储（兼容 DSH Electron connection.rpc 与 HTTP fetch）──
    let CONNECTION = null;
    let CONN_SEQ = 0;
    let BRIDGE_SNAPSHOT = null;
    let SWARM_SNAPSHOT = null;
    let SWARM_ROUTE_MISSING = false;
    let SWARM_LAST_ERROR = "";
    const bridgeWatchers = new Set();

    function notifyBridgeWatchers(token = gate.token()) {
      if (!gate.current(token)) return;
      for (const fn of bridgeWatchers) {
        try { fn(); } catch { /* 单个订阅者异常不影响其余监听器 */ }
      }
    }

    function setConnection(conn, token = gate.token()) {
      if (!gate.current(token)) return false;
      CONNECTION = conn || null;
      CONN_SEQ += 1;
      if (CONNECTION) SWARM_LAST_ERROR = "";
      notifyBridgeWatchers(token);
      return true;
    }
    function resetConnection() { CONNECTION = null; CONN_SEQ += 1; }

    function isRouteMissingError(msg) {
      return /\bHTTP\s*404\b|\bstatus(?:\s*code)?\s*[:=]?\s*404\b|404\s+not\s+found|^not found$|unknown endpoint/i.test(String(msg || ""));
    }

    let SWARM_REQ_SEQ = 0;
    let SWARM_ACTION_EPOCH = 0;
    let SWARM_ACTIVE_CTX = null;

    function buildSwarmCtx(obj, fallbackSnap) {
      const repo = String((obj && obj.repoRoot) || (fallbackSnap && fallbackSnap.repoRoot) || "").trim();
      const topic = String((obj && obj.topic) || (fallbackSnap && fallbackSnap.activeTopic) || "").trim();
      if (!repo && !topic) return null;
      return { repo, topic };
    }

    function isSwarmCtxCompatible(candidateCtx, activeCtx) {
      if (!activeCtx || (!activeCtx.repo && !activeCtx.topic)) return true;
      if (!candidateCtx || (!candidateCtx.repo && !candidateCtx.topic)) return true;
      if (candidateCtx.repo && activeCtx.repo && candidateCtx.repo !== activeCtx.repo) return false;
      if (candidateCtx.topic && activeCtx.topic && candidateCtx.topic !== activeCtx.topic) return false;
      return true;
    }

    function setBridgeSnapshot(snap, token = gate.token()) {
      if (!gate.current(token)) return false;
      BRIDGE_SNAPSHOT = snap && typeof snap === "object"
        ? {
          catalog: String(snap.catalog || ""),
          status: String(snap.status || ""),
          version: String(snap.version || ""),
          defaultRepoRoot: String(snap.defaultRepoRoot || ""),
          repoRoot: String(snap.repoRoot || ""),
          seatsFile: typeof snap.seatsFile === "string" ? snap.seatsFile : "",
          seatsSha: typeof snap.seatsSha === "string" ? snap.seatsSha : undefined,
          workspaces: Array.isArray(snap.workspaces) ? snap.workspaces.slice() : [],
          projectLineup: snap.projectLineup && typeof snap.projectLineup === "object" ? snap.projectLineup : null,
          effortCapabilities: snap.effortCapabilities && typeof snap.effortCapabilities === "object" ? { ...snap.effortCapabilities } : null,
          effortLevels: snap.effortLevels && typeof snap.effortLevels === "object" ? { ...snap.effortLevels } : null,
          lastSyncStatus: snap.lastSyncStatus && typeof snap.lastSyncStatus === "object" ? { ...snap.lastSyncStatus } : null,
        }
        : null;
      notifyBridgeWatchers(token);
      return true;
    }

    function setSwarmSnapshot(snap, token = gate.token()) {
      if (!gate.current(token)) return false;
      SWARM_SNAPSHOT = snap && typeof snap === "object" ? snap : null;
      if (snap) {
        SWARM_ROUTE_MISSING = false;
        SWARM_LAST_ERROR = "";
      }
      notifyBridgeWatchers(token);
      return true;
    }

    const NATIVE_FETCH = typeof fetch === "function" ? fetch : null;
    function resolveRpcCaller(customFetch) {
      if (typeof customFetch === "function") return null;
      if (customFetch && typeof customFetch === "object" && typeof customFetch.call === "function") {
        return customFetch;
      }
      if (CONNECTION && CONNECTION.rpc && typeof CONNECTION.rpc.call === "function") {
        return CONNECTION.rpc;
      }
      if (
        typeof globalThis !== "undefined"
        && globalThis.__DSH_TRANSPORT__
        && globalThis.__DSH_TRANSPORT__.rpc
        && typeof globalThis.__DSH_TRANSPORT__.rpc.call === "function"
      ) {
        return globalThis.__DSH_TRANSPORT__.rpc;
      }
      return null;
    }

    function resolveFetchFn(customFetch) {
      if (typeof customFetch === "function") return customFetch;
      if (typeof fetch === "function" && fetch !== NATIVE_FETCH) return fetch;
      if (CONNECTION && typeof CONNECTION.fetch === "function") {
        return (p, init) => CONNECTION.fetch(p, init);
      }
      if (
        typeof globalThis !== "undefined"
        && globalThis.__DSH_TRANSPORT__
        && typeof globalThis.__DSH_TRANSPORT__.fetch === "function"
      ) {
        return (p, init) => globalThis.__DSH_TRANSPORT__.fetch(new URL(p, "http://dsh.internal"), init);
      }
      if (
        typeof fetch === "function"
        && typeof window !== "undefined"
        && window.location
        && /^https?:$/i.test(String(window.location.protocol || ""))
      ) {
        return fetch;
      }
      return null;
    }

    const BRIDGE_BUSINESS_CODES = new Set([
      "BRIEF_NOT_FOUND",
      "BRIEF_CHANGED",
      "BRIEF_SHA_REQUIRED",
      "VERDICT_CHANGED",
      "VERDICT_READ_FAILED",
      "UNAUTHORIZED_REPO_ROOT",
      "ENV_REPO_ROOT_LOCKED",
      "CAS_QUEUE_FULL",
      "WRITE_FAILED",
    ]);

    function isKnownBridgeHttpResp(resp, data) {
      const bridgeHdr = resp && resp.headers && typeof resp.headers.get === "function"
        ? String(resp.headers.get("x-research-dispatch-bridge") || "")
        : "";
      return Boolean(
        bridgeHdr === "1"
        || (data && typeof data === "object" && (
          data.bridge === "research-dispatch"
          || BRIDGE_BUSINESS_CODES.has(String(data.code || ""))
        )),
      );
    }

    async function fetchBridgeSnapshot(customFetch, opts) {
      const token = gate.token();
      const alive = () => gate.current(token);
      if (!alive()) return null;
      const request = typeof opts === "string"
        ? { repoRoot: opts }
        : (opts && typeof opts === "object" ? opts : {});
      const bodyObj = projectAccess ? { ...request, ...projectAccess } : request;
      const isCasConflictPayload = (val) => Boolean(
        bodyObj.armCas === true
        && val
        && typeof val === "object"
        && (val.casConflict === true
          || (typeof bodyObj.expectedSeatsSha === "string"
            && typeof val.seatsSha === "string"
            && val.seatsSha !== bodyObj.expectedSeatsSha.trim()))
      );
      const isValidArmReceipt = (val) => Boolean(
        val
        && typeof val === "object"
        && val.casArmed === true
        && val.casConflict === false
        && (!bodyObj.casToken || val.casToken === bodyObj.casToken)
        && typeof val.seatsSha === "string"
        && (typeof bodyObj.expectedSeatsSha !== "string" || val.seatsSha === bodyObj.expectedSeatsSha.trim())
      );
      const shouldSkipSnapshotUpdate = (val) => Boolean(
        bodyObj.disarmCas === true
        || isCasConflictPayload(val)
        || (bodyObj.armCas === true && !isValidArmReceipt(val))
      );
      const rpc = resolveRpcCaller(customFetch);
      let rpcMissingFallback = false;
      if (rpc) {
        try {
          const res = await rpc.call(RPC_CHANNEL, RPC_EXEC_METHOD, bodyObj);
          if (!alive()) return null;
          if (res && res.ok && res.value && typeof res.value === "object") {
            if (!shouldSkipSnapshotUpdate(res.value)) {
              setBridgeSnapshot(res.value, token);
            }
            try {
              if (res.value.version) diag.bridgeVersion = String(res.value.version);
              diag.bridgeVia = "connection.rpc";
            } catch { /* 忽略 */ }
            return res.value;
          }
          if (res && res.ok === false && res.error) {
            const errCode = String((res.error.details && res.error.details.code) || "");
            const errMsg = String(res.error.message || res.error.code || "");
            try { diag.bridgeError = errMsg; } catch { /* 忽略 */ }
            if (bodyObj.armCas === true && BRIDGE_BUSINESS_CODES.has(errCode)) {
              return { ok: false, casArmed: false, code: errCode, error: errMsg };
            }
            if (!BRIDGE_BUSINESS_CODES.has(errCode) && isRouteMissingError(errMsg)) {
              rpcMissingFallback = true;
            }
          }
        } catch (e) {
          if (!alive()) return null;
          const msg = String((e && e.message) || e);
          try { diag.bridgeError = msg; } catch { /* 忽略 */ }
          if (isRouteMissingError(msg)) {
            rpcMissingFallback = true;
          }
        }
        if (!alive()) return null;
        if (!rpcMissingFallback) return null;
      }
      const fn = resolveFetchFn(customFetch);
      if (!alive()) return null;
      if (!fn) {
        if (rpcMissingFallback) {
          SWARM_ROUTE_MISSING = true;
          notifyBridgeWatchers(token);
        }
        return null;
      }
      try {
        const resp = await fn(BRIDGE_EXEC_PATH, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(bodyObj),
        });
        if (!alive()) return null;
        if (!resp || !resp.ok) {
          let errData = null;
          if (resp && typeof resp.json === "function") {
            try { errData = await resp.json(); } catch { errData = null; }
          }
          if (!alive()) return null;
          if (bodyObj.armCas === true && errData && typeof errData === "object" && isKnownBridgeHttpResp(resp, errData)) {
            const errCode = String(errData.code || "");
            if (BRIDGE_BUSINESS_CODES.has(errCode)) {
              return {
                ok: false,
                casArmed: false,
                code: errCode,
                error: String(errData.error || ("HTTP " + resp.status)),
              };
            }
          }
          if (rpcMissingFallback || (resp && resp.status === 404 && !isKnownBridgeHttpResp(resp, errData))) {
            SWARM_ROUTE_MISSING = true;
            notifyBridgeWatchers(token);
          }
          return null;
        }
        const data = await resp.json();
        if (!alive()) return null;
        if (data && data.ok && data.value && typeof data.value === "object") {
          SWARM_ROUTE_MISSING = false;
          if (!shouldSkipSnapshotUpdate(data.value)) {
            setBridgeSnapshot(data.value, token);
          }
          try {
            if (data.value.version) diag.bridgeVersion = String(data.value.version);
            diag.bridgeVia = "fetch";
          } catch { /* 忽略 */ }
          return data.value;
        }
      } catch (e) {
        if (!alive()) return null;
        try { diag.bridgeError = String((e && e.message) || e); } catch { /* 忽略 */ }
        if (rpcMissingFallback) {
          SWARM_ROUTE_MISSING = true;
          notifyBridgeWatchers(token);
        }
      }
      return null;
    }

    async function fetchSwarmSnapshot(params, customFetch) {
      const token = gate.token();
      const alive = () => gate.current(token);
      if (!alive()) return null;
      const reqSeq = ++SWARM_REQ_SEQ;
      const actionEpochAtStart = SWARM_ACTION_EPOCH;
      const isStaleRead = () => !alive() || reqSeq !== SWARM_REQ_SEQ || actionEpochAtStart !== SWARM_ACTION_EPOCH;
      const bodyObj = { ...(params || {}), ...projectAccess };
      const reqCtx = buildSwarmCtx(bodyObj, null);
      if (reqCtx) {
        // 同仓库未传 topic（自动选题轮询）时保留当前已知课题上下文，避免清空 topic 让旧课题迟到动作覆写快照
        if (
          SWARM_ACTIVE_CTX
          && reqCtx.repo
          && reqCtx.repo === SWARM_ACTIVE_CTX.repo
          && !reqCtx.topic
          && SWARM_ACTIVE_CTX.topic
        ) {
          // preserve SWARM_ACTIVE_CTX until response settles
        } else {
          SWARM_ACTIVE_CTX = reqCtx;
        }
      }
      const rpc = resolveRpcCaller(customFetch);
      let rpcMissingFallback = false;
      if (rpc) {
        try {
          const res = await rpc.call(RPC_CHANNEL, RPC_SWARM_METHOD, bodyObj);
          if (isStaleRead()) return null;
          if (res && res.ok && res.value && typeof res.value === "object") {
            const valCtx = buildSwarmCtx(bodyObj, res.value);
            if (valCtx) SWARM_ACTIVE_CTX = valCtx;
            setSwarmSnapshot(res.value, token);
            try { diag.swarmVia = "connection.rpc"; } catch { /* 忽略 */ }
            return res.value;
          }
          const errCode = String((res && res.error && res.error.details && res.error.details.code) || "");
          const errMsg = String((res && res.error && res.error.message) || "实时拓扑接口返回异常");
          try { diag.swarmError = errMsg; } catch { /* 忽略 */ }
          if (!BRIDGE_BUSINESS_CODES.has(errCode) && isRouteMissingError(errMsg)) {
            rpcMissingFallback = true;
          } else {
            SWARM_LAST_ERROR = errMsg;
            notifyBridgeWatchers(token);
            return null;
          }
        } catch (e) {
          if (isStaleRead()) return null;
          const msg = String((e && e.message) || e);
          try { diag.swarmError = msg; } catch { /* 忽略 */ }
          if (isRouteMissingError(msg)) {
            rpcMissingFallback = true;
          } else {
            SWARM_LAST_ERROR = msg;
            notifyBridgeWatchers(token);
            return null;
          }
        }
        if (!rpcMissingFallback) return null;
      }
      const fn = resolveFetchFn(customFetch);
      if (isStaleRead()) return null;
      if (!fn) {
        if (rpcMissingFallback) {
          SWARM_ROUTE_MISSING = true;
          SWARM_LAST_ERROR = "";
        } else {
          SWARM_LAST_ERROR = "暂未就绪宿主实时通道，请点击右上角「刷新拓扑」重试或从系统托盘重启应用。";
        }
        notifyBridgeWatchers(token);
        return null;
      }
      try {
        const resp = await fn(BRIDGE_SWARM_PATH, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(bodyObj),
        });
        if (isStaleRead()) return null;
        if (!resp) {
          SWARM_LAST_ERROR = "未收到宿主拓扑响应";
          notifyBridgeWatchers(token);
          return null;
        }
        let data = null;
        try {
          data = await resp.json();
        } catch {
          data = null;
        }
        if (isStaleRead()) return null;
        if (resp.status === 404 && !isKnownBridgeHttpResp(resp, data)) {
          SWARM_ROUTE_MISSING = true;
          SWARM_LAST_ERROR = "";
          notifyBridgeWatchers(token);
          return null;
        }
        if (!resp.ok) {
          SWARM_LAST_ERROR = String((data && data.error) || ("拓扑接口响应异常 (HTTP " + resp.status + ")"));
          notifyBridgeWatchers(token);
          return null;
        }
        if (data && data.ok && data.value && typeof data.value === "object") {
          const valCtx = buildSwarmCtx(bodyObj, data.value);
          if (valCtx) SWARM_ACTIVE_CTX = valCtx;
          setSwarmSnapshot(data.value, token);
          try { diag.swarmVia = "fetch"; } catch { /* 忽略 */ }
          return data.value;
        }
        SWARM_LAST_ERROR = String((data && data.error) || "拓扑数据格式不完整");
        notifyBridgeWatchers(token);
      } catch (e) {
        if (isStaleRead()) return null;
        const msg = String((e && e.message) || e);
        try { diag.swarmError = msg; } catch { /* 忽略 */ }
        SWARM_LAST_ERROR = msg;
        notifyBridgeWatchers(token);
      }
      return null;
    }

    async function postDispatchAction(payload, customFetch) {
      const token = gate.token();
      const alive = () => gate.current(token);
      if (!alive()) throw new Error("插件运行时已失效");
      const bodyObj = { ...(payload || {}), ...projectAccess };
      // 发起动作即推进全局快照序号；动作返回时仅在仍在同一动作代次、同一运行时且未切换课题/工作区上下文时才写入快照
      ++SWARM_REQ_SEQ;
      const myActionToken = ++SWARM_ACTION_EPOCH;
      const applyActionSnap = (snap) => {
        if (!alive() || !snap || typeof snap !== "object" || myActionToken !== SWARM_ACTION_EPOCH) return;
        const actionCtx = buildSwarmCtx(bodyObj, snap);
        if (!isSwarmCtxCompatible(actionCtx, SWARM_ACTIVE_CTX)) return;
        if (actionCtx) SWARM_ACTIVE_CTX = actionCtx;
        SWARM_ACTION_EPOCH += 1;
        SWARM_REQ_SEQ += 1;
        setSwarmSnapshot(snap, token);
      };
      const rpc = resolveRpcCaller(customFetch);
      let rpcMissingFallback = false;
      if (rpc) {
        let res;
        try {
          res = await rpc.call(RPC_CHANNEL, RPC_ACTION_METHOD, bodyObj);
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (!alive()) throw new Error(msg);
          if (isRouteMissingError(msg)) {
            rpcMissingFallback = true;
          } else {
            throw new Error(msg);
          }
        }
        if (!rpcMissingFallback) {
          if (res && res.ok) {
            const val = (res.value && typeof res.value === "object") ? res.value : {};
            const snap = (val.snapshot && typeof val.snapshot === "object") ? val.snapshot : null;
            applyActionSnap(snap);
            return { ok: true, value: val, snapshot: snap };
          }
          const errSnap = res && res.error && res.error.details && res.error.details.snapshot;
          const errCode = String((res && res.error && res.error.details && res.error.details.code) || "");
          const errMsg = String((res && res.error && res.error.message) || "操作执行失败");
          applyActionSnap(errSnap);
          const err = new Error(errMsg);
          if (errSnap && typeof errSnap === "object") err.snapshot = errSnap;
          if (errCode) err.code = errCode;
          // 已返回已知桥接业务错误码时绝不按消息含 "HTTP 404" 误判为路由未挂载而重复发 HTTP 请求
          if (!alive() || (!BRIDGE_BUSINESS_CODES.has(errCode) && isRouteMissingError(errMsg))) {
            if (alive()) rpcMissingFallback = true;
            else throw err;
          } else {
            throw err;
          }
        }
      }
      const fn = resolveFetchFn(customFetch);
      if (!fn) {
        if (rpcMissingFallback) {
          if (alive()) {
            SWARM_ROUTE_MISSING = true;
            notifyBridgeWatchers(token);
          }
          throw new Error("后台驻留旧版进程，请先从系统托盘退出 DeepSeek Harness 后重开");
        }
        throw new Error("本地桥接通道未就绪");
      }
      const resp = await fn(BRIDGE_ACTION_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bodyObj),
      });
      if (!resp) throw new Error("未收到后台响应");
      let data = null;
      try {
        data = await resp.json();
      } catch {
        data = null;
      }
      const rowAlive = alive();
      if (rowAlive && resp.status === 404 && !isKnownBridgeHttpResp(resp, data)) {
        SWARM_ROUTE_MISSING = true;
        notifyBridgeWatchers(token);
        throw new Error("后台驻留旧版进程，请先从系统托盘退出 DeepSeek Harness 后重开");
      }
      if (rowAlive && data && data.snapshot) applyActionSnap(data.snapshot);
      if (!resp.ok || !data || !data.ok) {
        const err = new Error((data && data.error) || ("操作失败 (" + resp.status + ")"));
        if (data && data.snapshot && typeof data.snapshot === "object") err.snapshot = data.snapshot;
        if (data && data.code) err.code = String(data.code);
        throw err;
      }
      return data;
    }

  return {
    watchers: bridgeWatchers,
    connection: () => CONNECTION,
    connectionSeq: () => CONN_SEQ,
    bridgeSnapshot: () => BRIDGE_SNAPSHOT,
    swarmSnapshot: () => SWARM_SNAPSHOT,
    swarmRouteMissing: () => SWARM_ROUTE_MISSING,
    swarmLastError: () => SWARM_LAST_ERROR,
    setConnection, resetConnection, setBridgeSnapshot, setSwarmSnapshot,
    fetchBridgeSnapshot, fetchSwarmSnapshot, postDispatchAction,
    resolveRpcCaller, resolveFetchFn, isRouteMissingError,
    buildSwarmCtx, isSwarmCtxCompatible, notifyBridgeWatchers,
    clearSwarmError: () => { SWARM_LAST_ERROR = ""; },
    resetBridgeSnapshot: () => { BRIDGE_SNAPSHOT = null; },
    resetSwarmSnapshot: () => { SWARM_SNAPSHOT = null; SWARM_ROUTE_MISSING = false; SWARM_LAST_ERROR = ""; SWARM_ACTIVE_CTX = null; },
  };
}
