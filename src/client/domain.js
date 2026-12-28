// 领域规则：设置字段反射、执行者/模型目录、思考强度、评审票、拓扑标签。
// 仅保留原有缓存状态（EXTRA_MODELS / LIVE_GROUPS）；渲染与宿主访问在调用方。
export function createDomain({ diag, bridge, notifyWatchers, lifecycle }) {
    const gate = lifecycle || { token: () => 0, current: () => true };
    let USED_REFS = false;
    function propsFromSchema(schema) {
      if (!schema || typeof schema !== "object") return null;
      const refs = Array.isArray(schema.refs) ? null : schema.refs;
      if (refs && typeof refs === "object" && schema.uid !== undefined) {
        USED_REFS = true;
        const root = refs[String(schema.uid)] || refs[schema.uid];
        const dict = root && typeof root.dict === "object" ? root.dict : null;
        if (!dict) return null;
        const out = {};
        for (const key of Object.keys(dict)) {
          const sub = (refs[String(dict[key])] || refs[dict[key]]) || {};
          out[key] = sub.meta || {};
        }
        return out;
      }
      if (schema.properties && typeof schema.properties === "object") return schema.properties;
      return null;
    }

    const KNOWN_KEYS = [
      "repoRoot",
      "seatsFile",
      "scoutCommand",
      "scoutModel",
      "scoutEffort",
      "divergeCommand",
      "divergeModel",
      "divergeEffort",
      "divergeCount",
      "divergeUseDeadEnds",
      "reviewVotes",
      "noveltyCommand",
      "noveltyModel",
      "noveltyEffort",
      "executorCatalog",
      "executorStatus",
      "otherStages",
      "stageOpinions",
    ];

    const LABELS = {
      repoRoot: "项目文件夹",
      seatsFile: "座位表路径",
      scoutCommand: "文献调研工具",
      scoutModel: "文献调研模型",
      scoutEffort: "文献调研思考强度",
      divergeCommand: "想法发散工具",
      divergeModel: "想法发散模型",
      divergeEffort: "想法发散思考强度",
      divergeCount: "单轮默认条数",
      divergeUseDeadEnds: "历史死胡同过滤",
      reviewVotes: "评审票",
      noveltyCommand: "前置查重工具",
      noveltyModel: "前置查重模型",
      noveltyEffort: "前置查重思考强度",
    };

    function fieldsOf(desc) {
      const props = propsFromSchema(desc && desc.schema);
      let keys;
      if (props) {
        keys = Object.keys(props);
      } else {
        const valKeys = Object.keys((desc && desc.value) || {});
        const seen = new Set();
        keys = [];
        for (const k of KNOWN_KEYS.concat(valKeys)) {
          if (k && !seen.has(k)) {
            seen.add(k);
            keys.push(k);
          }
        }
      }
      if (!diag.fieldKeys) diag.fieldKeys = keys.slice(0, 20);
      if (!diag.fieldSource) diag.fieldSource = props ? (USED_REFS ? "schema.refs" : "schema.properties") : "value+known keys";
      return keys.map((k) => {
        const meta = (props && props[k]) || {};
        return {
          key: k,
          title: meta.title || LABELS[k] || k,
          description: meta.description || "",
          default: meta.default,
        };
      });
    }

    const FALLBACK_FIELDS = [
      { key: "repoRoot", title: "项目文件夹", description: "科研项目文件夹路径", default: "" },
      { key: "scoutCommand", title: "文献调研工具", description: "文献调研执行工具", default: "" },
      { key: "scoutModel", title: "文献调研模型", description: "文献调研模型", default: "" },
      { key: "scoutEffort", title: "文献调研思考强度", description: "文献调研思考强度", default: "" },
      { key: "divergeCommand", title: "想法发散工具", description: "想法发散执行工具", default: "" },
      { key: "divergeModel", title: "想法发散模型", description: "想法发散模型", default: "" },
      { key: "divergeEffort", title: "想法发散思考强度", description: "想法发散思考强度", default: "" },
      { key: "divergeCount", title: "单轮默认条数", description: "每次发散默认条数", default: "" },
      { key: "divergeUseDeadEnds", title: "历史死胡同过滤", description: "是否挂载历史已证伪方向", default: "" },
      { key: "reviewVotes", title: "评审票", description: "几票对应几位评审员", default: "" },
      { key: "noveltyCommand", title: "前置查重工具", description: "前置查重执行工具", default: "" },
      { key: "noveltyModel", title: "前置查重模型", description: "前置查重模型", default: "" },
      { key: "noveltyEffort", title: "前置查重思考强度", description: "前置查重思考强度", default: "" },
    ];

    const SEATS_HINT = "保存后，以上四环节工具与模型阵容将自动同步至所选项目的本地配置，桌面端与命令行即刻共享生效，且不会覆盖手写的底层启动参数。";
    const STAGE_SEATS = ["codex", "claude", "dsh", "agy", "kimi"];
    const REVIEW_SEATS = STAGE_SEATS;
    const DIVERGE_SEATS = STAGE_SEATS;
    const SEAT_LABELS = {
      codex: "codex · Codex CLI",
      claude: "claude · Claude Code",
      dsh: "dsh · DeepSeek Harness",
      agy: "agy · Antigravity",
      kimi: "kimi · Kimi Code",
    };
    const SEAT_COLORS = {
      codex: "#10b981",
      claude: "#c96442",
      dsh: "#3b82f6",
      agy: "#6366f1",
      kimi: "#0d9488",
    };
    const DIM_LABELS = {
      novelty: "新意",
      feasibility: "可行性",
      baseline_fit: "基线契合",
      impl_cost: "轻量省算力",
      expected_gain: "预期提升",
    };

    function statusOf(value) {
      const raw = String((value && value.executorStatus) || "");
      const out = {};
      for (const row of raw.split(";")) {
        const i = row.indexOf(":");
        if (i < 0) continue;
        const exec = row.slice(0, i).trim();
        const flag = row.slice(i + 1).trim();
        if (!exec || !flag) continue;
        out[exec] = flag === "1" || flag.toLowerCase() === "true";
      }
      return out;
    }

    function seatOptionLabel(exec, statusMap) {
      if (exec === "api") return "api · 旧配置兼容项（建议切换）";
      if (exec === "gemini") return "gemini · 旧版兼容项（建议切换至 agy）";
      const base = SEAT_LABELS[exec] || exec;
      if (statusMap && Object.prototype.hasOwnProperty.call(statusMap, exec) && statusMap[exec] === false) {
        return base + "（未检测到命令）";
      }
      return base;
    }

    function seatStateTone(exec, statusMap) {
      if (!exec) return "idle";
      if (exec === "api" || exec === "gemini") return "warning";
      if (statusMap && Object.prototype.hasOwnProperty.call(statusMap, exec) && statusMap[exec] === false) {
        return "idle";
      }
      return "done";
    }

    function buildExecOptions(curExec, statusMap, emptyLabel) {
      const opts = [];
      if (emptyLabel) opts.push({ value: "", label: emptyLabel, state: "idle" });
      for (const exec of STAGE_SEATS) {
        opts.push({
          value: exec,
          label: seatOptionLabel(exec, statusMap),
          state: seatStateTone(exec, statusMap),
        });
      }
      if (curExec && curExec !== "subagent" && !STAGE_SEATS.includes(curExec)) {
        opts.push({
          value: curExec,
          label: seatOptionLabel(curExec, statusMap),
          state: seatStateTone(curExec, statusMap),
        });
      }
      return opts;
    }

    let EXTRA_MODELS = null;
    function readModelDirectories(ctx) {
      if (EXTRA_MODELS !== null && Object.keys(EXTRA_MODELS).length > 0) return EXTRA_MODELS;
      try {
        const svc = ctx && ctx.get ? ctx.get("modelDirectories") : null;
        if (!svc) { EXTRA_MODELS = {}; return EXTRA_MODELS; }
        const snap = typeof svc.getSnapshot === "function" ? svc.getSnapshot() : svc;
        const out = {};
        const push = (exec, model) => {
          if (!exec || !model) return;
          out[exec] = out[exec] || [];
          if (!out[exec].includes(model)) out[exec].push(model);
        };
        const walk = (node, depth) => {
          if (!node || depth > 4) return;
          if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
          if (typeof node !== "object") return;
          const prov = node.provider || node.providerId || node.id;
          if (prov && Array.isArray(node.models)) {
            node.models.forEach((m) => push(String(prov), String(m.id || m.model || m.name || "")));
          }
          Object.values(node).forEach((v) => { if (v && typeof v === "object") walk(v, depth + 1); });
        };
        walk(snap, 0);
        EXTRA_MODELS = out;
        try { diag.modelDirsKeys = Object.keys(out).slice(0, 10); } catch { /* 忽略 */ }
        return out;
      } catch (e) {
        try { diag.modelDirsError = String((e && e.message) || e); } catch { /* 忽略 */ }
        EXTRA_MODELS = {};
        return EXTRA_MODELS;
      }
    }

    function catalogOf(value) {
      const raw = String((value && value.executorCatalog) || "");
      return raw.split(";").map((row) => {
        const i = row.indexOf(":");
        if (i < 0) return null;
        const exec = row.slice(0, i).trim();
        const models = row.slice(i + 1).split("|").map((x) => x.trim()).filter(Boolean);
        return exec ? { exec, models } : null;
      }).filter(Boolean);
    }

    function mergeCatalog(base, extra) {
      if (!extra) return base;
      const byExec = new Map(base.map((c) => [c.exec, { exec: c.exec, models: c.models.slice() }]));
      for (const [exec, models] of Object.entries(extra)) {
        const row = byExec.get(exec);
        if (!row) { byExec.set(exec, { exec: exec, models: models.slice() }); continue; }
        for (const m of models) if (!row.models.includes(m)) row.models.push(m);
      }
      return [...byExec.values()];
    }

    function mergeCatalogRows(primary, fallback) {
      const byExec = new Map();
      for (const row of primary || []) {
        if (!row || !row.exec) continue;
        byExec.set(row.exec, { exec: row.exec, models: (row.models || []).slice() });
      }
      for (const row of fallback || []) {
        if (!row || !row.exec) continue;
        const cur = byExec.get(row.exec);
        if (!cur) {
          byExec.set(row.exec, { exec: row.exec, models: (row.models || []).slice() });
          continue;
        }
        for (const m of row.models || []) {
          if (m && !cur.models.includes(m)) cur.models.push(m);
        }
      }
      return [...byExec.values()];
    }

    function isBackendOutdated(desc) {
      if (bridge.swarmRouteMissing()) return true;
      if (bridge.bridgeSnapshot() && bridge.bridgeSnapshot().version) {
        if (/^(?:1\.|2\.[01]\.|2\.2\.0(?:$|-))/.test(bridge.bridgeSnapshot().version)) return true;
        return !(bridge.bridgeSnapshot().catalog || "").split(";").some((r) => r.trim().startsWith("agy:"));
      }
      const props = propsFromSchema(desc && desc.schema);
      if (!props) return false;
      if (
        !Object.prototype.hasOwnProperty.call(props, "executorStatus")
        || !Object.prototype.hasOwnProperty.call(props, "scoutCommand")
        || !Object.prototype.hasOwnProperty.call(props, "noveltyCommand")
      ) {
        return true;
      }
      const defCat = props.executorCatalog && typeof props.executorCatalog.default === "string"
        ? props.executorCatalog.default
        : "";
      return Boolean(defCat && !defCat.split(";").some((r) => r.trim().startsWith("agy:")));
    }

    function effectiveStatusOf(value, schemaProps) {
      const schemaDefault = schemaProps
        && schemaProps.executorStatus
        && typeof schemaProps.executorStatus.default === "string"
        ? schemaProps.executorStatus.default
        : "";
      const fromSchema = statusOf({ executorStatus: schemaDefault });
      const fromValue = statusOf(value);
      const fromBridge = bridge.bridgeSnapshot() && bridge.bridgeSnapshot().status
        ? statusOf({ executorStatus: bridge.bridgeSnapshot().status })
        : {};
      return { ...fromSchema, ...fromValue, ...fromBridge };
    }

    let LIVE_GROUPS = null;
    let LIVE_CATALOG = null;

    function groupsToCatalog(groups) {
      const ids = [];
      for (const g of groups || []) {
        const prov = String((g && (g.id || g.name)) || "").trim();
        const ms = (g && Array.isArray(g.models)) ? g.models : [];
        for (const m of ms) {
          const mid = String((m && (m.id || m.name)) || "").trim();
          if (!prov || !mid) continue;
          const full = mid.indexOf(prov + "/") === 0 ? mid : (prov + "/" + mid);
          if (!ids.includes(full)) ids.push(full);
        }
      }
      return ids;
    }

    function setLiveGroups(groups, token = gate.token()) {
      if (!gate.current(token)) return false;
      LIVE_GROUPS = groups;
      const ids = groupsToCatalog(groups);
      LIVE_CATALOG = ids.length ? { dsh: ids.slice() } : null;
      notifyWatchers(token);
      return true;
    }

    function panelCatalog(value, ctx, schemaProps) {
      const schemaDefault = schemaProps
        && schemaProps.executorCatalog
        && typeof schemaProps.executorCatalog.default === "string"
        ? schemaProps.executorCatalog.default
        : "";
      const bridgeRows = bridge.bridgeSnapshot() && bridge.bridgeSnapshot().catalog
        ? catalogOf({ executorCatalog: bridge.bridgeSnapshot().catalog })
        : [];
      const valueRows = catalogOf(value);
      const schemaRows = schemaDefault ? catalogOf({ executorCatalog: schemaDefault }) : [];
      const layeredRows = mergeCatalogRows(bridgeRows, mergeCatalogRows(valueRows, schemaRows));
      const base = mergeCatalog(layeredRows, readModelDirectories(ctx))
        .filter((c) => c.exec !== "subagent" && c.exec !== "api");
      if (!LIVE_CATALOG) return base;
      const out = base.filter((c) => !Object.prototype.hasOwnProperty.call(LIVE_CATALOG, c.exec));
      for (const [exec, models] of Object.entries(LIVE_CATALOG)) {
        if (models.length) out.push({ exec, models: models.slice() });
      }
      return out;
    }

    const EFFORT_LEVELS = ["low", "medium", "high", "xhigh"];
    const EFFORT_TRAIL_RE = /@(minimal|min|low|medium|high|xhigh|extra-high|extra_high|max)$/i;

    function normalizeEffort(raw) {
      const s = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
      if (!s || s === "default" || s === "__default__" || s === "auto" || s === "none") return "";
      if (s === "minimal" || s === "min") return "low";
      if (s === "extra-high" || s === "extra_high") return "xhigh";
      return ["low", "medium", "high", "xhigh", "max"].includes(s) ? s : "";
    }

    function embeddedModelEffort(modelName) {
      const clean = String(modelName === undefined || modelName === null ? "" : modelName)
        .trim()
        .replace(/-from-.*$/, "")
        .replace(/-explicit$/, "")
        .replace(/-manual-attested$/, "")
        .replace(/^(?:dsh:)?.*\//, "")
        .replace(/^dsh:/, "")
        .toLowerCase();
      if (!clean) return "";
      const m = clean.match(/(?:^|[-_:])(low|medium|high|xhigh|max)$/);
      if (m && m[1]) return m[1];
      if (/(?:^|[-_/:])(thinking|reasoner)(?:$|[-_/:])/.test(clean) || /(?:^|-)r1(?:$|-)/.test(clean)) {
        return "thinking";
      }
      return "";
    }

    function seatSupportsEffort(exec) {
      const id = String(exec || "").trim().toLowerCase();
      if (!id) return false;
      if (bridge.bridgeSnapshot() && bridge.bridgeSnapshot().effortCapabilities && Object.prototype.hasOwnProperty.call(bridge.bridgeSnapshot().effortCapabilities, id)) {
        return Boolean(bridge.bridgeSnapshot().effortCapabilities[id]);
      }
      return id === "codex" || id === "claude" || id === "agy" || id === "dsh";
    }

    function seatEffortLevels(exec, curVal) {
      const id = String(exec || "").trim().toLowerCase();
      let base;
      if (
        bridge.bridgeSnapshot()
        && bridge.bridgeSnapshot().effortLevels
        && Array.isArray(bridge.bridgeSnapshot().effortLevels[id])
        && bridge.bridgeSnapshot().effortLevels[id].length > 0
      ) {
        base = bridge.bridgeSnapshot().effortLevels[id].slice();
      } else if (id === "claude") {
        base = ["low", "medium", "high", "max"];
      } else if (id === "dsh") {
        base = EFFORT_LEVELS.concat(["max"]);
      } else {
        base = EFFORT_LEVELS.slice();
      }
      if (curVal && !base.includes(curVal)) base.push(curVal);
      return base;
    }

    function splitModelEffortSuffix(rawTail) {
      const s = String(rawTail || "").trim();
      const m = s.match(EFFORT_TRAIL_RE);
      if (!m) return { model: s, effort: "" };
      return { model: s.slice(0, m.index).trim(), effort: normalizeEffort(m[1]) };
    }

    function parseVoteRows(raw) {
      const text = String(raw || "").trim();
      if (!text) return [];
      return text.split(",").map((t) => t.trim()).filter(Boolean).map((t) => {
        const i = t.indexOf(":");
        if (i < 0) {
          const sp = splitModelEffortSuffix(t);
          return { executor: sp.model, model: "", effort: sp.effort };
        }
        const executor = t.slice(0, i).trim();
        const sp = splitModelEffortSuffix(t.slice(i + 1));
        return {
          executor,
          model: sp.model,
          effort: embeddedModelEffort(sp.model) ? "" : sp.effort,
        };
      }).filter((r) => Boolean(r.executor));
    }

    function voteRows(value) {
      return parseVoteRows(value && value.reviewVotes);
    }

    function voteString(rows) {
      if (!rows || rows.length === 0) return "";
      return rows.map((r) => {
        const mdl = String(r.model || "").trim();
        const eff = embeddedModelEffort(mdl) ? "" : normalizeEffort(r.effort);
        return r.executor + ":" + mdl + (eff ? ("@" + eff) : "");
      }).join(",");
    }

    function groupedModels(exec, cat) {
      if (!exec) return [{ label: "", items: [] }];
      const flat = (cat.find((c) => c.exec === exec) || { models: [] }).models;
      if (LIVE_GROUPS && exec === "dsh") {
        const out = [];
        for (const g of LIVE_GROUPS) {
          const prov = String((g && (g.id || g.name)) || "").trim();
          const label = String((g && g.name) || prov).trim();
          const ms = (g && Array.isArray(g.models)) ? g.models : [];
          const items = ms.map((m) => {
            const rawId = String((m && (m.id || m.name)) || "").trim();
            const fullVal = rawId.indexOf(prov + "/") === 0 ? rawId : (prov + "/" + rawId);
            return {
              value: rawId ? fullVal : "",
              label: String((m && m.name) || rawId || "").trim(),
            };
          }).filter((x) => x.value && x.label && x.label !== "undefined");
          if (prov && items.length) out.push({ label, items });
        }
        if (out.length) return out;
      }
      return [{ label: "", items: flat.map((m) => ({ value: m, label: m })) }];
    }

    function defaultModelLabel(exec, cat, fallback) {
      if (!exec) return fallback;
      for (const g of groupedModels(exec, cat)) {
        for (const it of g.items) {
          if (/kimi-k3/i.test(it.label)) return fallback;
          return "默认（" + it.label + "）";
        }
      }
      return fallback;
    }

    function flattenGroups(groups) {
      const items = [];
      for (const g of groups || []) {
        for (const it of (g && g.items) || []) items.push(it);
      }
      return items;
    }

    function modelMatch(it, needle) {
      const q = String(needle || "").trim().toLowerCase();
      if (!q) return true;
      const hay = (String(it.label || "") + " " + String(it.value || "")).toLowerCase();
      let i = 0;
      for (const ch of hay) {
        if (ch === q[i]) i += 1;
        if (i >= q.length) return true;
      }
      return false;
    }

    function filteredGroups(groups, q) {
      if (!String(q || "").trim()) return groups;
      const out = [];
      for (const g of groups || []) {
        const items = (g.items || []).filter((it) => modelMatch(it, q));
        if (items.length) out.push({ label: g.label, items });
      }
      return out;
    }

    const DEFAULT_MODEL_OPTION = {
      value: "",
      label: "默认模型",
      isDefault: true,
    };

    function buildMenuView(groups, q) {
      const rawQ = String(q || "").trim();
      const allPreset = flattenGroups(groups);
      if (!rawQ) {
        const sections = [{ label: "", items: [DEFAULT_MODEL_OPTION] }];
        for (const g of groups || []) {
          if (g && Array.isArray(g.items) && g.items.length > 0) {
            sections.push({ label: g.label || "", items: g.items });
          }
        }
        return {
          sections,
          items: flattenGroups(sections),
          rawQ: "",
          presetCount: allPreset.length,
        };
      }
      const sections = filteredGroups(groups, rawQ).slice();
      const exactExists = allPreset.some((it) => it.value === rawQ);
      if (!exactExists) {
        sections.push({
          label: "",
          items: [{ value: rawQ, label: "使用自定义模型：" + rawQ, isCustom: true }],
        });
      }
      return {
        sections,
        items: flattenGroups(sections),
        rawQ,
        presetCount: allPreset.length,
      };
    }

    function menuProps(state, key, groups, value, onPick) {
      const { menu, setMenu } = state;
      const open = menu.key === key;
      const q = open ? String(menu.q || "") : "";
      const curVal = String(value === undefined || value === null ? "" : value);
      const items = buildMenuView(groups, q).items;
      const idxOf = (v) => {
        for (let i = 0; i < items.length; i++) if (items[i].value === v) return i;
        return -1;
      };
      const hi0 = Math.max(0, idxOf(curVal));
      return {
        open,
        q,
        showSearch: true,
        hi: open ? Math.min(Math.max(0, menu.hi || 0), Math.max(0, items.length - 1)) : hi0,
        onOpen: () => setMenu({ key, hi: hi0, q: "" }),
        onClose: () => setMenu({ key: null, hi: 0, q: "" }),
        onHover: (i) => setMenu({ key, hi: i, q }),
        onQuery: (v) => {
          const next = buildMenuView(groups, v).items;
          const at = curVal ? next.findIndex((it) => it.value === curVal) : -1;
          setMenu({ key, q: v, hi: at >= 0 ? at : 0 });
        },
        onMove: (d) => {
          const n = items.length;
          if (!n) return;
          const base = open ? (menu.hi || 0) : hi0;
          setMenu({ key, q, hi: ((base + d) % n + n) % n });
        },
        onPick: (v) => { setMenu({ key: null, hi: 0, q: "" }); onPick(v); },
      };
    }

    // ── DSH 定制工具下拉框（彻底替代 Windows 原生丑灰框 <select>，支持 Prim.Menu 与离线 listbox 兜底）──
    const EXEC_EMPTY_ID = "__default__";


    const NODE_W = 204;
    const NODE_H = 66;
    const ZOOM_MIN = 0.65;
    const ZOOM_MAX = 1.65;
    const ZOOM_STEP = 0.15;

    function clampZoom(z) {
      const n = Number(z);
      if (!Number.isFinite(n)) return 1;
      return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n)) * 100) / 100;
    }

    function cubicEdgePath(fromNode, toNode) {
      if (!fromNode || !toNode) return "";
      const x1 = Number(fromNode.x || 0) + NODE_W / 2 - 4;
      const y1 = Number(fromNode.y || 0);
      const x2 = Number(toNode.x || 0) - NODE_W / 2 + 4;
      const y2 = Number(toNode.y || 0);
      const dx = Math.max(48, Math.abs(x2 - x1) * 0.48);
      return "M " + x1 + " " + y1 + " C " + (x1 + dx) + " " + y1 + ", " + (x2 - dx) + " " + y2 + ", " + x2 + " " + y2;
    }

    function nodeAccentColor(node) {
      if (!node) return "#73726c";
      if (node.status === "working") return "#c96442";
      if (node.status === "failed") return "#dc2626";
      if (node.seat && SEAT_COLORS[node.seat]) return SEAT_COLORS[node.seat];
      if (node.kind === "hub") return "#c96442";
      if (node.kind === "gate") return node.status === "done" ? "#059669" : "#d97706";
      if (node.kind === "artifact" || node.kind === "input") return "#5e5d59";
      return "#73726c";
    }


    function truncSvgText(str, maxLen) {
      const s = String(str || "").trim();
      if (s.length <= maxLen) return s;
      return s.slice(0, Math.max(1, maxLen - 1)) + "…";
    }

    function humanIdeaCode(ideaId) {
      const raw = String(ideaId || "").trim();
      if (!raw) return "当前方案";
      const m = raw.match(/^idea[_-]?0*(\d+)$/i);
      if (m) return "方案 " + m[1];
      return raw.replace(/\.md$/i, "").replace(/[_-]+/g, " ");
    }

    function cleanIdeaTitle(ideaId, title) {
      let t = String(title || "").trim();
      if (!t) return "";
      if (ideaId) {
        const esc = String(ideaId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        t = t.replace(new RegExp("^" + esc + "\\s*[:：—–-]\\s*", "i"), "").trim();
        if (t.toLowerCase() === String(ideaId).toLowerCase()) return "";
      }
      t = t.replace(/^idea[_-]?0*\d+\s*[:：—–-]\s*/i, "").trim();
      return t;
    }

    function humanIdeaLabel(ideaId, title, maxLen) {
      const clean = cleanIdeaTitle(ideaId, title);
      if (clean) return maxLen ? truncSvgText(clean, maxLen) : clean;
      return humanIdeaCode(ideaId);
    }

    function formatElapsed(startedAt, durationMs) {
      if (Number.isFinite(durationMs) && durationMs > 0) {
        const sec = Math.max(1, Math.round(durationMs / 1000));
        return sec >= 60 ? (Math.floor(sec / 60) + "m" + (sec % 60) + "s") : (sec + "s");
      }
      if (startedAt && Number(startedAt) > 0) {
        const sec = Math.max(1, Math.floor((Date.now() - Number(startedAt)) / 1000));
        return sec >= 60 ? (Math.floor(sec / 60) + "m" + (sec % 60) + "s") : (sec + "s");
      }
      return "";
    }

  return {
    propsFromSchema, fieldsOf, readModelDirectories, catalogOf, mergeCatalog, mergeCatalogRows,
    statusOf, seatOptionLabel, seatStateTone, buildExecOptions,
    isBackendOutdated, effectiveStatusOf, groupsToCatalog, setLiveGroups, panelCatalog,
    liveGroups: () => LIVE_GROUPS,
    resetLiveCatalog: () => { LIVE_GROUPS = null; LIVE_CATALOG = null; },
    resetModelDirs: () => { EXTRA_MODELS = null; },
    normalizeEffort, embeddedModelEffort, seatSupportsEffort, seatEffortLevels, splitModelEffortSuffix,
    parseVoteRows, voteRows, voteString, groupedModels, defaultModelLabel, flattenGroups, modelMatch, filteredGroups, buildMenuView, menuProps,
    DEFAULT_MODEL_OPTION, EXEC_EMPTY_ID,
    FALLBACK_FIELDS, STAGE_SEATS, REVIEW_SEATS, DIVERGE_SEATS, SEAT_LABELS, SEAT_COLORS, DIM_LABELS, SEATS_HINT,
    NODE_W, NODE_H, ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, clampZoom, cubicEdgePath, nodeAccentColor,
    truncSvgText, humanIdeaCode, cleanIdeaTitle, humanIdeaLabel, formatElapsed,
  };
}
