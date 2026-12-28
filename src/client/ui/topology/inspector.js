// 方向 A 检视层：右栏证据只对应裁决目标；底部抽屉只对应画布实际选中节点。
export function createTopologyInspector({ React, primitives, domain }) {
    const h = React.createElement;
    const { UiHelpTip, UiButton, ICO } = primitives;
    const { cleanIdeaTitle, humanIdeaCode, DIM_LABELS } = domain;
    const actionLabels = {
      init: "初始化课题骨架", pool: "汇总文献池", summary: "重算降序榜单",
      "run-brief": "启动多票盲审", "run-novelty": "发起前置查重",
    };

    function cleanLines(text, max) {
      return String(text || "").replace(/\r\n?/g, "\n").split("\n")
        .map((s) => s.trim().replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "")
          .replace(/[（(]\s*idea[_-]?\d+\s*[)）]/gi, "").replace(/\bidea[_-]?\d+\b/gi, "").replace(/`/g, "").trim())
        .filter(Boolean).slice(0, max);
    }

    function Drawer(props) {
      const { inspect, selectedNode, curIdeaId } = props;
      const title = inspect
        ? (cleanIdeaTitle(inspect.ideaId || curIdeaId, inspect.title || (selectedNode && selectedNode.title)) || humanIdeaCode(inspect.ideaId || curIdeaId))
        : "节点检视";
      const pushed = inspect && Array.isArray(inspect.pushedInputs) ? inspect.pushedInputs : [];
      const previewLines = inspect ? cleanLines(inspect.preview, 7) : [];
      const rows = inspect && Array.isArray(inspect.metaRows) ? inspect.metaRows : [];
      return h("aside", { className: "rdp-drawer rdp-bottom-drawer", "aria-label": "节点检视抽屉" },
        h("div", { className: "rdp-drawer-hd" },
          h("span", { className: "rdp-drawer-kicker" }, "节点检视"),
          h("strong", { className: "rdp-drawer-title", title }, title || "选择画布中的节点"),
          inspect && inspect.fileRel
            ? h("code", { className: "rdp-drawer-file rdp-num", title: inspect.fileRel }, inspect.fileRel)
            : null,
          inspect && inspect.sha ? h("code", { className: "rdp-drawer-sha rdp-num", title: inspect.sha }, "sha " + inspect.sha) : null),
        !inspect
          ? h("div", { className: "rdp-drawer-empty" }, "选择画布中的节点查看评分、证据与可执行动作")
          : h("div", { className: "rdp-drawer-grid" },
            h("section", { className: "rdp-drawer-col" },
              h("h5", null, "推式输入" + (pushed.length ? ("（" + pushed.length + "）") : "")),
              pushed.length === 0
                ? h("p", { className: "rdp-muted" }, "该节点没有单独推送的输入文件")
                : h("ul", { className: "rdp-file-list" }, pushed.map((inp, ii) => {
                  const label = typeof inp === "string" ? inp : (inp.label || ("输入 " + (ii + 1)));
                  const rel = typeof inp === "string" ? "" : (inp.rel || "");
                  const sha = typeof inp === "string" ? "" : (inp.sha || "");
                  return h("li", { key: "push:" + ii },
                    h("span", { className: "rdp-file-ico", "aria-hidden": "true" }, ICO.branch(12)),
                    h("span", { className: "rdp-file-label" }, label),
                    sha ? h("code", { className: "rdp-file-sha rdp-num" }, sha.slice(0, 12)) : null,
                    rel ? h("code", { className: "rdp-file-rel", title: rel }, rel) : null);
                }))),
            h("section", { className: "rdp-drawer-col rdp-drawer-preview-col" },
              h("h5", null, "已有摘要"),
              previewLines.length
                ? h("div", { className: "rdp-quote" }, previewLines.map((line, li) => h("p", { key: "pv:" + li }, line)))
                : h("p", { className: "rdp-muted" }, "暂无产出摘要或证据预览")),
            h("section", { className: "rdp-drawer-col" },
              h("h5", null, "证据与校验"),
              rows.length
                ? h("dl", { className: "rdp-kv rdp-drawer-kv" }, rows.map((pair, pi) => [
                  h("dt", { className: "rdp-kv-k", key: "k" + pi }, pair[0]),
                  h("dd", { className: "rdp-kv-v rdp-num", key: "v" + pi }, pair[1]),
                ]))
                : h("p", { className: "rdp-muted" }, inspect.kindLabel || "已载入节点证据"))));
    }

    function DimRadar({ dims }) {
      const keys = Object.keys(DIM_LABELS);
      if (!dims || keys.length === 0) return null;
      const SHORT = { novelty: "新意", feasibility: "可行", baseline_fit: "基线", impl_cost: "轻量", expected_gain: "提升" };
      const cx = 66, cy = 66, R = 40;
      const point = (value, radius) => {
        const angle = (-90 + value * 360 / keys.length) * Math.PI / 180;
        return [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
      };
      const poly = (radius) => keys.map((_, i) => point(i, radius).map((n) => n.toFixed(1)).join(",")).join(" ");
      const nums = keys.map((k) => { const n = Number(dims[k]); return Number.isFinite(n) ? Math.max(0, Math.min(5, n)) : 0; });
      const dataPts = nums.map((n, i) => point(i, R * Math.max(0.06, n / 5)).map((v) => v.toFixed(1)).join(","));
      return h("svg", { className: "rdp-radar-svg", viewBox: "0 0 132 132", role: "img", "aria-label": "五维评分雷达图：" + keys.map((k) => (SHORT[k] || DIM_LABELS[k]) + " " + (Number.isFinite(Number(dims[k])) ? Number(dims[k]) : 0) + "/5").join("，") },
        [0.2, 0.4, 0.6, 0.8, 1].map((f, i) => h("path", { key: "ring:" + i, className: "rdp-radar-ring", d: "M " + poly(R * f).split(" ").join(" L ") + " Z" })),
        keys.map((_, i) => { const p = point(i, R); return h("path", { key: "spoke:" + i, className: "rdp-radar-spoke", d: "M " + cx + " " + cy + " L " + p[0].toFixed(1) + " " + p[1].toFixed(1) }); }),
        h("path", { className: "rdp-radar-poly", d: "M " + dataPts.join(" L ") + " Z" }),
        nums.map((n, i) => h("circle", { key: "dot:" + i, className: "rdp-radar-dot", cx: point(i, R * Math.max(0.06, n / 5))[0].toFixed(1), cy: point(i, R * Math.max(0.06, n / 5))[1].toFixed(1), r: 2.6 })),
        keys.map((k, i) => {
          const p = point(i, R + 12);
          return h("text", { key: "label:" + i, className: "rdp-radar-lbl", x: p[0].toFixed(1), y: (p[1] + 3).toFixed(1), textAnchor: "middle" }, SHORT[k] || DIM_LABELS[k]);
        }));
    }

    function SideEvidence(props) {
      const { inspect, runAction, busyMsg, snap, nodeList } = props;
      if (!inspect) return null;
      const rows = Array.isArray(inspect.metaRows) ? inspect.metaRows : [];
      const actions = Array.isArray(inspect.actions) ? inspect.actions : [];
      const workers = (Array.isArray(nodeList) ? nodeList : []).filter((nd) => nd && nd.kind === "worker");
      return h("aside", { className: "rdp-drawer rdp-side-evidence", "aria-label": "裁决证据检视器" },
        h("div", { className: "rdp-evidence-scroll" },
          inspect.dims ? h("section", { className: "rdp-evidence-sec" },
            h("div", { className: "rdp-evidence-hd" },
              h("h4", { className: "rdp-evidence-cap" }, "五维评分",
                UiHelpTip("每维 1–5 分，总分 25 分；分数衡量候选本身，最终仍由人类拍板。", "评分规则")),
              h("span", { className: "rdp-evidence-sub" }, "1–5 均分")),
            h("div", { className: "rdp-radar-wrap" },
              h(DimRadar, { dims: inspect.dims }),
              h("div", { className: "rdp-dim-list" }, Object.keys(DIM_LABELS).map((dk) => {
                const val = inspect.dims[dk];
                const num = Number.isFinite(Number(val)) ? Number(val) : 0;
                const pct = Math.min(100, Math.max(0, (num / 5) * 100));
                const reason = inspect.dimReasons && inspect.dimReasons[dk] ? inspect.dimReasons[dk] : "";
                return h("div", { className: "rdp-dim-row", key: dk },
                  h("div", { className: "rdp-dim-top rdp-num" },
                    h("span", { className: "rdp-dim-label" }, DIM_LABELS[dk], reason ? UiHelpTip(reason, DIM_LABELS[dk] + "评分依据") : null),
                    h("strong", { className: "rdp-dim-val" }, num ? (num + "/5") : "—")),
                  h("div", { className: "rdp-dim-bar", role: "presentation" }, h("div", { className: "rdp-dim-fill", style: { width: pct + "%" } })),
                  reason ? h("div", { className: "rdp-dim-why" }, reason) : null);
              })))) : null,
          workers.length ? h("section", { className: "rdp-evidence-sec" },
            h("div", { className: "rdp-evidence-hd" },
              h("h4", { className: "rdp-evidence-cap" }, "评审票面"),
              h("span", { className: "rdp-evidence-sub" }, "总分 · 票面")),
            h("div", { className: "rdp-votes-list" }, workers.map((w) => {
              const badgeText = String(w.badge || "");
              const badgeScore = badgeText.match(/(\d+(?:\.\d+)?)\s*\/\s*25/);
              const badgeVerdict = badgeText.match(/\b(GO|REVISE|KILL)\b/i);
              const voteScore = w.score25 !== null && w.score25 !== undefined ? w.score25 : (badgeScore ? Number(badgeScore[1]) : null);
              const rawVerdict = String(w.verdict || (badgeVerdict ? badgeVerdict[1] : "")).toLowerCase();
              const running = w.status === "working";
              const tone = running ? "active" : (["go", "revise", "kill"].includes(rawVerdict) ? rawVerdict : "pending");
              const tag = running ? "运行中" : (rawVerdict ? rawVerdict.toUpperCase() : "待回传");
              return h("div", { className: "rdp-vote-row", key: w.id },
                h("div", { className: "rdp-vote-who" },
                  h("strong", null, w.title || "盲审席位"),
                  h("small", null, w.subtitle || "")),
                h("div", { className: "rdp-vote-right rdp-num" },
                  voteScore !== null ? h("span", { className: "rdp-vote-tot" }, h("strong", null, voteScore), "/25") : null,
                  h("span", { className: "rdp-vote-pill tone-" + tone }, tag)));
            }))) : null,
          rows.length ? h("section", { className: "rdp-evidence-sec" },
            h("h4", { className: "rdp-evidence-cap" }, "证据与校验"),
            h("dl", { className: "rdp-kv" }, rows.map((pair, pi) => [
              h("dt", { className: "rdp-kv-k", key: "k" + pi }, pair[0]),
              h("dd", { className: "rdp-kv-v rdp-num", key: "v" + pi }, pair[1]),
            ]))) : null,
          actions.length ? h("div", { className: "rdp-ev-act" }, actions.map((act) => UiButton({
            key: act, variant: "outline", size: "sm", disabled: !!busyMsg,
            onClick: () => runAction({ kind: act, topic: inspect.topic || (snap && snap.activeTopic) || "default", ideaId: inspect.ideaId || "" }, "正在执行 " + (actionLabels[act] || act) + "…"),
          }, actionLabels[act] || act))) : null));
    }

    function TopologyInspector(props) {
      return props.placement === "drawer" ? h(Drawer, props) : h(SideEvidence, props);
    }

    return TopologyInspector;
}
