// 拓扑控制器：工作区/课题上下文、请求序号、动作代次、裁决草稿锚点与隐藏页轮询。
// 视图坐标、指针拖拽、SVG 与 DOM 留在 SwarmStudio 渲染层。
export function createTopologyController({ React, bridge, domain, isDshProfilePath, lifecycle }) {
  const gate = lifecycle || { token: () => 0, current: () => true };
  const { fetchSwarmSnapshot, postDispatchAction, buildSwarmCtx, isSwarmCtxCompatible } = bridge;
  const { humanIdeaCode } = domain;
  function useTopologyController(props) {
    const embedded = Boolean(props.embedded);
    const propRoot = String(props.repoRoot || "").trim();
    const [overrideRoot, setOverrideRoot] = React.useState("");
    const [topic, setTopic] = React.useState("");
    const [focusStage, setFocusStage] = React.useState("");
    const [focusIdeaId, setFocusIdeaId] = React.useState("");
    const [selectedNodeId, setSelectedNodeId] = React.useState("");
    const [inspectorTab, setInspectorTab] = React.useState("overview");
    const [verdictChoice, setVerdictChoice] = React.useState("");
    const [verdictNote, setVerdictNote] = React.useState("");
    const [appendDeadEnd, setAppendDeadEnd] = React.useState(false);
    const [deadEndSummary, setDeadEndSummary] = React.useState("");
    const [draftAnchor, setDraftAnchor] = React.useState(null);
    const [busyMsg, setBusyMsg] = React.useState("");
    const [actionFeedback, setActionFeedback] = React.useState(null);
    const [localSnap, setLocalSnap] = React.useState(() => bridge.swarmSnapshot() || null);
    const [snapReqState] = React.useState(() => ({ seq: 0, actionSeq: 0, contextKey: "", draftRev: 0, inFlightKey: "", viewActive: true, viewEpoch: 1 }));
    const [, setSnapSeq] = React.useState(0);

    const captureView = () => ({ token: gate.token(), epoch: snapReqState.viewEpoch });
    const isViewActive = (ticket) => Boolean(snapReqState.viewActive && snapReqState.viewEpoch === ticket.epoch && gate.current(ticket.token));
    React.useEffect(() => {
      snapReqState.viewActive = true;
      return () => {
        // 卸载使旧回调票据失效；仅递增代次，保留同一实例的同步清理语义。
        snapReqState.viewEpoch += 1;
      };
    }, []);

    const effectiveReqRoot = overrideRoot || (!isDshProfilePath(propRoot) ? propRoot : "");
    const currentContextKey = effectiveReqRoot + "|" + String(topic || "");
    snapReqState.contextKey = currentContextKey;

    const loadSnapshot = () => {
      const ticket = captureView();
      if (!isViewActive(ticket)) return;
      const mySeq = ++snapReqState.seq;
      fetchSwarmSnapshot({ repoRoot: effectiveReqRoot, topic, focusStage, focusIdeaId }).then((nextSnap) => {
        if (!isViewActive(ticket) || mySeq !== snapReqState.seq) return;
        if (nextSnap && typeof nextSnap === "object") {
          setLocalSnap(nextSnap);
        } else if (!bridge.swarmSnapshot()) {
          setLocalSnap(null);
        }
      });
    };

    React.useEffect(() => {
      let alive = true;
      const effectTicket = captureView();
      let iv = null;
      const doc = typeof document !== "undefined" ? document : null;
      const isHidden = () => Boolean(doc && doc.hidden === true);
      const onSnap = () => { if (alive && isViewActive(effectTicket)) setSnapSeq((n) => n + 1); };
      const stopPolling = () => {
        if (iv !== null) { clearInterval(iv); iv = null; }
      };
      const curActiveSnap = localSnap || bridge.swarmSnapshot();
      const intervalMs = curActiveSnap && curActiveSnap.activeWorkerCount > 0 ? 1500 : 5000;
      const startPolling = () => {
        if (!alive || !isViewActive(effectTicket) || iv !== null || isHidden()) return;
        iv = setInterval(() => {
          if (!alive || !isViewActive(effectTicket) || isHidden()) return;
          loadSnapshot();
        }, intervalMs);
      };
      const onVisibility = () => {
        if (!alive || !isViewActive(effectTicket)) return;
        if (isHidden()) { stopPolling(); return; }
        stopPolling();
        loadSnapshot();
        startPolling();
      };
      bridge.watchers.add(onSnap);
      loadSnapshot();
      startPolling();
      if (doc && typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", onVisibility);
      return () => {
        alive = false;
        stopPolling();
        bridge.watchers.delete(onSnap);
        if (doc && typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", onVisibility);
      };
    }, [effectiveReqRoot, topic, focusStage, focusIdeaId, bridge.connectionSeq(), localSnap && localSnap.activeWorkerCount]);

    const snap = bridge.swarmSnapshot() ? (localSnap || bridge.swarmSnapshot()) : null;
    const stages = (snap && Array.isArray(snap.stages)) ? snap.stages : [];
    const ideas = (snap && Array.isArray(snap.ideas)) ? snap.ideas : [];
    const topics = (snap && Array.isArray(snap.topics)) ? snap.topics : [];
    const workspaces = (snap && Array.isArray(snap.workspaces) && snap.workspaces.length > 0)
      ? snap.workspaces
      : ((bridge.bridgeSnapshot() && bridge.bridgeSnapshot().workspaces) || []);
    const graph = (snap && snap.graph) || { focusStage: "S4", focusIdeaId: "", nodes: [], edges: [] };
    const nodeList = Array.isArray(graph.nodes) ? graph.nodes : [];
    const edgeList = Array.isArray(graph.edges) ? graph.edges : [];
    const nodeById = new Map(nodeList.map((n) => [n.id, n]));
    const selectedNode = (selectedNodeId && nodeById.get(selectedNodeId))
      || nodeList.find((n) => n.kind === "gate")
      || nodeList.find((n) => n.kind === "worker")
      || nodeList[0]
      || null;
    const inspect = (selectedNode && selectedNode.inspect) || null;
    const curStage = graph.focusStage || focusStage || "S4";
    const curIdeaId = graph.focusIdeaId || focusIdeaId || (ideas[0] ? ideas[0].ideaId : "");
    const activeWorkers = Number((snap && snap.activeWorkerCount) || 0);

    const runAction = (payload, label) => {
      const ticket = captureView();
      if (!isViewActive(ticket)) return;
      const targetRoot = effectiveReqRoot || (snap && snap.repoRoot) || "";
      if (!snap || (effectiveReqRoot && snap.repoRoot && snap.repoRoot !== effectiveReqRoot)) {
        setActionFeedback({ ok: false, text: "工作区正在切换同步中，请稍候刷新后再提交" });
        loadSnapshot();
        return;
      }
      if (topic && snap.activeTopic && snap.activeTopic !== topic) {
        setActionFeedback({ ok: false, text: "课题正在切换同步中，请稍候刷新后再提交" });
        loadSnapshot();
        return;
      }
      const effectiveTopic = (payload && payload.topic) || (snap && snap.activeTopic) || topic || "default";
      const requestKey = currentContextKey + "|" + curStage + "|" + curIdeaId + "|" + JSON.stringify(payload || {});
      if (snapReqState.inFlightKey === requestKey) return;
      snapReqState.inFlightKey = requestKey;
      const myActionSeq = ++snapReqState.actionSeq;
      snapReqState.seq += 1;
      const startContextKey = currentContextKey;
      const startDraftRev = snapReqState.draftRev;
      setBusyMsg(label || "正在执行…");
      setActionFeedback(null);
      postDispatchAction(Object.assign({
        repoRoot: targetRoot,
        topic: effectiveTopic,
        focusStage: curStage,
        focusIdeaId: curIdeaId,
      }, payload))
        .then((res) => {
          if (!isViewActive(ticket)) return;
          if (myActionSeq === snapReqState.actionSeq) { snapReqState.inFlightKey = ""; setBusyMsg(""); }
          if (startContextKey !== snapReqState.contextKey || myActionSeq !== snapReqState.actionSeq) return;
          if (res && res.snapshot && typeof res.snapshot === "object") {
            snapReqState.seq += 1;
            setLocalSnap(res.snapshot);
          }
          const val = (res && res.value) || {};
          let msg = "";
          if (val.verdictRel) {
            if (snapReqState.draftRev === startDraftRev) {
              setDraftAnchor(null);
              setVerdictChoice("");
              setVerdictNote("");
              setDeadEndSummary("");
              setAppendDeadEnd(false);
            }
            msg = "已写入裁决：" + val.verdictRel
              + (val.deadEndError ? ("（警告：" + val.deadEndError + "）") : "");
          } else if (val.mode === "async" || val.async) {
            msg = "已在后台沙箱启动派工（PID " + (val.pid || "active") + "）"
              + (val.warning ? ("（警告：" + val.warning + "）") : "");
          } else {
            msg = val.message || "操作已完成并刷新盘面";
          }
          setActionFeedback({ ok: true, text: msg });
        })
        .catch((err) => {
          if (!isViewActive(ticket)) return;
          if (myActionSeq === snapReqState.actionSeq) { snapReqState.inFlightKey = ""; setBusyMsg(""); }
          if (startContextKey !== snapReqState.contextKey || myActionSeq !== snapReqState.actionSeq) return;
          const errSnap = (err && err.snapshot && typeof err.snapshot === "object")
            ? err.snapshot
            : (bridge.swarmSnapshot() && typeof bridge.swarmSnapshot() === "object"
              && isSwarmCtxCompatible(buildSwarmCtx(null, bridge.swarmSnapshot()), buildSwarmCtx({ repoRoot: targetRoot, topic: effectiveTopic }, null))
              ? bridge.swarmSnapshot()
              : null);
          if (errSnap) {
            snapReqState.seq += 1;
            setLocalSnap(errSnap);
          }
          setActionFeedback({ ok: false, text: String((err && err.message) || err) });
        });
    };

    const activeIdeaObj = ideas.find((it) => it.ideaId === curIdeaId) || ideas[0] || null;
    const gateIdeaNode = nodeList.find((n) => n && n.inspect && n.inspect.canVerdict && n.inspect.ideaId) || null;
    const resolveIdeaSha = (iid) => {
      const found = ideas.find((it) => it && it.ideaId === iid);
      return (found && (found.sha || found.rawSha)) || "";
    };
    const resolveIdeaVerdictSha = (iid) => {
      const found = ideas.find((it) => it && it.ideaId === iid);
      return (found && typeof found.verdictSha === "string") ? found.verdictSha : "";
    };
    const verdictTarget = (inspect && inspect.canVerdict && inspect.ideaId)
      ? {
        ideaId: inspect.ideaId,
        topic: inspect.topic || (snap && snap.activeTopic) || "default",
        currentVerdict: inspect.currentVerdict || (activeIdeaObj && activeIdeaObj.verdict) || "pending",
        briefSha: inspect.sha || resolveIdeaSha(inspect.ideaId),
        verdictSha: typeof inspect.verdictSha === "string" ? inspect.verdictSha : resolveIdeaVerdictSha(inspect.ideaId),
        evidenceSha: snap?.ideas?.find(i=>i.ideaId===inspect.ideaId)?.evidenceSha,
      }
      : (gateIdeaNode
        ? {
          ideaId: gateIdeaNode.inspect.ideaId,
          topic: gateIdeaNode.inspect.topic || (snap && snap.activeTopic) || "default",
          currentVerdict: gateIdeaNode.inspect.currentVerdict || (activeIdeaObj && activeIdeaObj.verdict) || "pending",
          briefSha: gateIdeaNode.inspect.sha || resolveIdeaSha(gateIdeaNode.inspect.ideaId),
          verdictSha: typeof gateIdeaNode.inspect.verdictSha === "string" ? gateIdeaNode.inspect.verdictSha : resolveIdeaVerdictSha(gateIdeaNode.inspect.ideaId),
          evidenceSha: snap?.ideas?.find(i=>i.ideaId===gateIdeaNode.inspect.ideaId)?.evidenceSha,
        }
        : null);
    const curVerdictAnchor = verdictTarget
      ? {
        repoRoot: effectiveReqRoot || (snap && snap.repoRoot) || "",
        topic: verdictTarget.topic,
        ideaId: verdictTarget.ideaId,
        briefSha: verdictTarget.briefSha || "",
        evidenceSha: verdictTarget.evidenceSha || "",
        verdictSha: verdictTarget.verdictSha || "",
      }
      : null;
    const isSameAnchor = (a, b) => Boolean(
      a && b
      && a.repoRoot === b.repoRoot
      && a.topic === b.topic
      && a.ideaId === b.ideaId
      && a.briefSha === b.briefSha
      && (a.evidenceSha || "") === (b.evidenceSha || "")
      && (a.verdictSha || "") === (b.verdictSha || ""),
    );
    const hasDraftEdits = Boolean(
      draftAnchor
      && (verdictNote.trim() || deadEndSummary.trim() || verdictChoice || appendDeadEnd),
    );
    const draftAnchorConflict = Boolean(hasDraftEdits && curVerdictAnchor && !isSameAnchor(draftAnchor, curVerdictAnchor));
    const bindDraftAnchorIfNeeded = () => {
      snapReqState.draftRev += 1;
      if (!draftAnchor && curVerdictAnchor) setDraftAnchor(curVerdictAnchor);
    };
    const clearVerdictDraft = () => {
      snapReqState.draftRev += 1;
      setDraftAnchor(null);
      setVerdictChoice("");
      setVerdictNote("");
      setAppendDeadEnd(false);
      setDeadEndSummary("");
    };
    const rebindVerdictDraft = () => {
      snapReqState.draftRev += 1;
      setDraftAnchor(curVerdictAnchor);
    };
    const chooseVerdict = (choice) => { bindDraftAnchorIfNeeded(); setVerdictChoice(choice); };
    const editVerdictNote = (note) => { bindDraftAnchorIfNeeded(); setVerdictNote(note); };
    const setDeadEndEnabled = (next) => { bindDraftAnchorIfNeeded(); setAppendDeadEnd(next); };
    const editDeadEndSummary = (text) => { bindDraftAnchorIfNeeded(); setDeadEndSummary(text); };
    const reportVerdictConflict = () => {
      setActionFeedback({ ok: false, text: "草稿绑定的方案或版本已变更，请先核对并确认绑定当前版本后再提交" });
    };
    const selectTopic = (id) => { setTopic(id); setFocusIdeaId(""); setSelectedNodeId(""); };
    const selectWorkspace = (dir) => setOverrideRoot(dir);
    const selectStage = (id) => { setFocusStage(id); setSelectedNodeId(""); };
    const selectIdea = (id) => { setFocusIdeaId(id); setSelectedNodeId(""); };
    const selectNode = (id) => setSelectedNodeId(id);
    const selectInspectorTab = (tab) => setInspectorTab(tab);

    return {
      // 只读业务状态与派生显示数据
      embedded, overrideRoot, topic, focusStage, focusIdeaId, selectedNodeId, inspectorTab,
      verdictChoice, verdictNote, appendDeadEnd, deadEndSummary, draftAnchor, busyMsg, actionFeedback, localSnap,
      effectiveReqRoot, snap, stages, ideas, topics, workspaces, graph, nodeList, edgeList, nodeById, selectedNode, inspect,
      curStage, curIdeaId, activeWorkers, verdictTarget, curVerdictAnchor, hasDraftEdits, draftAnchorConflict, humanIdeaCode,
      // 明确动作
      loadSnapshot, runAction, selectTopic, selectWorkspace, selectStage, selectIdea, selectNode, selectInspectorTab,
      chooseVerdict, editVerdictNote, setDeadEndEnabled, editDeadEndSummary, reportVerdictConflict,
      bindDraftAnchorIfNeeded, rebindVerdictDraft, clearVerdictDraft,
    };
  }
  return { useTopologyController };
}
