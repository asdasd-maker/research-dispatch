// 设置页顶栏（v4 Editorial Studio）：编辑式标题、副标题、深浅切换与五大执行工具状态条。
export function createSettingsHeader({ React, primitives, domain }) {
  const h = React.createElement;
  const { UiHelpTip, UiStateDot, ICO, UiButton } = primitives;
  const { STAGE_SEATS } = domain;

  function SettingsHeader(props) {
    const { cat, statusMap, probing, refreshDisabled, onRefresh, themeOverride, onThemeChange } = props;
    return h("div", { className: "rdp-hero", key: "head" },
      h("div", { className: "rdp-hero-top" },
        h("div", { className: "rdp-head" },
          h("span", { className: "rdp-settings-kicker" }, "SETTINGS · RESEARCH DISPATCH"),
          h("h2", { className: "rdp-title", style: { display: "inline-flex", alignItems: "center", gap: 6 } },
            "科研派工 · 全流程阵容",
            UiHelpTip("按闭环阶段搭配调研、发散、盲审与查重工具；保存后自动同步到当前项目。", "科研派工说明", "bottom")),
          h("p", { className: "rdp-settings-sub" }, "按闭环阶段搭配调研、发散、盲审与查重工具；保存后自动同步到当前项目。")),
        onThemeChange ? h("div", { className: "rdp-theme-seg", role: "group", "aria-label": "配色模式（默认自动跟随宿主）" },
          h("button", {
            type: "button",
            className: "rdp-theme-btn" + (themeOverride === null ? " is-active" : ""),
            "aria-pressed": themeOverride === null ? "true" : "false",
            title: "自动跟随宿主深浅主题",
            onClick: () => onThemeChange(null),
          }, "自动"),
          h("button", {
            type: "button",
            className: "rdp-theme-btn" + (themeOverride === "light" ? " is-active" : ""),
            "aria-pressed": themeOverride === "light" ? "true" : "false",
            onClick: () => onThemeChange(themeOverride === "light" ? null : "light"),
          }, "浅色"),
          h("button", {
            type: "button",
            className: "rdp-theme-btn" + (themeOverride === "dark" ? " is-active" : ""),
            "aria-pressed": themeOverride === "dark" ? "true" : "false",
            onClick: () => onThemeChange(themeOverride === "dark" ? null : "dark"),
          }, "深色")) : null),

      h("div", { className: "rdp-fleet" },
        STAGE_SEATS.map((exec) => {
          const row = cat.find((c) => c.exec === exec);
          const mCount = row && Array.isArray(row.models) ? row.models.length : 0;
          const isInstalled = !Object.prototype.hasOwnProperty.call(statusMap, exec) || statusMap[exec] !== false;
          return h("span", {
            key: "fl:" + exec,
            className: "rdp-fleet-chip" + (isInstalled ? "" : " is-off"),
          },
            UiStateDot({ state: isInstalled ? "done" : "idle", size: 7 }),
            h("strong", null, exec),
            h("span", { className: "rdp-fleet-cnt rdp-num" }, isInstalled ? (mCount > 0 ? (mCount + " 模型") : "已就绪") : "未安装"));
        }),
        UiButton({
          variant: "outline",
          size: "sm",
          icon: ICO.refresh(13),
          className: "rdp-fleet-refresh",
          disabled: refreshDisabled,
          onClick: onRefresh,
        }, probing ? "探测中…" : "刷新模型探测")));
  }

  return SettingsHeader;
}
