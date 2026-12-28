// 第 4D 批离线容器夹具验收：固定 960px viewport 下，仅改变 .rdp-host-frame 容器宽度（160/180/220/560px）。
// 运行：node test/extreme-container.browser.mjs（真实 Chromium，离线静态 DOM；不冒充 DSH 真机）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { renderFixtures } from './tools/preview-fixtures.mjs';

const fixture = renderFixtures('--containers-only');
let puppeteer = null;
for (const c of [import.meta.url,process.env.DSH_CHECK_NPM_ROOT && path.join(process.env.DSH_CHECK_NPM_ROOT,'test.cjs'),process.env.APPDATA && path.join(process.env.APPDATA,'npm/node_modules/test.cjs'),'/usr/local/lib/node_modules/test.cjs'].filter(Boolean)) { try { puppeteer = createRequire(c)('puppeteer'); break; } catch {} }
if (!puppeteer) { console.log('SKIP：未找到本机 puppeteer，跳过离线容器 Chromium 断言。'); process.exit(0); }
const edge = [process.env.EDGE_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome'].filter(Boolean).find((p) => fs.existsSync(p));
if (!edge) { console.log('SKIP：未找到 Chromium/Edge 可执行文件。'); process.exit(0); }

let ops = 0; const failed = [];
const assert = (cond, msg) => { ops += 1; console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failed.push(msg); };
const browser = await puppeteer.launch({ executablePath: edge, headless: true, args: ['--disable-gpu','--disable-background-networking'] });
try {
  for (const width of [160, 180, 220, 560]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 960, height: 900, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e).slice(0, 250)));
    await page.goto(pathToFileURL(fixture('host-container-' + width + '-light.html')).href, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts && document.fonts.ready);
    const m = await page.evaluate((expectedWidth) => {
      const round = (n) => Math.round(n * 10) / 10;
      const rect = (el) => { const r = el.getBoundingClientRect(); return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), right: round(r.right), bottom: round(r.bottom) }; };
      const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
      const rootEl = document.querySelector('.rdp');
      const frameEl = document.querySelector('.rdp-host-frame');
      const hostEl = document.querySelector('#fixture-host');
      if (!rootEl || !frameEl || !hostEl) return { missing: true };
      const rr = rect(rootEl); const fr = rect(frameEl); const hr = rect(hostEl);
      const rrRaw = rootEl.getBoundingClientRect();
      const rcs = getComputedStyle(rootEl);
      const horizontalOffenders = (container, boundaryRight, boundaryLeft, exclude) => {
        const out = [];
        for (const el of Array.from(container.querySelectorAll('*'))) {
          if (exclude && (el === exclude || exclude.contains(el))) continue;
          if (!visible(el)) continue; const r = el.getBoundingClientRect(); const ecs = getComputedStyle(el);
          if (ecs.position === 'fixed' && ecs.opacity === '0') continue; // 离屏 parked tooltip 不属于布局溢出
          if (!(r.right > boundaryRight + 0.6)) continue;
          let scrollClip = false;
          for (let p = el.parentElement; p && p !== container; p = p.parentElement) {
            const cs = getComputedStyle(p); const pr = p.getBoundingClientRect();
            if (['auto', 'scroll'].includes(cs.overflowX) && pr.right <= boundaryRight + 0.5 && pr.left >= boundaryLeft - 0.5) { scrollClip = true; break; }
          }
          if (!scrollClip) out.push({ tag: el.tagName, cls: String(el.className.baseVal ?? el.className ?? '').slice(0, 80), text: String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 36) });
        }
        return out;
      };
      const measure = () => {
        const emb = rootEl.querySelector('.rdp-swarm-shell.is-embedded'); const er = emb ? rect(emb) : null; const erRaw = emb ? emb.getBoundingClientRect() : null;
        const rootOff = horizontalOffenders(rootEl, rrRaw.right, rrRaw.left, emb);
        const embOff = emb && erRaw ? horizontalOffenders(emb, erRaw.right, erRaw.left, null) : [];
        return { emb: er ? { ...er, sw: emb.scrollWidth, cw: emb.clientWidth } : null, rootOff, embOff, rootSW: rootEl.scrollWidth, rootCW: rootEl.clientWidth, hostSW: hostEl.scrollWidth, hostCW: hostEl.clientWidth };
      };
      const titleEl = rootEl.querySelector('.rdp-title'); const tcs = titleEl ? getComputedStyle(titleEl) : null;
      const titleR = titleEl ? rect(titleEl) : null;
      const lineHeight = tcs ? parseFloat(tcs.lineHeight) : 0; const titleLines = titleR && lineHeight ? titleR.h / lineHeight : 0;
      const visibleBtns = (scope, sel) => Array.from(scope.querySelectorAll(sel)).filter(visible);
      const themeSeg = rootEl.querySelector('.rdp-hero .rdp-theme-seg');
      const themeBtns = themeSeg ? visibleBtns(themeSeg, '.rdp-theme-btn').map(rect) : [];
      const chips = visibleBtns(rootEl.querySelector('.rdp-hero') || rootEl, '.rdp-fleet-chip').map(rect);
      const refreshEl = rootEl.querySelector('.rdp-fleet-refresh'); const refreshR = refreshEl ? rect(refreshEl) : null;
      const fieldGroups = Array.from(rootEl.querySelectorAll('.rdp-field-controls')).filter(visible).map((g) => ({ direct: Array.from(g.children).filter(visible).map(rect), cols: getComputedStyle(g).gridTemplateColumns }));
      const footEl = rootEl.querySelector('.rdp-foot'); const footR = footEl ? rect(footEl) : null;
      const footBtns = footEl ? visibleBtns(footEl, 'button:not(.rdp-help-btn)').map((b) => ({ ...rect(b), text: b.innerText.trim(), sw: b.scrollWidth, cw: b.clientWidth })) : [];
      const emb = rootEl.querySelector('.rdp-swarm-shell.is-embedded');
      const rail = emb ? emb.querySelector('.rdp-stage-rail-embedded') : null;
      let railScroll = 0; let railMax = 0; let railOverflow = ''; let railR = null; let railSW = 0; let railCW = 0; let railTabs = 0;
      if (rail) { railOverflow = getComputedStyle(rail).overflowX; railR = rect(rail); railSW = rail.scrollWidth; railCW = rail.clientWidth; railMax = Math.max(0, railSW - railCW); rail.scrollLeft = railMax; railScroll = rail.scrollLeft; rail.scrollLeft = 0; railTabs = visibleBtns(rail, '[role=tab]').length; }
      const before = measure();
      let inputR = null; let after = null;
      if (expectedWidth <= 220) {
        // 极窄断点的长内容压力：长路径输入值、长项目/课题/候选名、长模型标签，检查容器不被顶宽。
        const longRepo = 'longitudinal-multimodal-research-workspace-with-an-extremely-long-name-and-context-calibration-2026-09';
        const longTopic = '跨尺度配对熵门控剪枝与分层预算联合校准的长课题名称-without-any-break-opportunity-0123456789';
        const pathInput = rootEl.querySelector('.rdp-in-path');
        if (pathInput) { pathInput.value = 'C:/科研工作流/plugin/fixtures/' + longRepo + '/nested/deeper/contract/experiments/very-long-directory-name'; pathInput.setAttribute('value', pathInput.value); inputR = rect(pathInput); }
        for (const el of Array.from(rootEl.querySelectorAll('.rdp-context-repo, .rdp-context-topic .rdp-context-value'))) { el.textContent = el.classList.contains('rdp-context-repo') ? longRepo : longTopic; }
        const entryTitle = rootEl.querySelector('.rdp-topology-entry-title'); if (entryTitle) entryTitle.textContent = '超长科研拓扑候选名称：' + longTopic;
        for (const el of Array.from(rootEl.querySelectorAll('.rdp-pick-label')).slice(0, 6)) { el.textContent = 'provider/ultra-long-model-name-routing-group-with-speed-and-context-calibration-2026-09'; }
        after = measure();
      }
      return {
        viewport: { w: innerWidth, h: innerHeight }, expectedWidth, host: { ...hr, cw: hostEl.clientWidth }, frame: { ...fr, cw: frameEl.clientWidth }, root: { ...rr, cw: rootEl.clientWidth, padL: rcs.paddingLeft, padR: rcs.paddingRight }, docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth,
        title: titleEl ? { display: tcs.display, fontSize: tcs.fontSize, lineHeight, lines: round(titleLines), w: titleR.w, right: titleR.right, scrollW: titleEl.scrollWidth, cw: titleEl.clientWidth } : null,
        kicker: rootEl.querySelector('.rdp-settings-kicker') ? getComputedStyle(rootEl.querySelector('.rdp-settings-kicker')).display : null,
        sub: rootEl.querySelector('.rdp-settings-sub') ? getComputedStyle(rootEl.querySelector('.rdp-settings-sub')).display : null,
        themeSeg: themeSeg ? rect(themeSeg) : null, themeBtns, chips, refresh: refreshR, fieldGroups, foot: footR, footBtns, rail: { overflowX: railOverflow, r: railR, sw: railSW, cw: railCW, scrollLeft: railScroll, max: railMax, tabs: railTabs },
        inputR, before, after,
      };
    }, width);
    const label = '离线容器 ' + width + 'px（视口固定 960px）';
    const isExtreme = width <= 220;
    assert(!m.missing && Math.abs(m.viewport.w - 960) < 0.5, label + '：夹具 viewport 固定 960px，不是整页 390px');
    assert(Math.abs(m.host.w - width) <= 1 && Math.abs(m.frame.w - width) <= 1 && Math.abs(m.host.cw - width) <= 1, label + '：.rdp-host-frame 实测容器宽=' + m.frame.w + 'px（目标 ' + width + 'px）');
    const rootInside = m.root.x >= m.frame.x - 0.5 && m.root.right <= m.frame.right + 0.5;
    assert(rootInside && m.docSW <= m.docCW + 1, label + '：.rdp 位于宿主容器内，文档无横向滚动');
    assert(m.title && m.title.scrollW <= m.root.cw + 0.6 && m.title.w <= m.root.cw + 0.6, label + '：标题实际宽=' + m.title.w + 'px，不溢出（font=' + m.title.fontSize + '）');
    assert(m.before.rootOff.length === 0 && m.before.rootSW <= m.root.cw + 1, label + '：插件根无横向溢出（root scrollWidth=' + m.before.rootSW + ' / clientWidth=' + m.root.cw + '；越界节点 ' + m.before.rootOff.length + '）');
    assert(m.themeSeg && m.themeBtns.length === 3 && m.themeBtns.every((b) => b.x >= m.root.x - 0.5 && b.right <= m.root.right + 0.5 && b.w > 20), label + '：主题三态按钮全部位于插件根内且可点（' + m.themeBtns.map((b) => b.w).join('/') + 'px）');
    assert(m.chips.length === 5 && m.chips.every((c) => c.x >= m.root.x - 0.5 && c.right <= m.root.right + 0.5 && c.w > 30) && m.refresh && m.refresh.right <= m.root.right + 0.5 && (!isExtreme || m.refresh.h >= 30), label + '：5 个工具胶囊与刷新按钮均在插件根内且高度可用（刷新 ' + (m.refresh && m.refresh.h) + 'px）');
    const fieldOk = m.fieldGroups.length > 0 && m.fieldGroups.every((g) => g.direct.length >= 1 && g.direct.every((r) => r.x >= m.root.x - 0.5 && r.right <= m.root.right + 0.6 && r.w > 20 && r.h >= 24));
    assert(fieldOk, label + '：' + m.fieldGroups.length + ' 组工具/模型/强度控件均落在根内，无固定 116px 越界列');
    const footOk = m.foot && m.foot.right <= m.root.right + 0.5 && m.footBtns.length >= 2 && m.footBtns.every((b) => b.x >= m.root.x - 0.5 && b.right <= m.root.right + 0.5 && (isExtreme ? (b.w > 50 && b.h >= 32) : (b.w > 20 && b.h >= 24)) && b.sw <= b.cw + 1);
    assert(footOk, label + '：保存栏完整在根内，动作按钮（' + m.footBtns.map((b) => b.text + ' ' + b.w + '×' + b.h).join('、') + '）完整可点');
    const embOk = m.before.emb && m.before.emb.x >= m.root.x - 0.5 && m.before.emb.right <= m.root.right + 0.5 && m.before.emb.sw <= m.before.emb.cw + 1 && m.before.embOff.length === 0;
    assert(embOk, label + '：嵌入回退宽=' + (m.before.emb && m.before.emb.w) + 'px 不溢出（scrollWidth=' + (m.before.emb && m.before.emb.sw) + ' / clientWidth=' + (m.before.emb && m.before.emb.cw) + '；越界 ' + m.before.embOff.length + '）');
    const railInside = m.before.emb && m.rail.r && m.rail.r.x >= m.root.x - 0.5 && m.rail.r.right <= m.root.right + 0.5 && m.rail.tabs === 8;
    if (isExtreme) {
      assert(railInside && ['auto', 'scroll'].includes(m.rail.overflowX) && m.rail.sw > m.rail.cw + 2 && m.rail.scrollLeft > 0, label + '：嵌入阶段轨 8 个 tab、保持内部横向可滚动（client=' + m.rail.cw + ' / scroll=' + m.rail.sw + '，实际 scrollLeft=' + m.rail.scrollLeft + '）');
    } else {
      assert(railInside && m.rail.sw <= m.rail.cw + 1, label + '：正常 560px 保持原嵌入阶段轨排布（8 个 tab，宽 ' + m.rail.cw + 'px，无溢出）');
    }
    if (isExtreme) {
      const longOk = m.after && (!m.inputR || (m.inputR.x >= m.root.x - 0.5 && m.inputR.right <= m.root.right + 0.5)) && m.after.rootSW <= m.root.cw + 1 && m.after.rootOff.length === 0 && m.after.emb && m.after.emb.sw <= m.after.emb.cw + 1 && m.after.embOff.length === 0 && m.after.hostSW <= m.after.hostCW + 1;
      assert(longOk, label + '：注入超长路径/项目名/课题名/模型名后仍无横向溢出（root=' + (m.after && m.after.rootSW) + '/' + m.root.cw + '，embed=' + (m.after && m.after.emb && m.after.emb.sw) + '/' + (m.after && m.after.emb && m.after.emb.cw) + '）');
    }
    if (isExtreme) {
      assert(m.title && m.title.display === 'block' && m.title.lines >= 1 && m.title.lines <= 2.5 && m.kicker === 'none' && m.sub === 'none', label + '：极窄断点命中（标题 block、' + m.title.lines + ' 行、kicker/sub 已隐藏）');
      const stacked = m.fieldGroups.every((g) => g.direct.every((r, i, a) => i === 0 || (Math.abs(r.x - a[0].x) <= 1.2 && r.y >= a[i - 1].bottom - 0.5)));
      assert(stacked, label + '：工具/模型/强度三控件单列纵向排列（全部 ' + m.fieldGroups.length + ' 组）');
      const chipStacked = m.chips.every((c, i, a) => i === 0 || (Math.abs(c.x - a[0].x) <= 1.2 && c.y >= a[i - 1].bottom - 0.5));
      assert(chipStacked, label + '：5 个工具胶囊按行纵向堆叠，无横向并排挤压');
      assert(m.footBtns.length >= 2 && m.footBtns.every((b, i, a) => i === 0 || (Math.abs(b.x - a[0].x) <= 1.2 && b.y >= a[i - 1].bottom - 0.5)), label + '：保存动作单列堆叠，主按钮保持满宽完整可点');
      assert(m.rail.r && m.rail.r.w > 70 && m.rail.r.w <= m.root.cw + 0.5 && m.rail.max > 300, label + '：阶段轨占满可用宽度而非压扁（轨宽 ' + m.rail.r.w + 'px，可滚动距离 ' + m.rail.max + 'px）');
    } else {
      assert(m.title && m.title.lines <= 1.5 && m.kicker !== 'none' && m.sub !== 'none', label + '：正常 560px 保持 Editorial 宽版外观（标题单行、kicker/sub 可见、未进入极窄断点）');
    }
    assert(errors.length === 0, label + '：页面无脚本异常' + (errors.length ? '（' + errors[0] + '）' : ''));
    await page.close();
  }
} finally { await browser.close(); }
console.log('第 4D 批离线极窄容器 Chromium 验收：' + (ops - failed.length) + '/' + ops + ' 通过（固定 160/180/220/560px 容器，960px viewport，非 DSH 真机）' + (failed.length ? '；失败：' + failed.join(' | ') : ''));
if (failed.length) process.exitCode = 1;
