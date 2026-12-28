// 设置视图模型：把控制器公开投影整理成展示字段；阶段字符串解释留在这里，不进入视图或状态机。
export function describeSettingsSync(state) {
  const { phase, dirty, live, canRetrySync, isSyncConflict, probing } = state;
  const refreshing = phase === "refreshing";
  const saving = phase === "saving";
  let tone = "plain";
  let text;
  if (phase === "refreshing") text = "正在刷新项目配置…";
  else if (phase === "saved") { tone = "ok"; text = "已保存并同步"; }
  else if (phase === "project-unverified") { tone = "warn"; text = "项目配置已写入，尚未核对版本"; }
  else if (phase === "saved-unverified") { tone = "warn"; text = "已保存至面板，未确认同步至项目配置"; }
  else if (phase.indexOf("sync-conflict:") === 0) { tone = "bad"; text = "配置冲突：" + phase.slice("sync-conflict:".length); }
  else if (phase.indexOf("sync-failed:") === 0) { tone = "bad"; text = "同步失败：" + phase.slice("sync-failed:".length); }
  else if (phase.indexOf("failed") === 0) { tone = "bad"; text = "保存失败：" + phase.slice(7); }
  else if (dirty) text = "有未保存改动";
  else text = live ? "已与项目配置同步" : "当前不可编辑";
  return {
    elevated: dirty || phase !== "idle",
    tone, text,
    refreshExecutorsDisabled: probing || refreshing,
    discardDisabled: !dirty || saving || refreshing,
    saveDisabled: (!dirty && !canRetrySync && !isSyncConflict) || saving || refreshing,
    saveMode: isSyncConflict ? "refresh" : (!dirty && canRetrySync ? "retry" : "save"),
    saveLabel: saving ? "保存中" : (refreshing ? "刷新中" : (isSyncConflict ? "刷新配置" : (!dirty && canRetrySync ? (phase === "project-unverified" ? "重新核对" : "重试同步") : "保存"))),
  };
}

function unavailableMessage(state) {
  if (state.live) return null;
  const st = state.st;
  if (st.phase === "loading") return "正在连接设置服务…（首次打开会慢一点）";
  if (st.phase === "nons") return "设置服务连上了，但本页暂时没有可编辑项。先用默认设置即可；需要改动时请参考项目说明。";
  return "连不上设置服务（原因：" + st.why + "），这一页只能看说明、不能修改。稍后重试，或检查桌面端是否正常运行。";
}

// 只挑选页面实际使用的只读状态、派生显示数据与具名动作；ctx 仅用于领域目录派生。
export function selectSettingsViewProps(state, ctx, domain) {
  const schemaProps = state.live ? domain.propsFromSchema(state.desc && state.desc.schema) : null;
  const backendOutdated = state.live && domain.isBackendOutdated(state.desc);
  const cat = domain.panelCatalog(state.value, ctx, schemaProps);
  const statusMap = domain.effectiveStatusOf(state.value, schemaProps);
  return {
    draft: state.draft, probing: state.probing, pickingDir: state.pickingDir,
    value: state.value, user: state.user, live: state.live, otherFields: state.otherFields, text: state.text,
    autoCorrectedRoot: state.autoCorrectedRoot, curRepoRoot: state.curRepoRoot,
    manualProfileWarn: state.manualProfileWarn, nativeDirPicker: state.nativeDirPicker,
    projLineup: state.projLineup, workspaces: state.workspaces, activeWorkers: state.activeWorkers,
    cat, statusMap, backendOutdated,
    sync: describeSettingsSync(state),
    unavailableMessage: unavailableMessage(state),
    updateField: state.updateField, applyDraftPatch: state.applyDraftPatch,
    selectProjectRoot: state.selectProjectRoot, onBrowseDirectory: state.onBrowseDirectory,
    refreshExecutors: state.refreshExecutors, refreshAfterConflict: state.refreshAfterConflict,
    retrySync: state.retrySync, save: state.save, discardDraft: state.discardDraft,
  };
}
