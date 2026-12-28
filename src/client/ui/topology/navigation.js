// 拓扑导航区：上下文栏、阶段轨与候选切换条只消费公开投影与具名动作。
export function createTopologyNavigation({ React, primitives, domain }) {
    const h = React.createElement;
    const { ICO, UiTag, UiStateDot, UiButton } = primitives;
    const { humanIdeaCode, humanIdeaLabel, cleanIdeaTitle } = domain;

    const STAGE_STATUS = { working: "运行中", done: "已完成", pending: "待处理", failed: "失败", ready: "就绪", empty: "暂无内容" };

    function topicCount(topics) {
      return Array.isArray(topics) ? topics.filter((tp) => !tp.archived).length : 0;
    }

    // 候选条只做短标签；截断避开尚未闭合的括号，完整名称保留在 title 与 aria-label。
    function shortIdeaName(ideaId, title, maxLen = 16) {
      const full = humanIdeaLabel(ideaId, title);
      if (full.length <= maxLen) return full;
      let cut = full.slice(0, maxLen);
      const openBr = Math.max(cut.lastIndexOf("（"), cut.lastIndexOf("("));
      const closeBr = Math.max(cut.lastIndexOf("）"), cut.lastIndexOf(")"));
      if (openBr > closeBr && openBr > 0) cut = cut.slice(0, openBr);
      cut = cut.replace(/[：:、,，·\-\s]+$/, "");
      return cut + "…";
    }

    function ContextBar(props) {
      const {
        snap, effectiveReqRoot, topics, topic, activeWorkers, verdictTarget, curStageTitle,
        busyMsg, loadSnapshot, selectTopic, selectWorkspace, onSelectRepoRoot, workspaces, runAction,
        routeMissing, routeError,
      } = props;
      const repoName = (snap && snap.repoName) || (effectiveReqRoot ? String(effectiveReqRoot).split(/[\\/]/).pop() : "正在探测科研工作区");
      const activeTopicId = (snap ? snap.activeTopic : topic) || "";
      const activeTopic = topics.find((tp) => (tp.id || tp.slug || "default") === activeTopicId) || null;
      const activeLabel = activeTopic ? activeTopic.label : (activeTopicId || "尚未选择课题");
      const otherTopics = topics.filter((tp) => (tp.id || tp.slug || "default") !== activeTopicId);
      const pendingCount = snap ? Math.max(0, Number(snap.pendingVerdictCount || 0)) : 0;
      const targetPending = Boolean(verdictTarget && verdictTarget.currentVerdict === "pending");
      const pendingText = !snap
        ? (routeError ? "待裁决状态未知 · 尚无可用快照" : "正在读取待裁决状态…")
        : targetPending
          ? ("待你裁决：" + humanIdeaCode(verdictTarget.ideaId))
          : pendingCount > 0
            ? (pendingCount + " 条候选等待人类裁决")
            : "当前没有待你裁决的候选";
      const stalePrefix = routeError && snap ? "上次状态 · " : "";
      const runState = routeMissing
        ? { dot: "warning", text: "旧版后台 · 实时拓扑不可用", tone: "warn" }
        : routeError
          ? { dot: "warning", text: snap ? "刷新失败 · 显示上次同步状态" : "同步失败 · 暂无拓扑数据", tone: "warn" }
          : snap
            ? (activeWorkers > 0
              ? { dot: "ongoing", text: activeWorkers + " 个任务运行中", tone: "active" }
              : { dot: "idle", text: "当前无运行中任务", tone: "idle" })
            : { dot: "idle", text: "正在同步科研拓扑…", tone: "idle" };
      const pendingTone = (targetPending || pendingCount > 0) && snap && !routeMissing ? " is-pending" : "";
      return h("section", { className: "rdp-swarm-bar", "aria-label": "科研拓扑上下文" },
        h("div", { className: "rdp-context-main" },
          h("span", { className: "rdp-brand-mark", "aria-hidden": "true" }, ICO.branch(13)),
          h("div", { className: "rdp-context-item rdp-context-project" },
            h("strong", {
              className: "rdp-context-value rdp-context-repo",
              title: (snap && snap.repoRoot) || effectiveReqRoot || repoName,
            }, repoName)),
          h("span", { className: "rdp-crumb-sep", "aria-hidden": "true" }, "/"),
          h("div", { className: "rdp-context-item rdp-context-topic" },
            h("strong", { className: "rdp-context-value", title: activeLabel }, activeLabel),
            activeTopic && activeTopic.archived ? UiTag({ tone: "quiet" }, "只读") : null)),
        h("div", { className: "rdp-context-actions" },
          h("div", { className: "rdp-context-statuses", role: "status", "aria-live": "polite" },
            h("span", { className: "rdp-context-status rdp-run-state is-" + runState.tone, "data-state": runState.tone },
              UiStateDot({ state: runState.dot, size: 7 }),
              h("span", null, stalePrefix + runState.text)),
            h("span", { className: "rdp-context-todo" + pendingTone },
              ICO.shield(12),
              h("span", null, pendingText))),
          h("div", { className: "rdp-context-buttons" },
            snap && snap.initialized === false ? UiButton({
              variant: "primary", size: "sm", disabled: !!busyMsg,
              onClick: () => runAction({ kind: "init" }, "初始化骨架…"),
            }, "初始化课题骨架") : null,
            UiButton({
              variant: "outline", size: "sm", icon: ICO.refresh(13),
              "aria-label": routeError ? "重新同步科研拓扑" : "刷新科研拓扑",
              onClick: loadSnapshot,
            }, routeError ? "重试同步" : "刷新拓扑"))),
        otherTopics.length > 0 ? h("details", { className: "rdp-topic-menu" },
          h("summary", { className: "rdp-topic-menu-btn" }, "切换课题", ICO.chevronDown(12)),
          h("div", { className: "rdp-topic-menu-pop", "aria-label": "切换课题" },
            otherTopics.map((tp) => {
              const tpId = tp.id || tp.slug || "default";
              return h("button", {
                type: "button", key: "tp:" + tpId,
                className: "rdp-topic-pill rdp-num",
                "aria-label": "切换至课题 " + tp.label + (tp.archived ? "，已归档只读" : "") + "，共 " + tp.briefCount + " 个候选",
                onClick: () => selectTopic(tpId),
              }, tp.label + " (" + tp.briefCount + ")" + (tp.archived ? " · 已归档" : ""));
            }))) : null,
        workspaces.some((w) => w.isResearch) && snap && snap.initialized === false
          ? h("div", { className: "rdp-context-switcher rdp-ws-strip", key: "ws-quick" },
            h("span", { className: "rdp-ws-cap" }, "切换至科研工作区："),
            workspaces.filter((w) => w.isResearch).slice(0, 6).map((ws) => {
              const wsDir = ws.dir || ws.path;
              return h("button", {
                type: "button", key: "sws:" + wsDir,
                className: "rdp-ws-pill" + (snap.repoRoot === wsDir ? " is-active" : ""),
                "aria-pressed": snap.repoRoot === wsDir ? "true" : "false",
                onClick: () => {
                  selectWorkspace(wsDir);
                  if (typeof onSelectRepoRoot === "function") onSelectRepoRoot(wsDir);
                },
              }, ws.name);
            })) : null,
        (routeMissing || routeError) ? h("div", {
          className: "rdp-sync-warning", role: "alert",
        },
          h("span", { className: "rdp-sync-warning-text" },
            routeMissing
              ? "检测到后台仍驻留旧版进程，暂未开放实时拓扑通道。请从系统托盘完全退出后重新打开。"
              : ("刷新失败：" + routeError + (snap ? "。下方保留的是上次同步快照，不代表当前已完成。" : "。当前没有可用拓扑数据。"))),
          routeError && !routeMissing ? h("button", {
            type: "button", className: "rdp-link-btn",
            onClick: loadSnapshot,
          }, ICO.refresh(12), "重试") : null) : null,
      );
    }

    function StageRail({ stages, curStage, selectStage, variant = "rail" }) {
      if (!Array.isArray(stages) || stages.length === 0) return null;
      const cls = variant === "topbar" ? "rdp-rail rdp-stage-rail-topbar" : (variant === "embedded" ? "rdp-rail rdp-stage-rail-embedded" : "rdp-rail");
      return h("div", { className: cls, role: "tablist", "aria-label": "科研闭环阶段轨" },
        stages.map((stg) => {
          const isSel = curStage === stg.id;
          const isAttention = stg.status === "working" || stg.status === "pending" || stg.status === "failed";
          const statusText = STAGE_STATUS[stg.status || "ready"] || "就绪";
          const countText = stg.badge || stg.countText || statusText;
          return h("button", {
            type: "button", key: stg.id, role: "tab",
            "aria-selected": isSel ? "true" : "false",
            "aria-label": (stg.code || stg.id) + " " + (stg.title || stg.label) + "，" + statusText + "，" + countText + (isSel ? "，当前查看" : ""),
            title: statusText + " · " + countText,
            className: "rdp-stage-card" + (isSel ? " is-active" : "") + (isAttention ? " is-attention" : ""),
            onClick: () => selectStage(stg.id),
          },
            h("div", { className: "rdp-stage-top" },
              h("span", { className: "rdp-stage-id rdp-num" }, stg.code || stg.id),
              h("span", { className: "rdp-stage-dot st-" + (stg.status || "ready"), "aria-hidden": "true" })),
            h("span", { className: "rdp-stage-name" }, stg.title || stg.label),
            h("span", { className: "rdp-stage-cnt rdp-num" }, countText));
        }));
    }

    function IdeasStrip({ ideas, curStage, curIdeaId, selectIdea }) {
      const [showMore, setShowMore] = React.useState(false);
      if (!Array.isArray(ideas) || ideas.length === 0) return null;
      if (!(curStage === "S3" || curStage === "S4" || curStage === "S4.5" || curStage === "S5")) return null;
      const focus = ideas.find((it) => it && it.ideaId === curIdeaId) || ideas[0];
      const others = ideas.filter((it) => it && focus && it.ideaId !== focus.ideaId);
      const focusTitle = cleanIdeaTitle(focus.ideaId, focus.title);
      const renderOther = (it) => {
        const dec = it.humanDecision || (it.verdict && it.verdict !== "pending" ? it.verdict : "");
        const vTag = dec
          ? { cls: "rdp-vtag-" + dec, text: dec.toUpperCase() }
          : (it.voteCount > 0 ? { cls: "rdp-vtag-pending", text: "待拍板" } : null);
        const scoreLabel = it.meanScore25 !== null && it.meanScore25 !== undefined
          ? (" · " + Number(it.meanScore25).toFixed(1) + "/25")
          : "";
        const friendlyName = shortIdeaName(it.ideaId, it.title, 18);
        const fullTitle = cleanIdeaTitle(it.ideaId, it.title);
        return h("button", {
          type: "button", key: it.ideaId, "data-idea-id": it.ideaId,
          className: "rdp-idea-chip rdp-idea-option rdp-num",
          "aria-label": "切换候选 " + humanIdeaCode(it.ideaId) + (fullTitle ? "：" + fullTitle : "") + scoreLabel + (vTag ? "，" + vTag.text : ""),
          title: fullTitle ? (humanIdeaCode(it.ideaId) + "：" + fullTitle) : humanIdeaCode(it.ideaId),
          onClick: () => { setShowMore(false); selectIdea(it.ideaId); },
        },
          it.rank ? ("#" + it.rank + " ") : "",
          h("span", { className: "rdp-idea-name" }, friendlyName),
          h("span", { className: "rdp-idea-score" }, scoreLabel),
          vTag ? h("span", { className: "rdp-vtag " + vTag.cls }, vTag.text) : null);
      };
      return h("div", { className: "rdp-ideas-strip" + (showMore ? " is-expanded" : ""), role: "navigation", "aria-label": "候选方案切换" },
        h("button", {
          type: "button", className: "rdp-idea-chip rdp-rank-main rdp-cand-btn",
          "aria-expanded": showMore ? "true" : "false", "aria-haspopup": "true",
          "data-idea-id": focus.ideaId,
          "aria-label": "当前候选 " + humanIdeaCode(focus.ideaId) + (focusTitle ? "：" + focusTitle : "") + "，展开候选列表",
          title: focusTitle ? (humanIdeaCode(focus.ideaId) + "：" + focusTitle) : humanIdeaCode(focus.ideaId),
          onClick: () => setShowMore((open) => !open),
        },
          h("span", { className: "rdp-cand-label" }, "候选"),
          h("span", { className: "rdp-cand-sep", "aria-hidden": "true" }, "·"),
          h("strong", { className: "rdp-cand-name" }, humanIdeaCode(focus.ideaId)),
          h("span", { className: "rdp-cand-chev" + (showMore ? " is-open" : ""), "aria-hidden": "true" }, ICO.chevronDown(13))),
        showMore && others.length > 0 ? h("div", { className: "rdp-ideas-more", role: "group", "aria-label": "其他候选" }, others.map(renderOther)) : null);
    }

    return { ContextBar, StageRail, IdeasStrip, topicCount };
}
