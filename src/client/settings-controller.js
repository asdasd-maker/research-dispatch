// 设置控制器：加载/超时、草稿脏检查、CAS 写入、同步回执、部分同步重试与人工冲突刷新。
// 仅处理设置状态机；控件、文案与布局留在 Page 渲染层。
export function createSettingsController({ React, bridge, service, domain, isDshProfilePath, resolveDirectoryPicker, lifecycle }) {
  const { watchers, readDescriptor, writePatch } = service;
  const { watchers: bridgeWatchers, fetchBridgeSnapshot, resolveRpcCaller, resolveFetchFn } = bridge;
  const bridgeSnapshot = bridge.bridgeSnapshot;
  const { fieldsOf, propsFromSchema, isBackendOutdated, panelCatalog, effectiveStatusOf, FALLBACK_FIELDS } = domain;
  const gate = lifecycle || { token: () => 0, current: () => true };
  function useSettingsController(ctx) {
    const [st, setStRaw] = React.useState({ phase: "loading" });
    const [draft, setDraftRaw] = React.useState({});
    const [phase, setPhaseRaw] = React.useState("idle");
    const [probing, setProbingRaw] = React.useState(false);
    const [pickingDir, setPickingDirRaw] = React.useState(false);
      const [tracker] = React.useState(() => ({
        phase: "loading",
        loadSeq: 0,
        actionSeq: 0,
        clientId: "pg-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10),
        retryExpectedSeatsSha: undefined,
        retryChangedKeys: undefined,
        retryCasToken: "",
        retryTargetRoot: "",
        retrySeatsFile: "",
        retryPanelValues: null,
        retryClearArmedToken: false,
        canResync: false,
        needsDescRefresh: false,
        pendingCommittedPatch: null,
        viewActive: true,
        viewEpoch: 1,
      }));
      const captureView = () => ({ token: gate.token(), epoch: tracker.viewEpoch });
      const isViewActive = (ticket) => Boolean(tracker.viewActive && tracker.viewEpoch === ticket.epoch && gate.current(ticket.token));
      const setSt = (next) => { if (tracker.viewActive && gate.current(gate.token())) setStRaw(next); };
      const setDraft = (next) => { if (tracker.viewActive && gate.current(gate.token())) setDraftRaw(next); };
      const setPhase = (next) => { if (tracker.viewActive && gate.current(gate.token())) setPhaseRaw(next); };
      const setProbing = (next) => { if (tracker.viewActive && gate.current(gate.token())) setProbingRaw(next); };
      const setPickingDir = (next) => { if (tracker.viewActive && gate.current(gate.token())) setPickingDirRaw(next); };
      React.useEffect(() => {
        tracker.viewActive = true;
        return () => {
          // 卸载使旧回调票据失效；仅递增代次，保留同一实例的同步清理语义。
          tracker.viewEpoch += 1;
        };
      }, []);
      const clearRetryState = () => {
        tracker.retryExpectedSeatsSha = undefined;
        tracker.retryChangedKeys = undefined;
        tracker.retryCasToken = "";
        tracker.retryTargetRoot = "";
        tracker.retrySeatsFile = "";
        tracker.retryPanelValues = null;
        tracker.retryClearArmedToken = false;
        tracker.canResync = false;
      };
      const stripCommittedDraft = (srcDraft, committedPatch) => {
        if (!srcDraft || typeof srcDraft !== "object" || !committedPatch || typeof committedPatch !== "object") {
          return srcDraft || {};
        }
        const next = {};
        for (const k of Object.keys(srcDraft)) {
          if (
            Object.prototype.hasOwnProperty.call(committedPatch, k)
            && srcDraft[k] === committedPatch[k]
          ) {
            continue;
          }
          next[k] = srcDraft[k];
        }
        return next;
      };
      const [, setBridgeSeq] = React.useState(0);

      const PANEL_SYNC_KEY_SET = new Set([
        "scoutCommand",
        "scoutModel",
        "scoutEffort",
        "divergeCommand",
        "divergeModel",
        "divergeEffort",
        "divergeCount",
        "divergeUseDeadEnds",
        "reviewVotes",
        "noveltyCommand",
        "noveltyModel",
        "noveltyEffort",
      ]);
      const normRepoPathForCompare = (p) => {
        const raw = String(p || "").trim();
        if (!raw) return "";
        const isUnc = /^(?:\\\\|\/\/)/.test(raw);
        let norm = raw.replace(/\\/g, "/");
        if (isUnc) {
          norm = "//" + norm.slice(2).replace(/\/+/g, "/");
        } else {
          norm = norm.replace(/\/+/g, "/");
        }
        if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
          norm = norm.replace(/\/+$/, "");
        }
        if (/^[A-Za-z]:$/.test(norm)) norm += "/";
        if (/^[A-Za-z]:\//.test(norm) || isUnc) norm = norm.toLowerCase();
        return norm;
      };

      const normSeatsFileForCompare = (sf, rootHint = "") => {
        let norm = String(sf || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
        if (!norm) norm = "dispatch/seats.json";
        const normHint = normRepoPathForCompare(rootHint);
        if (/^[a-z]:\//.test(normHint) || normHint.startsWith("//")) {
          norm = norm.toLowerCase();
        }
        return norm;
      };

      const updateSt = (next) => {
        tracker.phase = next.phase;
        if (next && next.phase === "ready" && next.desc) {
          tracker.needsDescRefresh = false;
          tracker.pendingCommittedPatch = null;
        }
        setSt(next);
      };

      React.useEffect(() => {
        let alive = true;
        let timer = null;
        const effectTicket = captureView();
        const bumpBridge = () => {
          if (alive && isViewActive(effectTicket)) setBridgeSeq((n) => n + 1);
        };
        const clearLoadTimer = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        const runLoad = () => {
          const ticket = captureView();
          if (!alive || !isViewActive(ticket)) return;
          const seq = ++tracker.loadSeq;
          readDescriptor(ctx)
            .then((d) => {
              if (!alive || !isViewActive(ticket) || seq !== tracker.loadSeq) return;
              clearLoadTimer();
              if (d) {
                const committedSnap = tracker.pendingCommittedPatch;
                if (committedSnap) {
                  setDraft((prev) => stripCommittedDraft(prev, committedSnap));
                }
                updateSt({ phase: "ready", desc: d });
                const savedRoot = String((d.value && d.value.repoRoot) || "");
                const savedSf = String((d.value && d.value.seatsFile) || "").trim();
                if (savedRoot) {
                  fetchBridgeSnapshot(null, {
                    repoRoot: savedRoot,
                    ...(savedSf ? { seatsFile: savedSf } : {}),
                    refresh: false,
                  });
                }
              } else {
                updateSt({ phase: "nogw", why: "连不上设置服务" });
              }
            })
            .catch((e) => {
              if (!alive || !isViewActive(ticket) || seq !== tracker.loadSeq) return;
              clearLoadTimer();
              if (e && e.code === "NS_MISSING") updateSt({ phase: "nons", why: String(e.message || e) });
              else updateSt({ phase: "nogw", why: String((e && e.message) || e) });
            });
        };
        watchers.add(runLoad);
        bridgeWatchers.add(bumpBridge);
        timer = setTimeout(() => {
          timer = null;
          if (!alive || !isViewActive(effectTicket) || tracker.phase !== "loading") return;
          tracker.loadSeq += 1;
          updateSt({ phase: "nogw", why: "设置服务 3 秒内没有返回" });
        }, 3000);
        runLoad();
        fetchBridgeSnapshot();
        return () => {
          alive = false;
          clearLoadTimer();
          watchers.delete(runLoad);
          bridgeWatchers.delete(bumpBridge);
        };
      }, []);

      React.useEffect(() => {
        if (bridge.connection() && !bridgeSnapshot()) {
          fetchBridgeSnapshot(null, { refresh: false });
        }
      }, [bridge.connectionSeq()]);

      const desc = st.phase === "ready" ? st.desc : null;
      const value = (desc && desc.value) || {};
      const user = (desc && desc.user) || {};
      const live = !!desc;
      const allFields = live ? fieldsOf(desc) : FALLBACK_FIELDS;
      const fields = allFields;
      const HIDDEN = new Set([
        "seatsFile",
        "executorCatalog",
        "executorStatus",
        "otherStages",
        "stageOpinions",
        "seatOverrides",
        "seatRoster",
        "defaultBackends",
      ]);
      const DEDICATED = new Set([
        "repoRoot",
        "scoutCommand",
        "scoutModel",
        "scoutEffort",
        "divergeCommand",
        "divergeModel",
        "divergeEffort",
        "divergeCount",
        "divergeUseDeadEnds",
        "reviewVotes",
        "noveltyCommand",
        "noveltyModel",
        "noveltyEffort",
      ]);
      const otherFields = allFields.filter((f) => !HIDDEN.has(f.key) && !DEDICATED.has(f.key));
      const text = (f) => (draft[f.key] !== undefined ? draft[f.key] : String(value[f.key] === undefined ? "" : value[f.key]));

      const rawSavedRepoRoot = String(value.repoRoot === undefined ? "" : value.repoRoot);
      const bridgeDefRoot = String((bridgeSnapshot() && (bridgeSnapshot().repoRoot || bridgeSnapshot().defaultRepoRoot)) || "");
      const autoCorrectedRoot = isDshProfilePath(rawSavedRepoRoot) && bridgeDefRoot && !isDshProfilePath(bridgeDefRoot);
      const sanitizedSavedRoot = autoCorrectedRoot ? bridgeDefRoot : rawSavedRepoRoot;
      const curRepoRoot = draft.repoRoot !== undefined ? draft.repoRoot : sanitizedSavedRoot;
      const curSeatsFile = String(
        draft.seatsFile !== undefined
          ? draft.seatsFile
          : (value.seatsFile || (bridgeSnapshot() && bridgeSnapshot().seatsFile) || "")
      ).trim() || "dispatch/seats.json";
      const manualProfileWarn = isDshProfilePath(curRepoRoot);
      const nativeDirPicker = resolveDirectoryPicker(ctx);

      const dirty = live && (
        fields.some((f) => draft[f.key] !== undefined && draft[f.key] !== String(value[f.key] === undefined ? "" : value[f.key]))
        || (draft.repoRoot === undefined && sanitizedSavedRoot !== rawSavedRepoRoot)
      );
      const isSyncConflict = live && phase.indexOf("sync-conflict:") === 0;
      const canRetrySync = live && (service.saveProject ? phase === "project-unverified"
        : tracker.canResync && (phase === "saved-unverified" || phase.indexOf("sync-failed:") === 0));

      const bridgeSnap = bridgeSnapshot();
      const effectiveDisplayRoot = String(curRepoRoot || "").trim()
        || String((bridgeSnap && bridgeSnap.defaultRepoRoot) || "").trim();
      const normDisplayRoot = normRepoPathForCompare(effectiveDisplayRoot);
      const normSnapDisplayRoot = normRepoPathForCompare(bridgeSnap && bridgeSnap.repoRoot);
      const hasSnapDisplaySeats = Boolean(bridgeSnap && typeof bridgeSnap.seatsFile === "string" && bridgeSnap.seatsFile.trim());
      const snapDisplaySeatsMatches = !hasSnapDisplaySeats
        || normSeatsFileForCompare(bridgeSnap.seatsFile, effectiveDisplayRoot)
          === normSeatsFileForCompare(curSeatsFile, effectiveDisplayRoot);
      const snapMatchesDisplay = Boolean(
        bridgeSnap
        && bridgeSnap.projectLineup
        && (!service.saveProject || (desc?.revision && bridgeSnap.seatsSha === desc.revision))
        && normDisplayRoot
        && normSnapDisplayRoot
        && normSnapDisplayRoot === normDisplayRoot
        && snapDisplaySeatsMatches
      );
      const projLineup = snapMatchesDisplay ? bridgeSnap.projectLineup : null;
      const workspaces = (bridgeSnap && Array.isArray(bridgeSnap.workspaces)) ? bridgeSnap.workspaces : [];
      const activeWorkers = Number((bridge.swarmSnapshot() && bridge.swarmSnapshot().activeWorkerCount) || 0);

      const onBrowseDirectory = () => {
        if (!live || !nativeDirPicker || pickingDir) return;
        const ticket = captureView();
        if (!isViewActive(ticket)) return;
        setPickingDir(true);
        Promise.resolve()
          .then(() => nativeDirPicker())
          .then((picked) => {
            if (!isViewActive(ticket)) return;
            if (typeof picked === "string" && picked.trim()) {
              const clean = picked.trim();
              setDraft((prev) => ({ ...prev, repoRoot: clean }));
              fetchBridgeSnapshot(null, { repoRoot: clean, refresh: false });
            }
          })
          .catch(() => { /* 宿主不支持或用户取消时静默跳过 */ })
          .finally(() => { if (isViewActive(ticket)) setPickingDir(false); });
      };

      const refreshAfterConflict = () => {
        if (!live || phase === "refreshing") return;
        const ticket = captureView();
        if (!isViewActive(ticket)) return;
        const seq = ++tracker.actionSeq;
        clearRetryState();
        tracker.pendingCommittedPatch = null;
        setPhase("refreshing");
        tracker.loadSeq += 1;
        readDescriptor(ctx)
          .catch(() => null)
          .then(async (d) => {
            if (!isViewActive(ticket) || seq !== tracker.actionSeq) return;
            const rawRefreshedRoot = String((d && d.value && d.value.repoRoot) || "").trim();
            const refreshedRoot = (rawRefreshedRoot && !isDshProfilePath(rawRefreshedRoot))
              ? rawRefreshedRoot
              : (sanitizedSavedRoot || curRepoRoot);
            const refreshedSeatsFile = String((d && d.value && d.value.seatsFile) || curSeatsFile || "").trim() || "dispatch/seats.json";
            const snap = await fetchBridgeSnapshot(null, {
              repoRoot: refreshedRoot,
              seatsFile: refreshedSeatsFile,
              refresh: false,
            }).catch(() => null);
            if (!isViewActive(ticket) || seq !== tracker.actionSeq) return;
            if (d) {
              tracker.loadSeq += 1;
              updateSt({ phase: "ready", desc: d });
            }
            if (!snap) {
              setPhase("sync-conflict:刷新配置失败，请重试");
              return;
            }
            setDraft({});
            setPhase("idle");
          });
      };

      const updateField = (key, next) => setDraft((prev) => ({ ...prev, [key]: next }));
      const applyDraftPatch = (patch) => setDraft((prev) => ({ ...prev, ...(patch || {}) }));
      const selectProjectRoot = (nextDir) => {
        if (!tracker.viewActive || !gate.current(gate.token())) return;
        setDraft((prev) => ({ ...prev, repoRoot: nextDir }));
        fetchBridgeSnapshot(null, { repoRoot: nextDir, refresh: false });
      };
      const discardDraft = () => {
        if (!tracker.viewActive || !gate.current(gate.token())) return;
        clearRetryState();
        tracker.pendingCommittedPatch = null;
        setDraft({});
        setPhase("idle");
      };
      const refreshExecutors = () => {
        if (probing || phase === "refreshing") return;
        const ticket = captureView();
        if (!isViewActive(ticket)) return;
        setProbing(true);
        fetchBridgeSnapshot(null, { repoRoot: curRepoRoot, seatsFile: curSeatsFile, refresh: true })
          .then((snap) => {
            if (!isViewActive(ticket)) return;
            if (snap) {
              setPhase((prev) => {
                if (prev.indexOf("sync-conflict:") === 0) {
                  clearRetryState();
                  return "idle";
                }
                return prev;
              });
            }
          })
          .finally(() => { if (isViewActive(ticket)) setProbing(false); });
      };
      const save = () => {
        if (!live) return;
        const saveTicket = captureView();
        if (!isViewActive(saveTicket)) return;
        const runSaveWithDesc = (activeDesc, preAllocatedSeq, draftOverride) => {
          if (!isViewActive(saveTicket)) return;
          const activeDraft = draftOverride !== undefined ? draftOverride : draft;
          const activeValue = (activeDesc && activeDesc.value) || {};
          const activeFields = fieldsOf(activeDesc);
          const activeRawRoot = String(activeValue.repoRoot === undefined ? "" : activeValue.repoRoot);
          const activeAutoCorrected = isDshProfilePath(activeRawRoot) && bridgeDefRoot && !isDshProfilePath(bridgeDefRoot);
          const activeSanitizedRoot = activeAutoCorrected ? bridgeDefRoot : activeRawRoot;
          const patch = {};
          if (activeDraft.repoRoot === undefined && activeSanitizedRoot !== activeRawRoot) {
            patch.repoRoot = activeSanitizedRoot;
          }
          for (const f of activeFields) {
            if (activeDraft[f.key] === undefined) continue;
            let nextVal = activeDraft[f.key];
            if (f.key === "divergeCount") {
              const trimmed = String(nextVal).trim();
              if (trimmed === "") {
                nextVal = "";
              } else {
                const parsed = parseInt(trimmed, 10);
                nextVal = Number.isFinite(parsed) ? String(Math.min(50, Math.max(1, parsed))) : "10";
              }
            }
            if (nextVal !== String(activeValue[f.key] === undefined ? "" : activeValue[f.key])) {
              patch[f.key] = nextVal;
            }
          }
          const changedKeys = Object.keys(patch);
          if (service.saveProject) {
            // A missing receipt is resolved by reading the same project again.
            // No write or global CAS operation is needed for an unchanged draft.
            if (!changedKeys.length && !canRetrySync) return;
            const seq = preAllocatedSeq ?? ++tracker.actionSeq;
            const current = () => isViewActive(saveTicket) && seq === tracker.actionSeq;
            const verify = async next => {
              if (!current()) return;
              tracker.loadSeq++;
              clearRetryState();
              updateSt({phase:"ready",desc:next});
              setDraft(prev => stripCommittedDraft(prev,activeDraft));
              const snap = await fetchBridgeSnapshot(null,{
                repoRoot:next.value.repoRoot, seatsFile:next.value.seatsFile, refresh:false,
              }).catch(()=>null);
              if (!current()) return;
              if (!snap?.seatsSha) setPhase("project-unverified");
              else if (snap.seatsSha !== next.revision) setPhase("sync-conflict:项目配置已有新版本，请刷新后核对");
              else setPhase("saved");
            };
            setPhase(changedKeys.length ? "saving" : "refreshing");
            if (!changedKeys.length) return verify(activeDesc);
            return service.saveProject(patch,activeDesc.revision).then(verify).catch(error => {
              if (!current()) return;
              setPhase((error.code === "SEATS_CHANGED" ? "sync-conflict:" : "failed:") + error.message);
            });
          }

          // Compatibility path for hosts with a separate global settings store.
          const activeCurRepoRoot = activeDraft.repoRoot !== undefined ? activeDraft.repoRoot : activeSanitizedRoot;
          const activeSavedSeatsFile = String(activeValue.seatsFile || "").trim() || "dispatch/seats.json";
          const activeCurSeatsFile = String(
            activeDraft.seatsFile !== undefined
              ? activeDraft.seatsFile
              : (activeValue.seatsFile || (bridgeSnapshot() && bridgeSnapshot().seatsFile) || "")
          ).trim() || "dispatch/seats.json";
          const applySyncReceipt = (
            bridgeSnap,
            prevSyncSeq,
            saveStartedAt,
            expectedSeatsShaForRetry,
            changedKeysForRetry,
            casTokenForRetry,
            targetRootForRetry,
            panelValuesForRetry,
            seatsFileForRetry,
            clearArmedTokenForRetry = false,
          ) => {
            if (!isViewActive(saveTicket)) return;
            const expectsLineupSync = Array.isArray(changedKeysForRetry)
              && changedKeysForRetry.some((k) => PANEL_SYNC_KEY_SET.has(k));
            if (!expectsLineupSync) {
              clearRetryState();
              setPhase("saved");
              return;
            }
            const syncSt = bridgeSnap && bridgeSnap.lastSyncStatus;
            const hasSeq = Boolean(syncSt && Number.isFinite(Number(syncSt.seq)));
            const isFreshReceipt = Boolean(
              syncSt
              && (hasSeq
                ? Number(syncSt.seq) > prevSyncSeq
                : (!syncSt.at || syncSt.at >= saveStartedAt - 1000))
            );
            const clonedRetryKeys = Array.isArray(changedKeysForRetry) ? changedKeysForRetry.slice() : undefined;
            const cleanRetryToken = String(casTokenForRetry || "").trim();
            const cleanRetryRoot = String(targetRootForRetry || "").trim();
            const cleanRetrySeatsFile = String(seatsFileForRetry || activeCurSeatsFile || "").trim() || "dispatch/seats.json";
            const clonedPanelValues = (panelValuesForRetry && typeof panelValuesForRetry === "object")
              ? { ...panelValuesForRetry }
              : null;
            const isForeignNonEmptyToken = Boolean(
              cleanRetryToken
              && syncSt
              && typeof syncSt.casToken === "string"
              && syncSt.casToken.trim()
              && syncSt.casToken.trim() !== cleanRetryToken
            );
            if (isFreshReceipt && syncSt.ok === false && !isForeignNonEmptyToken) {
              if (syncSt.reason === "seats-changed" || syncSt.reason === "stale-panel-snapshot") {
                clearRetryState();
                setPhase("sync-conflict:" + (syncSt.error || "项目配置已被外部修改，请刷新后再保存"));
                return;
              }
              tracker.retryExpectedSeatsSha = expectedSeatsShaForRetry;
              tracker.retryChangedKeys = clonedRetryKeys;
              tracker.retryCasToken = cleanRetryToken;
              tracker.retryTargetRoot = cleanRetryRoot;
              tracker.retrySeatsFile = cleanRetrySeatsFile;
              tracker.retryPanelValues = clonedPanelValues;
              tracker.retryClearArmedToken = Boolean(clearArmedTokenForRetry);
              tracker.canResync = true;
              setPhase("sync-failed:" + (syncSt.error || syncSt.reason || "未能同步至项目配置"));
              return;
            }
            const isNoChangesForLineup = Boolean(syncSt && syncSt.reason === "no-changes");
            const isTokenMismatch = Boolean(
              cleanRetryToken
              && String((syncSt && syncSt.casToken) || "").trim() !== cleanRetryToken
            );
            if (isFreshReceipt && syncSt.ok === true && !isNoChangesForLineup && !isTokenMismatch) {
              clearRetryState();
              setPhase("saved");
              return;
            }
            tracker.retryExpectedSeatsSha = expectedSeatsShaForRetry;
            tracker.retryChangedKeys = clonedRetryKeys;
            tracker.retryCasToken = cleanRetryToken;
            tracker.retryTargetRoot = cleanRetryRoot;
            tracker.retrySeatsFile = cleanRetrySeatsFile;
            tracker.retryPanelValues = clonedPanelValues;
            tracker.retryClearArmedToken = Boolean(clearArmedTokenForRetry);
            tracker.canResync = true;
            setPhase("saved-unverified");
          };
          if (changedKeys.length === 0) {
            if (!canRetrySync) {
              setDraft({});
              if (preAllocatedSeq !== undefined) setPhase("saved");
              return;
            }
            if (!tracker.retryPanelValues || typeof tracker.retryPanelValues !== "object") {
              clearRetryState();
              setPhase("sync-conflict:缺少原保存配置快照，未覆盖项目配置，请刷新后再试");
              return;
            }
            const seq = preAllocatedSeq !== undefined ? preAllocatedSeq : ++tracker.actionSeq;
            const saveStartedAt = Date.now();
            const prevSyncSt = bridgeSnapshot() && bridgeSnapshot().lastSyncStatus;
            const prevSyncSeq = (prevSyncSt && Number.isFinite(Number(prevSyncSt.seq))) ? Number(prevSyncSt.seq) : 0;
            const retrySha = typeof tracker.retryExpectedSeatsSha === "string" ? tracker.retryExpectedSeatsSha : undefined;
            const retryKeys = Array.isArray(tracker.retryChangedKeys) ? tracker.retryChangedKeys.slice() : undefined;
            const retryCasToken = String(tracker.retryCasToken || "").trim();
            const retryTargetRoot = String(tracker.retryTargetRoot || activeCurRepoRoot || "").trim();
            const retrySeatsFile = String(tracker.retrySeatsFile || activeCurSeatsFile || "").trim() || "dispatch/seats.json";
            const retryPanelValues = { ...tracker.retryPanelValues };
            const retryClearArmedToken = tracker.retryClearArmedToken === true;
            setPhase("saving");
            fetchBridgeSnapshot(null, {
              repoRoot: retryTargetRoot || activeCurRepoRoot,
              seatsFile: retrySeatsFile,
              refresh: false,
              resync: true,
              ...(retryClearArmedToken ? { clearArmedToken: true } : {}),
              ...(retrySha !== undefined ? { expectedSeatsSha: retrySha } : {}),
              ...(retryCasToken ? { casToken: retryCasToken } : {}),
              ...(retryKeys !== undefined ? { changedKeys: retryKeys } : {}),
              panelValues: retryPanelValues,
            })
              .then((bridgeSnap) => {
                if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) return;
                applySyncReceipt(
                  bridgeSnap,
                  prevSyncSeq,
                  saveStartedAt,
                  retrySha,
                  retryKeys,
                  retryCasToken,
                  retryTargetRoot,
                  retryPanelValues,
                  retrySeatsFile,
                  retryClearArmedToken,
                );
              })
              .catch((e) => {
                if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) return;
                tracker.retryExpectedSeatsSha = retrySha;
                tracker.retryChangedKeys = retryKeys;
                tracker.retryCasToken = retryCasToken;
                tracker.retryTargetRoot = retryTargetRoot;
                tracker.retrySeatsFile = retrySeatsFile;
                tracker.retryPanelValues = retryPanelValues;
                tracker.retryClearArmedToken = retryClearArmedToken;
                tracker.canResync = true;
                setPhase("sync-failed:" + ((e && e.message) || e));
              });
            return;
          }
          const seq = preAllocatedSeq !== undefined ? preAllocatedSeq : ++tracker.actionSeq;
          const saveStartedAt = Date.now();
          const prevSyncSt = bridgeSnapshot() && bridgeSnapshot().lastSyncStatus;
          const prevSyncSeq = (prevSyncSt && Number.isFinite(Number(prevSyncSt.seq))) ? Number(prevSyncSt.seq) : 0;
          const rawTargetRoot = patch.repoRoot !== undefined
            ? String(patch.repoRoot || "").trim()
            : String(activeCurRepoRoot || "").trim();
          const targetRoot = rawTargetRoot || String((bridgeSnapshot() && bridgeSnapshot().defaultRepoRoot) || "").trim();
          const targetSeatsFile = patch.seatsFile !== undefined
            ? (String(patch.seatsFile || "").trim() || "dispatch/seats.json")
            : activeCurSeatsFile;
          const normTargetRoot = normRepoPathForCompare(targetRoot);
          const normTargetSeatsFile = normSeatsFileForCompare(targetSeatsFile, targetRoot);
          const normSnapRoot = normRepoPathForCompare(bridgeSnapshot() && bridgeSnapshot().repoRoot);
          const hasSnapSeatsFile = Boolean(
            bridgeSnapshot() && typeof bridgeSnapshot().seatsFile === "string" && bridgeSnapshot().seatsFile.trim()
          );
          const snapSeatsMatches = !hasSnapSeatsFile
            || normSeatsFileForCompare(bridgeSnapshot().seatsFile, targetRoot) === normTargetSeatsFile;
          const snapMatchesTarget = Boolean(
            bridgeSnapshot()
            && typeof bridgeSnapshot().seatsSha === "string"
            && normTargetRoot
            && normSnapRoot
            && normSnapRoot === normTargetRoot
            && snapSeatsMatches
          );
          const capturedSeatsSha = snapMatchesTarget ? bridgeSnapshot().seatsSha : undefined;
          const patchHasLineupChanges = changedKeys.some((k) => PANEL_SYNC_KEY_SET.has(k));
          const savedRootNorm = normRepoPathForCompare(
            activeSanitizedRoot || String((bridgeSnapshot() && bridgeSnapshot().defaultRepoRoot) || "").trim()
          );
          const savedSeatsNorm = normSeatsFileForCompare(activeSavedSeatsFile, targetRoot);
          const savedMatchesTarget = Boolean(
            normTargetRoot
            && savedRootNorm === normTargetRoot
            && savedSeatsNorm === normTargetSeatsFile
          );
          const retrySeatsNorm = normSeatsFileForCompare(tracker.retrySeatsFile || "dispatch/seats.json", targetRoot);
          const hasCarryOverResync = Boolean(
            tracker.canResync === true
            && Array.isArray(tracker.retryChangedKeys)
            && tracker.retryChangedKeys.length > 0
            && normTargetRoot
            && normRepoPathForCompare(tracker.retryTargetRoot) === normTargetRoot
            && retrySeatsNorm === normTargetSeatsFile
            && (!patchHasLineupChanges || savedMatchesTarget)
          );
          const effectiveChangedKeys = hasCarryOverResync
            ? [...new Set([...tracker.retryChangedKeys, ...changedKeys])]
            : changedKeys;
          const expectedShaToUse = hasCarryOverResync && typeof tracker.retryExpectedSeatsSha === "string"
            ? tracker.retryExpectedSeatsSha
            : capturedSeatsSha;
          const hasLineupChanges = effectiveChangedKeys.some((k) => PANEL_SYNC_KEY_SET.has(k));
          const intendedPanelValues = {};
          const useCarryOverBase = Boolean(
            hasCarryOverResync
            && tracker.retryPanelValues
            && typeof tracker.retryPanelValues === "object"
          );
          for (const k of PANEL_SYNC_KEY_SET) {
            if (useCarryOverBase && Object.prototype.hasOwnProperty.call(tracker.retryPanelValues, k)) {
              const rv = tracker.retryPanelValues[k];
              intendedPanelValues[k] = rv === undefined || rv === null ? "" : String(rv);
            } else {
              intendedPanelValues[k] = activeValue[k] === undefined || activeValue[k] === null ? "" : String(activeValue[k]);
            }
          }
          for (const k of PANEL_SYNC_KEY_SET) {
            if (Object.prototype.hasOwnProperty.call(patch, k)) {
              intendedPanelValues[k] = patch[k] === undefined || patch[k] === null ? "" : String(patch[k]);
            }
          }
          const hasBridgeTransport = Boolean(resolveRpcCaller() || resolveFetchFn());
          if (hasLineupChanges && hasBridgeTransport && expectedShaToUse === undefined) {
            fetchBridgeSnapshot(null, { repoRoot: targetRoot, seatsFile: targetSeatsFile, refresh: false }).catch(() => null);
            setPhase("sync-failed:尚未获取目标项目配置快照，未写入配置，请稍后重试");
            return;
          }
          if (patchHasLineupChanges && (hasBridgeTransport || Boolean(bridgeSnapshot())) && !savedMatchesTarget) {
            setPhase("sync-failed:切换项目路径或座位表时请先仅保存路径切换，再修改目标项目阵容");
            return;
          }
          const sendDisarmCas = (tok) => {
            if (!tok) return;
            fetchBridgeSnapshot(null, {
              repoRoot: targetRoot,
              seatsFile: targetSeatsFile,
              refresh: false,
              disarmCas: true,
              casToken: tok,
              expectedSeatsSha: expectedShaToUse,
            }).catch(() => null);
          };
          let armedCasToken = "";
          let lastArmedCasToken = "";
          const disarmArmedCas = () => {
            if (!armedCasToken) return;
            const tok = armedCasToken;
            armedCasToken = "";
            sendDisarmCas(tok);
          };
          setPhase("saving");
          const runWriteAndVerify = (baseSyncSeq) => {
            let patchWritten = false;
            return writePatch(ctx, patch, activeDesc.revision)
              .then(() => {
                patchWritten = true;
                if (!isViewActive(saveTicket)) return undefined;
                tracker.loadSeq += 1;
                return readDescriptor(ctx).catch(() => null);
              })
              .then(async (d) => {
                if (!patchWritten || !isViewActive(saveTicket) || seq !== tracker.actionSeq) {
                  if (patchWritten && isViewActive(saveTicket) && hasCarryOverResync && !patchHasLineupChanges) disarmArmedCas();
                  return;
                }
                const bridgeSnap = await fetchBridgeSnapshot(null, {
                  repoRoot: targetRoot,
                  seatsFile: targetSeatsFile,
                  refresh: false,
                }).catch(() => null);
                if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) {
                  if (isViewActive(saveTicket) && hasCarryOverResync && !patchHasLineupChanges) disarmArmedCas();
                  return;
                }
                let committedDesc = d;
                if (committedDesc) {
                  tracker.loadSeq += 1;
                  updateSt({ phase: "ready", desc: committedDesc });
                  setDraft({});
                }
                const retryCommitDescIfNeeded = async () => {
                  if (committedDesc) return true;
                  const d2 = await readDescriptor(ctx).catch(() => null);
                  if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) return false;
                  if (d2) {
                    committedDesc = d2;
                    tracker.loadSeq += 1;
                    updateSt({ phase: "ready", desc: d2 });
                    setDraft({});
                  } else {
                    tracker.needsDescRefresh = true;
                    tracker.pendingCommittedPatch = { ...(tracker.pendingCommittedPatch || {}), ...patch };
                  }
                  return true;
                };
                const normPostSnapRoot = normRepoPathForCompare(bridgeSnap && bridgeSnap.repoRoot);
                const hasPostSnapSeats = Boolean(
                  bridgeSnap && typeof bridgeSnap.seatsFile === "string" && bridgeSnap.seatsFile.trim()
                );
                const postSnapSeatsOk = !hasPostSnapSeats
                  || normSeatsFileForCompare(bridgeSnap.seatsFile, targetRoot) === normTargetSeatsFile;
                const fallbackSeatsSha = (
                  expectedShaToUse === undefined
                  && bridgeSnap
                  && typeof bridgeSnap.seatsSha === "string"
                  && normTargetRoot
                  && normPostSnapRoot
                  && normPostSnapRoot === normTargetRoot
                  && postSnapSeatsOk
                ) ? bridgeSnap.seatsSha : undefined;
                const retrySeatsSha = expectedShaToUse !== undefined ? expectedShaToUse : fallbackSeatsSha;
                const postSyncSt = bridgeSnap && bridgeSnap.lastSyncStatus;
                const postHasSeq = Boolean(postSyncSt && Number.isFinite(Number(postSyncSt.seq)));
                const isPostTokenMismatch = Boolean(
                  lastArmedCasToken
                  && String((postSyncSt && postSyncSt.casToken) || "").trim() !== lastArmedCasToken
                );
                const isForeignNonEmptyPostToken = Boolean(
                  lastArmedCasToken
                  && postSyncSt
                  && typeof postSyncSt.casToken === "string"
                  && postSyncSt.casToken.trim()
                  && postSyncSt.casToken.trim() !== lastArmedCasToken
                );
                const hasFreshRealReceipt = Boolean(
                  postSyncSt
                  && (postHasSeq
                    ? Number(postSyncSt.seq) > baseSyncSeq
                    : (!postSyncSt.at || postSyncSt.at >= saveStartedAt - 1000))
                  && !(postSyncSt.ok === true && postSyncSt.reason === "no-changes")
                  && !(postSyncSt.ok === true && isPostTokenMismatch)
                  && !(postSyncSt.ok === false && isForeignNonEmptyPostToken)
                );
                if (hasCarryOverResync && !patchHasLineupChanges && !hasFreshRealReceipt) {
                  const resyncBaseSeq = (
                    postSyncSt && Number.isFinite(Number(postSyncSt.seq))
                  ) ? Math.max(baseSyncSeq, Number(postSyncSt.seq)) : baseSyncSeq;
                  try {
                    const resyncSnap = await fetchBridgeSnapshot(null, {
                      repoRoot: targetRoot,
                      seatsFile: targetSeatsFile,
                      refresh: false,
                      resync: true,
                      clearArmedToken: true,
                      ...(retrySeatsSha !== undefined ? { expectedSeatsSha: retrySeatsSha } : {}),
                      ...(lastArmedCasToken ? { casToken: lastArmedCasToken } : {}),
                      changedKeys: effectiveChangedKeys,
                      panelValues: intendedPanelValues,
                    });
                    if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) return;
                    if (!(await retryCommitDescIfNeeded())) return;
                    applySyncReceipt(
                      resyncSnap,
                      resyncBaseSeq,
                      saveStartedAt,
                      retrySeatsSha,
                      effectiveChangedKeys,
                      lastArmedCasToken,
                      targetRoot,
                      intendedPanelValues,
                      targetSeatsFile,
                      true,
                    );
                  } catch (re) {
                    if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) return;
                    if (!(await retryCommitDescIfNeeded())) return;
                    tracker.retryExpectedSeatsSha = retrySeatsSha;
                    tracker.retryChangedKeys = effectiveChangedKeys.slice();
                    tracker.retryCasToken = String(lastArmedCasToken || "").trim();
                    tracker.retryTargetRoot = String(targetRoot || "").trim();
                    tracker.retrySeatsFile = targetSeatsFile;
                    tracker.retryPanelValues = { ...intendedPanelValues };
                    tracker.retryClearArmedToken = true;
                    tracker.canResync = true;
                    setPhase("sync-failed:" + ((re && re.message) || re));
                  }
                  return;
                }
                if (!(await retryCommitDescIfNeeded())) return;
                applySyncReceipt(
                  bridgeSnap,
                  baseSyncSeq,
                  saveStartedAt,
                  retrySeatsSha,
                  effectiveChangedKeys,
                  lastArmedCasToken,
                  targetRoot,
                  intendedPanelValues,
                  targetSeatsFile,
                  false,
                );
              })
              .catch((e) => {
                if (!isViewActive(saveTicket)) return;
                if (!patchWritten) disarmArmedCas();
                if (seq !== tracker.actionSeq) return;
                setPhase("failed:" + ((e && e.message) || e));
              });
          };
          if (hasLineupChanges && expectedShaToUse !== undefined) {
            const casToken = "cas-" + saveStartedAt + "-" + seq + "-" + Math.random().toString(36).slice(2, 8);
            let armExpectedValues = undefined;
            if (patchHasLineupChanges) {
              const vals = {};
              for (const k of Object.keys(patch)) {
                if (PANEL_SYNC_KEY_SET.has(k)) {
                  vals[k] = patch[k] === undefined || patch[k] === null ? "" : String(patch[k]);
                }
              }
              if (Object.keys(vals).length > 0) {
                armExpectedValues = vals;
              }
            }
            fetchBridgeSnapshot(null, {
              repoRoot: targetRoot,
              seatsFile: targetSeatsFile,
              refresh: false,
              armCas: true,
              casToken,
              clientId: tracker.clientId,
              expectedSeatsSha: expectedShaToUse,
              changedKeys: effectiveChangedKeys,
              ...(armExpectedValues ? { expectedValues: armExpectedValues } : {}),
            })
              .catch(() => null)
              .then((preSnap) => {
                if (!isViewActive(saveTicket)) return;
                if (!preSnap || typeof preSnap !== "object") {
                  sendDisarmCas(casToken);
                  if (seq !== tracker.actionSeq) return;
                  if (!hasCarryOverResync) {
                    clearRetryState();
                  }
                  setPhase("sync-failed:无法连接项目同步桥接，未写入配置，请重试");
                  return;
                }
                const isPreConflict = Boolean(
                  preSnap.casConflict === true
                  || (typeof preSnap.seatsSha === "string" && preSnap.seatsSha !== expectedShaToUse)
                );
                if (isPreConflict) {
                  if (seq !== tracker.actionSeq) return;
                  clearRetryState();
                  setPhase("sync-conflict:" + (preSnap.error || "dispatch/seats.json 已被外部修改（如 CLI lineup），请刷新后再保存"));
                  return;
                }
                const normPreSnapRoot = normRepoPathForCompare(preSnap.repoRoot);
                const hasPreSnapSeats = Boolean(typeof preSnap.seatsFile === "string" && preSnap.seatsFile.trim());
                const preSnapSeatsOk = !hasPreSnapSeats
                  || normSeatsFileForCompare(preSnap.seatsFile, targetRoot) === normTargetSeatsFile;
                const isArmedReceiptValid = Boolean(
                  preSnap.casArmed === true
                  && preSnap.casConflict === false
                  && preSnap.casToken === casToken
                  && typeof preSnap.seatsSha === "string"
                  && preSnap.seatsSha === expectedShaToUse
                  && (!normTargetRoot || !normPreSnapRoot || normPreSnapRoot === normTargetRoot)
                  && preSnapSeatsOk
                );
                if (!isArmedReceiptValid) {
                  if (!(preSnap.casArmed === false && (preSnap.code === "ENV_REPO_ROOT_LOCKED" || preSnap.code === "CAS_QUEUE_FULL"))) {
                    sendDisarmCas(casToken);
                  }
                  if (seq !== tracker.actionSeq) return;
                  if (!hasCarryOverResync) {
                    clearRetryState();
                  }
                  setPhase("sync-failed:" + (preSnap.error || "项目同步桥接未返回有效的 CAS 武装确认，未写入配置，请刷新或重启后台后重试"));
                  return;
                }
                armedCasToken = casToken;
                lastArmedCasToken = casToken;
                if (seq !== tracker.actionSeq) {
                  disarmArmedCas();
                  return;
                }
                const preSyncSeq = (preSnap.lastSyncStatus && Number.isFinite(Number(preSnap.lastSyncStatus.seq)))
                  ? Math.max(prevSyncSeq, Number(preSnap.lastSyncStatus.seq))
                  : prevSyncSeq;
                return runWriteAndVerify(preSyncSeq);
              });
            return;
          }
          runWriteAndVerify(prevSyncSeq);
        };
        if (tracker.needsDescRefresh) {
          const seq = ++tracker.actionSeq;
          setPhase("saving");
          readDescriptor(ctx)
            .catch(() => null)
            .then((freshD) => {
              if (!isViewActive(saveTicket) || seq !== tracker.actionSeq) return;
              if (!freshD) {
                setPhase("sync-failed:无法刷新最新面板配置版本，未写入配置，请重试");
                return;
              }
              const cleanedDraft = stripCommittedDraft(draft, tracker.pendingCommittedPatch);
              tracker.loadSeq += 1;
              updateSt({ phase: "ready", desc: freshD });
              setDraft(cleanedDraft);
              runSaveWithDesc(freshD, seq, cleanedDraft);
            });
          return;
        }
        runSaveWithDesc(desc, undefined);
      };
      const retrySync = () => { if (canRetrySync) save(); };
    return {
      // 只读业务状态与派生显示数据
      st, draft, phase, probing, pickingDir, desc, value, user, live, otherFields, text,
      autoCorrectedRoot, curRepoRoot, curSeatsFile, manualProfileWarn, nativeDirPicker,
      dirty, isSyncConflict, canRetrySync, projLineup, workspaces, activeWorkers,
      // 明确动作
      updateField, applyDraftPatch, selectProjectRoot, onBrowseDirectory, refreshExecutors, refreshAfterConflict, retrySync, save, discardDraft,
    };
  }
  return { useSettingsController };
}
