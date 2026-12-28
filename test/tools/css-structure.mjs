// 5B：生成 CSS 的结构校验辅助（替代对源码文件冻结 SHA / 字符串邻接的脆弱断言）。
// 解析扁平化样式规则：保留 @media/@container 条件链与每条声明的 prop/value/important，供测试断言最终规则集合。
export function parseCssRules(css) {
  const rules = []; const n = css.length; let i = 0;
  function skipWs() { for (;;) { while (i < n && /\s/.test(css[i])) i++; if (css.startsWith('/*', i)) { const e = css.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; } else break; } }
  function readHeader() { let s = ''; let depth = 0; let quote = null; while (i < n) { const c = css[i]; if (quote) { s += c; if (c === '\\') { s += css[i + 1] || ''; i += 2; continue; } if (c === quote) quote = null; i++; continue; } if (c === '\'' || c === '"') { quote = c; s += c; i++; continue; } if (c === '(') depth++; else if (c === ')') depth--; if (depth === 0 && (c === '{' || c === ';' || c === '}')) { if (c !== '{') i++; return { str: s, term: c }; } s += c; i++; } return { str: s, term: '' }; }
  function readBody() { let s = ''; let depth = 0; let curly = 1; let quote = null; while (i < n) { const c = css[i]; if (quote) { s += c; if (c === '\\') { s += css[i + 1] || ''; i += 2; continue; } if (c === quote) quote = null; i++; continue; } if (c === '\'' || c === '"') { quote = c; s += c; i++; continue; } if (c === '(') depth++; else if (c === ')') depth--; else if (c === '{') curly++; else if (c === '}') { curly--; if (curly === 0) { i++; return s; } } s += c; i++; } return s; }
  function parseBlock(chain, endAtBrace) {
    for (;;) { skipWs(); if (i >= n) return; if (css[i] === '}') { if (endAtBrace) i++; return; }
      const h = readHeader(); const header = h.str.trim();
      if (h.term === ';') continue;
      if (h.term === '}') continue;
      if (h.term !== '{') break;
      i++;
      if (/^@(media|container|supports|layer|scope)/.test(header)) { parseBlock([...chain, header], true); continue; }
      const body = readBody();
      if (header.startsWith('@')) continue;
      const decls = []; let d = ''; let depth = 0; let quote = null; const parts = [];
      for (let k = 0; k < body.length; k++) { const c = body[k]; if (quote) { d += c; if (c === '\\') { d += body[k + 1] || ''; k++; continue; } if (c === quote) quote = null; continue; } if (c === '\'' || c === '"') { quote = c; d += c; continue; } if (c === '(') depth++; else if (c === ')') depth--; if (c === ';' && depth === 0) { parts.push(d); d = ''; } else d += c; } if (d.trim()) parts.push(d);
      for (const raw of parts) { const idx = raw.indexOf(':'); if (idx < 0) continue; const prop = raw.slice(0, idx).trim(); let value = raw.slice(idx + 1).trim(); let important = false; if (value.endsWith('!important')) { important = true; value = value.slice(0, -10).trim(); } decls.push({ prop, value, important }); }
      rules.push({ selector: header, chain, decls });
    }
  }
  parseBlock([], false);
  return rules;
}
export function rulesFor(rules, selector, chainPart = '') {
  return rules.filter((r) => r.selector === selector && (!chainPart || r.chain.some((c) => c.includes(chainPart))));
}
export function declValue(rule, prop) {
  const found = rule.decls.filter((d) => d.prop === prop);
  return found.length ? found[found.length - 1].value : undefined;
}
export function hasDecl(rules, selector, prop, expected, chainPart = '') {
  return rulesFor(rules, selector, chainPart).some((r) => { const v = declValue(r, prop); return expected === undefined ? v !== undefined : v === expected; });
}
export function selectorDecl(rules, selector, prop, expected, chainPart = '') {
  return rulesFor(rules, selector, chainPart).some((r) => r.decls.some((d) => d.prop === prop && (expected === undefined || d.value === expected)));
}