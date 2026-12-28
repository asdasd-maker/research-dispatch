// 多票评审配置区：只接收票串、目录派生与回调，票的增删改语义保持原 controller 投影。
export function createReviewVotesEditor({ React, primitives, pickers, domain, getEffectiveModel }) {
  const h = React.createElement;
  const { UiButton, ICO } = primitives;
  const { execPickerNode, effortPickerNode, pickerNode } = pickers;
  const {
    embeddedModelEffort, normalizeEffort, buildExecOptions, defaultModelLabel,
    parseVoteRows, voteString, STAGE_SEATS, REVIEW_SEATS,
  } = domain;

  function ReviewVotesEditor(props) {
    const {
      live, cat, statusMap, projectReviewSlots, draftVotes, savedVotes, menu, setMenu, onVotesChange,
    } = props;
    const rows = draftVotes !== undefined ? parseVoteRows(draftVotes) : parseVoteRows(savedVotes);
    const applyVotes = (next) => onVotesChange(voteString(next));
    const hasReviewCatalog = cat.some((c) => REVIEW_SEATS.includes(c.exec));
    const reviewDiffers = Boolean(
      rows.length > 0
      && projectReviewSlots.length > 0
      && (
        rows.length !== projectReviewSlots.length
        || rows.some((row, idx) => {
          const ps = projectReviewSlots[idx];
          if (!ps) return true;
          const rowSeat = String(row.executor || "").trim();
          const rowModel = String(row.model || "").trim();
          const effVoteModel = getEffectiveModel(row.executor, row.model, cat);
          const rowEff = embeddedModelEffort(effVoteModel) ? "" : normalizeEffort(row.effort);
          const psSeat = String(ps.seat || "").trim();
          const psModel = String(ps.model || "").trim();
          const psEff = ps.embeddedEffort ? "" : normalizeEffort(ps.effort);
          return rowSeat !== psSeat || rowModel !== psModel || rowEff !== psEff;
        })
      )
    );
    const projectSlotLabel = (sl) => {
      const seat = String(sl.seat || sl.tag || "").trim();
      const rawModel = String(sl.resolvedModel || sl.model || "").trim();
      const model = rawModel.split("/").filter(Boolean).pop() || "";
      const effort = sl.embeddedEffort ? ("随模型·" + sl.embeddedEffort) : (sl.effort || "");
      return seat + (model ? (" · " + model) : "") + (effort ? (" · " + effort) : "");
    };
    const nextSeat = () => {
      const used = new Set(rows.map((r) => r.executor));
      for (const s of REVIEW_SEATS) {
        if (!used.has(s)) return s;
      }
      return REVIEW_SEATS[rows.length % REVIEW_SEATS.length];
    };
    return h("div", { className: "rdp-review-editor" },
      rows.length === 0 && projectReviewSlots.length > 0 ? h("div", { className: "rdp-review-toolbar" },
        UiButton({
          variant: "outline",
          size: "sm",
          disabled: !live,
          onClick: () => applyVotes(projectReviewSlots
            .filter((sl) => STAGE_SEATS.includes(sl.seat))
            .map((sl) => ({ executor: sl.seat, model: sl.model || "", effort: sl.effort || "" }))),
        }, "载入默认")) : null,
      h("div", { className: "rdp-review-votes" },
        reviewDiffers
          ? h("div", { className: "rdp-empty", style: { marginBottom: 6 } },
            h("span", null, "项目默认阵容"),
            h("span", { className: "rdp-slot-pills" },
              projectReviewSlots.map((sl, si) => h("span", { className: "rdp-inherit", key: "lpv:" + si }, projectSlotLabel(sl)))))
          : null,
        h("div", { className: "rdp-items rdp-review-list" },
          rows.length === 0
            ? h("div", { className: "rdp-empty" },
              h("span", null, "项目默认阵容"),
              projectReviewSlots.length > 0 ? h("span", { className: "rdp-slot-pills" },
                projectReviewSlots.map((sl, si) => h("span", { className: "rdp-inherit", key: "ps:" + si }, projectSlotLabel(sl)))) : null)
            : rows.map((row, idx) => {
              const seatOptions = buildExecOptions(row.executor, statusMap, "");
              const effVoteModel = getEffectiveModel(row.executor, row.model, cat);
              return h("div", { className: "rdp-stage-vote", key: "v" + idx },
                h("div", { className: "rdp-field-caption rdp-vote-caption" },
                  h("span", { className: "rdp-field-label rdp-num" }, "票 " + (idx + 1)),
                  UiButton({
                    variant: "ghost",
                    size: "sm",
                    icon: ICO.trash(13),
                    className: "rdp-btn-danger rdp-item-vote-del",
                    disabled: !live,
                    title: "删除票 " + (idx + 1),
                    onClick: () => applyVotes(rows.filter((_, i) => i !== idx)),
                  }, "删除")),
                h("div", { className: "rdp-field-controls rdp-vote-controls" },
                  execPickerNode({ menu, setMenu }, "vote:" + idx, row.executor, seatOptions, !live, "票 " + (idx + 1) + " 执行工具",
                    (nextExec) => applyVotes(rows.map((r, i) => (i === idx ? { executor: nextExec, model: "", effort: "" } : r)))),
                  pickerNode({ menu, setMenu }, "vote:" + idx, row.executor, cat, row.model, !live,
                    defaultModelLabel(row.executor, cat, "默认模型"),
                    (m) => applyVotes(rows.map((r, i) => (i === idx ? { ...r, model: m, effort: embeddedModelEffort(m) ? "" : (r.effort || "") } : r)))),
                  effortPickerNode({ menu, setMenu }, "vote:" + idx, row.executor, row.model, effVoteModel, row.effort || "", !live,
                    "票 " + (idx + 1) + " 思考强度",
                    (eff) => applyVotes(rows.map((r, i) => (i === idx ? { ...r, effort: eff } : r))))));
            }),
          live && !hasReviewCatalog ? h("div", { className: "rdp-empty" }, "未探测到模型，可手动输入") : null),
        h("div", { className: "rdp-add-wrap" },
          UiButton({
            variant: "outline",
            icon: ICO.plus(14),
            className: "rdp-add",
            disabled: !live,
            onClick: () => applyVotes(rows.concat([{ executor: nextSeat(), model: "", effort: "" }])),
          }, "加一票"))));
  }

  return ReviewVotesEditor;
}
