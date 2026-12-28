// 纵向阶段行的统一骨架：左栏是阶段语义，右栏是该阶段自己的配置控件。
export function createStageRow({ React, primitives }) {
  const h = React.createElement;
  const { UiHelpTip } = primitives;

  function StageRow(props) {
    const { stageKey, stageCode, title, description, helpLabel, hasMenu, children } = props;
    const attrs = {
      className: "rdp-stage-row rdp-stage-" + stageKey + (hasMenu ? " has-menu" : ""),
    };
    if (stageCode) attrs["data-stage"] = stageCode;
    else attrs["data-section"] = stageKey;
    return h("section", attrs,
      h("div", { className: "rdp-stage-intro" },
        h("div", { className: "rdp-stage-heading" },
          stageCode ? h("span", { className: "rdp-step-pill rdp-num" }, stageCode) : null,
          h("h3", { className: "rdp-stage-title" }, title),
          UiHelpTip(description, helpLabel)),
        h("p", { className: "rdp-stage-desc" }, description)),
      h("div", { className: "rdp-stage-controls" }, children));
  }

  return StageRow;
}
