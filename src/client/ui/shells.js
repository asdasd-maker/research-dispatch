// 会话槽位展示壳：只消费传入的会话定位结果与展示字段；订阅、拉取与导航由入口连接壳负责。
export function createShells({ React, primitives, SwarmStudio }) {
    const h = React.createElement;
    const { UiStateDot } = primitives;

    function extractSessionCwd(slotProps) {
      if (!slotProps || typeof slotProps.useSessions !== "function") return "";
      try {
        const cwd = slotProps.useSessions((s) => {
          const sid = slotProps.sessionId;
          if (sid && s && s.byId && s.byId[sid]) return s.byId[sid].cwd || "";
          return "";
        });
        return String(cwd || "").trim();
      } catch {
        return "";
      }
    }

    function ConversationSwarmView(slotProps) {
      const sessionCwd = extractSessionCwd(slotProps);
      return h(SwarmStudio, { repoRoot: sessionCwd, embedded: false });
    }

    function SessionHeaderSwarmPillView(props) {
      const { activeWorkers, stageId, onOpen } = props;
      const canOpen = typeof onOpen === "function";
      const cls = "rdp-hdr-pill rdp-num" + (activeWorkers > 0 ? " is-working" : "") + (canOpen ? "" : " is-static");
      const content = [
        UiStateDot({ state: activeWorkers > 0 ? "ongoing" : "idle", size: 7 }),
        h("span", { className: "rdp-num" }, activeWorkers > 0
          ? ("科研拓扑 · " + activeWorkers + " 运行中" + (stageId ? (" · " + stageId) : ""))
          : ("科研拓扑" + (stageId ? (" · " + stageId) : ""))),
      ];
      if (!canOpen) {
        return h("span", {
          className: cls,
          role: "status",
          title: "当前宿主未提供打开全屏科研拓扑的能力",
        }, ...content);
      }
      return h("button", {
        type: "button",
        className: cls,
        title: "打开科研派工 /swarm 实时进度与关系拓扑图",
        "aria-label": "打开科研拓扑" + (stageId ? "，当前阶段 " + stageId : "") + (activeWorkers > 0 ? "，" + activeWorkers + " 个任务运行中" : ""),
        onClick: onOpen,
      }, ...content);
    }

    return { ConversationSwarmView, SessionHeaderSwarmPillView, extractSessionCwd };
}
