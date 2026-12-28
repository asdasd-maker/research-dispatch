// 拓扑工作台展示层编排（v4 Editorial Research Studio）：
// 5 区工作台架构：左侧 S0–S6 阶段轨 + 顶栏 + 中央编辑式候选头/拓扑画布/底部候选胶片与检视 + 右侧人类裁决档案。
// 业务状态、裁决草稿绑定、请求和错误均来自控制器公开投影；本层不接触数据桥、内部请求状态或控制器 hook。
import { createTopologyNavigation } from "./topology/navigation.js";
import { createTopologyCanvas } from "./topology/canvas.js";
import { createTopologyInspector } from "./topology/inspector.js";
import { createVerdictPanel } from "./topology/verdict-panel.js";

export function createTopologyView({ React, primitives, domain }) {
    const h = React.createElement;
    const { ContextBar, StageRail, IdeasStrip } = createTopologyNavigation({ React, primitives, domain });
    const TopologyCanvas = createTopologyCanvas({ React, primitives, domain });
    const TopologyInspector = createTopologyInspector({ React, primitives, domain });
    const { VerdictPanel, VerdictEmpty, ActionFeedback } = createVerdictPanel({ React, primitives, domain });
    const { cleanIdeaTitle, humanIdeaCode } = domain;

    function normVerdict(it) {
      if (!it) return "pending";
      const raw = String(it.humanDecision || it.verdict || "pending").toLowerCase();
      if (raw === "go" || raw === "revise" || raw === "kill") return raw;
      return "pending";
    }

    function TopologyView(props) {
      const {
        embedded, topic, inspectorTab, verdictChoice, verdictNote, appendDeadEnd, deadEndSummary, draftAnchor,
        busyMsg, actionFeedback, effectiveReqRoot, loadSnapshot, runAction, snap, stages, ideas, topics, workspaces,
        nodeList, edgeList, nodeById, selectedNode, inspect, curStage, curIdeaId, activeWorkers, verdictTarget,
        draftAnchorConflict, clearVerdictDraft, rebindVerdictDraft,
        selectTopic, selectWorkspace, selectStage, selectIdea, selectNode, selectInspectorTab,
        chooseVerdict, editVerdictNote, setDeadEndEnabled, editDeadEndSummary, reportVerdictConflict,
        routeMissing, routeError, onSelectRepoRoot,
        themeOverride = null, effectiveTheme = "light", onThemeOverrideChange,
      } = props;

      const setThemeOverride = (next) => { if (typeof onThemeOverrideChange === "function") onThemeOverrideChange(next); };
      const [stripFilter, setStripFilter] = React.useState("all");
      const [bottomTab, setBottomTab] = React.useState("filmstrip");

      const activeIdeaId = (verdictTarget && verdictTarget.ideaId) || curIdeaId || "";
      const safeIdeas = Array.isArray(ideas) ? ideas : [];
      const activeIdea = safeIdeas.find((it) => it && it.ideaId === activeIdeaId) || safeIdeas[0] || null;

      const rightInspect = verdictTarget
        ? (((nodeList || []).find((nd) => nd && nd.kind === "gate" && nd.inspect && nd.inspect.ideaId === verdictTarget.ideaId) || {}).inspect
          || (inspect && inspect.canVerdict && inspect.ideaId === verdictTarget.ideaId ? inspect : null))
        : null;

      const headIdea = activeIdea;
      const headTitleRaw = headIdea
        ? (cleanIdeaTitle(headIdea.ideaId, headIdea.title) || humanIdeaCode(headIdea.ideaId))
        : (snap && snap.activeTopic ? ("课题 · " + snap.activeTopic) : "科研拓扑工作台");
      const headTitleMatch = headTitleRaw.match(/^(.*?)[（(]([^（）()]+)[）)]\s*$/);
      const headTitleMain = headTitleMatch ? headTitleMatch[1].trim() : headTitleRaw;
      const headTitleSub = headTitleMatch ? headTitleMatch[2].trim() : "";
      const headScore = headIdea && headIdea.meanScore25 !== null && headIdea.meanScore25 !== undefined && Number.isFinite(Number(headIdea.meanScore25))
        ? Number(headIdea.meanScore25)
        : (rightInspect && rightInspect.score25 !== null && rightInspect.score25 !== undefined && Number.isFinite(Number(rightInspect.score25)) ? Number(rightInspect.score25) : null);

      const repoName = (snap && snap.repoName) || (effectiveReqRoot ? String(effectiveReqRoot).split(/[\\/]/).pop() : "科研工作区");
      const activeTopicId = (snap ? snap.activeTopic : topic) || "default";
      const totalIdeas = safeIdeas.length;

      const counts = { all: totalIdeas, go: 0, revise: 0, kill: 0, pending: 0 };
      safeIdeas.forEach((it) => { counts[normVerdict(it)] += 1; });
      const filteredIdeas = stripFilter === "all" ? safeIdeas : safeIdeas.filter((it) => normVerdict(it) === stripFilter);
      const hasFilmstrip = totalIdeas > 0;
      const showInspector = !hasFilmstrip || bottomTab === "inspector";

      const filterDefs = [
        { k: "all", label: "全部 " + counts.all },
        counts.pending > 0 ? { k: "pending", label: "待裁决 " + counts.pending } : null,
        counts.go > 0 ? { k: "go", label: "GO " + counts.go } : null,
        counts.revise > 0 ? { k: "revise", label: "REVISE " + counts.revise } : null,
        counts.kill > 0 ? { k: "kill", label: "KILL " + counts.kill } : null,
      ].filter(Boolean);

      const shellAttrs = { className: "rdp-swarm-shell rdp-v4-studio" + (embedded ? " is-embedded" : "") };
      shellAttrs["data-rdp-theme"] = effectiveTheme;
      shellAttrs["data-theme-mode"] = themeOverride || "auto";
      if (themeOverride) shellAttrs["data-theme"] = themeOverride;

      return h("div", shellAttrs,
        embedded ? null : h("aside", { className: "rdp-studio-rail", "aria-label": "科研工作流导航与阶段轨" },
          h("div", { className: "rdp-rail-brand" },
            h("strong", null, "科研工作流"),
            h("span", null, "RESEARCH STUDIO")),
          h("nav", { className: "rdp-rail-nav", "aria-label": "工作区视图" },
            h("div", { className: "rdp-rail-nav-item is-active" },
              h("i", { "aria-hidden": "true" }),
              h("span", null, "科研拓扑"))),
          h("h5", { className: "rdp-rail-cap" }, "科研闭环 · S0–S6"),
          h(StageRail, { stages, curStage, selectStage }),
          h("div", { className: "rdp-rail-foot" },
            h("span", { className: "rdp-rail-foot-k" }, "当前课题"),
            h("strong", { className: "rdp-rail-foot-topic", title: repoName + " / " + activeTopicId }, activeTopicId),
            h("span", { className: "rdp-rail-foot-repo", title: repoName }, repoName),
            h("span", { className: "rdp-rail-foot-status" + (activeWorkers > 0 ? " is-running" : "") },
              h("i", { "aria-hidden": "true" }),
              h("span", null, snap && snap.activeTopicArchived ? "已归档 · 只读查阅" : (activeWorkers > 0 ? (activeWorkers + " 个任务运行中") : (totalIdeas > 0 ? ("候选 " + totalIdeas + " 条 · 人类拍板") : "等待拓扑同步")))))),

        h("div", { className: "rdp-studio-main" },
          h("header", { className: "rdp-topbar", "aria-label": "科研拓扑导航" },
            h(ContextBar, {
              snap, effectiveReqRoot, topics, topic, activeWorkers, verdictTarget, busyMsg,
              loadSnapshot, selectTopic, selectWorkspace, onSelectRepoRoot, workspaces, runAction,
              routeMissing, routeError,
            }),
            h(IdeasStrip, { ideas: safeIdeas, curStage, curIdeaId: activeIdeaId, selectIdea }),
            embedded ? h(StageRail, { stages, curStage, selectStage, variant: "embedded" }) : null,
            embedded ? null : h("div", { className: "rdp-topbar-stage-wrap", role: "region", "aria-label": "窄屏科研阶段导航" },
              h(StageRail, { stages, curStage, selectStage, variant: "topbar" })),
            h("div", { className: "rdp-theme-seg", role: "group", "aria-label": "配色模式（默认自动跟随宿主）" },
              h("button", { type: "button", className: "rdp-theme-btn" + (themeOverride === null ? " is-active" : ""), "aria-pressed": themeOverride === null ? "true" : "false", title: "自动跟随宿主深浅主题", onClick: () => setThemeOverride(null) }, "自动"),
              h("button", { type: "button", className: "rdp-theme-btn" + (themeOverride === "light" ? " is-active" : ""), "aria-pressed": themeOverride === "light" ? "true" : "false", onClick: () => setThemeOverride(themeOverride === "light" ? null : "light") }, "浅色"),
              h("button", { type: "button", className: "rdp-theme-btn" + (themeOverride === "dark" ? " is-active" : ""), "aria-pressed": themeOverride === "dark" ? "true" : "false", onClick: () => setThemeOverride(themeOverride === "dark" ? null : "dark") }, "深色"))),

          h("div", { className: "rdp-swarm-body" },
            h("div", { className: "rdp-workbench", role: "region", "aria-label": "科研拓扑工作台" },
              headIdea ? h("div", { className: "rdp-chead" },
                h("div", { className: "rdp-chead-main" },
                  h("div", { className: "rdp-chead-kicker rdp-num" },
                    humanIdeaCode(headIdea.ideaId).toUpperCase(),
                    headIdea.rank ? (" · 五维降序榜 第 " + headIdea.rank + " / " + totalIdeas + " 名") : ""),
                  h("h1", { className: "rdp-chead-title", title: headTitleRaw }, headTitleMain),
                  h("div", { className: "rdp-chead-meta" },
                    headTitleSub ? h("span", null, headTitleSub) : null,
                    headIdea.voteCount ? h("span", { className: "rdp-num" }, "盲审 " + headIdea.voteCount + " 票") : null,
                    verdictTarget && verdictTarget.briefSha ? h("span", { className: "rdp-num" }, "工单 " + String(verdictTarget.briefSha).slice(0, 8)) : null)),
                headScore !== null ? h("div", { className: "rdp-chead-score" },
                  h("small", null, "五维总均分"),
                  h("div", { className: "rdp-chead-score-val rdp-num" },
                    h("strong", null, headScore.toFixed(1)), h("span", null, "/ 25"))) : null) : null,

              nodeList.length === 0
                ? h("div", { className: "rdp-canvas-card" },
                  h("div", { className: "rdp-state" + ((!snap && (routeMissing || routeError)) ? " rdp-warn" : ""), style: { margin: 20 } },
                    snap ? "当前阶段暂无拓扑节点，请点击左侧阶段轨或先初始化课题骨架。"
                      : routeMissing ? "后台仍驻留旧版进程，请右键右下角系统托盘中的 DeepSeek Harness 图标选择「退出」后重新打开。"
                        : routeError ? ("实时拓扑同步未成功：" + routeError + "（可点击上方「重试同步」）")
                          : "正在同步实时科研拓扑盘面…"))
                : h(TopologyCanvas, {
                  nodeList, edgeList, nodeById, selectedNode,
                  onSelectNode: (id) => { selectNode(id); setBottomTab("inspector"); },
                  curStage, ideas: safeIdeas, curIdeaId: activeIdeaId,
                }),

              h("div", { className: "rdp-bottom-zone" + (showInspector ? " is-inspector" : " is-filmstrip") },
                hasFilmstrip ? h("div", { className: "rdp-filmstrip", "aria-label": "候选方案胶片" },
                  h("div", { className: "rdp-filmstrip-hd" },
                    h("div", { className: "rdp-filmstrip-top" },
                      h("strong", null, "候选胶片"),
                      h("span", { className: "rdp-num" }, totalIdeas + " 条候选 · 按排名")),
                    h("div", { className: "rdp-filmstrip-filters", role: "group", "aria-label": "按裁决筛选候选" },
                      filterDefs.map((f) => h("button", {
                        type: "button", key: f.k,
                        className: "rdp-strip-filter" + (stripFilter === f.k ? " is-active" : ""),
                        "aria-pressed": stripFilter === f.k ? "true" : "false",
                        onClick: () => setStripFilter(f.k),
                      }, f.label))),
                    h("button", {
                      type: "button", className: "rdp-drawer-toggle",
                      "aria-expanded": showInspector ? "true" : "false",
                      onClick: () => setBottomTab((t) => (t === "inspector" ? "filmstrip" : "inspector")),
                    }, showInspector ? "收起节点检视" : "查看节点检视")),
                  h("div", { className: "rdp-filmstrip-cards" },
                    filteredIdeas.map((it) => {
                      const isCur = it.ideaId === activeIdeaId;
                      const dec = normVerdict(it);
                      const decLabel = dec === "pending" ? "待裁决" : dec.toUpperCase();
                      const cardTitleRaw = cleanIdeaTitle(it.ideaId, it.title) || humanIdeaCode(it.ideaId);
                      const cardTitleMatch = cardTitleRaw.match(/^(.*?)\s*[（(]([^（）()]+)[）)]\s*$/);
                      const cardTitle = cardTitleMatch && cardTitleMatch[1].trim() ? cardTitleMatch[1].trim() : cardTitleRaw;
                      const sc = it.meanScore25 !== null && it.meanScore25 !== undefined && Number.isFinite(Number(it.meanScore25)) ? Number(it.meanScore25).toFixed(1) : "—";
                      return h("button", {
                        type: "button", key: it.ideaId,
                        className: "rdp-film-card" + (isCur ? " is-current" : ""),
                        "aria-current": isCur ? "true" : "false",
                        onClick: () => selectIdea(it.ideaId),
                      },
                        h("div", { className: "rdp-film-t rdp-num" }, h("span", null, humanIdeaCode(it.ideaId)), h("span", { className: "rdp-film-dec dec-" + dec }, decLabel)),
                        h("div", { className: "rdp-film-n", title: cardTitleRaw }, cardTitle),
                        h("div", { className: "rdp-film-b rdp-num" }, h("span", null, (it.voteCount || 0) + " 票"), h("strong", null, sc)));
                    }))) : null,
                h(TopologyInspector, { placement: "drawer", inspect, selectedNode, snap, curIdeaId: activeIdeaId, runAction, busyMsg, verdictTarget, rightInspect }))),

            h("div", { className: "rdp-right-rail", role: "complementary", "aria-label": "判读单与证据检视器" },
              verdictTarget
                ? h(VerdictPanel, {
                  verdictTarget, draftAnchor, draftAnchorConflict, verdictChoice, verdictNote, appendDeadEnd, deadEndSummary,
                  busyMsg, actionFeedback, nodeList, ideas: safeIdeas, chooseVerdict, editVerdictNote, setDeadEndEnabled, editDeadEndSummary,
                  clearVerdictDraft, rebindVerdictDraft, runAction, reportVerdictConflict,
                })
                : h("div", { className: "rdp-verdict-empty-wrap" },
                  h(VerdictEmpty, { snap, stages, curStage, ideas: safeIdeas, routeMissing, routeError }),
                  h(ActionFeedback, { actionFeedback })),
              verdictTarget && rightInspect ? h(TopologyInspector, {
                placement: "side", inspect: rightInspect, hideHeader: true, inspectorTab, selectInspectorTab,
                snap, curIdeaId: activeIdeaId, selectedNode, nodeList, runAction, busyMsg,
              }) : null))));
    }

    return TopologyView;
}
