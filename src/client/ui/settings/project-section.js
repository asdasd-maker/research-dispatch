// 设置页项目上下文：路径、原生目录选择与已发现工作区；只接收项目展示字段和回调。
export function createProjectSection({ React, primitives }) {
  const h = React.createElement;
  const { UiHelpTip, ICO, UiButton } = primitives;
  const PROJECT_HELP = "定位当前科研项目根目录，保存后自动同步各阶段阵容配置。";

  function ProjectSection(props) {
    const {
      live, curRepoRoot, manualProfileWarn, autoCorrectedRoot, nativeDirPicker, pickingDir, workspaces,
      onRepoRootChange, onBrowseDirectory, onSelectProjectRoot,
    } = props;
    return h("section", { className: "rdp-project", "data-section": "project" },
      h("div", { className: "rdp-stage-intro" },
        h("div", { className: "rdp-stage-heading" },
          ICO.folder(14, "rdp-stage-icon"),
          h("h3", { className: "rdp-stage-title" }, "工作流项目"),
          UiHelpTip(PROJECT_HELP, "工作流项目说明")),
        h("p", { className: "rdp-stage-desc" }, PROJECT_HELP)),
      h("div", { className: "rdp-stage-controls" },
        (autoCorrectedRoot || manualProfileWarn) ? h("div", { className: "rdp-state rdp-warn" },
          manualProfileWarn
            ? "当前路径指向桌面宿主内部运行目录而非科研项目文件夹，建议点击下方科研工作区胶囊或浏览选择真实项目目录。"
            : "已自动将误填的宿主内部运行目录纠偏为当前科研项目根目录，点击右下角保存即可固化。") : null,
        h("div", { className: "rdp-project-field" },
          h("span", { className: "rdp-field-label" }, "项目文件夹"),
          h("div", { className: "rdp-project-row" },
            h("input", {
              className: "rdp-in rdp-in-path",
              type: "text",
              disabled: !live,
              value: curRepoRoot,
              placeholder: "选择或输入项目路径（留空自动探测）",
              onChange: (e) => onRepoRootChange(e.target.value),
            }),
            nativeDirPicker ? UiButton({
              variant: "outline",
              size: "md",
              icon: ICO.folder(14),
              className: "rdp-browse-btn",
              disabled: !live || pickingDir,
              onClick: onBrowseDirectory,
            }, pickingDir ? "选择中…" : "浏览…") : null)),
        workspaces.length > 0 ? h("div", { className: "rdp-ws-strip" },
          h("span", { className: "rdp-ws-cap" }, "已发现工作区："),
          workspaces.slice(0, 7).map((ws) => h("button", {
            type: "button",
            key: "ws:" + ws.dir,
            disabled: !live,
            className: "rdp-ws-pill" + (curRepoRoot === ws.dir ? " is-active" : ""),
            title: ws.dir,
            onClick: () => onSelectProjectRoot(ws.dir),
          },
            ws.name))) : null));
  }

  return ProjectSection;
}
