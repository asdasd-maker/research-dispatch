// Shared secret redaction for diagnostics, model inputs and isolated worker excerpts.
// Keeps JSON and JSON fragments parseable by handling quoted values and escapes.
const CRED_SOURCE = 'access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|id[_-]?token|token|authorization|api[-_]?key|apikey|client[_-]?secret|secret|password|passwd|密码|口令|密钥';
const CRED_RE = new RegExp('^(?:' + CRED_SOURCE + ')$', 'i');
const CRED_AT = new RegExp('^(?:' + CRED_SOURCE + ')(?![\\p{L}\\p{N}_$])', 'iu');
const IDENT_CHAR = /[\p{L}\p{N}_$]/u;
const TYPE_RE = /^(?:int|str|string|bool|boolean|float|bytes|dict|list|set|tuple|object|any|Any|Optional|Token|None|Union|Literal|List|Dict|Tuple|Set|Sequence|Mapping|Iterable|Iterator|Callable|AnyStr|Text)(?:\[.*\])?$/;
const CONST_RE = /^(?:None|null|true|false|True|False|0|1|-1)$/;
const SPECIAL_RE = /^(?:<[^<>\s]+>|\[(?:PAD|UNK|CLS|SEP|MASK|BOS|EOS)\]|eos|bos|pad|unk|cls|sep|mask|sos|eot|eop)$/i;
const ENV_RE = /^(?:os\.environ\s*\[|os\.environ\.get\s*\(|os\.getenv\s*\(|process\.env[.\[]|env\.get\s*\()/;
const MARKER_RE = /^\[(?:REDACTED|hidden)\]$/;

export function isCredentialKey(key) { return CRED_RE.test(String(key ?? '')); }

function decodeQuoted(raw, quote) {
  const body = raw.slice(1, -1);
  if (quote === '"') { try { return JSON.parse(raw); } catch {} }
  return body.replace(/\\(['"\\bfnrtv])/g, (_, c) => ({ b:'\b', f:'\f', n:'\n', r:'\r', t:'\t', v:'\v' }[c] ?? c));
}

function safeExpression(x, bareToken, allowExpression = false) {
  if (!x || MARKER_RE.test(x) || CONST_RE.test(x) || TYPE_RE.test(x) || ENV_RE.test(x)) return true;
  if (!bareToken) return false;
  if (SPECIAL_RE.test(x)) return true;
  if (!allowExpression || /[\\'"`]/.test(x)) return false;
  const expr = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[[^\[\]\s]+\])*$/;
  if (!expr.test(x)) return false;
  const ids = x.match(/[A-Za-z_$][\w$]*/g) || [];
  return !ids.some(id => CRED_RE.test(id));
}

export function safeCredentialValue(value, key, allowExpression = false) {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return value === 0 || value === 1 || value === -1;
  if (typeof value !== 'string') return false;
  return safeExpression(value.trim(), String(key).toLowerCase() === 'token', allowExpression);
}

function scanQuote(s, i) {
  const quote = s[i];
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\') { j += 2; continue; }
    if (s[j] === quote) return { raw: s.slice(i, j + 1), end: j + 1 };
    if (s[j] === '\r' || s[j] === '\n') return null;
    j++;
  }
  return null;
}

function scanUnquoted(s, i) {
  let j = i, br = 0, par = 0;
  while (j < s.length) {
    const c = s[j];
    if (c === '[') br++;
    else if (c === ']') { if (br > 0) br--; else break; }
    else if (c === '(') par++;
    else if (c === ')') { if (par > 0) par--; else break; }
    else if (br === 0 && par === 0 && (/[\s,;{}]/.test(c) || c === '"' || c === "'")) break;
    j++;
  }
  return s.slice(i, j);
}

function replaceValue(raw, quote, key, marker) {
  const inner = quote ? decodeQuoted(raw, quote) : raw;
  if (safeCredentialValue(inner, key, !quote)) return raw;
  if (quote) {
    // Preserve escaping for any quote that would otherwise appear in the marker.
    return quote + marker.replace(/\\/g, '\\\\').replaceAll(quote, '\\' + quote) + quote;
  }
  return marker;
}

function redactPlainText(input, marker) {
  const s = String(input ?? '');
  if (!s) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    let key = null, keyEnd = i, quotedKey = false;
    if (c === '"' || c === "'") {
      const q = scanQuote(s, i);
      if (!q) { out += c; i++; continue; }
      const inner = decodeQuoted(q.raw, c);
      if (!isCredentialKey(inner)) { out += q.raw; i = q.end; continue; }
      key = inner; keyEnd = q.end; quotedKey = true;
    } else if (IDENT_CHAR.test(c) && (i === 0 || !IDENT_CHAR.test(s[i - 1]))) {
      const m = s.slice(i).match(CRED_AT);
      if (!m) { out += c; i++; continue; }
      key = m[0]; keyEnd = i + key.length;
    } else { out += c; i++; continue; }

    let p = keyEnd;
    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    const sep = s[p];
    const badSep = sep === ':' && (s[p + 1] === ':' || s[p + 1] === '=');
    if (![':', '='].includes(sep) || badSep || s[p + 1] === '=' || s[p + 1] === '>') {
      out += s.slice(i, keyEnd); i = keyEnd; continue;
    }
    p++;
    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    out += s.slice(i, p);
    if (p >= s.length) { i = p; continue; }
    if (s[p] === '"' || s[p] === "'") {
      const q = scanQuote(s, p);
      if (!q) { out += s[p]; i = p + 1; continue; }
      out += replaceValue(q.raw, s[p], key, marker);
      i = q.end; continue;
    }
    // An unquoted Bearer value consumes the whole credential, not just "Bearer".
    if (/^Bearer[ \t]+/i.test(s.slice(p))) {
      const b = s.slice(p).match(/^Bearer[ \t]+(?:\[(?:REDACTED|hidden)\]|[^\s"',;)\]}]+)/i)[0];
      out += replaceValue(b, '', key, marker);
      i = p + b.length; continue;
    }
    let raw = scanUnquoted(s, p);
    if (!raw) { out += s[p]; i = p + 1; continue; }
    out += replaceValue(raw, '', key, marker);
    i = p + raw.length;
  }
  return out;
}

function applyStandalone(text, marker) {
  let s = String(text ?? '');
  s = s.replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g, marker);
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{6,}=*/gi, 'Bearer ' + marker);
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|AKIA[0-9A-Z]{12,})\b/g, marker);
  s = s.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, '$1' + marker + '$2');
  return s;
}

function redactStructured(value, key, marker) {
  if (key && isCredentialKey(key)) {
    if (value && typeof value === 'object') return marker;
    if (!safeCredentialValue(value, key)) return marker;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') return JSON.stringify(redactStructured(parsed, '', marker));
      } catch {}
    }
    return redactPlainText(applyStandalone(value, marker), marker);
  }
  if (Array.isArray(value)) return value.map(item => redactStructured(item, '', marker));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactStructured(v, k, marker);
    return out;
  }
  return value;
}

export function redactSecrets(input, marker = '[REDACTED]') {
  const s = String(input ?? '');
  if (!s) return s;
  const trimmed = s.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      const out = redactStructured(parsed, '', marker);
      return typeof out === 'string' ? JSON.stringify(out) : JSON.stringify(out);
    } catch {}
  }
  return redactPlainText(applyStandalone(s, marker), marker);
}
