// 拓扑画布：只负责 SVG 呈现、节点选择、缩放/平移和键盘操作；不读取控制器或桥接。
export function createTopologyCanvas({ React, primitives, domain }) {
    const h = React.createElement;
    const { ICO } = primitives;
    const {
      NODE_W, NODE_H, ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, clampZoom, cubicEdgePath,
      truncSvgText, formatElapsed,
    } = domain;

    const KIND_LABEL = { hub: "调度中枢", worker: "任务节点", gate: "人工闸门", input: "输入节点", artifact: "产出节点" };
    const STATUS_LABEL = { working: "运行中", done: "已完成", pending: "待处理", failed: "失败", ready: "就绪" };

    function nodeTone(node) {
      const status = String(node.status || "");
      if (status === "failed") return "error";
      if (status === "working") return "active";
      if (status === "done") return "success";
      if (status === "pending" || node.kind === "gate") return "warn";
      return "muted";
    }

    function renderNodeKindGlyph(kind) {
      const k = String(kind || "artifact");
      const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round" };
      if (k === "hub") {
        return h("g", Object.assign({ transform: "translate(10, 13)" }, common),
          h("circle", { cx: 3.5, cy: 7, r: 2 }),
          h("circle", { cx: 11.5, cy: 3.5, r: 1.8 }),
          h("circle", { cx: 11.5, cy: 10.5, r: 1.8 }),
          h("path", { d: "M5.4 6.2L9.7 4.2M5.4 7.8L9.7 9.8" }));
      }
      if (k === "worker") {
        return h("g", Object.assign({ transform: "translate(10, 13)" }, common),
          h("rect", { x: 1.5, y: 2, width: 12, height: 10, rx: 2.2 }),
          h("path", { d: "M4.5 5.5L6.5 7L4.5 8.5M8 8.5h2.5" }));
      }
      if (k === "gate") {
        return h("g", Object.assign({ transform: "translate(10, 13)" }, common),
          h("path", { d: "M7.5 1.5l5 1.9v3.6c0 3-1.9 4.8-5 5.8-3.1-1-5-2.8-5-5.8V3.4l5-1.9Z" }),
          h("path", { d: "M5.3 7.1l1.6 1.6 3.1-3.2" }));
      }
      return h("g", Object.assign({ transform: "translate(10, 13)" }, common),
        h("rect", { x: 2.2, y: 1.5, width: 10.6, height: 11, rx: 2 }),
        h("path", { d: "M5 5h5M5 7.5h5M5 10h3.2" }));
    }

    function nodeAccessibleLabel(node, badgeText, selected) {
      const kind = KIND_LABEL[node.kind] || "拓扑节点";
      const title = String(node.title || "未命名节点");
      const subtitle = String(node.subtitle || "").trim();
      const status = badgeText || STATUS_LABEL[node.status] || "";
      return kind + "：" + title
        + (subtitle ? "，" + subtitle : "")
        + (status ? "，" + status : "")
        + (selected ? "，当前选中" : "");
    }

    function TopologyCanvas(props) {
      const { nodeList, edgeList, nodeById, selectedNode, onSelectNode } = props;
      const [viewport, setViewport] = React.useState({ zoom: 1, panX: 0, panY: 0 });
      const [isPanning, setIsPanning] = React.useState(false);
      const [panDrag] = React.useState(() => ({ active: false, pointerId: null, startX: 0, startY: 0, baseX: 0, baseY: 0 }));

      React.useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
        const stopPan = () => {
          if (panDrag.active) {
            panDrag.active = false;
            panDrag.pointerId = null;
            setIsPanning(false);
          }
        };
        window.addEventListener("blur", stopPan);
        return () => {
          window.removeEventListener("blur", stopPan);
          // 卸载时只释放内部指针状态，不触发已卸载组件 setState。
          panDrag.active = false;
          panDrag.pointerId = null;
        };
      }, []);

      const stepZoom = (delta) => {
        setViewport((prev) => ({
          zoom: clampZoom((prev && prev.zoom ? prev.zoom : 1) + delta),
          panX: prev ? prev.panX : 0,
          panY: prev ? prev.panY : 0,
        }));
      };
      const resetViewport = () => {
        panDrag.active = false;
        panDrag.pointerId = null;
        setIsPanning(false);
        setViewport({ zoom: 1, panX: 0, panY: 0 });
      };

      const onCanvasWheel = (e) => {
        if (!e) return;
        if (typeof e.preventDefault === "function") e.preventDefault();
        const dy = Number(e.deltaY || 0);
        if (dy === 0) return;
        stepZoom(dy < 0 ? ZOOM_STEP : -ZOOM_STEP);
      };

      const onCanvasPointerDown = (e) => {
        if (!e) return;
        if (e.button !== undefined && e.button !== 0) return;
        const t = e.target;
        if (t && typeof t.closest === "function" && (t.closest(".rdp-gnode") || t.closest(".rdp-zoom-bar"))) {
          return;
        }
        panDrag.active = true;
        panDrag.pointerId = e.pointerId !== undefined ? e.pointerId : 1;
        panDrag.startX = Number(e.clientX || 0);
        panDrag.startY = Number(e.clientY || 0);
        panDrag.baseX = Number(viewport.panX || 0);
        panDrag.baseY = Number(viewport.panY || 0);
        setIsPanning(true);
        if (e.currentTarget && typeof e.currentTarget.setPointerCapture === "function" && e.pointerId !== undefined) {
          try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        }
      };

      const onCanvasPointerMove = (e) => {
        if (!panDrag.active || !e) return;
        const dx = Number(e.clientX || 0) - panDrag.startX;
        const dy = Number(e.clientY || 0) - panDrag.startY;
        setViewport((prev) => ({
          zoom: prev ? prev.zoom : 1,
          panX: Math.round(panDrag.baseX + dx),
          panY: Math.round(panDrag.baseY + dy),
        }));
      };

      const endCanvasPan = (e) => {
        if (!panDrag.active) return;
        if (e && e.currentTarget && typeof e.currentTarget.releasePointerCapture === "function" && panDrag.pointerId !== null) {
          try { e.currentTarget.releasePointerCapture(panDrag.pointerId); } catch { /* 忽略 */ }
        }
        panDrag.active = false;
        panDrag.pointerId = null;
        setIsPanning(false);
      };

      // 仅在画布/节点持有焦点时响应键盘，不向 window/document 注册监听。
      const onCanvasKeyDown = (e) => {
        if (!e || e.ctrlKey || e.metaKey || e.altKey) return;
        const key = String(e.key || "");
        if (key === "+" || key === "=") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          stepZoom(ZOOM_STEP);
        } else if (key === "-" || key === "_") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          stepZoom(-ZOOM_STEP);
        } else if (key === "0") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          resetViewport();
        }
      };
      const onNodeKeyDown = (nodeId, e) => {
        if (!e) return;
        const key = String(e.key || "");
        if (key !== "Enter" && key !== " " && key !== "Spacebar") return;
        if (typeof e.preventDefault === "function") e.preventDefault();
        onSelectNode(nodeId);
      };

      const reduceMotion = typeof window !== "undefined" && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const zoomVal = clampZoom(viewport.zoom);
      const panX = Number(viewport.panX || 0);
      const panY = Number(viewport.panY || 0);
      const zoomPct = Math.round(zoomVal * 100) + "%";
      const stageTransform = "translate(" + (490 + panX) + "," + (260 + panY) + ") scale(" + zoomVal + ") translate(-490,-260)";
      const pageLabels = ["输入源", "派工", "任务", "裁决"];
      const pageX = [118, 342, 590, 848];
      const jumpToColumn = (index) => {
        if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
        const vp = document.getElementById("rdp-canvas-scroll");
        if (!vp || typeof vp.scrollTo !== "function") return;
        const scale = Number(vp.scrollWidth || 980) / 980;
        const left = Math.max(0, Math.round(pageX[index] * scale - Number(vp.clientWidth || 0) / 2));
        try { vp.scrollTo({ left, behavior: reduceMotion ? "auto" : "smooth" }); } catch { vp.scrollLeft = left; }
      };

      const columnOf = (nd) => {
        if (Number.isFinite(Number(nd.col))) return Math.max(0, Math.min(3, Number(nd.col)));
        let best = 0;
        for (let i = 1; i < pageX.length; i++) {
          if (Math.abs(Number(nd.x || 0) - pageX[i]) < Math.abs(Number(nd.x || 0) - pageX[best])) best = i;
        }
        return best;
      };
      const channelGroups = pageLabels.map((label, ci) => ({
        label, nodes: (nodeList || []).filter((nd) => nd && columnOf(nd) === ci),
      }));

      return h("div", { className: "rdp-canvas-card" },
        h("div", {
          id: "rdp-canvas-scroll",
          className: "rdp-canvas-viewport" + (isPanning ? " is-panning" : ""),
          onWheel: onCanvasWheel,
          onPointerDown: onCanvasPointerDown,
          onPointerMove: onCanvasPointerMove,
          onPointerUp: endCanvasPan,
          onPointerCancel: endCanvasPan,
          onLostPointerCapture: endCanvasPan,
        },
          h("svg", {
            className: "rdp-svg",
            viewBox: "0 0 980 520",
            role: "group",
            tabIndex: 0,
            "aria-label": "科研拓扑画布。Tab 浏览节点，Enter 或空格选择节点；加号、减号缩放，0 复位。",
            onKeyDown: onCanvasKeyDown,
          },
            h("defs", null,
              h("filter", { id: "rdp-node-shadow", x: "-10%", y: "-15%", width: "120%", height: "135%" },
                h("feDropShadow", { dx: 0, dy: 1, stdDeviation: 1.4, floodColor: "#000000", floodOpacity: 0.10 })),
              h("clipPath", { id: "rdp-clip-title" },
                h("rect", { x: 28, y: 6, width: NODE_W - 102, height: 26 })),
              h("clipPath", { id: "rdp-clip-sub" },
                h("rect", { x: 11, y: 34, width: NODE_W - 22, height: 26 }))),

            h("g", { className: "rdp-svg-stage", transform: stageTransform },
              [
                { x: 118, t: "输入源" },
                { x: 342, t: "派工" },
                { x: 590, t: "任务" },
                { x: 848, t: "裁决" },
              ].map((col, ci) => h("text", {
                key: "colhdr:" + ci,
                x: col.x,
                y: 28,
                textAnchor: "middle",
                fontSize: 11.4,
                fontWeight: 600,
                fill: "var(--v4-ink-3)",
              }, col.t)),

              edgeList.map((ed) => {
                const fn = nodeById.get(ed.from);
                const tn = nodeById.get(ed.to);
                const d = cubicEdgePath(fn, tn);
                if (!d) return null;
                const isWorkingEdge = ed.status === "working";
                return h("g", { key: ed.id, className: "rdp-edge-wrap" },
                  h("path", {
                    d,
                    className: "rdp-edge st-" + (ed.status || "ready"),
                  }),
                  isWorkingEdge && !reduceMotion ? h("circle", {
                    r: 2.4,
                    className: "rdp-edge-pulse",
                  }, h("animateMotion", {
                    dur: "1.6s",
                    repeatCount: "indefinite",
                    path: d,
                  })) : null);
              }),

              nodeList.map((nd) => {
                const nx = Number(nd.x || 0) - NODE_W / 2;
                const ny = Number(nd.y || 0) - NODE_H / 2;
                const tone = nodeTone(nd);
                const isSel = selectedNode && selectedNode.id === nd.id;
                const elapsed = nd.status === "working" ? formatElapsed(nd.startedAt, null) : "";
                const rawBadge = elapsed ? (nd.badge + " · " + elapsed) : (nd.badge || "");
                const badgeText = truncSvgText(rawBadge, 14);

                return h("g", {
                  key: nd.id,
                  transform: "translate(" + nx + "," + ny + ")",
                  className: "rdp-gnode tone-" + tone + (isSel ? " is-selected" : ""),
                  role: "button",
                  tabIndex: 0,
                  "aria-pressed": isSel ? "true" : "false",
                  "aria-label": nodeAccessibleLabel(nd, badgeText, isSel),
                  "data-node-kind": nd.kind || "artifact",
                  "data-node-id": nd.id,
                  onClick: () => onSelectNode(nd.id),
                  onKeyDown: (e) => onNodeKeyDown(nd.id, e),
                },
                  h("rect", {
                    className: "rdp-gnode-focus",
                    x: -4, y: -4, width: NODE_W + 8, height: NODE_H + 8, rx: 11, ry: 11,
                  }),
                  h("rect", {
                    className: "rdp-gnode-box",
                    x: 0, y: 0, width: NODE_W, height: NODE_H, rx: 8, ry: 8,
                    filter: "url(#rdp-node-shadow)",
                  }),
                  renderNodeKindGlyph(nd.kind),
                  h("g", { clipPath: "url(#rdp-clip-title)" },
                    h("text", {
                      x: 30, y: 25, fontSize: 13.2, fontWeight: 600,
                      fill: "var(--dsw-alias-label-primary,#141413)",
                    }, truncSvgText(nd.title, 13))),
                  badgeText ? h("text", {
                    x: NODE_W - 10, y: 23, textAnchor: "end",
                    fontSize: 11.2, fontWeight: 650,
                    style: { fontVariantNumeric: "tabular-nums" }, fill: "var(--rdp-node-accent,currentColor)",
                  }, badgeText) : null,
                  h("g", { clipPath: "url(#rdp-clip-sub)" },
                    h("text", {
                      x: 12, y: 48, fontSize: 11.8,
                      fill: "var(--v4-ink-3)",
                    }, truncSvgText(nd.subtitle || "", 24))),
                  isSel ? h("text", {
                    x: 12, y: 61, fontSize: 9.5, fontWeight: 650,
                    className: "rdp-gnode-sel",
                  }, "当前选中") : null);
              })))),

        // 窄屏：不用缩略 SVG，按输入源/派工/任务/裁决四段纵向列条目，保住键盘可达与可读字号。
        h("div", { className: "rdp-channel-list", "aria-label": "科研拓扑通道" },
          channelGroups.map((group, gi) => h("section", { className: "rdp-channel-group", key: "channel:" + gi },
            h("div", { className: "rdp-channel-hd" },
              h("span", { className: "rdp-channel-code rdp-num" }, "0" + (gi + 1)),
              h("span", null, group.label),
              h("span", { className: "rdp-channel-count rdp-num" }, group.nodes.length + (gi === 2 ? " 个席位" : " 条"))),
            group.nodes.length === 0
              ? h("div", { className: "rdp-channel-empty" }, "暂无节点")
              : group.nodes.map((nd) => {
                const isSel = selectedNode && selectedNode.id === nd.id;
                const elapsed = nd.status === "working" ? formatElapsed(nd.startedAt, null) : "";
                const badge = elapsed ? (nd.badge + " · " + elapsed) : (nd.badge || STATUS_LABEL[nd.status] || "");
                return h("button", {
                  type: "button", key: "chn:" + nd.id,
                  className: "rdp-channel-node tone-" + nodeTone(nd) + (isSel ? " is-selected" : ""),
                  "aria-pressed": isSel ? "true" : "false",
                  "data-channel-node": nd.id,
                  onClick: () => onSelectNode(nd.id),
                  onKeyDown: (e) => onNodeKeyDown(nd.id, e),
                },
                  h("span", { className: "rdp-channel-main" },
                    h("strong", { className: "rdp-channel-title" }, nd.title || "未命名节点"),
                    h("span", { className: "rdp-channel-sub" }, nd.subtitle || "")),
                  h("span", { className: "rdp-channel-badge" }, badge));
              })))),

        h("div", { className: "rdp-canvas-legend" },
          h("div", { className: "rdp-canvas-col-pager", role: "group", "aria-label": "按列查看拓扑" },
            pageLabels.map((label, pi) => h("button", {
              type: "button", key: "colpage:" + pi, className: "rdp-col-page",
              onClick: () => jumpToColumn(pi),
            }, label))),
          h("div", { className: "rdp-zoom-bar", role: "toolbar", "aria-label": "拓扑画布缩放控制" },
            h("button", {
              type: "button", className: "rdp-zoom-btn", "data-zoom-act": "out",
              "aria-label": "缩小拓扑画布", title: "缩小（画布聚焦时按 -）",
              disabled: zoomVal <= ZOOM_MIN, onClick: () => stepZoom(-ZOOM_STEP),
            }, ICO.minus(12)),
            h("span", { className: "rdp-zoom-pct rdp-num", "aria-live": "polite" }, zoomPct),
            h("button", {
              type: "button", className: "rdp-zoom-btn", "data-zoom-act": "in",
              "aria-label": "放大拓扑画布", title: "放大（画布聚焦时按 +）",
              disabled: zoomVal >= ZOOM_MAX, onClick: () => stepZoom(ZOOM_STEP),
            }, ICO.plus(12)),
            h("button", {
              type: "button", className: "rdp-zoom-btn", "data-zoom-act": "reset",
              title: "重置缩放与平移（画布聚焦时按 0）", onClick: resetViewport,
            }, ICO.resetView(12), "重置视图"))));
    }

    return TopologyCanvas;
}
