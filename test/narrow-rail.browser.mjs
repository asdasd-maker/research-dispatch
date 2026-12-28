// 4C 窄屏阶段轨无头浏览器验收：真实 Chromium 验证 390/600/760/900px 可见性、互斥唯一、Tab 可达及嵌入回退。
// 运行：node test/narrow-rail.browser.mjs（离线预览，非 DSH 真机）
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { renderFixtures } from "./tools/preview-fixtures.mjs";
import { createRequire } from "node:module";

const fixture = renderFixtures('--states-only');
const reqCandidates = [import.meta.url,process.env.DSH_CHECK_NPM_ROOT && path.join(process.env.DSH_CHECK_NPM_ROOT,'test.cjs'),process.env.APPDATA && path.join(process.env.APPDATA,'npm/node_modules/test.cjs'),"/usr/local/lib/node_modules/test.cjs"].filter(Boolean);
let puppeteer = null;
for (const c of reqCandidates) { try { puppeteer = createRequire(c)("puppeteer"); break; } catch {} }
if (!puppeteer) { console.log("SKIP：未找到本机 puppeteer，跳过真实浏览器断言（DOM 断言由 client-topology-4b.selftest.mjs 覆盖）。"); process.exit(0); }
const edgeCandidates = [process.env.EDGE_PATH, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome"].filter(Boolean);
const edge = edgeCandidates.find(p => fs.existsSync(p));
if (!edge) { console.log("SKIP：未找到 Chromium/Edge 可执行文件。"); process.exit(0); }

const browser = await puppeteer.launch({ executablePath: edge, headless: true, args: ["--disable-gpu","--disable-background-networking"] });
const results = []; let totalChecks = 0;
const assert = (cond, msg) => { totalChecks += 1; if (!cond) { console.error("  ✗ " + msg); process.exitCode = 1; } else { console.log("  ✓ " + msg); results.push(msg); } };

try {
  for (const w of [390, 600, 760, 900]) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: 844 });
    await page.goto(pathToFileURL(fixture("firstfold-narrow-light.html")).href);
    await page.evaluate((width) => {
      const s = document.querySelector(".shot-stage"); const p = document.querySelector(".shot-pane");
      s.style.width = width + "px"; s.style.padding = "0";
      p.style.width = width + "px"; p.style.borderRadius = "0";
      const m = document.querySelector(".shot-meta"); if (m) m.remove();
    }, w);
    const info = await page.evaluate(() => {
      const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(el).display !== "none"; };
      const narrowCards = Array.from(document.querySelectorAll(".rdp-topbar-stage-wrap .rdp-stage-card")).filter(vis);
      const leftCards = Array.from(document.querySelectorAll(".rdp-studio-rail .rdp-stage-card")).filter(vis);
      const themeSeg = document.querySelector(".rdp-theme-seg");
      const themeR = themeSeg.getBoundingClientRect();
      const railR = document.querySelector(".rdp-topbar-stage-wrap").getBoundingClientRect();
      return { narrowCount: narrowCards.length, leftCount: leftCards.length, overlapTheme: !(railR.bottom <= themeR.top || railR.top >= themeR.bottom || railR.right <= themeR.left || railR.left >= themeR.right), docScrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
    });
    assert(info.narrowCount === 8 && info.leftCount === 0 && info.docScrollW <= w && !info.overlapTheme,
      `窄屏 ${w}px：顶栏可见阶段按钮恰好 8 个、左侧栏隐藏、文档无横向溢出、不遮挡主题开关`);
    // Tab until a narrow rail stage tab is focused
    let focused = null;
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press("Tab");
      const f = await page.evaluate(() => {
        const a = document.activeElement;
        if (!a || !a.closest || !a.closest(".rdp-topbar-stage-wrap")) return null;
        const r = a.getBoundingClientRect();
        return { aria: a.getAttribute("aria-label"), outline: getComputedStyle(a).outlineStyle, h: r.height, fs: getComputedStyle(a.querySelector(".rdp-stage-name")).fontSize };
      });
      if (f) { focused = f; break; }
    }
    assert(!!focused && focused.outline !== "none" && Number.parseFloat(focused.fs) >= 10,
      `窄屏 ${w}px：键盘 Tab 可达顶栏阶段按钮且 focus-visible 焦点环清晰（${focused && focused.aria}）`);
    await page.close();
  }
  // Wide: left rail only
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(pathToFileURL(fixture("firstfold-wide-light.html")).href);
    const wide = await page.evaluate(() => {
      const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
      return { narrow: Array.from(document.querySelectorAll(".rdp-topbar-stage-wrap .rdp-stage-card")).filter(vis).length, left: Array.from(document.querySelectorAll(".rdp-studio-rail .rdp-stage-card")).filter(vis).length };
    });
    assert(wide.left === 8 && wide.narrow === 0, "宽屏 1280px：仅左侧阶段轨 8 个按钮可见，窄屏顶栏阶段轨完全隐藏（不进 Tab）");
    await page.close();
  }
  // Embedded fallback: exactly 1 rail in topbar
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(pathToFileURL(fixture("settings-fallback-wide-light.html")).href);
    const emb = await page.evaluate(() => {
      const vis = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
      const embShell = document.querySelector(".rdp-swarm-shell.is-embedded");
      return { hasShell: !!embShell, narrowWraps: embShell.querySelectorAll(".rdp-topbar-stage-wrap").length, leftRails: embShell.querySelectorAll(".rdp-studio-rail").length, embRails: embShell.querySelectorAll(".rdp-stage-rail-embedded").length };
    });
    assert(emb.hasShell && emb.narrowWraps === 0 && emb.leftRails === 0 && emb.embRails === 1, "嵌入回退窄屏：仅渲染一套嵌入顶栏阶段轨，不渲染窄屏专用轨或左侧栏");
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`窄屏阶段轨真实浏览器验收：${results.length}/${totalChecks} 项通过（离线 Chromium，非 DSH 真机）`);
