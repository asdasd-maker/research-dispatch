// 执行工具、模型与思考强度选择器；菜单内容与交互状态由调用方传入，Prim 在渲染时动态读取。
export function createPickers({ React, getPrimitives, primitives, domain }) {
    const h = React.createElement;
    const { UiStateDot, ICO } = primitives;
    const {
      flattenGroups, buildMenuView, groupedModels, menuProps,
      embeddedModelEffort, normalizeEffort, seatSupportsEffort, seatEffortLevels, EXEC_EMPTY_ID,
    } = domain;

    function ExecPicker(props) {
      const Prim = getPrimitives();
      const p = props || {};
      const curVal = String(p.value === undefined || p.value === null ? "" : p.value);
      const options = Array.isArray(p.options) ? p.options : [];
      const disabled = Boolean(p.disabled);
      const open = Boolean(p.open);
      const hi = Number(p.hi || 0);
      const onOpen = p.onOpen;
      const onClose = p.onClose;
      const onMove = p.onMove;
      const onHover = p.onHover;
      const onPick = p.onPick;
      const ariaLabel = p.ariaLabel || "选择执行工具";

      const curOpt = options.find((o) => o.value === curVal) || options[0] || { value: curVal, label: curVal || "默认（按配置）", state: "idle" };
      const navKey = (e) => {
        const k = e && e.key;
        if (k === "ArrowDown" || k === "ArrowUp") {
          e.preventDefault();
          onMove(k === "ArrowDown" ? 1 : -1);
          return;
        }
        if (k === "Escape") {
          e.preventDefault();
          onClose();
          return;
        }
        if (k === "Enter" || k === " ") {
          e.preventDefault();
          if (open && options[hi]) onPick(options[hi].value);
          else if (!open) onOpen();
        }
      };

      const triggerBtn = h("button", {
        type: "button",
        disabled,
        "aria-label": ariaLabel,
        "aria-haspopup": "listbox",
        "aria-expanded": open ? "true" : "false",
        className: "rdp-pick-btn rdp-exec-btn" + (open ? " is-open" : ""),
        onClick: () => { if (!disabled) (open ? onClose() : onOpen()); },
        onKeyDown: navKey,
      },
        h("span", { className: "rdp-pick-lead" },
          curOpt.value ? UiStateDot({ state: curOpt.state || "done", size: 7 }) : null,
          h("span", { className: "rdp-pick-label" }, curOpt.label)),
        ICO.chevronDown(14, "rdp-pick-caret"));

      if (Prim && typeof Prim.Menu === "function") {
        const menuItems = options.map((o) => ({
          id: o.value === "" ? EXEC_EMPTY_ID : o.value,
          label: o.label,
          icon: o.value ? UiStateDot({ state: o.state || "done", size: 8 }) : undefined,
        }));
        return h("div", { className: "rdp-pick rdp-exec-pick" },
          h(Prim.Menu, {
            open,
            anchor: triggerBtn,
            items: menuItems,
            selectedId: curVal === "" ? EXEC_EMPTY_ID : curVal,
            onSelect: (pickedId) => {
              const nextVal = pickedId === EXEC_EMPTY_ID ? "" : String(pickedId || "");
              onPick(nextVal);
            },
            onClose,
            align: "start",
            side: "bottom",
            portal: true,
            dense: true,
            autoFocus: true,
            selection: "check",
          }));
      }

      let list = null;
      if (open) {
        list = h("div", {
          className: "rdp-menu rdp-exec-menu",
          role: "listbox",
          "aria-label": ariaLabel,
          onKeyDown: navKey,
        },
          options.map((o, idx) => {
            const sel = o.value === curVal;
            return h("button", {
              type: "button",
              key: "ex:" + (o.value || EXEC_EMPTY_ID),
              role: "option",
              "data-exec-val": o.value,
              "aria-selected": sel ? "true" : "false",
              className: "rdp-menu-item" + (idx === hi ? " is-hi" : "") + (sel ? " is-sel" : ""),
              onMouseEnter: () => onHover(idx),
              onClick: () => onPick(o.value),
              onKeyDown: navKey,
            },
              h("span", { className: "rdp-menu-lead" },
                o.value ? UiStateDot({ state: o.state || "done", size: 7 }) : null,
                h("span", { className: "rdp-menu-name" }, o.label)),
              sel ? h("span", { className: "rdp-menu-tick", "aria-hidden": "true" }, ICO.check(13)) : null);
          }));
      }

      return h("div", { className: "rdp-pick rdp-exec-pick" }, triggerBtn, list);
    }

    function execPickerNode(state, key, curExec, options, disabled, ariaLabel, onPick) {
      const { menu, setMenu } = state;
      const fullKey = "exec:" + key;
      const open = menu.key === fullKey;
      const curVal = String(curExec === undefined || curExec === null ? "" : curExec);
      const curIdx = Math.max(0, options.findIndex((o) => o.value === curVal));
      const hi = open ? Math.min(Math.max(0, menu.hi || 0), Math.max(0, options.length - 1)) : curIdx;
      return ExecPicker({
        value: curVal,
        options,
        disabled,
        ariaLabel,
        open,
        hi,
        onOpen: () => setMenu({ key: fullKey, hi: curIdx, q: "" }),
        onClose: () => setMenu({ key: null, hi: 0, q: "" }),
        onHover: (i) => setMenu({ key: fullKey, hi: i, q: "" }),
        onMove: (d) => {
          const n = options.length;
          if (!n) return;
          const base = open ? (menu.hi || 0) : curIdx;
          setMenu({ key: fullKey, hi: ((base + d) % n + n) % n, q: "" });
        },
        onPick: (v) => {
          setMenu({ key: null, hi: 0, q: "" });
          onPick(v);
        },
      });
    }

    function ModelPicker(props) {
      const { value, groups, disabled, placeholder, open, hi, q, onOpen, onClose, onMove, onHover, onPick, onQuery } = props;
      const curVal = String(value === undefined || value === null ? "" : value);
      const all = flattenGroups(groups);
      const cur = all.filter((x) => x.value === curVal)[0];
      const label = cur ? cur.label : (curVal || placeholder);
      const built = buildMenuView(groups, q);
      const view = built.sections;
      const items = built.items;
      const navKey = (e) => {
        const k = e && e.key;
        if (k === "ArrowDown" || k === "ArrowUp") { e.preventDefault(); onMove(k === "ArrowDown" ? 1 : -1); return; }
        if (k === "Escape") { e.preventDefault(); onClose(); return; }
        if (k === "Enter") {
          e.preventDefault();
          if (open && items[hi]) onPick(items[hi].value);
          else if (!open) onOpen();
        }
      };
      let list = null;
      if (open) {
        const rows = [];
        rows.push(h("div", { key: "__qwrap__", className: "rdp-search-box" },
          ICO.search(13, "rdp-search-ico"),
          h("input", {
            key: "__q__",
            className: "rdp-menu-search",
            type: "text",
            value: q === undefined ? "" : q,
            placeholder: "搜索已探测模型，或直接输入新模型名回车…",
            autoFocus: true,
            onChange: (e) => onQuery(e.target.value),
            onKeyDown: navKey,
          })));
        view.forEach((g, gi) => {
          rows.push(h("div", { className: "rdp-menu-sec", key: "sec:" + gi },
            g.label ? h("div", { className: "rdp-menu-cap" }, g.label) : null,
            g.items.map((it) => {
              const idx = items.indexOf(it);
              const sel = it.value === curVal && !it.isCustom;
              return h("button", {
                type: "button",
                key: (it.isDefault ? "__default__" : (it.isCustom ? "__custom__:" : "m:")) + it.value,
                className: "rdp-menu-item" + (idx === hi ? " is-hi" : "") + (sel ? " is-sel" : ""),
                role: "option",
                "aria-selected": sel ? "true" : "false",
                title: it.value || "使用工具自身默认模型",
                onMouseEnter: () => onHover(idx),
                onClick: () => onPick(it.value),
              },
                h("span", { className: "rdp-menu-name" }, it.label),
                sel ? h("span", { className: "rdp-menu-tick", "aria-hidden": "true" }, ICO.check(13)) : null);
            })));
        });
        if (!built.rawQ && built.presetCount === 0) {
          rows.push(h("div", { key: "__empty_hint__", className: "rdp-menu-empty" },
            "暂未探测到本地预设模型，可直接在上方输入框键入任意模型名回车选用"));
        }
        list = h("div", { className: "rdp-menu", role: "listbox" }, rows);
      }
      return h("div", { className: "rdp-pick" },
        h("button", {
          type: "button",
          disabled: !!disabled,
          className: "rdp-pick-btn" + (open ? " is-open" : ""),
          "aria-haspopup": "listbox",
          "aria-expanded": open ? "true" : "false",
          onClick: () => (open ? onClose() : onOpen()),
          onKeyDown: (e) => {
            if (e && e.key === " ") {
              e.preventDefault();
              if (open) { if (items[hi]) onPick(items[hi].value); } else onOpen();
              return;
            }
            navKey(e);
          },
        },
          h("span", { className: "rdp-pick-label" }, label),
          ICO.chevronDown(14, "rdp-pick-caret")),
        list);
    }

    function pickerNode(state, key, exec, cat, value, disabled, placeholder, onPick) {
      const groups = groupedModels(exec, cat);
      return ModelPicker(Object.assign(
        { value, groups, disabled, placeholder },
        menuProps(state, key, groups, value, onPick),
      ));
    }

    // ── 思考强度选择器（Prim.Menu + 仅模型内置 *-high/*-thinking 时显示只读随模型态）──
    function EffortPicker(props) {
      const Prim = getPrimitives();
      const p = props || {};
      const curExec = String(p.exec || "").trim();
      const curModel = String(p.model || "").trim();
      const embedded = embeddedModelEffort(p.effectiveModel || curModel);
      const curVal = embedded ? "" : normalizeEffort(p.value);
      const disabled = Boolean(p.disabled);
      const supported = !curExec || seatSupportsEffort(curExec);
      const open = Boolean(p.open) && !embedded && supported && !disabled;
      const hi = Number(p.hi || 0);
      const onOpen = p.onOpen;
      const onClose = p.onClose;
      const onMove = p.onMove;
      const onHover = p.onHover;
      const onPick = p.onPick;
      const ariaLabel = p.ariaLabel || "思考强度";

      if (embedded) {
        const coupledNote = h("span", {
          role: "note",
          "aria-label": ariaLabel + "：随模型内置（" + embedded + "）",
          "data-effort-mode": "coupled",
          className: "rdp-effort-note is-coupled",
          title: "所选模型已内置思考强度（" + embedded + "），随模型生效且不可覆盖",
        },
          h("span", { className: "rdp-pick-lead" },
            ICO.lock(11, "rdp-pick-caret"),
            h("span", { className: "rdp-pick-label" }, "随模型 · " + embedded)));
        return h("div", { className: "rdp-pick rdp-effort-pick" }, coupledNote);
      }

      const inheritedEffort = !curExec && !embedded ? normalizeEffort(p.inheritedEffort) : "";
      if (inheritedEffort) {
        const inheritedNote = h("span", {
          role: "note",
          "aria-label": ariaLabel + "：随项目默认（" + inheritedEffort + "）",
          "data-effort-mode": "inherited",
          className: "rdp-effort-note is-inherited",
          title: "未单独覆盖，实际随项目默认思考强度（" + inheritedEffort + "）生效",
        },
          h("span", { className: "rdp-pick-lead" },
            ICO.lock(11, "rdp-pick-caret"),
            h("span", { className: "rdp-pick-label" }, "随项目 · " + inheritedEffort)));
        return h("div", { className: "rdp-pick rdp-effort-pick" }, inheritedNote);
      }

      if (curExec && !supported) {
        const unsupNote = h("span", {
          role: "note",
          "aria-label": ariaLabel + "：当前席位不支持覆盖",
          "data-effort-mode": "unsupported",
          className: "rdp-effort-note is-unsupported",
          title: curExec + " 未开放独立思考强度参数，运行期将安全忽略",
        },
          h("span", { className: "rdp-pick-lead" },
            ICO.lock(11, "rdp-pick-caret"),
            h("span", { className: "rdp-pick-label" }, "默认 · 不透传")));
        return h("div", { className: "rdp-pick rdp-effort-pick" }, unsupNote);
      }

      const tiers = seatEffortLevels(curExec, curVal);
      const options = [{ value: "", label: "默认" }].concat(tiers.map((lv) => ({ value: lv, label: lv })));
      const curOpt = options.find((o) => o.value === curVal) || options[0];

      const navKey = (e) => {
        const k = e && e.key;
        if (k === "ArrowDown" || k === "ArrowUp") { e.preventDefault(); onMove(k === "ArrowDown" ? 1 : -1); return; }
        if (k === "Escape") { e.preventDefault(); onClose(); return; }
        if (k === "Enter" || k === " ") {
          e.preventDefault();
          if (open && options[hi]) onPick(options[hi].value);
          else if (!open) onOpen();
        }
      };

      const triggerBtn = h("button", {
        type: "button",
        disabled,
        "aria-label": ariaLabel,
        "aria-haspopup": "listbox",
        "aria-expanded": open ? "true" : "false",
        "data-effort-mode": "selectable",
        className: "rdp-pick-btn rdp-effort-btn" + (open ? " is-open" : ""),
        title: "设置独立思考强度参数（默认跟随工具自身配置）",
        onClick: () => { if (!disabled) (open ? onClose() : onOpen()); },
        onKeyDown: navKey,
      },
        h("span", { className: "rdp-pick-lead" },
          h("span", { className: "rdp-pick-label rdp-num" }, "思考 · " + curOpt.label)),
        ICO.chevronDown(12, "rdp-pick-caret"));

      if (Prim && typeof Prim.Menu === "function") {
        const menuItems = options.map((o) => ({
          id: o.value === "" ? EXEC_EMPTY_ID : o.value,
          label: o.label,
        }));
        return h("div", { className: "rdp-pick rdp-effort-pick" },
          h(Prim.Menu, {
            open,
            anchor: triggerBtn,
            items: menuItems,
            selectedId: curVal === "" ? EXEC_EMPTY_ID : curVal,
            onSelect: (pickedId) => {
              const nextVal = pickedId === EXEC_EMPTY_ID ? "" : String(pickedId || "");
              onPick(nextVal);
            },
            onClose,
            align: "end",
            side: "bottom",
            portal: true,
            dense: true,
            autoFocus: true,
            selection: "check",
          }));
      }

      let list = null;
      if (open) {
        list = h("div", {
          className: "rdp-menu rdp-effort-menu",
          role: "listbox",
          "aria-label": ariaLabel,
          onKeyDown: navKey,
        },
          options.map((o, idx) => {
            const sel = o.value === curVal;
            return h("button", {
              type: "button",
              key: "eff:" + (o.value || EXEC_EMPTY_ID),
              role: "option",
              "data-effort-val": o.value,
              "aria-selected": sel ? "true" : "false",
              className: "rdp-menu-item rdp-num" + (idx === hi ? " is-hi" : "") + (sel ? " is-sel" : ""),
              onMouseEnter: () => onHover(idx),
              onClick: () => onPick(o.value),
              onKeyDown: navKey,
            },
              h("span", { className: "rdp-menu-name" }, o.label),
              sel ? h("span", { className: "rdp-menu-tick", "aria-hidden": "true" }, ICO.check(13)) : null);
          }));
      }

      return h("div", { className: "rdp-pick rdp-effort-pick" }, triggerBtn, list);
    }

    function effortPickerNode(state, key, curExec, curModel, effectiveModel, curEffort, disabled, ariaLabel, onPick, inheritedEffort) {
      const { menu, setMenu } = state;
      const fullKey = "effort:" + key;
      const open = menu.key === fullKey;
      const curVal = normalizeEffort(curEffort);
      const tiers = seatEffortLevels(curExec, curVal);
      const vals = [""].concat(tiers);
      const curIdx = Math.max(0, vals.indexOf(curVal));
      const hi = open ? Math.min(Math.max(0, menu.hi || 0), vals.length - 1) : curIdx;
      return EffortPicker({
        exec: curExec,
        model: curModel,
        effectiveModel,
        value: curVal,
        inheritedEffort,
        disabled,
        ariaLabel,
        open,
        hi,
        onOpen: () => setMenu({ key: fullKey, hi: curIdx, q: "" }),
        onClose: () => setMenu({ key: null, hi: 0, q: "" }),
        onHover: (i) => setMenu({ key: fullKey, hi: i, q: "" }),
        onMove: (d) => {
          const n = vals.length;
          const base = open ? (menu.hi || 0) : curIdx;
          setMenu({ key: fullKey, hi: ((base + d) % n + n) % n, q: "" });
        },
        onPick: (v) => {
          setMenu({ key: null, hi: 0, q: "" });
          onPick(v);
        },
      });
    }

    return { ExecPicker, execPickerNode, ModelPicker, pickerNode, EffortPicker, effortPickerNode };
}
