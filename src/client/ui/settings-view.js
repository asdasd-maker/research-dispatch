// 设置页展示层：阵容编排按“项目 → S0 → S2 → S4 → S4.5”纵向排布；不含保存状态机或宿主传输。
import { createSettingsHeader } from "./settings/header.js";
import { createProjectSection } from "./settings/project-section.js";
import { createStageRow } from "./settings/stage-row.js";
import { createReviewVotesEditor } from "./settings/review-votes-editor.js";
import { createSaveFooter } from "./settings/save-footer.js";

export function createSettingsView({ React, primitives, pickers, domain, SwarmStudio }) {
    const h = React.createElement;
    const { UiHelpTip, UiSwitch, UiTag, UiButton, ICO } = primitives;
    const { execPickerNode, effortPickerNode, pickerNode } = pickers;
    const { groupedModels, embeddedModelEffort, normalizeEffort, buildExecOptions, defaultModelLabel } = domain;
    const getPrimitives = primitives.getPrimitives;

    const effectiveModelForEffort = (exec, model, cat) => {
      if (model) return model;
      if (!exec) return "";
      const gs = groupedModels(exec, cat);
      for (const g of gs) {
        if (g && Array.isArray(g.items) && g.items.length > 0 && g.items[0].value) {
          return g.items[0].value;
        }
      }
      return "";
    };

    const SettingsHeader = createSettingsHeader({ React, primitives, domain });
    const ProjectSection = createProjectSection({ React, primitives });
    const StageRow = createStageRow({ React, primitives });
    const ReviewVotesEditor = createReviewVotesEditor({ React, primitives, pickers, domain, getEffectiveModel: effectiveModelForEffort });
    const SaveFooter = createSaveFooter({ React, primitives, domain });

    // 单阶段工具/模型/强度的展示部件：只拿已解析的当前值、继承文案与变更回调。
    function StageAgentFields(props) {
      const {
        pickerKey, rowLabel, curExec, curModel, curEffort, effectiveModel, inheritedEffort, execOptions, modelPlaceholder, cat,
        live, inheritedLabel, liveProjLabel, menu, setMenu, onExecChange, onModelChange, onEffortChange,
      } = props;
      return h("div", { className: "rdp-stage-field" },
        h("div", { className: "rdp-field-caption" },
          h("span", { className: "rdp-field-label" },
            rowLabel,
            inheritedLabel ? h("span", { className: "rdp-inherit" }, "项目默认：" + inheritedLabel) : null,
            !inheritedLabel && liveProjLabel ? h("span", { className: "rdp-inherit" }, "项目当前：" + liveProjLabel) : null)),
        h("div", { className: "rdp-field-controls" },
          execPickerNode({ menu, setMenu }, pickerKey, curExec, execOptions, !live, rowLabel + "执行工具", onExecChange),
          pickerNode({ menu, setMenu }, pickerKey, curExec, cat, curModel, !live || !curExec, modelPlaceholder, onModelChange),
          effortPickerNode({ menu, setMenu }, pickerKey, curExec, curModel, effectiveModel, curEffort, !live || !curExec,
            rowLabel + "思考强度", onEffortChange, inheritedEffort)));
    }

    // 高级项只展示未映射专用控件的字段；值与变更回调都由设置视图传入。
    function AdvancedFields(props) {
      const { fields, user, live, text, onFieldChange } = props;
      return h("div", { className: "rdp-items rdp-advanced-list" },
        fields.map((f) => h("div", { className: "rdp-item rdp-item-full rdp-advanced-field", key: f.key },
          h("div", { className: "rdp-item-main" },
            h("span", { className: "rdp-label" }, f.title,
              f.description ? UiHelpTip(f.description, f.title + "说明") : null,
              live && Object.prototype.hasOwnProperty.call(user, f.key) ? UiTag({ tone: "info" }, "已覆盖") : null)),
          h("input", {
            className: "rdp-in",
            type: "text",
            disabled: !live,
            value: text(f),
            placeholder: live ? String(f.default === undefined ? "" : f.default) : "（当前不可编辑）",
            onChange: (e) => onFieldChange(f.key, e.target.value),
          }))));
    }

    // 设置视图：只读取控制器公开投影与预先派生的展示字段。
    function SettingsView(props) {
      const {
        draft, probing, pickingDir, value, user, live, otherFields, text,
        autoCorrectedRoot, curRepoRoot, manualProfileWarn, nativeDirPicker,
        projLineup, workspaces, cat, statusMap, backendOutdated, sync, unavailableMessage,
        openTopology, topologySummary, themeOverride = null, effectiveTheme = "light", onThemeOverrideChange,
        updateField, applyDraftPatch, selectProjectRoot, onBrowseDirectory, refreshExecutors, refreshAfterConflict, retrySync, save, discardDraft,
      } = props;
      // 纯视图状态：菜单开合由视图自己持有，不进入设置业务状态机。
      const [menu, setMenu] = React.useState({ key: null, hi: 0, q: "" });
      React.useEffect(() => {
        if (!menu.key) return undefined;
        const usesPrimMenu = String(menu.key).indexOf("exec:") === 0 || String(menu.key).indexOf("effort:") === 0;
        if (getPrimitives() && typeof getPrimitives().Menu === "function" && usesPrimMenu) return undefined;
        if (typeof document === "undefined" || !document.addEventListener) return undefined;
        const onDocDown = (e) => {
          if (!menu.key) return;
          const isPrimControlled = String(menu.key).indexOf("exec:") === 0 || String(menu.key).indexOf("effort:") === 0;
          if (getPrimitives() && typeof getPrimitives().Menu === "function" && isPrimControlled) return;
          const target = e && e.target;
          if (target && typeof target.closest === "function" && (target.closest(".rdp-pick") || target.closest('[role="menu"]'))) return;
          setMenu({ key: null, hi: 0, q: "" });
        };
        document.addEventListener("mousedown", onDocDown);
        return () => document.removeEventListener("mousedown", onDocDown);
      }, [menu.key]);

      const inheritedStageLabel = (stageKey) => {
        if (!projLineup || !projLineup.configured || !projLineup[stageKey]) return "";
        const item = projLineup[stageKey];
        if (!item.seat) return "";
        const effStr = item.embeddedEffort ? ("随模型·" + item.embeddedEffort) : (item.effort || "");
        return item.seat
          + (item.resolvedModel ? (" · " + item.resolvedModel) : "")
          + (effStr ? (" · " + effStr) : "");
      };

      const isMenuIn = (prefixList) => {
        const mk = String(menu.key || "");
        if (!mk) return false;
        return prefixList.some((p) => mk === p || mk.indexOf(p) === 0);
      };

      const renderSingleStageFields = (stageKey, rowLabel, cmdKey, modelKey, effortKey) => {
        const curExec = draft[cmdKey] !== undefined
          ? draft[cmdKey]
          : String(value[cmdKey] === undefined ? "" : value[cmdKey]);
        const curModel = draft[modelKey] !== undefined
          ? draft[modelKey]
          : String(value[modelKey] === undefined ? "" : value[modelKey]);
        const curEffort = draft[effortKey] !== undefined
          ? draft[effortKey]
          : String(value[effortKey] === undefined ? "" : value[effortKey]);
        const execOptions = buildExecOptions(curExec, statusMap, "默认");
        const modelPlaceholder = curExec
          ? defaultModelLabel(curExec, cat, "默认模型")
          : "默认模型";
        const projItem = projLineup && projLineup.configured ? projLineup[stageKey] : null;
        const inherited = !curExec ? inheritedStageLabel(stageKey) : "";
        const effectiveModel = curExec
          ? effectiveModelForEffort(curExec, curModel, cat)
          : ((projItem && (projItem.model || projItem.resolvedModel)) || "");
        const curEffectiveEffort = embeddedModelEffort(effectiveModel) ? "" : normalizeEffort(curEffort);
        const projEffectiveEffort = (projItem && projItem.embeddedEffort) ? "" : normalizeEffort(projItem && projItem.effort);
        const projDiffers = Boolean(
          curExec && projItem && projItem.seat && (
            projItem.seat !== curExec
            || String(projItem.model || "").trim() !== String(curModel || "").trim()
            || projEffectiveEffort !== curEffectiveEffort
          )
        );
        const liveProjLabel = projDiffers ? inheritedStageLabel(stageKey) : "";
        const modelKeyPart = modelKey;
        return h(StageAgentFields, {
          key: "row-" + stageKey,
          pickerKey: stageKey,
          rowLabel, curExec, curModel, curEffort, effectiveModel, inheritedEffort: !curExec ? projEffectiveEffort : "",
          execOptions, modelPlaceholder, cat, live,
          inheritedLabel: inherited, liveProjLabel, menu, setMenu,
          onExecChange: (nextExec) => applyDraftPatch({ [cmdKey]: nextExec, [modelKeyPart]: "", [effortKey]: "" }),
          onModelChange: (m) => applyDraftPatch({
            [modelKeyPart]: m,
            ...(embeddedModelEffort(m) ? { [effortKey]: "" } : {}),
          }),
          onEffortChange: (eff) => updateField(effortKey, eff),
        });
      };

      const projDiverge = (projLineup && projLineup.configured && projLineup.diverge) ? projLineup.diverge : null;
      const projDivergeCount = (projDiverge && Number.isInteger(Number(projDiverge.count)) && Number(projDiverge.count) >= 1 && Number(projDiverge.count) <= 50)
        ? Number(projDiverge.count)
        : null;
      const curDivergeCount = draft.divergeCount !== undefined
        ? draft.divergeCount
        : (value.divergeCount !== undefined && String(value.divergeCount).trim() !== ""
          ? String(value.divergeCount)
          : (projDivergeCount !== null ? String(projDivergeCount) : "10"));
      const parsedCurDivergeCount = (() => {
        const trimmed = String(curDivergeCount === undefined || curDivergeCount === null ? "" : curDivergeCount).trim();
        if (!trimmed) return null;
        const n = parseInt(trimmed, 10);
        return Number.isFinite(n) ? Math.min(50, Math.max(1, n)) : null;
      })();
      const divergeCountDiffers = Boolean(
        projDivergeCount !== null
        && parsedCurDivergeCount !== null
        && parsedCurDivergeCount !== projDivergeCount
      );

      const projUseDeadEnds = (projDiverge && typeof projDiverge.useDeadEnds === "boolean")
        ? projDiverge.useDeadEnds
        : null;
      const rawDeadEnds = draft.divergeUseDeadEnds !== undefined
        ? draft.divergeUseDeadEnds
        : (value.divergeUseDeadEnds !== undefined && String(value.divergeUseDeadEnds).trim() !== ""
          ? String(value.divergeUseDeadEnds)
          : (projUseDeadEnds !== null ? (projUseDeadEnds ? "true" : "false") : "true"));
      const curUseDeadEndsBool = String(rawDeadEnds).trim().toLowerCase() !== "false";
      const divergeDeadEndsDiffers = Boolean(
        projUseDeadEnds !== null && curUseDeadEndsBool !== projUseDeadEnds
      );
      const projectReviewSlots = (projLineup && projLineup.configured && Array.isArray(projLineup.review))
        ? projLineup.review
        : [];

      const summary = topologySummary || { tone: "idle", title: "正在同步科研拓扑…", detail: "正在读取当前项目的任务与待裁决状态。" };
      const canOpenTopology = typeof openTopology === "function";
      const topologyEntry = h("section", {
        key: "topology-entry",
        className: "rdp-topology-entry is-" + (summary.tone || "idle"),
        "aria-label": "科研拓扑状态与入口",
      },
        h("div", { className: "rdp-topology-entry-main" },
          h("div", { className: "rdp-topology-entry-head" },
            h("span", { className: "rdp-topology-entry-label" }, ICO.branch(14), "科研拓扑"),
            h("strong", { className: "rdp-topology-entry-title" }, summary.title)),
          h("p", { className: "rdp-topology-entry-detail" }, summary.detail)),
        canOpenTopology
          ? UiButton({
            variant: "primary", size: "md", icon: ICO.branch(13),
            "aria-label": "打开科研拓扑全屏工作区",
            onClick: () => openTopology(),
          }, "打开科研拓扑")
          : h("span", { className: "rdp-topology-entry-fallback-note" }, "当前宿主未提供独立工作区入口，已保留嵌入回退。"));

      const rootAttrs = { className: "rdp rdp-lineup rdp-v4-settings" + (live ? "" : " is-disabled"), "data-rdp-theme": effectiveTheme, "data-theme-mode": themeOverride || "auto" };
      if (themeOverride) rootAttrs["data-theme"] = themeOverride;
      return h("div", rootAttrs,
        h(SettingsHeader, {
          key: "head", cat, statusMap, probing,
          refreshDisabled: sync.refreshExecutorsDisabled, onRefresh: refreshExecutors,
          themeOverride, onThemeChange: (next) => { if (typeof onThemeOverrideChange === "function") onThemeOverrideChange(next); },
        }),
        live ? null : h("div", { className: "rdp-state", key: "state" }, unavailableMessage),
        backendOutdated ? h("div", { className: "rdp-state rdp-warn", key: "stale-backend" },
          "检测到插件界面已更新，但后台服务仍在运行旧版进程（Windows 点击右上角关闭仅最小化到右下角系统托盘）。请右键任务栏右下角托盘中的 DeepSeek Harness 图标选择「退出」后再重新打开，即可完成后台刷新并开启实时拓扑通道。") : null,

        h("div", { className: "rdp-settings-flow", key: "settings-flow" },
          props.lockedRoot ? h("p", { className:"rdp-scope-current" }, "当前项目 · ",curRepoRoot) : h(ProjectSection, {
            key: "project",
            live, curRepoRoot, manualProfileWarn, autoCorrectedRoot, nativeDirPicker, pickingDir, workspaces,
            onRepoRootChange: (nextRoot) => updateField("repoRoot", nextRoot),
            onBrowseDirectory, onSelectProjectRoot: selectProjectRoot,
          }),
          topologyEntry,
              h("div", { className: "rdp-stages", key: "stages" },
                h(StageRow, {
                  key: "stage-scout", stageKey: "scout", stageCode: "S0", title: "文献调研",
                  description: "检索论文源码与实验主表，自动校验并沉淀结构化文献卡片池。", helpLabel: "文献调研说明",
                  hasMenu: isMenuIn(["exec:scout", "effort:scout", "scout"]),
                }, renderSingleStageFields("scout", "由谁调研", "scoutCommand", "scoutModel", "scoutEffort")),
                h(StageRow, {
                  key: "stage-diverge", stageKey: "diverge", stageCode: "S2", title: "想法发散",
                  description: "结合文献池与基线读数，产出一批互不串写、带数值判据的候选方案。", helpLabel: "想法发散说明",
                  hasMenu: isMenuIn(["exec:diverge", "effort:diverge", "diverge"]),
                },
                  renderSingleStageFields("diverge", "由谁发散", "divergeCommand", "divergeModel", "divergeEffort"),
                  h("div", { className: "rdp-items rdp-stage-extras", key: "diverge-extras" },
                    h("div", { className: "rdp-item", key: "row-diverge-count" },
                      h("div", { className: "rdp-item-main" },
                        h("span", { className: "rdp-label" },
                          "单轮默认条数",
                          divergeCountDiffers ? h("span", { className: "rdp-inherit" }, "项目当前：" + projDivergeCount + " 条") : null,
                          UiHelpTip("每次发散默认生成的候选方案数量（1–50 条，默认 10）。", "单轮默认条数说明"))),
                      h("div", { className: "rdp-ctl" },
                        h("input", {
                          className: "rdp-in rdp-in-num rdp-num",
                          type: "number",
                          min: 1,
                          max: 50,
                          disabled: !live,
                          value: curDivergeCount,
                          placeholder: "10",
                          onChange: (e) => updateField("divergeCount", e.target.value),
                        }))),
                    h("div", { className: "rdp-item", key: "row-diverge-deadends" },
                      h("div", { className: "rdp-item-main" },
                        h("span", { className: "rdp-label" },
                          "历史死胡同过滤",
                          divergeDeadEndsDiffers
                            ? h("span", { className: "rdp-inherit" }, projUseDeadEnds ? "项目当前：开启" : "项目当前：关闭（纯空白）")
                            : null,
                          UiHelpTip("开启时自动挂载 dead-ends.md 已证伪方向防止重复踩坑；关闭则为零历史锚定的纯空白发散。", "历史死胡同过滤说明"))),
                      h("div", { className: "rdp-ctl" },
                        UiSwitch({
                          checked: curUseDeadEndsBool,
                          disabled: !live,
                          label: "历史死胡同过滤",
                          className: "rdp-deadends-switch",
                          onChange: (nextBool) => updateField("divergeUseDeadEnds", nextBool ? "true" : "false"),
                        }))))),
                h(StageRow, {
                  key: "stage-review", stageKey: "review", stageCode: "S4", title: "多票评审",
                  description: "每条候选在独立沙箱内由各席位独立盲审打分，自动生成五维总分降序榜；留空时继承项目默认阵容。",
                  helpLabel: "多票评审说明",
                  hasMenu: isMenuIn(["exec:vote:", "effort:vote:", "vote:"]),
                },
                  h(ReviewVotesEditor, {
                    live, cat, statusMap, projectReviewSlots,
                    draftVotes: draft.reviewVotes, savedVotes: value.reviewVotes, menu, setMenu,
                    onVotesChange: (nextVotes) => updateField("reviewVotes", nextVotes),
                  })),
                h(StageRow, {
                  key: "stage-novelty", stageKey: "novelty", stageCode: "S4.5", title: "前置查重",
                  description: "正式长训前对入围方案执行单单隔离查新与撞车核验，落盘结构化查重报告。", helpLabel: "前置查重说明",
                  hasMenu: isMenuIn(["exec:novelty", "effort:novelty", "novelty"]),
                }, renderSingleStageFields("novelty", "由谁查重", "noveltyCommand", "noveltyModel", "noveltyEffort")),
                otherFields.length === 0 ? null : h(StageRow, {
                  key: "stage-advanced", stageKey: "advanced", stageCode: null, title: "高级项",
                  description: "未映射专用控件的新增配置项，日常通常无需修改。", helpLabel: "高级项说明",
                }, h(AdvancedFields, { fields: otherFields, user, live, text, onFieldChange: updateField })),
              ),
          canOpenTopology ? null : h("div", {
            className: "rdp-topology-fallback",
            key: "topology-fallback",
            "aria-label": "科研拓扑嵌入回退",
          },
            h("div", { className: "rdp-topology-fallback-cap" }, "嵌入回退 · 当前宿主仍可在此查看拓扑并完成人工裁决"),
            h(SwarmStudio, {
              repoRoot: curRepoRoot,
              embedded: true,
              onSelectRepoRoot: (nextDir) => { selectProjectRoot(nextDir); },
            })),
        ),
        h(SaveFooter, {
          key: "foot", sync,
          onDiscard: discardDraft, onSave: save, onRefreshAfterConflict: refreshAfterConflict, onRetrySync: retrySync,
        }),
      );
    }

    return SettingsView;
}
