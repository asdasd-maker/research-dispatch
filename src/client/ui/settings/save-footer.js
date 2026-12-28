// 设置页底部操作栏：只消费展示模型中的同步文案与启用规则，动作由入口/视图传入。
export function createSaveFooter({ React, primitives, domain }) {
  const h = React.createElement;
  const { UiHelpTip, UiButton } = primitives;
  const { SEATS_HINT } = domain;

  function SaveFooter(props) {
    const { sync, onDiscard, onSave, onRefreshAfterConflict, onRetrySync } = props;
    const footerStatus = sync.tone === "plain"
      ? sync.text
      : h("span", { className: sync.tone === "ok" ? "rdp-ok" : (sync.tone === "warn" ? "rdp-warn-txt" : "rdp-bad") }, sync.text);
    const primaryAction = sync.saveMode === "refresh" ? onRefreshAfterConflict : (sync.saveMode === "retry" ? onRetrySync : onSave);
    return h("div", { className: "rdp-foot " + (sync.elevated ? "is-elevated" : "is-quiet") },
      h("span", { className: "rdp-foot-msg", style: { display: "inline-flex", alignItems: "center", gap: 6 } },
        footerStatus,
        UiHelpTip(SEATS_HINT, "同步说明")),
      h("div", { className: "rdp-foot-ctl" },
        UiButton({
          variant: "outline",
          disabled: sync.discardDisabled,
          onClick: onDiscard,
        }, "放弃"),
        UiButton({
          variant: "primary",
          disabled: sync.saveDisabled,
          onClick: primaryAction,
        }, sync.saveLabel)));
  }

  return SaveFooter;
}
