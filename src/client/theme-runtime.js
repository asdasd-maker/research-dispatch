// 插件主题与配色偏好：默认跟随宿主（ctx.theme → theme/change，降级 html color-scheme / body[data-ds-dark-theme]），
// 用户可在任意插件面板手动覆盖为浅色/深色或切回自动；优先级与属性只在插件根节点（data-rdp-theme）生效，不改写宿主全局令牌。
export function createThemeRuntime({ windowRef, documentRef } = {}) {
  const win = windowRef || (typeof window !== "undefined" ? window : null);
  const doc = documentRef || (typeof document !== "undefined" ? document : null);
  let override = null; // null = 自动跟随宿主；"light" / "dark" = 手动覆盖（重挂保留；不持久化）
  let hostScheme = null; // "light" | "dark" | null（宿主服务未提供时回退 DOM）
  let ctxRef = null;
  let generation = 0;
  const listeners = new Set();
  let cleanupFns = [];

  function domScheme() {
    const body = doc && doc.body;
    const html = doc && doc.documentElement;
    if (body && typeof body.hasAttribute === "function" && body.hasAttribute("data-ds-dark-theme")) return "dark";
    const cs = html && html.style && html.style.colorScheme;
    if (cs === "dark" || cs === "light") return cs;
    if (win && typeof win.matchMedia === "function" && win.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
    return "light";
  }

  function hostThemeScheme() {
    if (!ctxRef) return null;
    try {
      const theme = ctxRef.theme; // Cordis 对未声明服务的属性读取会抛错：按不可用处理，走 DOM 降级。
      if (theme && typeof theme.getTheme === "function") {
        const snapshot = theme.getTheme();
        const active = snapshot && snapshot.active && snapshot.active.colorScheme;
        if (active === "dark" || active === "light") return active;
      }
    } catch { /* theme 服务未注入或未就绪 */ }
    return null;
  }

  function readScheme(snapshot) {
    const supplied = snapshot && snapshot.active && snapshot.active.colorScheme;
    const active = (supplied === "dark" || supplied === "light") ? supplied : hostThemeScheme();
    if (active === "dark" || active === "light") { hostScheme = active; return active; }
    hostScheme = domScheme();
    return hostScheme;
  }

  function effectiveScheme() {
    return override || (hostScheme || readScheme());
  }

  function notify() { listeners.forEach((fn) => { try { fn(); } catch { /* 忽略单个订阅者异常 */ } }); }

  function setOverride(next) {
    const norm = next === "dark" || next === "light" ? next : null;
    if (override === norm) return;
    override = norm;
    notify();
  }

  function attachContext(ctx) {
    detachContext();
    const token = ++generation;
    ctxRef = ctx || null;
    let supplied = null;
    try {
      const theme = ctx && ctx.theme;
      if (theme && typeof theme.getTheme === "function") supplied = theme.getTheme();
    } catch { /* theme 服务未注入或不可用：下一步按当前 DOM 重新取样 */ }
    const hostActive = supplied && supplied.active && supplied.active.colorScheme;
    const hostTheme = hostActive === "dark" || hostActive === "light";
    hostScheme = hostTheme ? hostActive : domScheme();
    try {
      if (ctx && typeof ctx.on === "function") {
        const off = ctx.on("theme/change", (snapshot) => {
          if (token !== generation) return;
          readScheme(snapshot);
          notify();
        });
        if (typeof off === "function") cleanupFns.push(off);
      }
    } catch { /* 无 theme/change 事件能力 */ }
    if (!hostTheme && doc && doc.documentElement && typeof MutationObserver !== "undefined") {
      try {
        const mo = new MutationObserver(() => {
          if (token !== generation) return;
          const prev = hostScheme; const next = domScheme();
          if (prev !== next) { hostScheme = next; notify(); }
        });
        mo.observe(doc.documentElement, { attributes: true, attributeFilter: ["style"] });
        if (doc.body) mo.observe(doc.body, { attributes: true, attributeFilter: ["data-ds-dark-theme", "class"] });
        cleanupFns.push(() => mo.disconnect());
      } catch { /* 忽略 */ }
    } else if (!hostTheme && win && typeof win.matchMedia === "function") {
      try {
        const mq = win.matchMedia("(prefers-color-scheme: dark)");
        const onMq = () => { if (token !== generation) return; hostScheme = mq.matches ? "dark" : "light"; notify(); };
        if (mq.addEventListener) { mq.addEventListener("change", onMq); cleanupFns.push(() => mq.removeEventListener("change", onMq)); }
      } catch { /* 忽略 */ }
    }
  }

  function detachContext() {
    generation += 1; // 即便旧宿主仍保留回调引用，也拒绝过期代写入或通知。
    cleanupFns.forEach((fn) => { try { fn(); } catch { /* 忽略 */ } });
    cleanupFns = [];
    ctxRef = null;
  }

  function getState() { return { override, hostScheme: hostScheme || domScheme(), effectiveScheme: effectiveScheme() }; }
  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  return { attachContext, detachContext, getState, subscribe, setOverride };
}

export function useThemePreference(React, runtime) {
  const [state, setState] = React.useState(() => runtime.getState());
  React.useEffect(() => runtime.subscribe(() => setState(runtime.getState())), [runtime]);
  return [state, runtime.setOverride];
}
