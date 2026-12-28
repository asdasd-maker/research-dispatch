// 通用 UI 原语：官方原语优先，离线沙箱保留语义 HTML/SVG 兜底；不持有业务状态。
export function createPrimitives({ React }) {
    const h = React.createElement;

    let Prim = null;
    function setPrimitives(nextPrim) {
      Prim = nextPrim || null;
    }
    function getPrimitives() {
      return Prim;
    }

    function isRenderableComp(c) {
      return typeof c === "function" || (Boolean(c) && typeof c === "object" && Boolean(c.$$typeof));
    }

    // ── 原语与 1.5px 矢量图标同构封装（Prim 存在走官方原语，离线沙箱走语义 HTML/SVG 兜底）──
    function UiIcon(primName, fallbackPaths, size, className) {
      const sz = Number(size) || 16;
      const cls = className ? String(className) : "";
      const Comp = primName && Prim && isRenderableComp(Prim[primName]) ? Prim[primName] : null;
      if (Comp) {
        return h("span", {
          className: ("rdp-ico-wrap " + cls).trim(),
          "aria-hidden": "true",
        }, h(Comp, { size: sz }));
      }
      return h("svg", {
        width: sz,
        height: sz,
        viewBox: "0 0 16 16",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        className: ("rdp-svg-ico " + cls).trim(),
        "aria-hidden": "true",
      }, fallbackPaths);
    }

    const ICO = {
      folder: (sz, cls) => UiIcon("IconFolderOpenOutline16", [
        h("path", { key: "p1", d: "M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.5H12.5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5V4.5Z" }),
        h("path", { key: "p2", d: "M2.3 6.8h11.4" }),
      ], sz || 14, cls),
      refresh: (sz, cls) => UiIcon("IconRefreshOutline14", [
        h("path", { key: "p1", d: "M13.2 5.4A5.5 5.5 0 0 0 3.4 4.8L2.5 6" }),
        h("path", { key: "p2", d: "M2.3 3.2V6h2.8" }),
        h("path", { key: "p3", d: "M2.8 10.6a5.5 5.5 0 0 0 9.8.6l.9-1.2" }),
        h("path", { key: "p4", d: "M13.7 12.8V10h-2.8" }),
      ], sz || 14, cls),
      search: (sz, cls) => UiIcon("IconSearchOutline16", [
        h("circle", { key: "c", cx: 7.2, cy: 7.2, r: 4.4 }),
        h("path", { key: "p", d: "M10.5 10.5L13.6 13.6" }),
      ], sz || 14, cls),
      chevronDown: (sz, cls) => UiIcon("IconChevronDownOutline14", [
        h("path", { key: "p", d: "M4.2 6.2L8 10l3.8-3.8" }),
      ], sz || 14, cls),
      check: (sz, cls) => UiIcon("IconCheckOutline14", [
        h("path", { key: "p", d: "M3.3 8.4l3.1 3.1 6.3-6.6" }),
      ], sz || 14, cls),
      plus: (sz, cls) => UiIcon("IconPlusOutline16", [
        h("path", { key: "p", d: "M8 3.3v9.4M3.3 8h9.4" }),
      ], sz || 14, cls),
      minus: (sz, cls) => UiIcon(null, [
        h("path", { key: "p", d: "M3.5 8h9" }),
      ], sz || 14, cls),
      close: (sz, cls) => UiIcon("IconCloseOutline16", [
        h("path", { key: "p", d: "M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" }),
      ], sz || 14, cls),
      trash: (sz, cls) => UiIcon("IconTrashOutline16", [
        h("path", { key: "p1", d: "M3 4.5h10" }),
        h("path", { key: "p2", d: "M6.2 4.5V3.2h3.6v1.3" }),
        h("path", { key: "p3", d: "M4.4 4.5l.6 8.3h6l.6-8.3" }),
      ], sz || 14, cls),
      sparkle: (sz, cls) => UiIcon("IconSparkle16", [
        h("path", { key: "p", d: "M8 2.2l1.4 4.1 4.1 1.4-4.1 1.4L8 13.2 6.6 9.1 2.5 7.7l4.1-1.4L8 2.2Z" }),
      ], sz || 13, cls),
      branch: (sz, cls) => UiIcon("IconBranchOutline16", [
        h("circle", { key: "c1", cx: 4.5, cy: 4, r: 1.7 }),
        h("circle", { key: "c2", cx: 4.5, cy: 12, r: 1.7 }),
        h("circle", { key: "c3", cx: 11.5, cy: 6.5, r: 1.7 }),
        h("path", { key: "p", d: "M4.5 5.7v4.6M6.2 4.5c2.2 0 2.5 2 3.6 2" }),
      ], sz || 14, cls),
      shield: (sz, cls) => UiIcon("IconShieldOutline16", [
        h("path", { key: "p", d: "M8 2.2l4.8 1.9v3.8c0 3.1-2 5.1-4.8 6.1-2.8-1-4.8-3-4.8-6.1V4.1L8 2.2Z" }),
      ], sz || 14, cls),
      lock: (sz, cls) => UiIcon(null, [
        h("rect", { key: "r", x: 3.5, y: 7.2, width: 9, height: 6.2, rx: 1.5 }),
        h("path", { key: "p", d: "M5.3 7.2V5.3a2.7 2.7 0 0 1 5.4 0v1.9" }),
      ], sz || 12, cls),
      resetView: (sz, cls) => UiIcon("IconFullscreenOutline16", [
        h("path", { key: "p1", d: "M2.8 5.8V2.8h3M10.2 2.8h3v3M13.2 10.2v3h-3M5.8 13.2h-3v-3" }),
      ], sz || 14, cls),
      help: (sz, cls) => UiIcon(null, [
        h("circle", { key: "c", cx: 8, cy: 8, r: 6.1 }),
        h("path", { key: "q", d: "M6.2 6.1a1.9 1.9 0 0 1 3.6.7c0 1.2-1.8 1.4-1.8 2.6" }),
        h("circle", { key: "d", cx: 8, cy: 11.7, r: 0.55, fill: "currentColor", stroke: "none" }),
      ], sz || 13, cls),
    };

    function UiStateDot(props) {
      const state = (props && props.state) || "idle";
      const size = (props && props.size) || 8;
      const className = (props && props.className) || "";
      if (Prim && isRenderableComp(Prim.StateDot)) {
        return h(Prim.StateDot, { state, size, className });
      }
      return h("span", {
        className: ("rdp-sdot st-" + state + " " + className).trim(),
        "data-state": state,
        style: { width: size, height: size },
        "aria-hidden": "true",
      });
    }

    function UiTag(props, ...restKids) {
      const tone = (props && props.tone) || "outline";
      const className = (props && props.className) || "";
      const children = restKids.length > 1 ? restKids : (restKids.length === 1 ? restKids[0] : (props && props.children));
      if (Prim && isRenderableComp(Prim.Tag)) {
        return h(Prim.Tag, { tone, className }, children);
      }
      return h("span", {
        className: ("rdp-utag tone-" + tone + " " + className).trim(),
        "data-tone": tone,
      }, children);
    }

    function positionHelpPop(wrapEl, preferredSide) {
      if (!wrapEl || typeof wrapEl.querySelector !== "function" || typeof wrapEl.getBoundingClientRect !== "function") return;
      const pop = wrapEl.querySelector(".rdp-help-pop");
      if (!pop) return;
      const rect = wrapEl.getBoundingClientRect();
      const vw = (typeof window !== "undefined" && window.innerWidth) ? window.innerWidth : 1280;
      const vh = (typeof window !== "undefined" && window.innerHeight) ? window.innerHeight : 800;
      const maxW = Math.min(260, Math.max(180, vw - 24));
      pop.style.maxWidth = maxW + "px";
      const popW = pop.offsetWidth || maxW;
      const popH = pop.offsetHeight || 56;
      const roomTop = rect.top - 12;
      const roomBottom = vh - rect.bottom - 12;
      const place = preferredSide === "bottom"
        ? (roomBottom >= popH || roomBottom >= roomTop ? "bottom" : "top")
        : (roomTop < popH && roomBottom > roomTop ? "bottom" : "top");
      const left = Math.max(12, Math.min(vw - popW - 12, rect.left + rect.width / 2 - popW / 2));
      const rawTop = place === "bottom"
        ? Math.min(vh - popH - 12, Math.round(rect.bottom + 7))
        : Math.max(popH + 12, Math.round(rect.top - 7));
      pop.style.left = Math.round(left) + "px";
      pop.style.top = Math.round(rawTop) + "px";
      pop.style.transform = place === "bottom" ? "translateY(0)" : "translateY(-100%)";
    }

    let ACTIVE_HELP_WRAP = null;
    let ACTIVE_HELP_SIDE = "top";
    let HELP_REPOS_BOUND = false;
    let HELP_REPOS_CLEANUP = null;

    function disposeHelpRepositionListeners() {
      if (HELP_REPOS_CLEANUP) {
        try { HELP_REPOS_CLEANUP(); } catch { /* 宿主已移除监听目标 */ }
      }
      HELP_REPOS_CLEANUP = null;
      HELP_REPOS_BOUND = false;
      ACTIVE_HELP_WRAP = null;
      ACTIVE_HELP_SIDE = "top";
    }

    function ensureHelpRepositionListeners() {
      if (HELP_REPOS_BOUND || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
      HELP_REPOS_BOUND = true;
      const syncActive = () => {
        if (ACTIVE_HELP_WRAP && (typeof document === "undefined" || document.contains(ACTIVE_HELP_WRAP))) {
          positionHelpPop(ACTIVE_HELP_WRAP, ACTIVE_HELP_SIDE);
        } else {
          ACTIVE_HELP_WRAP = null;
        }
      };
      window.addEventListener("scroll", syncActive, true);
      window.addEventListener("resize", syncActive, { passive: true });
      HELP_REPOS_CLEANUP = () => {
        window.removeEventListener("scroll", syncActive, true);
        window.removeEventListener("resize", syncActive, { passive: true });
      };
    }

    function UiHelpTip(text, label, side) {
      const tip = String(text || "").trim();
      if (!tip) return null;
      const aria = String(label || "查看说明");
      const placement = side === "right" || side === "bottom" ? side : "top";
      const btn = h("button", {
        type: "button",
        className: "rdp-help-btn",
        "aria-label": aria,
        onKeyDown: (e) => { if (e && e.key === "Escape" && e.currentTarget && typeof e.currentTarget.blur === "function") e.currentTarget.blur(); },
      }, ICO.help(13));
      if (Prim && isRenderableComp(Prim.Tooltip)) {
        return h(Prim.Tooltip, { label: tip, side: placement, maxWidth: 260 }, btn);
      }
      const activateTip = (e) => {
        const el = e && e.currentTarget;
        if (!el) return;
        ACTIVE_HELP_WRAP = el;
        ACTIVE_HELP_SIDE = placement;
        ensureHelpRepositionListeners();
        positionHelpPop(el, placement);
      };
      const deactivateTip = (e) => {
        if (ACTIVE_HELP_WRAP && e && e.currentTarget === ACTIVE_HELP_WRAP) {
          ACTIVE_HELP_WRAP = null;
        }
      };
      return h("span", {
        className: "rdp-help-wrap",
        "data-tip-side": placement,
        onMouseEnter: activateTip,
        onFocus: activateTip,
        onMouseLeave: deactivateTip,
        onBlur: deactivateTip,
      },
        btn,
        h("span", { className: "rdp-help-pop", role: "tooltip" }, tip));
    }

    function UiSwitch(props) {
      const checked = Boolean(props && props.checked);
      const onChange = props && props.onChange;
      const label = String((props && props.label) || "切换开关");
      const disabled = Boolean(props && props.disabled);
      const title = props && props.title;
      const className = (props && props.className) || "";
      if (Prim && isRenderableComp(Prim.Switch)) {
        return h(Prim.Switch, {
          checked,
          onChange: (nextBool) => { if (!disabled && typeof onChange === "function") onChange(Boolean(nextBool)); },
          label,
          disabled,
          title,
          className,
        });
      }
      return h("button", {
        type: "button",
        role: "switch",
        "aria-checked": checked ? "true" : "false",
        "aria-label": label,
        title,
        disabled,
        className: ("rdp-switch" + (checked ? " is-on" : "") + (className ? " " + className : "")).trim(),
        onClick: () => { if (!disabled && typeof onChange === "function") onChange(!checked); },
      }, h("span", { className: "rdp-switch-thumb", "aria-hidden": "true" }));
    }

    function UiButton(props, ...restKids) {
      const p = props || {};
      const variant = p.variant || "outline";
      const size = p.size || "md";
      const icon = p.icon;
      const className = p.className || "";
      const children = restKids.length > 1 ? restKids : (restKids.length === 1 ? restKids[0] : p.children);
      const rest = {};
      const skip = { variant: 1, size: 1, icon: 1, className: 1, children: 1 };
      for (const k of Object.keys(p)) {
        if (!skip[k]) rest[k] = p[k];
      }
      if (Prim && isRenderableComp(Prim.Button)) {
        const primProps = Object.assign({ variant, size, className }, rest);
        if (icon) primProps.icon = icon;
        return h(Prim.Button, primProps, children);
      }
      const fallbackCls = [
        "rdp-btn",
        variant === "primary" ? "rdp-primary" : "",
        variant === "ghost" ? "rdp-btn-ghost" : "",
        size === "sm" ? "rdp-btn-sm" : "",
        className,
      ].filter(Boolean).join(" ");
      const btnProps = Object.assign({ type: "button", className: fallbackCls }, rest);
      if (icon) {
        return h("button", btnProps, h("span", { className: "rdp-btn-ico", "aria-hidden": "true" }, icon), children);
      }
      return h("button", btnProps, children);
    }

    function SettingsNavIcon() {
      if (Prim && typeof Prim.IconBranchOutline16 === "function") {
        return h("span", { className: "rdp-ico-wrap", "aria-hidden": "true" }, h(Prim.IconBranchOutline16, { size: 16 }));
      }
      return h("svg", {
        width: 16,
        height: 16,
        viewBox: "0 0 16 16",
        fill: "none",
        "aria-hidden": "true",
        style: { display: "block", flex: "0 0 auto" },
      },
        h("circle", { cx: 3.2, cy: 8, r: 1.8, stroke: "currentColor", strokeWidth: 1.4 }),
        h("circle", { cx: 8.2, cy: 3.5, r: 1.7, stroke: "currentColor", strokeWidth: 1.4 }),
        h("circle", { cx: 8.2, cy: 12.5, r: 1.7, stroke: "currentColor", strokeWidth: 1.4 }),
        h("circle", { cx: 13, cy: 8, r: 1.9, stroke: "currentColor", strokeWidth: 1.4 }),
        h("path", { d: "M4.8 7.1L6.7 4.5M4.8 8.9L6.7 11.5M9.8 4.5L11.5 7M9.8 11.5L11.5 9", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round" }),
      );
    }

    return {
      UiIcon, ICO, UiStateDot, UiTag, UiHelpTip, UiSwitch, UiButton, SettingsNavIcon,
      setPrimitives, getPrimitives, disposeHelpRepositionListeners,
    };
}
