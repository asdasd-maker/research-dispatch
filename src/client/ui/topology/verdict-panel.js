// 人工裁决区：仅在有可裁决目标时呈现可操作控件；草稿绑定、忙碌与冲突提示均由公开投影驱动。
export function createVerdictPanel({ React, primitives, domain }) {
    const h = React.createElement;
    const { ICO, UiTag, UiHelpTip, UiSwitch, UiButton } = primitives;
    const { humanIdeaCode, cleanIdeaTitle } = domain;

    const VERDICT_TEXT = { pending: "待裁决", go: "GO 立项", revise: "REVISE 修订", kill: "KILL 淘汰" };
    const shortSha = (value) => (value ? String(value).slice(0, 12) : "尚无");
    function ActionFeedback({ actionFeedback }) {
      if (!actionFeedback || !actionFeedback.text) return null;
      return h("div", {
        className: (actionFeedback.ok ? "rdp-ok" : "rdp-bad") + " rdp-action-feedback",
        role: actionFeedback.ok ? "status" : "alert",
      }, actionFeedback.text);
    }

    function VerdictPanel(props) {
      const {
        verdictTarget, draftAnchor, draftAnchorConflict, verdictChoice, verdictNote, appendDeadEnd, deadEndSummary,
        busyMsg, actionFeedback, nodeList, ideas, chooseVerdict, editVerdictNote, setDeadEndEnabled, editDeadEndSummary,
        clearVerdictDraft, rebindVerdictDraft, runAction, reportVerdictConflict,
      } = props;
      if (!verdictTarget) return null;
      const busy = !!busyMsg;
      const idea = (ideas || []).find((it) => it && it.ideaId === verdictTarget.ideaId) || null;
      const gateNode = (nodeList || []).find((nd) => nd && nd.kind === "gate" && nd.inspect && nd.inspect.ideaId === verdictTarget.ideaId) || null;
      const gateInspect = (gateNode && gateNode.inspect) || {};
      const ideaTitle = cleanIdeaTitle(verdictTarget.ideaId, idea && idea.title)
        || cleanIdeaTitle(verdictTarget.ideaId, gateInspect.title || "")
        || humanIdeaCode(verdictTarget.ideaId);
      const ideaCode = humanIdeaCode(verdictTarget.ideaId);
      const current = String(verdictTarget.currentVerdict || "pending");
      const currentLabel = VERDICT_TEXT[current] || current.toUpperCase();
      const titleMatch = ideaTitle.match(/^(.*?)[（(]([^（）()]+)[）)]\s*$/);
      const mainTitle = titleMatch ? titleMatch[1].trim() : ideaTitle;
      const subTitle = titleMatch ? titleMatch[2].trim() : "";
      const rawScore = idea && idea.meanScore25 !== null && idea.meanScore25 !== undefined && Number.isFinite(Number(idea.meanScore25))
        ? Number(idea.meanScore25)
        : (gateInspect.score25 !== null && gateInspect.score25 !== undefined && Number.isFinite(Number(gateInspect.score25)) ? Number(gateInspect.score25) : null);
      const voteCount = idea ? Number(idea.voteCount || 0) : 0;
      const rankBits = [];
      if (idea && idea.rank) rankBits.push("第 " + idea.rank + " 名");
      if (voteCount > 0) rankBits.push(voteCount + " 票");
      if (idea && idea.voteCounts && Number(idea.voteCounts.go) > 0) rankBits.push(Number(idea.voteCounts.go) + " 通过");
      const hasVersionShort = Boolean(verdictTarget.briefSha);
      return h("section", {
        className: "rdp-verdict-dock",
        "aria-label": "人类裁决",
        "aria-busy": busy ? "true" : "false",
        "data-verdict-idea": verdictTarget.ideaId,
      },
        h("div", { className: "rdp-verdict-head" },
          h("div", { className: "rdp-verdict-kicker" },
            h("span", { className: "rdp-verdict-kicker-l" }, ICO.shield(12), "人类裁决"),
            UiHelpTip("多模型评审与探针只作判断素材，最终由你确认 GO / REVISE / KILL；提交会同时校验方案与当前裁决版本。", "人类裁决说明", "bottom"),
            h("code", { className: "rdp-verdict-version-pill rdp-num", title: "提交时核对的方案版本：" + (verdictTarget.briefSha || "缺失") },
              "方案版本 ", shortSha(verdictTarget.briefSha))),
          h("div", { className: "rdp-verdict-head-row" },
            h("div", { className: "rdp-verdict-head-id" },
              h("h3", { className: "rdp-verdict-title", title: ideaTitle }, ideaCode + " · " + mainTitle),
              subTitle ? h("div", { className: "rdp-verdict-en" }, subTitle) : null),
            h("div", { className: "rdp-verdict-plate is-" + current, "aria-hidden": "true" },
              h("strong", null, current === "pending" ? "待裁决" : current.toUpperCase()),
              h("small", null, current === "pending" ? "人工拍板" : "人工裁决"))),
          (rawScore !== null || rankBits.length > 0) ? h("div", { className: "rdp-verdict-scoreline is-compact" },
            rankBits.length > 0 ? h("span", { className: "rdp-verdict-score-meta rdp-num" }, rankBits.join(" · ")) : null,
            rawScore !== null ? h("span", { className: "rdp-verdict-big-score rdp-num" },
              h("span", { className: "rdp-verdict-score-cap" }, "五维均分 "),
              rawScore.toFixed(1), h("span", { className: "rdp-verdict-big-denom" }, " / 25")) : null) : null,
          h("dl", { className: "rdp-verdict-kv" },
            h("div", { className: "rdp-verdict-kv-row" },
              h("dt", null, "当前裁决"),
              h("dd", { className: "rdp-verdict-current rdp-verdict-tone-" + current }, currentLabel)),
            h("div", { className: "rdp-verdict-kv-row" },
              h("dt", null, "裁决版本"),
              h("dd", { className: "rdp-num", title: "提交时核对的已有裁决版本：" + (verdictTarget.verdictSha || "尚无") }, shortSha(verdictTarget.verdictSha)))),
          busy ? h("div", { className: "rdp-verdict-busy", role: "status", "aria-live": "polite" },
            h("span", { className: "rdp-busy-dot", "aria-hidden": "true" }),
            h("span", null, busyMsg)) : null),
        h("div", { className: "rdp-verdict-body" },
          h("div", { className: "rdp-verdict-action" },
            h("div", { className: "rdp-verdict-field-label" }, "选择裁决"),
            h("div", { className: "rdp-verdict-btns", role: "group", "aria-label": "裁决选项" },
              [
                { k: "go", label: "GO 立项", icon: ICO.check(12) },
                { k: "revise", label: "REVISE 修订", icon: ICO.refresh(12) },
                { k: "kill", label: "KILL 淘汰", icon: ICO.close(12) },
              ].map((b) => h("button", {
                type: "button", key: b.k,
                className: "rdp-vbtn rdp-vbtn-" + b.k + (verdictChoice === b.k ? " is-sel" : ""),
                "aria-pressed": verdictChoice === b.k ? "true" : "false",
                disabled: busy,
                onClick: () => chooseVerdict(b.k),
              }, b.icon, b.label))),
            h("div", { className: "rdp-verdict-field-label" }, "裁决备注（可选）"),
            h("textarea", {
              className: "rdp-textarea",
              value: verdictNote,
              placeholder: "输入裁决依据（可选）…",
              "aria-label": "裁决备注（可选）",
              disabled: busy,
              onChange: (e) => editVerdictNote(e.target.value),
            }),
            verdictChoice === "kill" ? h("div", { className: "rdp-deadend-row" },
              h("span", { className: "rdp-deadend-label" },
                "记录到禁入清单",
                UiHelpTip("淘汰后将一句话证伪机制追加至禁入清单，防止后续发散重复踩坑。", "禁入清单说明", "top")),
              UiSwitch({
                checked: appendDeadEnd,
                disabled: busy,
                label: "记录到禁入清单",
                onChange: (next) => setDeadEndEnabled(next),
              })) : null,
            verdictChoice === "kill" && appendDeadEnd ? h("input", {
              className: "rdp-in",
              type: "text",
              value: deadEndSummary,
              disabled: busy,
              "aria-label": "一句话淘汰原因",
              placeholder: "一句话简述淘汰原因…",
              onChange: (e) => editDeadEndSummary(e.target.value),
            }) : null,
            draftAnchorConflict ? h("div", { className: "rdp-verdict-conflict", role: "alert" },
              h("p", { className: "rdp-verdict-conflict-title" }, "草稿已保留，当前版本需要你显式重绑"),
              h("p", null,
                "草稿原绑定 " + humanIdeaCode(draftAnchor.ideaId) + "（方案版本 " + shortSha(draftAnchor.briefSha)
                + (draftAnchor.verdictSha ? " · 裁决版本 " + shortSha(draftAnchor.verdictSha) : "")
                + "），当前目标是 " + ideaCode + "（方案版本 " + shortSha(verdictTarget.briefSha)
                + (verdictTarget.verdictSha ? " · 裁决版本 " + shortSha(verdictTarget.verdictSha) : "") + "）。"),
              h("p", null, "方案或已有裁决在审阅期间发生变化，已拦截误提交。请核对变化后确认绑定当前版本，或清空草稿重新填写。"),
              h("div", { className: "rdp-verdict-conflict-actions" },
                UiButton({
                  variant: "outline", size: "sm", disabled: busy,
                  onClick: rebindVerdictDraft,
                }, "确认绑定当前版本"),
                UiButton({
                  variant: "outline", size: "sm", disabled: busy,
                  onClick: clearVerdictDraft,
                }, "清空草稿"))) : null,
            ActionFeedback({ actionFeedback }),
            h("div", { className: "rdp-verdict-submit" },
              UiButton({
                variant: "primary", size: "sm", className: "rdp-verdict-confirm",
                disabled: busy || draftAnchorConflict || !hasVersionShort || !verdictChoice,
                title: !hasVersionShort ? "缺少方案版本指纹，请刷新后再提交" : undefined,
                onClick: () => {
                  if (!verdictChoice || busy || !hasVersionShort) return;
                  if (draftAnchorConflict) {
                    reportVerdictConflict();
                    return;
                  }
                  runAction({
                    kind: "verdict",
                    topic: verdictTarget.topic,
                    ideaId: verdictTarget.ideaId,
                    expectedBriefSha: verdictTarget.briefSha || "",
                    expectedEvidenceSha: verdictTarget.evidenceSha,
                    expectedVerdictSha: verdictTarget.verdictSha || "",
                    decision: verdictChoice,
                    note: verdictNote,
                    appendDeadEnd: verdictChoice === "kill" && appendDeadEnd,
                    deadEndSummary,
                  }, "正在写入人类裁决…");
                },
              }, busy ? "提交中…" : (verdictChoice ? "确认 " + String(verdictChoice).toUpperCase() : "请先选择裁决")),
              busy ? h("span", { className: "rdp-verdict-busy-note" }, "已禁用重复提交与裁决编辑") : null))));
    }

    function VerdictEmpty({ snap, stages, curStage, ideas, routeMissing, routeError }) {
      let message;
      if (snap?.automatic) {
        message = "当前课题由自动研究管理。请在「自动研究」核对对照数据、独立复验和证据版本后裁决。";
      } else if (routeMissing) {
        message = "旧版后台未开放实时拓扑，暂时无法定位可裁决目标。请从系统托盘完全退出后重新打开，再刷新本页。";
      } else if (routeError && !snap) {
        message = "尚未同步到可用拓扑，暂时无法判断待裁决目标。请先重试同步；不要按空盘面推断任务已完成。";
      } else if (!snap) {
        message = "正在同步科研拓扑，待裁决目标尚未知。同步完成后这里会告诉你下一步。";
      } else if (snap.activeTopicArchived) {
        message = "当前课题已归档，只供只读查阅，没有可提交的人类裁决。请切换到活跃课题后再审阅候选。";
      } else if (!Array.isArray(ideas) || ideas.length === 0) {
        message = "当前还没有可提交裁决的候选（可能仍在拆单、出票，或尚无有效评审）。下一步：先在 S2 想法发散产出候选并经 S3 拆出独立方案，完成 S4 多票盲审与综合排名，待人工闸门出现后再回来裁决。";
      } else {
        const activeStage = (stages || []).find((s) => s.status === "working");
        if (activeStage) {
          message = "「" + (activeStage.title || activeStage.label || activeStage.id) + "」仍在进行中，当前没有可提交的裁决目标。等评审汇总并进入 S5 人类拍板后再拍板。";
        } else if (curStage && curStage !== "S5") {
          message = "当前查看的是 " + curStage + " 阶段，没有可裁决的人工闸门。请切到 S5 人类拍板，或先在 S4 完成盲审并生成综合排名。";
        } else {
          message = "当前没有可裁决节点。请先在 S4 完成多票盲审并确认综合排名，人工闸门出现后才能选择 GO、REVISE 或 KILL。";
        }
      }
      return h("div", { className: "rdp-verdict-empty", role: "status" },
        h("span", { className: "rdp-verdict-empty-title" }, ICO.shield(13), "当前无可提交裁决"),
        h("span", { className: "rdp-verdict-empty-text" }, message));
    }

    return { VerdictPanel, VerdictEmpty, ActionFeedback };
}
