#!/usr/bin/env node
// Strict QuickJS-like sandbox & live media verifier for HGhubX v1 source plugins.
//
// Usage:
//   node scripts/verify-source.mjs <source-dir | package.json | share.txt> [options]
//
// Options:
//   --search <keyword>   Keyword used for search hit test (auto-derived from home title if omitted)
//   --pack <out-dir>     Pack verified single-file v1 JSON + share code on 100% PASS and re-check output
//   --skip-media         Skip live cover and playback stream probing
//   --skip-extended      Skip extended capability checks (category/rank/tags/topics/posts/related/comments)
//   --json               Print structured JSON summary
//   --help, -h           Show this help message

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { checkSourceScriptSyntax, validateSourcePackage } from "./lib/source-preflight.mjs";

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HTML_RESULTS = 5000;
const MAX_STORAGE_KEYS = 64;
const MAX_STORAGE_KEY_BYTES = 128;
const MAX_STORAGE_VAL_BYTES = 32 * 1024;
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

const USAGE = `用法：
  node scripts/verify-source.mjs <源目录 | 成品.json | 分享口令.txt> [选项]

选项：
  --search <关键词>    搜索命中测试词（省略时自动从首页首条标题提取）
  --pack <输出目录>    全部验收通过后直接打包单文件 v1 JSON + 分享口令并回读自检
  --skip-media        跳过封面与播放流真实联网探活
  --skip-extended     跳过扩展能力检查（分类/榜单/标签/专题/帖子/相关/评论）
  --json              以 JSON 格式输出汇总结果
  --help, -h          显示本帮助`;

function parseArgs(argv) {
  const args = { target: "", search: "", packDir: "", skipMedia: false, skipExtended: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--skip-media") args.skipMedia = true;
    else if (a === "--skip-extended") args.skipExtended = true;
    else if (a === "--json") args.json = true;
    else if (a === "--search") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error("--search 缺少关键词参数");
      args.search = v;
    } else if (a === "--pack") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error("--pack 缺少输出目录参数");
      args.packDir = v;
    } else if (!a.startsWith("-") && !args.target) {
      args.target = a;
    } else {
      throw new Error(`未知或多余参数：${a}（请查看 --help）`);
    }
  }
  if (!args.help && !args.target) throw new Error("缺少目标路径（源目录、成品 .json 或 .share.txt）");
  return args;
}

function parseJsonWithHint(text, label, fixHint) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new VerifyError(`${label} 不是合法 JSON：${err?.message || err}`, fixHint);
  }
}

function loadTargetPackage(targetPath) {
  const resolved = path.resolve(targetPath);
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const manifestPath = path.join(resolved, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new VerifyError(`目录缺少 manifest.json：${manifestPath}`, "请先在源目录下创建合法的 manifest.json 与 source.js");
    }
    const manifest = parseJsonWithHint(
      fs.readFileSync(manifestPath, "utf8"),
      "manifest.json",
      "manifest.json 必须是严格合法的纯 JSON（严禁包含 // 注释、/* */ 注释或尾随逗号）",
    );
    const entry = manifest.runtime?.entry && manifest.runtime.entry !== "inline" ? manifest.runtime.entry : "source.js";
    const entryPath = path.resolve(resolved, entry);
    if (!fs.existsSync(entryPath)) {
      throw new VerifyError(`缺少入口脚本文件：${entryPath}`, `请确认 ${entry} 已写入源目录`);
    }
    const code = fs.readFileSync(entryPath, "utf8");
    const meta = { ...manifest };
    const updateUrls = meta.updateUrls === undefined ? [] : meta.updateUrls;
    delete meta.updateUrls;
    delete meta.$schema;
    return {
      pkg: {
        schemaVersion: 1,
        manifest: { ...meta, runtime: { kind: meta.runtime?.kind ?? "quickjs", entry: "inline" } },
        code,
        updateUrls,
      },
      entryLabel: entry,
    };
  }
  if (stat.size > MAX_INPUT_BYTES) throw new Error("输入文件超过 2 MiB 上限");
  const raw = fs.readFileSync(resolved, "utf8").trim();
  if (raw.startsWith("hghubx-src://")) {
    const body = raw.slice("hghubx-src://".length).trim();
    const inflated = zlib.gunzipSync(Buffer.from(body, "base64url"));
    return {
      pkg: parseJsonWithHint(inflated.toString("utf8"), path.basename(resolved), "分享口令解压后不是合法 JSON"),
      entryLabel: path.basename(resolved),
    };
  }
  return {
    pkg: parseJsonWithHint(raw, path.basename(resolved), "输入文件不是合法 JSON"),
    entryLabel: path.basename(resolved),
  };
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "typeof", "void", "delete", "new", "yield", "await", "else", "do", "instanceof",
]);

/**
 * Lightweight JS lexer that strips comments, string contents, regex literal bodies, and static
 * template quasi text while preserving newlines, string placeholders (""), regex placeholders (/(?:)/),
 * and template `${...}` expressions so Stage 0 never gets corrupted by regex quotes (e.g. /'/g) or comments
 * and still catches forbidden APIs inside `${...}`.
 */
function stripCodeStringsAndComments(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  let lastTokenKind = "op"; // "op" | "expr" (whether `/` starts a regex or division)
  const templateBraceStack = [];

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      out += ch;
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    // Regex literal (when `/` follows an operator/delimiter/prefix keyword)
    if (ch === "/" && lastTokenKind === "op") {
      out += "/(?:)/";
      i++;
      let inClass = false;
      while (i < n && code[i] !== "\n") {
        const c = code[i];
        if (c === "\\") { i += 2; continue; }
        if (c === "[") { inClass = true; i++; continue; }
        if (c === "]") { inClass = false; i++; continue; }
        if (c === "/" && !inClass) { i++; break; }
        i++;
      }
      while (i < n && /[a-zA-Z]/.test(code[i])) {
        out += code[i];
        i++;
      }
      lastTokenKind = "expr";
      continue;
    }

    // Single or double quoted string literal -> replace body with ""
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      out += "\"\"";
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\") {
          if (code[i + 1] === "\n") out += "\n";
          i += 2;
          continue;
        }
        if (code[i] === "\n") out += "\n";
        i++;
      }
      if (i < n) i++;
      lastTokenKind = "expr";
      continue;
    }

    // Template literal -> keep `${...}` expressions intact, replace static text with spaces
    if (ch === "`") {
      out += " ";
      i++;
      while (i < n) {
        if (code[i] === "\\") {
          if (code[i + 1] === "\n") out += "\n";
          i += 2;
          continue;
        }
        if (code[i] === "`") {
          i++;
          lastTokenKind = "expr";
          break;
        }
        if (code[i] === "$" && code[i + 1] === "{") {
          out += " ";
          i += 2;
          templateBraceStack.push(0);
          lastTokenKind = "op";
          break;
        }
        if (code[i] === "\n") out += "\n";
        i++;
      }
      continue;
    }

    // Track braces inside template `${...}` expressions
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1]++;
        out += ch;
        i++;
        lastTokenKind = "op";
        continue;
      }
      if (ch === "}") {
        const depth = templateBraceStack[templateBraceStack.length - 1];
        if (depth === 0) {
          templateBraceStack.pop();
          out += " ";
          i++;
          // Resume scanning template literal body until next `${` or closing `` ` ``
          while (i < n) {
            if (code[i] === "\\") {
              if (code[i + 1] === "\n") out += "\n";
              i += 2;
              continue;
            }
            if (code[i] === "`") {
              i++;
              lastTokenKind = "expr";
              break;
            }
            if (code[i] === "$" && code[i + 1] === "{") {
              out += " ";
              i += 2;
              templateBraceStack.push(0);
              lastTokenKind = "op";
              break;
            }
            if (code[i] === "\n") out += "\n";
            i++;
          }
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1]--;
        out += ch;
        i++;
        lastTokenKind = "expr";
        continue;
      }
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[\w$]/.test(code[i])) i++;
      const word = code.slice(start, i);
      out += word;
      lastTokenKind = REGEX_PREFIX_KEYWORDS.has(word) ? "op" : "expr";
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[\w.]/.test(code[i])) i++;
      out += code.slice(start, i);
      lastTokenKind = "expr";
      continue;
    }

    // Closing brackets end an expression (`.` + `/` is division, `) / x` is division)
    out += ch;
    if (ch === ")" || ch === "]" || ch === "}") {
      lastTokenKind = "expr";
    } else if (ch === "+" && next === "+") {
      out += next;
      i++;
      // Keep lastTokenKind
    } else if (ch === "-" && next === "-") {
      out += next;
      i++;
    } else {
      lastTokenKind = "op";
    }
    i++;
  }
  return out;
}

const FORBIDDEN_PATTERNS = [
  { name: "fetch()", re: /(^|[^\w.$])fetch\s*\(/g, hint: "改用 host.fetchAsync / host.fetch" },
  { name: "XMLHttpRequest", re: /(^|[^\w.$])XMLHttpRequest\b/g, hint: "改用 host.fetchAsync({ url, method, headers, timeoutMs })" },
  { name: "new URL()", re: /\bnew\s+URL\s*\(/g, hint: "改用字符串拼接与正则解析" },
  { name: "new URLSearchParams()", re: /\bnew\s+URLSearchParams\s*\(/g, hint: "改用 encodeURIComponent 手动拼查询串" },
  { name: "atob()", re: /(^|[^\w.$])atob\s*\(/g, hint: "改用 host.crypto.base64Decode" },
  { name: "btoa()", re: /(^|[^\w.$])btoa\s*\(/g, hint: "改用 host.crypto.base64Encode" },
  { name: "Buffer", re: /(^|[^\w.$])Buffer\s*\./g, hint: "改用 host.crypto.utf8ToBytes / bytesToUtf8 / base64DecodeBytes" },
  { name: "TextEncoder/TextDecoder", re: /\bnew\s+Text(?:Encoder|Decoder)\s*\(/g, hint: "改用 host.crypto.utf8ToBytes / bytesToUtf8" },
  { name: "console.*", re: /(^|[^\w.$])console\s*\./g, hint: "删除调试输出" },
  { name: "setTimeout/setInterval", re: /(^|[^\w.$])set(?:Timeout|Interval)\s*\(/g, hint: "改用 host.fetch / host.fetchAsync 的 timeoutMs" },
  { name: "AbortController", re: /\bnew\s+AbortController\s*\(/g, hint: "改用 timeoutMs 参数" },
  { name: "DOMParser", re: /\bnew\s+DOMParser\s*\(/g, hint: "改用 host.htmlQuery(html, selector)" },
  { name: "window/document", re: /(^|[^\w.$])(?:window|document)\s*\./g, hint: "QuickJS 无浏览器 DOM；HTML 解析请用 host.htmlQuery(html, selector)" },
  { name: "crypto.subtle/create*", re: /(^|[^\w.$])crypto\s*\.\s*(?:subtle|createHash|createHmac|createCipheriv|createDecipheriv|randomBytes)\b/g, hint: "改用 host.crypto.*（如 host.crypto.sha256Hex / aesCbcDecrypt）" },
  { name: "require()", re: /(^|[^\w.$])require\s*\(/g, hint: "插件须单文件自包含，禁止 require" },
  { name: "eval/new Function", re: /(?:^|[^\w.$])eval\s*\(|\bnew\s+Function\s*\(/g, hint: "禁止动态代码求值，改用 JSON.parse 或正则解析" },
  { name: "host.storage.remove/delete/clear", re: /\bhost\.storage\.(?:remove|delete|clear)\s*\(/g, hint: "删除键请用 host.storage.set(key, null)" },
];

const ALLOWED_HOST_KEYS = new Set(["info", "auth", "fetch", "fetchAsync", "browserFetch", "htmlQuery", "crypto", "storage"]);

function scanForbiddenApis(code) {
  const stripped = stripCodeStringsAndComments(code);
  const lines = stripped.split("\n");
  const rawLines = code.split("\n");
  const hits = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const rawLine = (rawLines[idx] || "").trim().slice(0, 120);
    for (const rule of FORBIDDEN_PATTERNS) {
      rule.re.lastIndex = 0;
      if (rule.re.test(line)) {
        hits.push({ code: "FORBIDDEN_API", line: idx + 1, name: rule.name, src: rawLine, hint: rule.hint });
      }
    }
    // Weak-model hallucination: ESM export/import
    if (/^\s*export\s+(?:default|const|let|var|function|async\s+function|\{)/.test(line) || /^\s*import\s+.+\s+from\s+/.test(line)) {
      hits.push({
        code: "EXPORT_ESM",
        line: idx + 1,
        name: "ESM import/export",
        src: rawLine,
        hint: "禁止 ESM 语法；末尾统一使用 CommonJS：module.exports = { init, home, search, detail, playback };",
      });
    }
    // Weak-model hallucination: host.<unknown> (e.g., host.http / host.request / host.net / host.dom)
    for (const m of line.matchAll(/\bhost\.([A-Za-z_$][\w$]*)/g)) {
      const prop = m[1];
      if (!ALLOWED_HOST_KEYS.has(prop)) {
        const isHttp = /^(?:http|request|net|get|post|ajax|client|axios)$/i.test(prop);
        const isDom = /^(?:dom|html|parse|query|cheerio)$/i.test(prop);
        hits.push({
          code: "HOST_API_INVALID",
          line: idx + 1,
          name: `host.${prop}`,
          src: rawLine,
          hint: isHttp
            ? "沙箱不存在 host." + prop + "；网络请求唯一写法：host.fetchAsync({ url, method: \"GET\", headers, timeoutMs: 10000 })（返回 { ok, status, text }）"
            : isDom
              ? "沙箱不存在 host." + prop + "；HTML 解析请用 host.htmlQuery(html, selector)"
              : `沙箱不存在 host.${prop}；可用 host 属性仅为：${[...ALLOWED_HOST_KEYS].join(", ")}`,
        });
      }
    }
    // Weak-model hallucination: destructuring unknown host props `const { http } = host`
    const destr = line.match(/\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*host\b/);
    if (destr) {
      for (const tok of destr[1].split(",")) {
        const prop = tok.split(":")[0].trim();
        if (prop && /^[A-Za-z_$][\w$]*$/.test(prop) && !ALLOWED_HOST_KEYS.has(prop)) {
          hits.push({
            code: "HOST_API_INVALID",
            line: idx + 1,
            name: `const { ${prop} } = host`,
            src: rawLine,
            hint: `沙箱不存在 host.${prop}；网络请求请用 host.fetchAsync({ url, method, headers, timeoutMs })`,
          });
        }
      }
    }
    // Weak-model hallucination: positional args host.fetchAsync(url, opts) or host.fetchAsync("...") — checked on stripped `line` so comments never false-positive!
    if (/\bhost\.fetch(?:Async)?\s*\(\s*(?:""|[^,{}]+,)/.test(line) && !/\bhost\.fetch(?:Async)?\s*\(\s*\{/.test(line)) {
      hits.push({
        code: "FETCH_ARGS_STYLE",
        line: idx + 1,
        name: "host.fetchAsync 位置参数",
        src: rawLine,
        hint: "host.fetchAsync 只接受单个配置对象，改为：host.fetchAsync({ url, method: \"GET\", headers, timeoutMs: 10000 })",
      });
    }
    // Weak-model hallucination: missing await on host.fetchAsync(...).text / .ok / .status
    if (/\bhost\.fetchAsync\s*\([^)]*\)\s*\.\s*(?:text|ok|status|headers|cookies|cookieHeader)\b/.test(line)) {
      hits.push({
        code: "FETCH_NO_AWAIT",
        line: idx + 1,
        name: "host.fetchAsync 缺少 await/.then",
        src: rawLine,
        hint: "host.fetchAsync 返回 Promise；请使用 await host.fetchAsync({ ... }) 或 .then(function (res) { ... }) 再读取 res.text",
      });
    }
    // Weak-model hallucination: res.bodyText / res.responseText / res.json() / res.text() / JSON.parse(res.body)
    if (
      /\b(?:res|resp|response|r)\.(?:bodyText|responseText)\b/.test(line) ||
      /\b(?:res|resp|response|r)\.(?:json|text)\s*\(\s*\)/.test(line) ||
      /\bJSON\.parse\s*\(\s*(?:res|resp|response|r)\.body\b/.test(line)
    ) {
      hits.push({
        code: "FETCH_RES_HALLUCINATION",
        line: idx + 1,
        name: "不存在的响应字段/方法",
        src: rawLine,
        hint: "host.fetchAsync 返回纯对象 { ok, status, text }（text 是字符串不是函数）；改读 res.text 并用 JSON.parse(res.text)",
      });
    }
  }

  // Weak-model hallucination: forgot module.exports (wrote `var source = { ... }` or `exports = { ... }`)
  const hasModuleExports = /\bmodule\.exports\b/.test(stripped) || /\bexports\.[A-Za-z_$]/.test(stripped);
  const hasBadBareExports = /^\s*exports\s*=\s*\{/m.test(stripped);
  if (!hasModuleExports || hasBadBareExports) {
    hits.push({
      code: "EXPORT_MISSING",
      line: Math.max(1, lines.length),
      name: hasBadBareExports ? "exports = { ... } 覆盖导出" : "缺少 module.exports",
      src: (rawLines[rawLines.length - 1] || "").trim().slice(0, 120),
      hint: "沙箱只读取 module.exports；请在 source.js 末尾改为：module.exports = { init, home, search, detail, playback };",
    });
  }

  return hits;
}

function originAllowed(urlStr, list) {
  let u;
  try { u = new URL(urlStr); } catch { return false; }
  if (u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  return (list || []).some((entry) => {
    if (typeof entry !== "string") return false;
    if (entry.startsWith("https://*.")) {
      const suffix = entry.slice(10).toLowerCase();
      return h.endsWith(`.${suffix}`) && h.length > suffix.length + 1;
    }
    try { return new URL(entry).origin.toLowerCase() === u.origin.toLowerCase(); } catch { return false; }
  });
}

function parseSetCookies(res) {
  const cookies = {};
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of list) {
    const first = String(raw || "").split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const k = first.slice(0, eq).trim();
    const v = first.slice(eq + 1).trim();
    if (!k) continue;
    if (/;\s*max-age\s*=\s*0\b/i.test(raw)) cookies[k] = "";
    else cookies[k] = v;
  }
  const cookieHeader = Object.entries(cookies).filter(([, v]) => v !== "").map(([k, v]) => `${k}=${v}`).join("; ");
  return { cookies, cookieHeader };
}

function decodeHtmlEntities(str) {
  const safeCodePoint = (cp, fallback) => (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : fallback);
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (full, hex) => safeCodePoint(parseInt(hex, 16), full))
    .replace(/&#(\d+);/g, (full, dec) => safeCodePoint(parseInt(dec, 10), full));
}

function parseHtmlTree(html) {
  const root = { tag: "#root", attrs: {}, children: [], parent: null, innerStart: 0, innerEnd: html.length };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^<>'"=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
  let lastIndex = 0;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const parent = stack[stack.length - 1];
    if (m.index > lastIndex) {
      const text = html.slice(lastIndex, m.index);
      if (text) parent.children.push({ text });
    }
    lastIndex = tokenRe.lastIndex;
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closeTag = m[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === closeTag) {
          stack[i].innerEnd = m.index;
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const tag = m[2].toLowerCase();
    const attrSrc = m[3] || "";
    const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
    const attrs = {};
    const attrRe = /([^\s=/>"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrSrc)) !== null) {
      const key = am[1].toLowerCase();
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      attrs[key] = decodeHtmlEntities(val);
    }
    const node = { tag, attrs, children: [], parent, innerStart: tokenRe.lastIndex, innerEnd: tokenRe.lastIndex };
    parent.children.push(node);
    if (!selfClose) {
      if (tag === "script" || tag === "style") {
        const endRe = new RegExp(`</${tag}\\s*>`, "i");
        const rest = html.slice(tokenRe.lastIndex);
        const em = endRe.exec(rest);
        if (em) {
          node.innerEnd = tokenRe.lastIndex + em.index;
          const body = rest.slice(0, em.index);
          if (body) node.children.push({ text: body });
          tokenRe.lastIndex = node.innerEnd + em[0].length;
          lastIndex = tokenRe.lastIndex;
        }
      } else {
        stack.push(node);
      }
    }
  }
  if (lastIndex < html.length) {
    stack[stack.length - 1].children.push({ text: html.slice(lastIndex) });
  }
  while (stack.length > 1) {
    stack.pop().innerEnd = html.length;
  }
  return root;
}

function nodeText(node) {
  let out = "";
  for (const child of node.children) {
    if ("text" in child) out += decodeHtmlEntities(child.text);
    else if (child.tag !== "script" && child.tag !== "style") out += nodeText(child);
  }
  return out;
}

function matchSimpleSelector(node, sel) {
  if (!node || !node.tag || node.tag === "#root") return false;
  let rest = sel.trim();
  const pseudoMatch = rest.match(/:(first-child|last-child|nth-child\(\s*(\d+)\s*\))$/i);
  if (pseudoMatch) {
    rest = rest.slice(0, pseudoMatch.index);
    const siblings = (node.parent?.children || []).filter((c) => c.tag);
    const pos = siblings.indexOf(node);
    const kind = pseudoMatch[1].toLowerCase();
    if (kind === "first-child" && pos !== 0) return false;
    if (kind === "last-child" && pos !== siblings.length - 1) return false;
    if (kind.startsWith("nth-child") && pos + 1 !== Number(pseudoMatch[2])) return false;
  }
  const attrChecks = [];
  rest = rest.replace(/\[([^\]]+)\]/g, (_, body) => {
    const m = body.match(/^\s*([^\s~|^$*=]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?\s*$/);
    if (m) attrChecks.push({ name: m[1].toLowerCase(), op: m[2] || "", val: m[3] ?? m[4] ?? m[5] ?? "" });
    return "";
  });
  const tagMatch = rest.match(/^([a-zA-Z][\w:-]*|\*)/);
  if (tagMatch) {
    if (tagMatch[1] !== "*" && node.tag !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const idClasses = rest.match(/[#.][^#.]+/g) || [];
  const nodeClasses = String(node.attrs.class || "").trim().split(/\s+/).filter(Boolean);
  for (const tok of idClasses) {
    if (tok[0] === "#" && node.attrs.id !== tok.slice(1)) return false;
    if (tok[0] === "." && !nodeClasses.includes(tok.slice(1))) return false;
  }
  for (const a of attrChecks) {
    if (!(a.name in node.attrs)) return false;
    const actual = node.attrs[a.name];
    if (a.op === "=" && actual !== a.val) return false;
    if (a.op === "^=" && !actual.startsWith(a.val)) return false;
    if (a.op === "$=" && !actual.endsWith(a.val)) return false;
    if (a.op === "*=" && !actual.includes(a.val)) return false;
    if (a.op === "~=" && !actual.split(/\s+/).includes(a.val)) return false;
    if (a.op === "|=" && !(actual === a.val || actual.startsWith(`${a.val}-`))) return false;
  }
  return true;
}

function matchCompoundChain(node, parts) {
  let idx = parts.length - 1;
  if (!matchSimpleSelector(node, parts[idx].sel)) return false;
  let cur = node;
  while (idx > 0) {
    const comb = parts[idx].comb;
    idx -= 1;
    const targetSel = parts[idx].sel;
    if (comb === ">") {
      cur = cur.parent;
      if (!cur || !matchSimpleSelector(cur, targetSel)) return false;
    } else {
      let anc = cur.parent;
      let found = null;
      while (anc && anc.tag !== "#root") {
        if (matchSimpleSelector(anc, targetSel)) { found = anc; break; }
        anc = anc.parent;
      }
      if (!found) return false;
      cur = found;
    }
  }
  return true;
}

function splitSelectorChain(raw) {
  const tokens = [];
  let buf = "";
  let inBracket = 0;
  let quote = "";
  let comb = " ";
  const flush = (nextComb) => {
    const t = buf.trim();
    if (t) tokens.push({ comb, sel: t });
    buf = "";
    comb = nextComb;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      buf += ch;
      if (ch === quote && raw[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === "[") { inBracket++; buf += ch; continue; }
    if (ch === "]") { inBracket = Math.max(0, inBracket - 1); buf += ch; continue; }
    if (!inBracket && ch === ">") { flush(">"); continue; }
    if (!inBracket && /\s/.test(ch)) {
      if (buf.trim()) flush(" ");
      continue;
    }
    buf += ch;
  }
  flush(" ");
  return tokens;
}

function runHtmlQuery(html, selector) {
  const src = String(html ?? "");
  const sel = String(selector ?? "").trim();
  if (Buffer.byteLength(src) > MAX_RESPONSE_BYTES) throw new Error("HTML_TOO_LARGE (> 2 MiB)");
  if (!sel || Buffer.byteLength(sel) > 256) throw new Error("INVALID_SELECTOR");
  const groups = sel.split(",").map((g) => splitSelectorChain(g.trim())).filter((g) => g.length > 0);
  const tree = parseHtmlTree(src);
  const out = [];
  const walk = (node) => {
    if (out.length >= MAX_HTML_RESULTS) return;
    if (node.tag && node.tag !== "#root" && groups.some((g) => matchCompoundChain(node, g))) {
      out.push({
        text: nodeText(node).trim(),
        html: src.slice(node.innerStart, node.innerEnd),
        attrs: { ...node.attrs },
      });
    }
    for (const child of node.children) {
      if (child.tag) walk(child);
      if (out.length >= MAX_HTML_RESULTS) return;
    }
  };
  walk(tree);
  return out;
}

function decodeCryptoInput(obj, prefix = "data") {
  if (typeof obj === "string") return Buffer.from(obj, "utf8");
  if (obj instanceof Uint8Array) return Buffer.from(obj);
  if (!obj || typeof obj !== "object") return Buffer.alloc(0);
  if (typeof obj[`${prefix}Utf8`] === "string") return Buffer.from(obj[`${prefix}Utf8`], "utf8");
  if (typeof obj[`${prefix}B64`] === "string") return Buffer.from(obj[`${prefix}B64`], "base64");
  if (typeof obj[`${prefix}B64Url`] === "string") return Buffer.from(obj[`${prefix}B64Url`], "base64url");
  if (typeof obj[`${prefix}Hex`] === "string") return Buffer.from(obj[`${prefix}Hex`], "hex");
  return Buffer.alloc(0);
}

function buildCryptoHost() {
  const hashOf = (alg, data) => crypto.createHash(alg).update(decodeCryptoInput(data)).digest();
  const hmacOf = (alg, req) => crypto.createHmac(alg, decodeCryptoInput(req, "key")).update(decodeCryptoInput(req, "data")).digest();
  const encodeOut = (buf) => ({
    ciphertextB64: buf.toString("base64"),
    ciphertextB64Url: buf.toString("base64url"),
    ciphertextHex: buf.toString("hex"),
  });
  const aesAlg = (mode, keyLen, bits) => {
    const b = bits || keyLen * 8;
    if (![128, 192, 256].includes(b) || keyLen * 8 !== b) throw new Error("INVALID_AES_KEY_LENGTH");
    return `aes-${b}-${mode}`;
  };
  const aesEnc = (mode, req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = mode === "ecb" ? null : decodeCryptoInput(req, "iv");
    const plain = decodeCryptoInput(req, "plaintext");
    const cipher = crypto.createCipheriv(aesAlg(mode, key.length, req.bits), key, iv);
    if (mode !== "ctr" && (req.padding === "none" || req.noPadding)) cipher.setAutoPadding(false);
    return encodeOut(Buffer.concat([cipher.update(plain), cipher.final()]));
  };
  const aesDec = (mode, req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = mode === "ecb" ? null : decodeCryptoInput(req, "iv");
    const ct = decodeCryptoInput(req, "ciphertext");
    const decipher = crypto.createDecipheriv(aesAlg(mode, key.length, req.bits), key, iv);
    if (mode !== "ctr" && (req.padding === "none" || req.noPadding)) decipher.setAutoPadding(false);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { plaintextUtf8: out.toString("utf8"), plaintextB64: out.toString("base64"), plaintextHex: out.toString("hex") };
  };
  const gcmEnc = (req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = decodeCryptoInput(req, "iv");
    const plain = decodeCryptoInput(req, "plaintext");
    const cipher = crypto.createCipheriv(aesAlg("gcm", key.length, req.bits), key, iv);
    if (req.aadB64) cipher.setAAD(Buffer.from(req.aadB64, "base64"));
    else if (req.aadUtf8) cipher.setAAD(Buffer.from(req.aadUtf8, "utf8"));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([body, tag]);
    return { ...encodeOut(combined), tagB64: tag.toString("base64"), tagHex: tag.toString("hex") };
  };
  const gcmDec = (req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = decodeCryptoInput(req, "iv");
    let ct = decodeCryptoInput(req, "ciphertext");
    let tag = req.tagB64 ? Buffer.from(req.tagB64, "base64") : (req.tagHex ? Buffer.from(req.tagHex, "hex") : null);
    if (!tag) { tag = ct.subarray(ct.length - 16); ct = ct.subarray(0, ct.length - 16); }
    const decipher = crypto.createDecipheriv(aesAlg("gcm", key.length, req.bits), key, iv);
    if (req.aadB64) decipher.setAAD(Buffer.from(req.aadB64, "base64"));
    else if (req.aadUtf8) decipher.setAAD(Buffer.from(req.aadUtf8, "utf8"));
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { plaintextUtf8: out.toString("utf8"), plaintextB64: out.toString("base64"), plaintextHex: out.toString("hex") };
  };
  return Object.freeze({
    md5Hex: (s) => hashOf("md5", String(s ?? "")).toString("hex"),
    sha1Hex: (s) => hashOf("sha1", String(s ?? "")).toString("hex"),
    sha256Hex: (s) => hashOf("sha256", String(s ?? "")).toString("hex"),
    sha384Hex: (s) => hashOf("sha384", String(s ?? "")).toString("hex"),
    sha512Hex: (s) => hashOf("sha512", String(s ?? "")).toString("hex"),
    hash: (algOrReq, req) => {
      const b = algOrReq && typeof algOrReq === "object" ? hashOf(algOrReq.alg, algOrReq) : hashOf(algOrReq, req);
      return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") };
    },
    hashHex: (alg, req) => hashOf(alg, req).toString("hex"),
    hmacMd5: (req) => hmacOf("md5", req).toString("hex"),
    hmacSha1: (req) => hmacOf("sha1", req).toString("hex"),
    hmacSha256: (req) => hmacOf("sha256", req).toString("hex"),
    hmacSha512: (req) => hmacOf("sha512", req).toString("hex"),
    hmac: (algOrReq, req) => {
      const b = algOrReq && typeof algOrReq === "object" ? hmacOf(algOrReq.alg, algOrReq) : hmacOf(algOrReq, req);
      return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") };
    },
    aesCbcEncrypt: (req) => aesEnc("cbc", req),
    aesCbcDecrypt: (req) => aesDec("cbc", req),
    aesEcbEncrypt: (req) => aesEnc("ecb", req),
    aesEcbDecrypt: (req) => aesDec("ecb", req),
    aesCtrEncrypt: (req) => aesEnc("ctr", req),
    aesCtrDecrypt: (req) => aesDec("ctr", req),
    aesGcmEncrypt: gcmEnc,
    aesGcmDecrypt: gcmDec,
    aes256GcmEncrypt: (req) => gcmEnc({ ...req, bits: 256 }),
    aes256GcmDecrypt: (req) => gcmDec({ ...req, bits: 256 }),
    pbkdf2: (req) => {
      const out = crypto.pbkdf2Sync(decodeCryptoInput(req, "password"), decodeCryptoInput(req, "salt"), req.iterations || 10000, req.length || 32, req.alg || "sha256");
      return { hex: out.toString("hex"), b64: out.toString("base64"), b64url: out.toString("base64url") };
    },
    hkdf: (req) => {
      const out = Buffer.from(crypto.hkdfSync(req.alg || "sha256", decodeCryptoInput(req, "ikm"), decodeCryptoInput(req, "salt"), decodeCryptoInput(req, "info"), req.length || 32));
      return { hex: out.toString("hex"), b64: out.toString("base64"), b64url: out.toString("base64url") };
    },
    randomBytes: (len = 16) => {
      const n = Math.min(256, Math.max(1, Number(len) || 16));
      const b = crypto.randomBytes(n);
      return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") };
    },
    gzipCompress: (req) => ({ b64: zlib.gzipSync(decodeCryptoInput(req)).toString("base64") }),
    gzip: (req) => ({ b64: zlib.gzipSync(decodeCryptoInput(req)).toString("base64") }),
    gzipDecompress: (req) => { const b = zlib.gunzipSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    gunzip: (req) => { const b = zlib.gunzipSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    zlibDeflate: (req) => ({ b64: zlib.deflateSync(decodeCryptoInput(req)).toString("base64") }),
    zlibInflate: (req) => { const b = zlib.inflateSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    deflateRaw: (req) => ({ b64: zlib.deflateRawSync(decodeCryptoInput(req)).toString("base64") }),
    inflateRaw: (req) => { const b = zlib.inflateRawSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    base64Encode: (s) => { const b = Buffer.from(String(s ?? ""), "utf8"); return { b64: b.toString("base64"), b64url: b.toString("base64url") }; },
    base64Decode: (s) => Buffer.from(String(s ?? ""), "base64").toString("utf8"),
    base64EncodeBytes: (b) => { const buf = Buffer.from(b); return { b64: buf.toString("base64"), b64url: buf.toString("base64url") }; },
    base64DecodeBytes: (s) => new Uint8Array(Buffer.from(String(s ?? ""), "base64")),
    utf8ToBytes: (s) => new Uint8Array(Buffer.from(String(s ?? ""), "utf8")),
    bytesToUtf8: (b) => Buffer.from(b).toString("utf8"),
    hexEncodeBytes: (b) => Buffer.from(b).toString("hex"),
    hexDecodeBytes: (s) => new Uint8Array(Buffer.from(String(s ?? ""), "hex")),
    base64ToHex: (s) => Buffer.from(String(s ?? ""), "base64").toString("hex"),
    hexToBase64: (s) => { const b = Buffer.from(String(s ?? ""), "hex"); return { b64: b.toString("base64"), b64url: b.toString("base64url") }; },
    utf8ToHex: (s) => Buffer.from(String(s ?? ""), "utf8").toString("hex"),
    hexToUtf8: (s) => Buffer.from(String(s ?? ""), "hex").toString("utf8"),
  });
}

const MAX_REQUEST_BODY_BYTES = 256 * 1024;

function resolveFetchRequestBody(req, method) {
  let rawBytes = null;
  if (typeof req?.bodyB64 === "string" && req.bodyB64.length > 0) {
    const b64 = req.bodyB64;
    const maxB64 = Math.ceil(MAX_REQUEST_BODY_BYTES / 3) * 4;
    if (b64.length > maxB64) {
      throw new Error(`SRC_RUNTIME: fetch request body exceeds ${MAX_REQUEST_BODY_BYTES / 1024} KiB`);
    }
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
      throw new Error("SRC_RUNTIME: fetch bodyB64 is not valid base64");
    }
    rawBytes = Buffer.from(b64, "base64");
  } else if (typeof req?.body === "string") {
    rawBytes = Buffer.from(req.body, "utf8");
  } else if (req?.body != null && typeof req.body !== "object") {
    rawBytes = Buffer.from(String(req.body), "utf8");
  }
  if (rawBytes && rawBytes.length > MAX_REQUEST_BODY_BYTES) {
    throw new Error(`SRC_RUNTIME: fetch request body exceeds ${MAX_REQUEST_BODY_BYTES / 1024} KiB`);
  }
  return ["POST", "PUT", "DELETE"].includes(method) && rawBytes ? rawBytes : undefined;
}

function syncFetchWorker(req, allowedOrigins) {
  const url = String(req?.url || "");
  if (!originAllowed(url, allowedOrigins)) {
    throw new Error(`ORIGIN_NOT_ALLOWED: ${url}（必须在 manifest.network.origins 中声明，mediaOrigins 不计入）`);
  }
  const method = String(req.method || "GET").toUpperCase();
  const bodyBuf = resolveFetchRequestBody(req, method);
  const timeoutMs = Math.min(20000, Math.max(2000, Number(req.timeoutMs) || 10000));
  const payload = JSON.stringify({
    url,
    method,
    headers: req.headers || {},
    cookies: req.cookies ?? null,
    bodyB64: bodyBuf ? bodyBuf.toString("base64") : null,
    redirect: req.redirect === "manual" ? "manual" : "follow",
    responseType: req.responseType === "base64" ? "base64" : "text",
    timeoutMs,
    maxBytes: MAX_RESPONSE_BYTES,
  });
  const runner = `
    const req = JSON.parse(process.env.__HG_REQ__);
    const headers = { ...req.headers };
    if (typeof req.cookies === "string" && req.cookies) headers.Cookie = req.cookies;
    else if (req.cookies && typeof req.cookies === "object") {
      headers.Cookie = Object.entries(req.cookies).filter(([,v]) => v != null && v !== "").map(([k,v]) => k + "=" + v).join("; ");
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), req.timeoutMs);
    try {
      const r = await fetch(req.url, {
        method: req.method,
        headers,
        body: req.bodyB64 != null ? Buffer.from(req.bodyB64, "base64") : undefined,
        redirect: req.redirect,
        signal: ctrl.signal,
      });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > req.maxBytes) throw new Error("RESPONSE_TOO_LARGE (> 2 MiB)");
      const cookies = {};
      for (const raw of (typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [])) {
        const first = String(raw || "").split(";")[0];
        const eq = first.indexOf("=");
        if (eq > 0) cookies[first.slice(0, eq).trim()] = /;\\s*max-age\\s*=\\s*0\\b/i.test(raw) ? "" : first.slice(eq + 1).trim();
      }
      const cookieHeader = Object.entries(cookies).filter(([,v]) => v !== "").map(([k,v]) => k + "=" + v).join("; ");
      process.stdout.write(JSON.stringify({
        ok: r.ok, status: r.status, url: r.url,
        headers: Object.fromEntries(r.headers.entries()),
        cookies, cookieHeader,
        text: req.responseType === "base64" ? "" : buf.toString("utf8"),
        bodyBase64: req.responseType === "base64" ? buf.toString("base64") : undefined,
      }));
    } finally { clearTimeout(t); }
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
    env: { ...process.env, __HG_REQ__: payload },
    timeout: timeoutMs + 3000,
    maxBuffer: MAX_RESPONSE_BYTES * 3,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || "SYNC_FETCH_FAILED").trim());
  }
  return JSON.parse(res.stdout);
}

function detectWafChallengeResponse(status, headersObj, text) {
  const getH = (k) => {
    if (!headersObj) return "";
    if (typeof headersObj.get === "function") return String(headersObj.get(k) || "");
    for (const [hk, hv] of Object.entries(headersObj)) {
      if (hk.toLowerCase() === k) return String(hv || "");
    }
    return "";
  };
  if (/challenge/i.test(getH("cf-mitigated"))) return true;
  const ct = getH("content-type");
  const trimmed = String(text || "").trimStart();
  if (/json/i.test(ct) || trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  const head = String(text || "").slice(0, 32768);
  const headLower = head.toLowerCase();
  const titleMatch = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleLower = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim().toLowerCase() : "";
  if (/(?:just a moment|attention required|checking your browser|verifying you are human|verify you are human|one more step|please wait|un instant|einen moment|ddos-guard|请稍候|請稍候|安全检查|安全檢查|安全验证|安全驗證|人机验证|人機驗證|访问验证|訪問驗證|行为验证|行為驗證|机器人验证|機器人驗證|captcha)/i.test(titleLower)) {
    return true;
  }
  if (/__cf_chl_opt|cf-browser-verification|cf_chl_prog|id=["'](?:challenge-running|challenge-stage|cf-challenge-running|challenge-form)["']|cdn-cgi\/challenge-platform\/(?:orchestrate\/|[^"']*\/orchestrate\/chl_)/i.test(headLower)) {
    return true;
  }
  if (status === 403 || status === 429 || status === 503) {
    if (headLower.includes("cdn-cgi/challenge-platform") && !headLower.includes("/scripts/jsd")) return true;
    if (/challenges\.cloudflare\.com\/turnstile|cf-turnstile|h-captcha|g-recaptcha|verify you are human|enable javascript and cookies to continue|人机验证|人機驗證|安全验证|安全驗證|安全检查|安全檢查|完成验证|点击验证|滑动验证|geetest|safeline|edgeone|aliyun_waf/i.test(headLower)) {
      return true;
    }
    if (/cloudflare/i.test(getH("server")) && head.length < 65536 && /<html|<!doctype/i.test(headLower)) {
      if (getH("cf-ray") || /cloudflare|ray id|challenge|enable javascript/i.test(headLower)) return true;
    }
  }
  return false;
}

function createStrictSandbox(pkg, entryLabel, storageMap, stats) {
  const manifest = pkg.manifest;
  const allowedOrigins = [...(manifest.network?.origins || []), ...(manifest.network?.publishOrigins || [])];
  const baseUrl = (manifest.network?.origins || []).find((o) => !o.includes("*")) || "";
  let inflight = 0;
  let totalAsync = 0;
  const runtimeState = { lastFetch: null };

  const doFetchAsync = async (req) => {
    if (!req || typeof req !== "object" || typeof req.url !== "string") {
      throw new VerifyError(
        "host.fetchAsync 入参必须为 { url, method, headers, timeoutMs } 配置对象",
        "改为：host.fetchAsync({ url: getBaseUrl() + path, method: \"GET\", headers, timeoutMs: 10000 })",
      );
    }
    const url = String(req.url || "");
    if (!originAllowed(url, allowedOrigins)) {
      let blockedOrig = url;
      try { blockedOrig = new URL(url).origin; } catch {}
      throw new VerifyError(
        `ORIGIN_NOT_ALLOWED: ${url}（不在 manifest.network.origins 白名单中，mediaOrigins 不计入）`,
        `将 "${blockedOrig}" 加入 manifest.network.origins`,
      );
    }
    if (inflight >= 8) throw new Error("TOO_MANY_INFLIGHT_FETCH_ASYNC (> 8)");
    if (totalAsync >= 32) throw new Error("TOO_MANY_PENDING_FETCH_ASYNC (> 32)");
    inflight += 1;
    totalAsync += 1;
    const ctrl = new AbortController();
    const timeoutMs = Math.min(20000, Math.max(2000, Number(req.timeoutMs) || 10000));
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { ...(req.headers || {}) };
      if (typeof req.cookies === "string" && req.cookies) headers.Cookie = req.cookies;
      else if (req.cookies && typeof req.cookies === "object") {
        headers.Cookie = Object.entries(req.cookies).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k}=${v}`).join("; ");
      }
      const method = String(req.method || "GET").toUpperCase();
      const body = resolveFetchRequestBody(req, method);
      const res = await fetch(url, {
        method,
        headers,
        body,
        redirect: req.redirect === "manual" ? "manual" : "follow",
        signal: ctrl.signal,
      });
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_RESPONSE_BYTES) throw new Error("RESPONSE_TOO_LARGE (> 2 MiB)");
      const { cookies, cookieHeader } = parseSetCookies(res);
      const text = req.responseType === "base64" ? "" : buf.toString("utf8");
      const cfChallenge = detectWafChallengeResponse(res.status, res.headers, text);
      runtimeState.lastFetch = {
        url: res.url || url,
        status: res.status,
        cfChallenge,
        preview: text.replace(/\s+/g, " ").trim().slice(0, 100),
      };
      return {
        ok: res.ok,
        status: res.status,
        url: res.url,
        headers: Object.fromEntries(res.headers.entries()),
        cookies,
        cookieHeader,
        text,
        bodyBase64: req.responseType === "base64" ? buf.toString("base64") : undefined,
      };
    } finally {
      clearTimeout(timer);
      inflight -= 1;
    }
  };

  const rawHost = Object.freeze({
    info: Object.freeze({
      sourceId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      baseUrl,
      origins: Object.freeze([...(manifest.network?.origins || [])]),
      mediaOrigins: Object.freeze([...(manifest.network?.mediaOrigins || [])]),
      publishOrigins: Object.freeze([...(manifest.network?.publishOrigins || [])]),
      networkMode: manifest.network?.mode === "browser" ? "browser" : "http",
      limits: Object.freeze({ maxHtmlBytes: MAX_RESPONSE_BYTES, maxResponseBytes: MAX_RESPONSE_BYTES, timeoutMs: 12000 }),
    }),
    auth: Object.freeze({ token: null }),
    fetch(req) {
      stats.syncFetchCalls += 1;
      const r = syncFetchWorker(req, allowedOrigins);
      runtimeState.lastFetch = {
        url: r.url || String(req?.url || ""),
        status: r.status,
        cfChallenge: detectWafChallengeResponse(r.status, r.headers, r.text),
        preview: String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 100),
      };
      return r;
    },
    fetchAsync: doFetchAsync,
    browserFetch() {
      throw new Error("browserFetch 需在 HGhubX 客户端内实测（离线脚本不含隔离 WebView）");
    },
    htmlQuery: runHtmlQuery,
    crypto: buildCryptoHost(),
    storage: Object.freeze({
      get: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      set: (k, v) => {
        const key = String(k ?? "");
        if (Buffer.byteLength(key) > MAX_STORAGE_KEY_BYTES) throw new Error("STORAGE_KEY_TOO_LONG (> 128B)");
        if (v === null || v === undefined) { storageMap.delete(key); return; }
        const val = String(v);
        if (Buffer.byteLength(val) > MAX_STORAGE_VAL_BYTES) throw new Error("STORAGE_VAL_TOO_LARGE (> 32 KiB)");
        if (!storageMap.has(key) && storageMap.size >= MAX_STORAGE_KEYS) throw new Error("STORAGE_QUOTA_EXCEEDED (> 64 keys)");
        storageMap.set(key, val);
      },
    }),
  });

  const PROXY_IGNORE = new Set(["then", "toJSON", "valueOf", "toString", "constructor", "__esModule", "inspect"]);
  const host = new Proxy(rawHost, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || PROXY_IGNORE.has(prop) || prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      const p = String(prop);
      const isHttp = /^(?:http|request|net|get|post|ajax|client|axios)$/i.test(p);
      throw new VerifyError(
        `沙箱不存在 host.${p}（可用 host 属性：${[...ALLOWED_HOST_KEYS].join(", ")}）`,
        isHttp
          ? "网络请求唯一写法：host.fetchAsync({ url, method: \"GET\", headers, timeoutMs: 10000 })（返回 { ok, status, text }）"
          : `仅可使用沙箱已提供的 host 属性：${[...ALLOWED_HOST_KEYS].join(", ")}`,
      );
    },
  });

  // Intentionally omit Node/Browser globals (URL, fetch, console, Buffer, atob, setTimeout, require, etc.).
  const ctx = vm.createContext({ host });
  vm.runInContext(
    `const __mod = { exports: {} };\n(function(module, exports, host) {\n${pkg.code}\n})(__mod, __mod.exports, host);\n__mod.exports;`,
    ctx,
    { filename: entryLabel, lineOffset: -2, timeout: 12000 },
  );
  const exportsObj = vm.runInContext("__mod.exports", ctx);
  const sourceLines = pkg.code.split("\n");
  return {
    exports: exportsObj,
    call: async (name, input = {}) => {
      totalAsync = 0;
      const fn = exportsObj?.[name];
      if (typeof fn !== "function") {
        const exportedKeys = exportsObj && typeof exportsObj === "object" ? Object.keys(exportsObj) : [];
        throw new VerifyError(
          `未导出方法：${name}（当前 module.exports 键：[${exportedKeys.join(", ")}]）`,
          "确保 source.js 末尾写：module.exports = { init, home, search, detail, playback }; 且包含所有 manifest.capabilities 启用的方法",
        );
      }
      try {
        return await fn.call(exportsObj, input, host);
      } catch (err) {
        if (err instanceof VerifyError) throw err;
        const msg = String(err?.message || err);
        const lineMatch = String(err?.stack || "").match(new RegExp(`${entryLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`));
        const lineNum = lineMatch ? Number(lineMatch[1]) : 0;
        const srcPreview = lineNum > 0 && sourceLines[lineNum - 1] ? `（L${lineNum}: ${sourceLines[lineNum - 1].trim().slice(0, 90)}）` : "";
        if (runtimeState.lastFetch?.cfChallenge) {
          const lf = runtimeState.lastFetch;
          throw new VerifyError(
            `${name}() 命中 Cloudflare/WAF 人机验证（HTTP ${lf.status} ${lf.url}），离线 Node 脚本不含交互 WebView，无法代替人工通过验证`,
            "请勿尝试代码绕过；在 manifest.network 中声明 \"mode\": \"browser\"（由 HGhubX 客户端隔离 WebView 让用户完成验证），确认 Stage 0 静态检查通过后用 pack-source.mjs <目录> --out-dir ./out 打包并导入 HGhubX 客户端实测（详见 checklist.md 配方 7）",
          );
        }
        if (/Unexpected token|JSON/i.test(msg) && runtimeState.lastFetch) {
          const lf = runtimeState.lastFetch;
          const looksHtml = lf.preview.startsWith("<");
          throw new VerifyError(
            `${name}() 解析 JSON 失败${srcPreview}：最近请求 HTTP ${lf.status} ${lf.url} 返回 "${lf.preview.slice(0, 70)}"`,
            looksHtml
              ? "上游返回了 HTML 而非 JSON：若为 SSR 站请改用 host.htmlQuery(res.text, selector)；若为 API 站请核对路径与 Referer/Accept 请求头"
              : "检查 res.ok 与请求路径，确认上游返回合法 JSON 后再 JSON.parse(res.text)",
          );
        }
        if (/Cannot read properties of (?:undefined|null)/i.test(msg)) {
          throw new VerifyError(
            `${name}() 运行时空引用错误${srcPreview}：${msg}`,
            "检查 host.fetchAsync 返回字段（仅 res.ok / res.status / res.text，无 res.bodyText），并对上游列表/对象做空值兜底",
          );
        }
        throw err;
      }
    },
  };
}

const LIVE_MEDIA_TIMEOUT_MS = 12000;

/** 1:1 parity with src-tauri/src/media_referer.rs::get_with_fallback_for */
async function fetchMediaWithRefererFallback(url, headers, customReferer, defaultOrigin, timeoutMs = LIVE_MEDIA_TIMEOUT_MS) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!customReferer && res.status === 403 && headers.Referer && defaultOrigin) {
    let crossOrigin = false;
    try {
      crossOrigin = new URL(res.url || url).origin !== new URL(defaultOrigin).origin;
    } catch { /* ignore */ }
    if (crossOrigin) {
      const noRefHeaders = { ...headers };
      delete noRefHeaders.Referer;
      return await fetch(url, { headers: noRefHeaders, signal: AbortSignal.timeout(timeoutMs) });
    }
  }
  return res;
}

function isInlineM3u8(value) {
  return typeof value === "string" && value.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

function resolveMediaUri(uri, baseUrl) {
  const raw = String(uri || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (!baseUrl) return "";
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return "";
  }
}

function validateInlinePlaylists(raw, label = "playback()") {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new VerifyError(
      `${label} 的 inlinePlaylists 必须是键值对象`,
      "inlinePlaylists 应为 Record<string, string>，键为安全子清单名，值为以 #EXTM3U 开头的文本",
    );
  }
  const entries = Object.entries(raw);
  if (entries.length > 16) {
    throw new VerifyError(
      `${label} 的 inlinePlaylists 超过 16 项上限（实际 ${entries.length} 项）`,
      "将 inlinePlaylists 控制在 16 项以内",
    );
  }
  let totalBytes = 0;
  const out = {};
  for (const [key, val] of entries) {
    if (!key || key.length > 64 || key === "." || key === ".." || !/^[A-Za-z0-9._-]+$/.test(key)) {
      throw new VerifyError(
        `${label} 的 inlinePlaylists 键名非法：${JSON.stringify(key)}`,
        "inlinePlaylists 键名仅允许 1~64 位 [A-Za-z0-9._-]（且不能为 . 或 ..）",
      );
    }
    if (!isInlineM3u8(val)) {
      throw new VerifyError(
        `${label} 的 inlinePlaylists[${JSON.stringify(key)}] 必须是以 #EXTM3U 开头的字符串`,
        "确保每个内联子清单均以 #EXTM3U 开头",
      );
    }
    const bytes = Buffer.byteLength(val, "utf8");
    if (bytes > 512 * 1024) {
      throw new VerifyError(
        `${label} 的 inlinePlaylists[${JSON.stringify(key)}] 超过 512 KiB 上限（${bytes} B）`,
        "控制单份内联子清单体积不超过 512 KiB",
      );
    }
    totalBytes += bytes;
    if (totalBytes > 2 * 1024 * 1024) {
      throw new VerifyError(
        `${label} 的 inlinePlaylists 总计体积超过 2 MiB 上限`,
        "控制所有内联子清单总大小不超过 2 MiB",
      );
    }
    out[key] = val;
  }
  return out;
}

function validatePlaybackQualities(raw, label = "playback()") {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new VerifyError(
      `${label} 的 qualities 必须是数组`,
      "qualities 应为画质对象数组（最多 16 项）",
    );
  }
  if (raw.length > 16) {
    throw new VerifyError(
      `${label} 的 qualities 超过 16 项上限（实际 ${raw.length} 项）`,
      "将 qualities 控制在 16 项以内",
    );
  }
  const seenIds = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `${label}.qualities[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new VerifyError(`${path} 必须是对象`, "检查 qualities 每项结构");
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || id.length > 48 || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new VerifyError(
        `${path}.id 非法：${JSON.stringify(item.id)}`,
        "qualities[].id 须为 1~48 位 [A-Za-z0-9._-] 且在列表内唯一",
      );
    }
    if (seenIds.has(id)) {
      throw new VerifyError(
        `${path}.id 重复：${JSON.stringify(id)}`,
        "确保 qualities 中每项 id 唯一",
      );
    }
    seenIds.add(id);
    const qLabel = typeof item.label === "string" ? item.label.trim() : "";
    if (!qLabel || [...qLabel].length > 32 || /[<>]/.test(qLabel) || /\p{Cc}/u.test(qLabel)) {
      throw new VerifyError(
        `${path}.label 非法：${JSON.stringify(item.label)}`,
        "qualities[].label 须为 1~32 字符且不含 <> 或控制字符",
      );
    }
    if (item.badge !== undefined && item.badge !== null) {
      const badge = typeof item.badge === "string" ? item.badge.trim() : "";
      if (!badge || [...badge].length > 16 || /[<>]/.test(badge) || /\p{Cc}/u.test(badge)) {
        throw new VerifyError(
          `${path}.badge 非法：${JSON.stringify(item.badge)}`,
          "qualities[].badge 若提供须为 1~16 字符且不含 <> 或控制字符",
        );
      }
    }
    for (const boolKey of ["isAuto", "default"]) {
      if (item[boolKey] !== undefined && typeof item[boolKey] !== "boolean") {
        throw new VerifyError(`${path}.${boolKey} 必须是布尔值`, `修正 ${path}.${boolKey} 类型`);
      }
    }
    for (const numKey of ["width", "height", "bandwidth"]) {
      if (item[numKey] !== undefined && (typeof item[numKey] !== "number" || !Number.isFinite(item[numKey]) || item[numKey] <= 0)) {
        throw new VerifyError(`${path}.${numKey} 必须是正数`, `修正 ${path}.${numKey} 数值`);
      }
    }
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (url) {
      if (/^\/(hls|seg|img)\b/i.test(url) || /^hg-inline:\/\//i.test(url)) {
        throw new VerifyError(
          `${path}.url 不得包含本地代理或 hg-inline:// 前缀`,
          "直接返回上游原始 https:// 地址或使用 playlist 字段",
        );
      }
      if (!/^https:\/\//i.test(url)) {
        throw new VerifyError(
          `${path}.url 必须是有效的 https:// 地址：${JSON.stringify(url)}`,
          "确保 qualities[].url 使用上游 https:// 地址",
        );
      }
    }
    const hasPl = item.playlist !== undefined && item.playlist !== null;
    if (hasPl) {
      if (!isInlineM3u8(item.playlist) || Buffer.byteLength(item.playlist, "utf8") > 1024 * 1024) {
        throw new VerifyError(
          `${path}.playlist 必须是以 #EXTM3U 开头且不超过 1 MiB 的字符串`,
          "检查 qualities[].playlist 格式与体积",
        );
      }
      if (item.playlistBaseUrl !== undefined && item.playlistBaseUrl !== null) {
        const base = typeof item.playlistBaseUrl === "string" ? item.playlistBaseUrl.trim() : "";
        if (!/^https:\/\//i.test(base)) {
          throw new VerifyError(
            `${path}.playlistBaseUrl 必须是有效的 https:// 地址`,
            "确保 playlistBaseUrl 为上游 https:// 基址",
          );
        }
      }
    }
    if (!url && !hasPl) {
      throw new VerifyError(
        `${path} 缺少有效的 url 或内联 playlist`,
        "每个画质条目必须至少提供 url 或 playlist",
      );
    }
    out.push(item);
  }
  return out;
}

function validatePlaybackPayload(manifest, pb, label = "playback()") {
  if (
    manifest.capabilities?.playback?.qualities !== undefined &&
    typeof manifest.capabilities.playback.qualities !== "boolean"
  ) {
    throw new VerifyError(
      "manifest.capabilities.playback.qualities 必须是布尔值",
      "将 manifest.capabilities.playback.qualities 设为 true 或 false",
    );
  }
  validateInlinePlaylists(pb?.inlinePlaylists, label);
  if (pb?.playlistHevc !== undefined && pb?.playlistHevc !== null) {
    if (!isInlineM3u8(pb.playlistHevc) || Buffer.byteLength(pb.playlistHevc, "utf8") > 1024 * 1024) {
      throw new VerifyError(
        `${label} 的 playlistHevc 必须是以 #EXTM3U 开头且不超过 1 MiB 的字符串`,
        "检查 playlistHevc 格式与体积",
      );
    }
  }
  const qualities = validatePlaybackQualities(pb?.qualities, label);
  const directUrls = [
    pb?.video_url,
    pb?.streams?.main,
    pb?.video_url_hevc,
    pb?.streams?.hevc,
    pb?.streams?.preview,
  ].filter((u) => typeof u === "string" && u.trim());
  for (const u of directUrls) {
    if (/^\/(hls|seg|img)\b/i.test(u.trim()) || /^hg-inline:\/\//i.test(u.trim())) {
      throw new VerifyError(
        `${label} 不得返回客户端本地媒体代理前缀（/hls、/seg、/img 或 hg-inline://）`,
        "直接返回上游原始 https:// 播放地址",
      );
    }
  }
  const playUrl = pb?.video_url || pb?.streams?.main || pb?.video_url_hevc || pb?.streams?.hevc || "";
  const hasInline = isInlineM3u8(pb?.playlist) || isInlineM3u8(pb?.playlistHevc);
  const hasPlayableQuality = qualities.length > 0;
  if (!hasInline && !hasPlayableQuality && !/^https:\/\//i.test(playUrl)) {
    throw new VerifyError(
      `${label} 未返回有效的 https:// 地址、qualities 或内联 playlist：${JSON.stringify(playUrl)}`,
      "核对 playback() 请求路径与返回字段（video_url、streams.main、qualities 或 playlist）",
    );
  }
  assertPlaybackFormatMatchesCapabilities(manifest, pb, label);
}

function collectHttpUrlsFromPlaylistText(text, baseUrl, onUrl) {
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m && !/^hg-inline:\/\//i.test(m[1])) {
        const resolved = resolveMediaUri(m[1], baseUrl);
        if (/^https?:\/\//i.test(resolved)) onUrl(resolved);
      }
      continue;
    }
    const resolved = resolveMediaUri(line, baseUrl);
    if (/^https?:\/\//i.test(resolved)) onUrl(resolved);
  }
}

async function probeMedia(manifest, playInfo) {
  const inlineMap = validateInlinePlaylists(playInfo?.inlinePlaylists, "playback()");
  const qualities = Array.isArray(playInfo?.qualities) ? playInfo.qualities : [];
  const pickedQuality = qualities.find((q) => q?.default === true)
    || qualities.find((q) => q?.isAuto === true)
    || qualities[0]
    || null;

  let playUrl = playInfo?.video_url || playInfo?.streams?.main || "";
  let inlinePlaylist = isInlineM3u8(playInfo?.playlist) ? playInfo.playlist.trim() : "";
  let mediaUrl = playInfo?.playlistBaseUrl || playUrl;
  if (!inlinePlaylist && !playUrl && pickedQuality) {
    if (isInlineM3u8(pickedQuality.playlist)) {
      inlinePlaylist = pickedQuality.playlist.trim();
      mediaUrl = pickedQuality.playlistBaseUrl || pickedQuality.url || playInfo?.playlistBaseUrl || "";
    } else if (pickedQuality.url) {
      playUrl = pickedQuality.url;
      mediaUrl = playUrl;
    }
  }
  if (!inlinePlaylist && !playUrl) {
    if (isInlineM3u8(playInfo?.playlistHevc)) {
      inlinePlaylist = playInfo.playlistHevc.trim();
      mediaUrl = playInfo?.playlistBaseUrl || "";
    } else {
      playUrl = playInfo?.video_url_hevc || playInfo?.streams?.hevc || "";
      mediaUrl = playUrl;
    }
  }

  let isMp4 = !inlinePlaylist && !/\.m3u8(\?|$)/i.test(playUrl) && Boolean(manifest.capabilities?.playback?.mp4);
  const defaultOrigin = (manifest.network?.origins || []).find((o) => !o.includes("*")) || "";
  const headers = playInfo?.headers || {};
  const customReferer = Boolean(headers.Referer);
  const reqHeaders = {
    "User-Agent": headers["User-Agent"] || "Mozilla/5.0",
    ...(headers.Referer ? { Referer: headers.Referer } : (defaultOrigin ? { Referer: `${defaultOrigin}/` } : {})),
    ...(headers.Origin ? { Origin: headers.Origin } : {}),
  };
  const seenOrigins = new Set();
  const track = (u) => { try { seenOrigins.add(new URL(u).origin); } catch { /* ignore */ } };
  const unlisted = () => [...seenOrigins].filter((o) => !originAllowed(`${o}/`, manifest.network?.mediaOrigins));
  const doFetch = (u, extra = {}) =>
    fetchMediaWithRefererFallback(u, { ...reqHeaders, ...extra }, customReferer, defaultOrigin);

  // Track origins across all declared qualities and inline child playlists so mediaOrigins coverage is complete.
  for (const q of qualities) {
    if (q?.url) track(q.url);
    if (isInlineM3u8(q?.playlist)) {
      collectHttpUrlsFromPlaylistText(q.playlist, q.playlistBaseUrl || playInfo?.playlistBaseUrl || "", track);
    }
  }
  for (const childText of Object.values(inlineMap)) {
    collectHttpUrlsFromPlaylistText(childText, playInfo?.playlistBaseUrl || "", track);
  }

  if (isMp4) {
    track(playUrl);
    const r = await doFetch(playUrl, { Range: "bytes=0-1023" });
    track(r.url);
    const buf = Buffer.from(await r.arrayBuffer());
    const headText = buf.toString("utf8");
    if ((r.status === 200 || r.status === 206) && headText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
      isMp4 = false;
    } else {
      return {
        ok: (r.status === 200 || r.status === 206) && buf.length > 0,
        stage: "mp4",
        status: r.status,
        bytes: buf.length,
        qualitiesCount: qualities.length,
        unlisted: unlisted(),
      };
    }
  }

  let mediaText = inlinePlaylist;
  const decryptList = Array.isArray(playInfo?.decrypt) ? playInfo.decrypt : (playInfo?.decrypt ? [playInfo.decrypt] : []);
  const encryptedPlaylist = manifest.media?.hlsUnwrap?.kind === "png-chunk"
    || decryptList.some((d) => d?.kind === "bytes" && (d.target === "playlist" || d.target === "all"));
  if (!mediaText) {
    track(playUrl);
    const r1 = await doFetch(playUrl);
    track(r1.url);
    const buf1 = Buffer.from(await r1.arrayBuffer());
    mediaUrl = r1.url;
    if (encryptedPlaylist) {
      return {
        ok: r1.ok && buf1.length > 0,
        stage: "wrapped_playlist",
        status: r1.status,
        bytes: buf1.length,
        qualitiesCount: qualities.length,
        unlisted: unlisted(),
      };
    }
    mediaText = buf1.toString("utf8");
    if (!r1.ok || !mediaText.includes("#EXTM3U")) {
      return { ok: false, stage: "master", status: r1.status, unlisted: unlisted() };
    }
  } else if (!mediaText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
    return { ok: false, stage: "inline_playlist", status: 0, unlisted: unlisted() };
  }

  const firstLines = mediaText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const isMaster = firstLines.some((l) => l.startsWith("#EXT-X-STREAM-INF:") || l.startsWith("#EXT-X-MEDIA:"));

  // If master references an inline audio track via #EXT-X-MEDIA:...,URI="<key>", verify that child track too.
  if (isMaster) {
    for (const l of firstLines) {
      if (!l.startsWith("#EXT-X-MEDIA:")) continue;
      const am = l.match(/URI="([^"]+)"/i);
      if (!am) continue;
      const audioRef = am[1].trim();
      if (Object.prototype.hasOwnProperty.call(inlineMap, audioRef)) {
        const audioLines = inlineMap[audioRef].split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const audioMapLine = audioLines.find((al) => al.startsWith("#EXT-X-MAP:") && /URI="([^"]+)"/i.test(al));
        const audioSeg = audioLines.find((al) => !al.startsWith("#"));
        const audioProbeRef = (audioMapLine?.match(/URI="([^"]+)"/i)?.[1]) || audioSeg || "";
        const audioProbeUrl = resolveMediaUri(audioProbeRef, mediaUrl);
        if (!audioProbeUrl) {
          return { ok: false, stage: "inline_audio_playlist", status: 0, unlisted: unlisted() };
        }
        track(audioProbeUrl);
        const ra = await doFetch(audioProbeUrl, { Range: "bytes=0-4095" });
        track(ra.url);
        const ab = Buffer.from(await ra.arrayBuffer());
        if (!((ra.status === 200 || ra.status === 206) && ab.length > 0)) {
          return { ok: false, stage: "inline_audio_segment", status: ra.status, unlisted: unlisted() };
        }
        break;
      }
    }
  }

  const sub = isMaster
    ? firstLines.find((l) => !l.startsWith("#"))
    : firstLines.find((l) => !l.startsWith("#") && /\.m3u8(\?|$)/i.test(l));
  if (sub && Object.prototype.hasOwnProperty.call(inlineMap, sub)) {
    mediaText = inlineMap[sub].trim();
    if (!mediaText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
      return { ok: false, stage: "inline_variant", status: 0, unlisted: unlisted() };
    }
  } else if (sub) {
    const subUrl = resolveMediaUri(sub, mediaUrl);
    if (subUrl) {
      track(subUrl);
      const r2 = await doFetch(subUrl);
      track(r2.url);
      const t2 = await r2.text();
      if (!r2.ok || !t2.includes("#EXTM3U")) {
        return { ok: false, stage: "variant", status: r2.status, unlisted: unlisted() };
      }
      mediaUrl = r2.url;
      mediaText = t2;
    }
  }

  const lines = mediaText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const keyLine = lines.find((l) => l.startsWith("#EXT-X-KEY:") && l.includes("URI="));
  if (keyLine) {
    const km = keyLine.match(/URI="([^"]+)"/);
    if (km && km[1].trim() !== "hg-inline://key") {
      const keyUrl = resolveMediaUri(km[1], mediaUrl);
      if (keyUrl) {
        track(keyUrl);
        const rk = await doFetch(keyUrl);
        track(rk.url);
        if (!rk.ok) return { ok: false, stage: "key", status: rk.status, unlisted: unlisted() };
      }
    }
  }
  const mapLine = lines.find((l) => l.startsWith("#EXT-X-MAP:") && /URI="([^"]+)"/i.test(l));
  if (mapLine) {
    const mm = mapLine.match(/URI="([^"]+)"/i);
    const mapUrl = mm ? resolveMediaUri(mm[1], mediaUrl) : "";
    if (mapUrl) {
      track(mapUrl);
      const rm = await doFetch(mapUrl, { Range: "bytes=0-4095" });
      track(rm.url);
      const mb = Buffer.from(await rm.arrayBuffer());
      if (!((rm.status === 200 || rm.status === 206) && mb.length > 0)) {
        return { ok: false, stage: "init_map", status: rm.status, unlisted: unlisted() };
      }
    }
  }
  const seg = lines.find((l) => !l.startsWith("#"));
  const segUrl = seg ? resolveMediaUri(seg, mediaUrl) : "";
  if (!segUrl) return { ok: false, stage: "empty_playlist", status: 200, unlisted: unlisted() };
  track(segUrl);
  const rs = await doFetch(segUrl, { Range: "bytes=0-4095" });
  track(rs.url);
  const sb = Buffer.from(await rs.arrayBuffer());
  return {
    ok: (rs.status === 200 || rs.status === 206) && sb.length > 0,
    stage: "segment",
    status: rs.status,
    bytes: sb.length,
    qualitiesCount: qualities.length,
    inlinePlaylistsCount: Object.keys(inlineMap).length,
    unlisted: unlisted(),
  };
}

function assertPositiveSafeInt(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new VerifyError(
      `${label} 必须是正安全整数，实际为：${JSON.stringify(value)}`,
      `将 ${label} 转为正安全整数（如 Number(rawId) 并校验 Number.isSafeInteger(id) && id > 0）`,
    );
  }
}

class VerifyError extends Error {
  constructor(message, fixHint = "") {
    super(message);
    this.fixHint = fixHint;
  }
}

function assertPlaybackFormatMatchesCapabilities(manifest, pb, label = "playback()") {
  const qualities = Array.isArray(pb?.qualities) ? pb.qualities : [];
  const allUrls = [
    pb?.video_url,
    pb?.streams?.main,
    pb?.video_url_hevc,
    pb?.streams?.hevc,
    ...qualities.map((q) => q?.url),
  ].filter((u) => typeof u === "string" && u.trim());
  const hasInline = isInlineM3u8(pb?.playlist)
    || isInlineM3u8(pb?.playlistHevc)
    || qualities.some((q) => isInlineM3u8(q?.playlist))
    || (pb?.inlinePlaylists && typeof pb.inlinePlaylists === "object" && Object.keys(pb.inlinePlaylists).length > 0);
  const capPb = manifest.capabilities?.playback || {};
  if ((pb?.streams?.mp4 || allUrls.some((u) => /\.mp4(?:[?#]|$)/i.test(u))) && !capPb.mp4) {
    throw new VerifyError(
      `${label} 返回了 MP4 播放地址，但 manifest.capabilities.playback.mp4 为 false`,
      "将 manifest.capabilities.playback.mp4 设为 true，使能力声明与实际返回流格式一致",
    );
  }
  if ((hasInline || allUrls.some((u) => /\.m3u8(?:[?#]|$)/i.test(u))) && !capPb.hls) {
    throw new VerifyError(
      `${label} 返回了 HLS (.m3u8) 播放地址，但 manifest.capabilities.playback.hls 为 false`,
      "将 manifest.capabilities.playback.hls 设为 true，使能力声明与实际返回流格式一致",
    );
  }
  if (allUrls.some((u) => /\.flv(?:[?#]|$)/i.test(u)) && !capPb.flv) {
    throw new VerifyError(
      `${label} 返回了 FLV (.flv) 播放地址，但 manifest.capabilities.playback.flv 为 false`,
      "将 manifest.capabilities.playback.flv 设为 true，使能力声明与实际返回流格式一致",
    );
  }
}

function classifyPlaybackGateError(message) {
  const msg = String(message || "");
  const isHardPaywall = /(?:vip|会员|會員|金币|金幣|积分|積分|付费|付費|购买|購買|开通|開通|余额|餘額|收费|收費|charge|coin|paywall|HTTP\s*402|\b402\b)/i.test(msg);
  const isLoginGate = /(?:need[_\s-]?login|请先?登[录錄入陸]|需要登[录錄入陸]|登[录錄入陸]后|未登[录錄入陸]|login\s*required|sign\s*in|HTTP\s*401|\b401\b|unauthorized)/i.test(msg);
  return { isLoginGate, isHardPaywall };
}

/** 1:1 parity with src-tauri/src/media_unwrap.rs::image_kind */
function detectPlainImageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 16 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii");
    if (/^(?:avif|avis|heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return `image/${brand.startsWith("avi") ? "avif" : "heif"}`;
  }
  return null;
}

/** 1:1 parity with src-tauri/src/media_unwrap.rs::scan_image_magic_offset */
function scanImageMagicOffset(buf, maxScanBytes = 4096) {
  if (!buf || buf.length < 12) return null;
  const limit = Math.min(Number(maxScanBytes) || 4096, buf.length - 12);
  for (let i = 0; i <= limit; i++) {
    const slice = buf.subarray(i);
    if (slice[0] === 0xff && slice[1] === 0xd8 && slice[2] === 0xff && slice[3] >= 0xc0) {
      return { offset: i, kind: "image/jpeg" };
    }
    if (slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47) {
      return { offset: i, kind: "image/png" };
    }
    if (slice[0] === 0x47 && slice[1] === 0x49 && slice[2] === 0x46 && slice[3] === 0x38) {
      return { offset: i, kind: "image/gif" };
    }
    if (
      slice[0] === 0x52 && slice[1] === 0x49 && slice[2] === 0x46 && slice[3] === 0x46 &&
      slice.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return { offset: i, kind: "image/webp" };
    }
    if (slice.length >= 16 && slice.subarray(4, 8).toString("ascii") === "ftyp") {
      const brand = slice.subarray(8, 12).toString("ascii");
      if (/^(?:avif|avis|heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) {
        return { offset: i, kind: `image/${brand.startsWith("avi") ? "avif" : "heif"}` };
      }
    }
  }
  return null;
}

function stripPkcs7Lenient(buf) {
  if (!buf || buf.length === 0) return buf;
  const pad = buf[buf.length - 1];
  if (pad > 0 && pad <= 16 && buf.length >= pad) {
    let ok = true;
    for (let i = buf.length - pad; i < buf.length; i++) {
      if (buf[i] !== pad) { ok = false; break; }
    }
    if (ok) return buf.subarray(0, buf.length - pad);
  }
  return buf;
}

/** 1:1 parity with src-tauri/src/source/manifest.rs::decode_fixed_key_material & decode_xor_key_material */
function decodeImageKeyMaterial(raw, expectedLen, keyEncoding) {
  const s = String(raw ?? "");
  const enc = keyEncoding ? String(keyEncoding).trim().toLowerCase() : "";
  if (enc === "hex") return Buffer.from(s.trim(), "hex");
  if (enc === "base64") return Buffer.from(s.trim().replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (enc === "utf8") return Buffer.from(s, "utf8");
  // Default Rust/preflight behavior: exact untrimmed ASCII length first (for AES), else trimmed base64/base64url
  if (!expectedLen) return Buffer.from(s, "utf8");
  if (s.length === expectedLen && !/[^\x00-\x7f]/.test(s)) return Buffer.from(s, "utf8");
  const trimmed = s.trim();
  const b64 = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (b64.length === expectedLen) return b64;
  return Buffer.from(s, "utf8");
}

/** 1:1 parity with src-tauri/src/media_unwrap.rs::decode_image_sync & manifest.rs::parse_image_decrypt */
function verifyCoverBytesWithSpec(rawBuf, spec) {
  if (!rawBuf || rawBuf.length === 0) {
    return { ok: false, reason: "封面响应体为空", fix: "确认封面 URL 与 manifest.media.imageHeaders.Referer 可正常返回图片字节" };
  }
  const plainDirect = detectPlainImageKind(rawBuf);
  if (!spec) {
    if (plainDirect) return { ok: true, kind: plainDirect, mode: "plaintext", outBytes: rawBuf.length };
    const hex = rawBuf.subarray(0, 12).toString("hex");
    const ascii = rawBuf.subarray(0, 24).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
    return {
      ok: false,
      reason: `封面响应非明文图片且未声明 manifest.media.imageDecrypt（首 12 字节 hex=${hex}, ascii="${ascii}"）`,
      fix: "若封面已加密，请将 probe-site.mjs 第 [5] 节输出的 imageDecrypt 块粘贴进 manifest.json 的 media 字段；若返回 HTML/403，请配置 manifest.media.imageHeaders.Referer",
    };
  }

  const alg = String(spec.algorithm || "").trim().toLowerCase();
  if (alg === "prefix-strip") {
    const hasStrip = spec.stripBytes !== undefined && spec.stripBytes !== null;
    if (hasStrip) {
      const strip = Number(spec.stripBytes || 0);
      if (strip > 0 && rawBuf.length > strip) {
        const k = detectPlainImageKind(rawBuf.subarray(strip));
        if (k) return { ok: true, kind: k, mode: alg, outBytes: rawBuf.length - strip };
      }
      if (plainDirect) return { ok: true, kind: plainDirect, mode: "plaintext-passthrough", outBytes: rawBuf.length };
      return { ok: false, reason: "prefix-strip 剥离后仍非有效图片魔数", fix: "核对 manifest.media.imageDecrypt.stripBytes 长度是否正确" };
    }
    // Rust manifest.rs:2022 maps prefix-strip without stripBytes to MagicScan { max_scan_bytes: unwrap_or(4096) }
    if (plainDirect) return { ok: true, kind: plainDirect, mode: "plaintext-passthrough", outBytes: rawBuf.length };
    const maxScan = Number(spec.maxScanBytes || 4096);
    const hit = scanImageMagicOffset(rawBuf, maxScan);
    if (hit) return { ok: true, kind: hit.kind, mode: "prefix-strip(magic-scan)", outBytes: rawBuf.length - hit.offset };
    return { ok: false, reason: `prefix-strip(magic-scan) 在前 ${maxScan} 字节内未找到图片魔数`, fix: "增大 maxScanBytes 或指定正确的 stripBytes" };
  }

  if (alg === "xor") {
    const key = decodeImageKeyMaterial(spec.key, 0, spec.keyEncoding);
    const offset = Number(spec.offset || 0);
    const limit = spec.limit ? Number(spec.limit) : rawBuf.length;
    if (offset === 0 && plainDirect) return { ok: true, kind: plainDirect, mode: "plaintext-passthrough", outBytes: rawBuf.length };
    const out = Buffer.from(rawBuf);
    const end = Math.min(out.length, offset + limit);
    for (let i = offset; i < end; i++) out[i] ^= key[(i - offset) % key.length];
    const k = detectPlainImageKind(out);
    if (k) return { ok: true, kind: k, mode: alg, outBytes: out.length };
    return { ok: false, reason: "XOR 解密后未命中有效图片魔数", fix: "核对 manifest.media.imageDecrypt 的 key / keyEncoding / offset / limit" };
  }

  if (plainDirect) {
    return { ok: true, kind: plainDirect, mode: "plaintext-passthrough", outBytes: rawBuf.length, warn: "响应本身已是明文图片，如非混排站点可移除冗余 imageDecrypt" };
  }

  if (alg === "magic-scan") {
    const maxScan = Number(spec.maxScanBytes || 4096);
    const hit = scanImageMagicOffset(rawBuf, maxScan);
    if (hit) return { ok: true, kind: hit.kind, mode: alg, outBytes: rawBuf.length - hit.offset };
    return { ok: false, reason: `magic-scan 在前 ${maxScan} 字节内未找到图片魔数`, fix: "增大 maxScanBytes（上限 4096）或确认封面并非加密而是前缀伪装" };
  }

  if (/^aes-(128|256)-(cbc|ecb)$/.test(alg)) {
    if (rawBuf.length % 16 !== 0) {
      return { ok: false, reason: `密文长度 ${rawBuf.length} 不是 16 字节整数倍，无法执行 ${alg}`, fix: "检查封面 URL 是否返回了报错页面、HTML 或未加密文件" };
    }
    const keyLen = alg.startsWith("aes-256") ? 32 : 16;
    const isEcb = alg.endsWith("-ecb");
    const key = decodeImageKeyMaterial(spec.key, keyLen, spec.keyEncoding);
    const iv = isEcb ? null : decodeImageKeyMaterial(spec.iv, 16, spec.keyEncoding);
    try {
      const dec = crypto.createDecipheriv(alg, key, iv);
      dec.setAutoPadding(false);
      const plain = stripPkcs7Lenient(Buffer.concat([dec.update(rawBuf), dec.final()]));
      const k = detectPlainImageKind(plain);
      if (k) return { ok: true, kind: k, mode: alg, outBytes: plain.length };
      return {
        ok: false,
        reason: `${alg} 解密后首 8 字节为 ${plain.subarray(0, 8).toString("hex")}，不是有效的 JPEG/PNG/WebP/GIF/AVIF 图片`,
        fix: "核对 manifest.media.imageDecrypt 的 algorithm、key、iv 与 keyEncoding 是否与 probe-site.mjs 实测一致",
      };
    } catch (e) {
      return { ok: false, reason: `${alg} 解密异常：${e.message}`, fix: "检查 key/iv 长度及编码（AES-128 需 16B，AES-256 需 32B）" };
    }
  }

  return { ok: false, reason: `未知 imageDecrypt.algorithm：${alg}`, fix: "仅支持 aes-128-cbc/aes-128-ecb/aes-256-cbc/aes-256-ecb/xor/prefix-strip/magic-scan" };
}

function packAndRecheck(pkg, outDir) {
  const t0 = Date.now();
  const cleanPkg = {
    schemaVersion: 1,
    manifest: { ...pkg.manifest, runtime: { kind: pkg.manifest.runtime?.kind ?? "quickjs", entry: "inline" } },
    code: pkg.code,
    updateUrls: Array.isArray(pkg.updateUrls) ? pkg.updateUrls : [],
  };
  if (pkg.signature) cleanPkg.signature = pkg.signature;
  validateSourcePackage(cleanPkg);
  checkSourceScriptSyntax(cleanPkg.code);

  const jsonText = `${JSON.stringify(cleanPkg, null, 2)}\n`;
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(cleanPkg), "utf8"), { level: zlib.constants.Z_BEST_COMPRESSION });
  const shareCode = `hghubx-src://${gz.toString("base64url")}`;
  if (Buffer.byteLength(jsonText) > MAX_INPUT_BYTES) {
    throw new VerifyError("输出 JSON 超过 2 MiB 上限", "精简 source.js 体积至 2 MiB 以内");
  }
  if (Buffer.byteLength(shareCode) > MAX_INPUT_BYTES) {
    throw new VerifyError("分享口令超过 2 MiB 上限", "精简 source.js 体积");
  }

  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const baseName = `${cleanPkg.manifest.id}-v${cleanPkg.manifest.version}`;
  const jsonPath = path.join(resolvedOut, `${baseName}.json`);
  const sharePath = path.join(resolvedOut, `${baseName}.share.txt`);
  fs.writeFileSync(jsonPath, jsonText, "utf8");
  fs.writeFileSync(sharePath, `${shareCode}\n`, "utf8");

  // Read back and verify integrity
  const reread = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  validateSourcePackage(reread);
  checkSourceScriptSyntax(reread.code);
  const origHash = crypto.createHash("sha256").update(cleanPkg.code, "utf8").digest("hex");
  const readHash = crypto.createHash("sha256").update(reread.code, "utf8").digest("hex");
  if (origHash !== readHash) {
    throw new VerifyError("打包回读校验失败：代码 SHA-256 不一致", "检查输出目录权限后重试");
  }
  return {
    jsonPath,
    sharePath,
    bytes: Buffer.byteLength(jsonText),
    shareChars: shareCode.length,
    sha256Prefix: readHash.slice(0, 12),
    ms: Date.now() - t0,
  };
}

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) w += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  return w;
}

function padDisplay(str, width) {
  const s = String(str).trim();
  return s + " ".repeat(Math.max(0, width - displayWidth(s)));
}

function deriveDefaultSearchKeyword(title) {
  const cleaned = String(title || "").replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  return cleaned.length >= 2 ? cleaned.slice(0, 2) : "a";
}

async function main() {
  const totalStart = Date.now();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const { pkg, entryLabel } = loadTargetPackage(args.target);
  const manifest = pkg.manifest;
  const warnings = [];
  const rows = [];
  const report = {
    sourceId: manifest.id,
    version: manifest.version,
    checks: {},
    warnings,
  };
  const eq = "═".repeat(78);
  const hr = "─".repeat(78);
  const addRow = (status, label, ms, summary) => rows.push({ status, label, ms, summary });

  if (!args.json) {
    console.log(eq);
    console.log(` HGhubX 视频源验收报告  |  ${manifest.id} (v${manifest.version})`);
    console.log(eq);
    console.log(`  ${padDisplay("状态", 7)} ${padDisplay("检查项", 18)}   耗时   结果摘要`);
    console.log(hr);
  }
  const emitRow = (status, label, ms, summary) => {
    addRow(status, label, ms, summary);
    if (!args.json) {
      const tag = `[${status}]`.padEnd(7);
      const msStr = `${ms}ms`.padStart(6);
      console.log(`  ${tag} ${padDisplay(label, 18)} ${msStr}   ${summary}`);
    }
  };

  // 1. Offline schema preflight + Stage 0 Batch Static Pre-flight (runs BEFORE vm.Script syntax check so ESM import/export gets an actionable fix card!)
  let t0 = Date.now();
  validateSourcePackage(pkg);
  const forbidden = scanForbiddenApis(pkg.code);
  if (forbidden.length > 0) {
    const linesOut = forbidden.slice(0, 12).map((h, i) =>
      `  ${i + 1}. [${h.code}] ${entryLabel}:${h.line} (${h.name})\n` +
      `     源码：${h.src || "-"}\n` +
      `     修法：${h.hint}`
    ).join("\n");
    const err = new VerifyError(
      `STAGE 0 静态预检发现 ${forbidden.length} 处阻断错误（已跳过运行）：\n${linesOut}`,
      `一次性修完以上 ${forbidden.length} 处后重跑 verify-source.mjs（已含完整修法，无需查看脚本源码）`,
    );
    err.isStage0 = true;
    throw err;
  }
  checkSourceScriptSyntax(pkg.code, entryLabel);
  if (manifest.capabilities?.catalog?.categories && (!Array.isArray(manifest.catalog?.channels) || manifest.catalog.channels.length === 0)) {
    throw new VerifyError(
      "manifest.capabilities.catalog.categories 为 true，但未声明 manifest.catalog.channels（客户端「分类」页将不会显示任何频道）",
      "在 manifest.json 顶层补充 catalog.channels（至少 1 项 { id, label }），或将 capabilities.catalog.categories 设为 false",
    );
  }
  report.checks.preflight = "ok";
  report.checks.forbiddenScan = "ok";
  emitRow("PASS", "静态契约与净度", Date.now() - t0, "Schema 合法，QuickJS 与宿主 API 零违规");

  const isOfflineSource =
    !(manifest.network?.origins?.length) &&
    !(manifest.network?.mediaOrigins?.length) &&
    !(manifest.network?.publishOrigins?.length);

  const storage = new Map();
  const stats = { syncFetchCalls: 0 };
  const sandbox = createStrictSandbox(pkg, entryLabel, storage, stats);

  // 2. Account feature / export 1:1 contract check (offline, catches SRC_UNSUPPORTED before runtime)
  if (manifest.capabilities?.account) {
    const exp = sandbox.exports || {};
    const hasFn = (name) => typeof exp[name] === "function";
    const missing = [];
    for (const baseMethod of ["login", "me", "logout"]) {
      if (!hasFn(baseMethod)) missing.push(`capabilities.account=true 缺少 ${baseMethod}()`);
    }
    const accCfg = manifest.account && typeof manifest.account === "object" ? manifest.account : {};
    if (accCfg.register?.enabled && !hasFn("register")) {
      missing.push("account.register.enabled=true 缺少 register()");
    }
    const allFields = [
      ...(Array.isArray(accCfg.login?.fields) ? accCfg.login.fields : []),
      ...(Array.isArray(accCfg.register?.fields) ? accCfg.register.fields : []),
    ];
    if (allFields.some((f) => f && f.type === "code") && !hasFn("authSendCode")) {
      missing.push("account 表单含 type=\"code\" 字段但缺少 authSendCode()");
    }
    if (allFields.some((f) => f && f.type === "captcha") && !hasFn("authCaptcha")) {
      missing.push("account 表单含 type=\"captcha\" 字段但缺少 authCaptcha()");
    }
    // Same defaults as src/shared/api/api.ts::resolveAccountFeatures (all default to true unless explicitly false)
    const feat = accCfg.features && typeof accCfg.features === "object" ? accCfg.features : {};
    const featureGroups = [
      { key: "favorites", enabled: feat.favorites !== false, methods: ["collect", "like"] },
      { key: "history", enabled: feat.history !== false, methods: ["accountHistory", "accountHistoryRecord", "accountHistoryDelete"] },
      { key: "following", enabled: feat.following !== false, methods: ["following", "follow"] },
      { key: "profile", enabled: feat.profile !== false, methods: ["user", "userStats", "userVideos"] },
    ];
    for (const group of featureGroups) {
      if (!group.enabled) continue;
      const absent = group.methods.filter((m) => !hasFn(m));
      if (absent.length > 0) {
        missing.push(`account.features.${group.key} 为开启状态（未声明时默认 true），但未导出 ${absent.join(" / ")}`);
      }
    }
    if (missing.length > 0) {
      throw new VerifyError(
        `账号能力声明与导出方法不一致（将导致客户端触发 SRC_UNSUPPORTED）：\n  - ${missing.join("\n  - ")}`,
        "补齐缺失的导出方法，或在 manifest.account.features 中将站点不支持的项显式设为 false（如 profile: false、following: false）",
      );
    }
  }

  // 3. init
  if (typeof sandbox.exports?.init === "function") {
    t0 = Date.now();
    const initRes = await sandbox.call("init", {});
    report.checks.init = initRes ?? { ok: true };
    emitRow("PASS", "插件初始化 init", Date.now() - t0, JSON.stringify(initRes));
  }

  // 4. home (or posts for posts-only sources)
  const isPostsOnly = Boolean(manifest.capabilities?.posts)
    && !manifest.capabilities?.home
    && !manifest.capabilities?.detail?.episodes
    && !(manifest.capabilities?.playback?.hls || manifest.capabilities?.playback?.mp4);
  const cardKey = (x) => `${x?.kind === "post" ? "post" : "video"}:${x?.id}`;
  const assertNoUndeclaredPostCard = (items, label) => {
    if (manifest.capabilities?.posts || !Array.isArray(items)) return;
    if (items.some((x) => x && x.kind === "post")) {
      throw new VerifyError(
        `${label} 返回了 kind="post" 的图文卡片，但 manifest.capabilities.posts 为 false`,
        "启用 manifest.capabilities.posts: true 并导出 post({ id })，否则请不要返回 kind=\"post\"",
      );
    }
  };
  let sampleId = 0;
  let samplePostId = 0;
  let sampleTitle = "";
  let sampleCover = "";
  if (manifest.capabilities?.home) {
    t0 = Date.now();
    const h1 = await sandbox.call("home", { page: 1, size: 20 });
    if (!Array.isArray(h1?.items) || h1.items.length < 1) {
      throw new VerifyError(
        "home({ page: 1 }) 必须返回至少 1 条条目（否则客户端检测不通过）",
        "检查 home() 请求路径与响应数组提取逻辑，对照 probe-site.mjs 第 [2] 节样例字段",
      );
    }
    assertNoUndeclaredPostCard(h1.items, "home(1)");
    const firstVideo = h1.items.find((x) => x && x.kind !== "post");
    const firstPost = h1.items.find((x) => x && x.kind === "post");
    if (firstVideo) {
      assertPositiveSafeInt(firstVideo.id, "home(1).items[video].id");
      sampleId = firstVideo.id;
      sampleTitle = String(firstVideo.title || "");
      sampleCover = String(firstVideo.cover || "");
    }
    if (firstPost) {
      assertPositiveSafeInt(firstPost.id, "home(1).items[post].id");
      samplePostId = firstPost.id;
      if (!sampleTitle) sampleTitle = String(firstPost.title || "");
      if (!sampleCover) sampleCover = String(firstPost.cover || "");
    }
    let dupWithPage1 = 0;
    if ((h1.pagination?.pages || 0) >= 2) {
      const h2 = await sandbox.call("home", { page: 2, size: 20 });
      const ids1 = new Set(h1.items.map(cardKey));
      const h2Items = Array.isArray(h2?.items) ? h2.items : [];
      dupWithPage1 = h2Items.filter((x) => ids1.has(cardKey(x))).length;
      if (h2Items.length >= 3 && dupWithPage1 === h2Items.length) {
        throw new VerifyError(
          `home() 第 2 页全部 ${h2Items.length} 条 ID 与第 1 页完全重复（假分页）`,
          "核对分页参数名（page/pg/p）与 probe-site.mjs 分页实测一致，确保传入 page=2 能拿到下一页数据",
        );
      }
      if (dupWithPage1 > 0) warnings.push(`home 第 2 页与第 1 页存在 ${dupWithPage1} 条重复 ID`);
    }
    report.checks.home = { count: h1.items.length, firstId: sampleId || samplePostId, pagination: h1.pagination, dupWithPage1 };
    emitRow("PASS", "首页与翻页去重", Date.now() - t0, `${h1.items.length} 条，首条=${sampleId || samplePostId}，第 2 页重复=${dupWithPage1}`);
  } else if (isPostsOnly) {
    t0 = Date.now();
    let ps = null;
    if (typeof sandbox.exports?.posts === "function") {
      ps = await sandbox.call("posts", { page: 1, size: 20, sort: null });
    }
    if ((!Array.isArray(ps?.items) || ps.items.length < 1) && typeof sandbox.exports?.postCategories === "function" && typeof sandbox.exports?.postCategory === "function") {
      const cats = await sandbox.call("postCategories", {});
      const firstRoute = cats?.items?.[0]?.route;
      if (firstRoute) {
        ps = await sandbox.call("postCategory", { route: firstRoute, page: 1, size: 20, sort: null });
      }
    }
    if (Array.isArray(ps?.items) && ps.items[0]) {
      assertPositiveSafeInt(ps.items[0].id, "posts(1).items[0].id");
      samplePostId = ps.items[0].id;
      sampleTitle = String(ps.items[0].title || "");
      sampleCover = String(ps.items[0].cover || "");
      report.checks.posts = { count: ps.items.length, firstId: samplePostId };
      emitRow("PASS", "纯图文帖子列表", Date.now() - t0, `${ps.items.length} 条，首条=${samplePostId}`);
    }
  }

  // 5. search (hit + miss)
  const searchKind = isPostsOnly ? "post" : "video";
  const searchKw = args.search || deriveDefaultSearchKeyword(sampleTitle);
  t0 = Date.now();
  const sr = await sandbox.call("search", { q: searchKw, page: 1, size: 10, kind: searchKind });
  if (sr?.keyword !== searchKw) {
    throw new VerifyError(
      `search() 必须回传 keyword="${searchKw}"，实际为 ${JSON.stringify(sr?.keyword)}`,
      "在 search() 返回对象中固定写入 keyword: q",
    );
  }
  if (!Array.isArray(sr?.items) || !sr?.pagination) {
    throw new VerifyError(
      "search() 必须返回 { keyword, items, pagination }",
      "按标准 Page 结构返回 { keyword: q, items, pagination: { page, pages, size, total } }",
    );
  }
  if (searchKind === "video") {
    assertNoUndeclaredPostCard(sr.items, "search(1)");
    const srVideo = sr.items.find((x) => x && x.kind !== "post");
    const srPost = sr.items.find((x) => x && x.kind === "post");
    if (!sampleId && srVideo) {
      assertPositiveSafeInt(srVideo.id, "search.items[video].id");
      sampleId = srVideo.id;
      if (!sampleCover) sampleCover = String(srVideo.cover || "");
    }
    if (!samplePostId && srPost) {
      assertPositiveSafeInt(srPost.id, "search.items[post].id");
      samplePostId = srPost.id;
      if (!sampleCover) sampleCover = String(srPost.cover || "");
    }
  } else if (!samplePostId && sr.items[0]) {
    assertPositiveSafeInt(sr.items[0].id, "search.items[0].id");
    samplePostId = sr.items[0].id;
    if (!sampleCover) sampleCover = String(sr.items[0].cover || "");
  }
  let searchDupWithPage1 = 0;
  if ((sr.pagination?.pages || 0) >= 2 && sr.items.length >= 3) {
    const sr2 = await sandbox.call("search", { q: searchKw, page: 2, size: 10, kind: searchKind });
    const sIds1 = new Set(sr.items.map(cardKey));
    const sr2Items = Array.isArray(sr2?.items) ? sr2.items : [];
    searchDupWithPage1 = sr2Items.filter((x) => sIds1.has(cardKey(x))).length;
    if (sr2Items.length >= 3 && searchDupWithPage1 === sr2Items.length) {
      throw new VerifyError(
        `search("${searchKw}") 第 2 页全部 ${sr2Items.length} 条 ID 与第 1 页完全重复（搜索假分页或漏传 page 参数）`,
        "核对上游搜索分页参数或路径（如 ?page=2 或 /search/page/2/）；若上游搜索不支持分页，应返回 pages: items.length ? 1 : 0 并在 page > 1 返回 items: []",
      );
    }
    if (searchDupWithPage1 > 0) warnings.push(`search 第 2 页与第 1 页存在 ${searchDupWithPage1} 条重复 ID`);
  }
  const miss = await sandbox.call("search", { q: "__hghubx_no_match_998877__", page: 1, size: 10, kind: searchKind });
  const missCount = Array.isArray(miss?.items) ? miss.items.length : -1;
  if (missCount > 0) warnings.push(`冷门乱码词搜索返回了 ${missCount} 条结果，请检查是否泄露了上游兜底热榜`);
  if (missCount === 0 && ((miss?.pagination?.pages || 0) > 0 || (miss?.pagination?.total || 0) > 0)) {
    warnings.push(`空搜索结果仍返回非零分页（pages=${miss?.pagination?.pages}, total=${miss?.pagination?.total}），无结果时应严格归零为 pages: 0, total: 0`);
  }
  report.checks.search = { kind: searchKind, query: searchKw, hits: sr.items.length, dupWithPage1: searchDupWithPage1, missCount };
  emitRow("PASS", "搜索命中与防兜底", Date.now() - t0, `kind=${searchKind}，命中("${searchKw}")=${sr.items.length} 条，第 2 页重复=${searchDupWithPage1}，乱码词=${missCount} 条`);

  // 6. Extended capabilities
  if (!args.skipExtended) {
    const cap = manifest.capabilities || {};
    if (cap.catalog?.categories && Array.isArray(manifest.catalog?.channels) && manifest.catalog.channels.length > 0) {
      t0 = Date.now();
      const ch = manifest.catalog.channels.find((c) => c.kind !== "post") || manifest.catalog.channels[0];
      if (ch && ch.kind !== "post") {
        const firstSort = Array.isArray(ch.sorts) && ch.sorts.length
          ? (typeof ch.sorts[0] === "string" ? ch.sorts[0] : ch.sorts[0].key)
          : null;
        const catRes = await sandbox.call("category", { cate: ch.id, page: 1, size: 10, sort: firstSort, jsonOnly: false });
        if (!Array.isArray(catRes?.items)) throw new VerifyError(`category("${ch.id}") 未返回 items 数组`, "返回 { items, pagination }");
        assertNoUndeclaredPostCard(catRes.items, `category("${ch.id}")`);
        const catPost = catRes.items.find((x) => x && x.kind === "post");
        if (!samplePostId && catPost) {
          assertPositiveSafeInt(catPost.id, `category("${ch.id}").items[post].id`);
          samplePostId = catPost.id;
        }
        report.checks.category = { cate: ch.id, count: catRes.items.length };
        emitRow("PASS", "分类列表扩展  ", Date.now() - t0, `cate="${ch.id}" -> ${catRes.items.length} 条`);
      }
    }
    if (cap.catalog?.rankings) {
      t0 = Date.now();
      const rk = await sandbox.call("rank", { kind: "hot" });
      if (!Array.isArray(rk?.items)) throw new VerifyError("rank({ kind: 'hot' }) 未返回 items 数组", "返回 { type, items } 且条目含正整数 video_id");
      if (rk.items[0]) assertPositiveSafeInt(rk.items[0].video_id, "rank.items[0].video_id");
      const sh = await sandbox.call("searchHot", {});
      if (!Array.isArray(sh?.items)) throw new VerifyError("searchHot({}) 未返回 items 数组", "同时导出 searchHot() 返回 { items: [{ video_id, title, plays }] }");
      if (sh.items[0]) assertPositiveSafeInt(sh.items[0].video_id, "searchHot.items[0].video_id");
      report.checks.rankings = { rankCount: rk.items.length, searchHotCount: sh.items.length };
      emitRow("PASS", "榜单与热搜扩展", Date.now() - t0, `rank=${rk.items.length}，searchHot=${sh.items.length}`);
    }
    if (cap.catalog?.tags) {
      t0 = Date.now();
      const tg = await sandbox.call("tags", {});
      const ht = await sandbox.call("hotTags", {});
      const firstTag = tg?.categories?.[0]?.tags?.[0]?.name || ht?.items?.[0]?.name;
      let tvCount = 0;
      if (firstTag) {
        const tv = await sandbox.call("tagVideos", { tag: firstTag, page: 1, size: 10, sort: null });
        if (!Array.isArray(tv?.items)) throw new VerifyError(`tagVideos("${firstTag}") 未返回 items 数组`, "tagVideos 按 TagItem.name（显示名）查询并返回 Page");
        tvCount = tv.items.length;
      }
      report.checks.tags = { groups: tg?.categories?.length || 0, hot: ht?.items?.length || 0, sampleTag: firstTag || "", tvCount };
      emitRow("PASS", "标签体系扩展  ", Date.now() - t0, `分组=${tg?.categories?.length || 0}，热门=${ht?.items?.length || 0}，样本="${firstTag || ""}"(${tvCount})`);
    }
    if (cap.catalog?.topics) {
      t0 = Date.now();
      const tp = await sandbox.call("topics", {});
      if (!Array.isArray(tp?.items)) throw new VerifyError("topics({}) 未返回 items 数组", "若不支持专题请在 manifest.capabilities.catalog 显式设 topics: false");
      if (tp.items[0]?.slug) {
        const td = await sandbox.call("topic", { slug: tp.items[0].slug, page: 1, size: 10 });
        if (!Array.isArray(td?.videos?.items)) throw new VerifyError("topic() 未返回 videos.items", "返回 { topic, videos: Page }");
      }
      report.checks.topics = { count: tp.items.length };
      emitRow("PASS", "专题列表扩展  ", Date.now() - t0, `${tp.items.length} 个专题`);
    }
    if (cap.posts && !isPostsOnly) {
      t0 = Date.now();
      const ps = await sandbox.call("posts", { page: 1, size: 10, sort: null });
      if (!Array.isArray(ps?.items)) throw new VerifyError("posts() 未返回 items 数组", "返回 { items, pagination }");
      if (ps.items[0]) {
        assertPositiveSafeInt(ps.items[0].id, "posts.items[0].id");
        if (!samplePostId) samplePostId = ps.items[0].id;
        await sandbox.call("post", { id: ps.items[0].id });
      }
      const srPost = await sandbox.call("search", { q: searchKw, page: 1, size: 10, kind: "post" });
      if (srPost?.keyword !== searchKw || !Array.isArray(srPost?.items) || !srPost?.pagination) {
        throw new VerifyError(
          "启用 posts 后 search({ kind: \"post\" }) 必须返回 { keyword, items, pagination }",
          "在 search() 中处理 kind === \"post\" 并回传 keyword: q",
        );
      }
      report.checks.posts = { count: ps.items.length, searchCount: srPost.items.length };
      emitRow("PASS", "图文帖子扩展  ", Date.now() - t0, `posts=${ps.items.length} 条，search(post)=${srPost.items.length} 条`);
    }
  }

  if (isPostsOnly) {
    if (!samplePostId) {
      throw new VerifyError("posts()、postCategory() 与 search(kind=\"post\") 均未返回可测试的 samplePostId", "检查帖子列表或搜索响应解析，确保返回至少 1 条正整数 id 帖子");
    }
  } else if (!sampleId) {
    throw new VerifyError("home() 与 search() 均未返回可测试的 sampleId", "检查列表/搜索响应解析，确保返回至少 1 条正整数 id 视频条目");
  }

  // 7. Cold sandbox direct detail/post + playback (no shared in-memory state!)
  t0 = Date.now();
  const coldSandbox = createStrictSandbox(pkg, entryLabel, storage, stats);
  let det = null;
  if (isPostsOnly) {
    const postDet = await coldSandbox.call("post", { id: samplePostId });
    if (!postDet || typeof postDet !== "object" || Number(postDet.id) !== samplePostId) {
      throw new VerifyError("冷沙箱 post({ id }) 未返回匹配帖子详情", "检查 post() 响应解析，确保返回含同 id 的 Post 对象");
    }
    let unknownPostThrew = false;
    let unknownPostResult = null;
    try {
      unknownPostResult = await coldSandbox.call("post", { id: 9007199254740001 });
    } catch {
      unknownPostThrew = true;
    }
    if (!unknownPostThrew) {
      if (!isOfflineSource && unknownPostResult && unknownPostResult.id === samplePostId) {
        throw new VerifyError(
          `post() 传入不存在的 ID 时未抛错，反而回退返回了样本帖子 id=${samplePostId}`,
          "检查上游错误信封并 throw makeUserError(\"未找到该帖子\")，严禁回退第 1 条",
        );
      }
      warnings.push("post() 传入不存在的 ID 时未抛错（请校验上游错误信封并 throw，勿回退第 1 条）");
    }
    report.checks.coldPost = { id: postDet.id, title: postDet.title, unknownThrew: unknownPostThrew };
    emitRow("PASS", "冷沙箱帖子直开", Date.now() - t0, `id=${postDet.id}，未知 ID 抛错=${unknownPostThrew}`);
    if (!sampleCover && postDet?.cover) sampleCover = String(postDet.cover);
  } else {
    det = await coldSandbox.call("detail", { id: sampleId });
    if (!det || !Array.isArray(det.episodes) || det.episodes.length < 1) {
      throw new VerifyError(
        "冷沙箱 detail({ id }) 未返回有效 episodes",
        "检查 detail() 响应解析，确保 episodes 非空且每集含正整数 ep_num（从 1 起）",
      );
    }
    assertPositiveSafeInt(det.episodes[0].ep_num, "detail.episodes[0].ep_num");
    if (det.episodes.some((e) => /暂无视频|暫無視頻|无视频|無視頻|no\s*video/i.test(String(e?.title || "")))) {
      warnings.push("detail() 分集标题包含「暂无视频」类占位文案，请过滤无视频纯图文条目或通过 posts: true 分轨建模");
    }
    let unknownThrew = false;
    let unknownResult = null;
    try {
      unknownResult = await coldSandbox.call("detail", { id: 9007199254740001 });
    } catch {
      unknownThrew = true;
    }
    if (!unknownThrew) {
      if (!isOfflineSource && unknownResult && unknownResult.id === sampleId) {
        throw new VerifyError(
          `detail() 传入不存在的 ID 时未抛错，反而回退返回了样本影片 id=${sampleId}`,
          "检查上游错误信封（如 status === 0 或空 list）并 throw makeUserError(\"未找到该影片\")，严禁回退第 1 条",
        );
      }
      warnings.push("detail() 传入不存在的 ID 时未抛错（请校验上游错误信封如 status===0 并 throw，勿回退第 1 条）");
    }
    report.checks.coldDetail = { id: det.id, title: det.title, episodes: det.episodes.length, firstEp: det.episodes[0].ep_num, unknownThrew };
    emitRow("PASS", "冷沙箱详情直开", Date.now() - t0, `id=${det.id}，${det.episodes.length} 集，未知 ID 抛错=${unknownThrew}`);
    if (!sampleCover && det?.cover) sampleCover = String(det.cover);
    if (samplePostId && manifest.capabilities?.posts) {
      t0 = Date.now();
      const postDet = await coldSandbox.call("post", { id: samplePostId });
      if (!postDet || typeof postDet !== "object" || Number(postDet.id) !== samplePostId) {
        throw new VerifyError("冷沙箱 post({ id }) 未返回匹配混排帖子详情", "检查 post() 响应解析，确保混排 kind=\"post\" 的 id 可被 post({ id }) 直开");
      }
      report.checks.coldPost = { id: postDet.id, title: postDet.title };
      emitRow("PASS", "混排帖子冷直开", Date.now() - t0, `id=${postDet.id}`);
    }
  }

  if (!isPostsOnly && !args.skipExtended && manifest.capabilities?.detail?.related) {
    t0 = Date.now();
    const rel = await coldSandbox.call("related", { id: sampleId });
    if (!Array.isArray(rel?.items)) throw new VerifyError("related({ id }) 未返回 items 数组", "返回 { items: VideoCard[] }");
    report.checks.related = { count: rel.items.length };
    emitRow("PASS", "相关推荐扩展  ", Date.now() - t0, `${rel.items.length} 条`);
  }
  if (!isPostsOnly && det && !args.skipExtended && manifest.capabilities?.detail?.comments) {
    t0 = Date.now();
    const cmt = await coldSandbox.call("comments", { id: sampleId, ep: det.episodes[0].ep_num, page: 1, size: 10 });
    if (!Array.isArray(cmt?.items) || !cmt?.pagination) throw new VerifyError("comments() 未返回 { ep, items, pagination }", "返回 { ep, items, pagination }");
    report.checks.comments = { count: cmt.items.length };
    emitRow("PASS", "评论列表扩展  ", Date.now() - t0, `${cmt.items.length} 条`);
  }

  // 8. Cover (HTTP + 1:1 Rust-parity magic & imageDecrypt check) & playback live media probe
  if (sampleCover && !/^https:\/\//i.test(sampleCover) && !sampleCover.startsWith("data:image/")) {
    throw new VerifyError(
      `封面 URL 必须是完整 https:// 地址（禁止相对路径或 http://）：${sampleCover}`,
      "在 absHttpsUrl() 中将相对路径补全为 https:// 绝对地址",
    );
  }
  if (sampleCover.includes("#")) {
    warnings.push("封面 URL 仍包含 # 片段（建议去掉 # 后缀，并将 #fb= 备用地址放入 cover_fallbacks）");
  }
  if (!args.skipMedia && !isOfflineSource) {
    if (!sampleCover) {
      warnings.push("首页与详情均未返回封面 URL（请核对封面字段映射，避免客户端列表卡片缺图）");
    } else if (/^https:\/\//i.test(sampleCover)) {
      t0 = Date.now();
      const cleanCover = sampleCover.split("#")[0];
      const defaultOrigin = (manifest.network?.origins || []).find((o) => !o.includes("*")) || "";
      const imgHeaders = manifest.media?.imageHeaders || {};
      const imgHeaderAllowedOrigins = manifest.media?.imageHosts?.length
        ? manifest.media.imageHosts
        : [...(manifest.network?.origins || []), ...(manifest.network?.mediaOrigins || [])];
      const allowCustomImgHeaders = Object.keys(imgHeaders).length > 0 && originAllowed(cleanCover, imgHeaderAllowedOrigins);
      const customImgRef = allowCustomImgHeaders && Boolean(imgHeaders.Referer);
      const coverHeaders = {
        "User-Agent": (allowCustomImgHeaders && imgHeaders["User-Agent"]) || "Mozilla/5.0",
        ...(customImgRef ? { Referer: imgHeaders.Referer } : (defaultOrigin ? { Referer: `${defaultOrigin}/` } : {})),
      };
      const rc = await fetchMediaWithRefererFallback(cleanCover, coverHeaders, customImgRef, defaultOrigin);
      const cb = Buffer.from(await rc.arrayBuffer());
      const finalCoverUrl = rc.url || cleanCover;
      const inMediaInitial = originAllowed(cleanCover, manifest.network?.mediaOrigins);
      const inMediaFinal = originAllowed(finalCoverUrl, manifest.network?.mediaOrigins);
      const inMedia = inMediaInitial && inMediaFinal;
      if (!rc.ok || cb.length === 0) {
        throw new VerifyError(
          `封面探活失败：HTTP ${rc.status} (${cleanCover})`,
          "检查封面 URL 拼接或配置 manifest.media.imageHeaders.Referer",
        );
      }
      const decCheck = verifyCoverBytesWithSpec(cb, manifest.media?.imageDecrypt);
      report.checks.coverProbe = {
        status: rc.status,
        bytes: cb.length,
        inMediaOrigins: inMedia,
        imageKind: decCheck.kind || null,
        decryptMode: decCheck.mode || null,
      };
      if (!decCheck.ok) {
        throw new VerifyError(decCheck.reason, decCheck.fix);
      }
      if (decCheck.warn) warnings.push(decCheck.warn);
      if (decCheck.outBytes > 512 * 1024) {
        warnings.push(`封面单图体积较大（${Math.round(decCheck.outBytes / 1024)} KiB），建议优先解析 srcset / 缩略图变体作 cover，将原图放入 cover_fallbacks`);
      }
      if (!inMedia) {
        const covOrig = new URL(inMediaInitial ? finalCoverUrl : cleanCover).origin;
        throw new VerifyError(
          `封面域名未声明在 manifest.network.mediaOrigins：${covOrig}`,
          `将 "${covOrig}"（或对应通配符子域）加入 manifest.network.mediaOrigins`,
        );
      }
      emitRow("PASS", "封面魔数与解密", Date.now() - t0, `HTTP ${rc.status}，${decCheck.mode} -> ${decCheck.kind} (${decCheck.outBytes} B)`);
    }

    if (manifest.capabilities?.playback?.hls || manifest.capabilities?.playback?.mp4) {
      t0 = Date.now();
      const pb = await coldSandbox.call("playback", { id: sampleId, ep: det.episodes[0].ep_num });
      const playUrl = pb?.video_url || pb?.streams?.main || pb?.video_url_hevc || pb?.streams?.hevc || "";
      validatePlaybackPayload(manifest, pb, "playback()");
      const probe = await probeMedia(manifest, pb);
      report.checks.playbackProbe = probe;
      if (!probe.ok) {
        throw new VerifyError(
          `播放真链探活失败（阶段=${probe.stage}，HTTP ${probe.status}）`,
          "核对播放地址是否过期/需防盗链头（在 playback() 返回 headers: { Referer }）或非真实流地址",
        );
      }
      if (probe.unlisted?.length) {
        throw new VerifyError(
          `以下播放媒体域名未声明在 manifest.network.mediaOrigins：${probe.unlisted.join(", ")}`,
          `将上述域名（或 https://*.主域）补入 manifest.network.mediaOrigins`,
        );
      }
      const qNote = probe.qualitiesCount ? `，${probe.qualitiesCount} 档画质` : "";
      emitRow("PASS", "冷沙箱播放真链", Date.now() - t0, `${probe.stage} HTTP ${probe.status} (${probe.bytes} B)${qNote}，mediaOrigins 全覆盖`);

      if (det.episodes.length >= 2) {
        const secondEp = det.episodes[1].ep_num;
        t0 = Date.now();
        let pb2 = null;
        let pb2Err = null;
        try {
          pb2 = await coldSandbox.call("playback", { id: sampleId, ep: secondEp });
        } catch (err) {
          pb2Err = err;
        }
        if (pb2Err) {
          const msg = String(pb2Err?.message || pb2Err);
          const { isLoginGate, isHardPaywall } = classifyPlaybackGateError(msg);
          if (isLoginGate && !isHardPaywall && !manifest.capabilities?.account) {
            throw new VerifyError(
              `多集源第 ${secondEp} 集触发登录门槛（"${msg.slice(0, 120)}"），但 manifest.capabilities.account 为 false（客户端无登录入口，用户无法观看第 ${secondEp} 集及后续分集）`,
              "按 docs/source-plugins/checklist.md 配方 6 启用 capabilities.account: true、声明 manifest.account 并在 playback() 透传 host.auth.token（若免费登录后仍不可看属纯付费墙，请在错误提示中写明「会员/付费」原因）",
            );
          }
          if (isLoginGate && manifest.capabilities?.account) {
            report.checks.playbackEp2 = { ep: secondEp, status: "login_gated_account_enabled", message: msg.slice(0, 120) };
            emitRow("PASS", "多集第 2 集校验", Date.now() - t0, `ep=${secondEp} 未登录已拦截（已开 account: true，请另按配方 6 实测登录后播放）`);
          } else if (isHardPaywall) {
            if (isLoginGate && !manifest.capabilities?.account) {
              warnings.push(`第 ${secondEp} 集提示同时包含登录与会员/付费（"${msg.slice(0, 80)}"），请确认免费登录后是否可解锁；若可解锁须启用 account: true`);
            }
            report.checks.playbackEp2 = { ep: secondEp, status: "paywall_handled", message: msg.slice(0, 120) };
            emitRow("PASS", "多集第 2 集校验", Date.now() - t0, `ep=${secondEp} 付费集已显式抛错提示`);
          } else {
            throw new VerifyError(
              `多集源第 ${secondEp} 集 playback() 失败：${msg}`,
              "检查 playback({ id, ep }) 是否按真实集号 ep 定位分集并处理非首集接口返回",
            );
          }
        } else {
          const playUrl2 = pb2?.video_url || pb2?.streams?.main || pb2?.video_url_hevc || pb2?.streams?.hevc || "";
          const hasInline2 = isInlineM3u8(pb2?.playlist) || isInlineM3u8(pb2?.playlistHevc);
          validatePlaybackPayload(manifest, pb2, `playback(ep=${secondEp})`);
          if (playUrl && playUrl2 && playUrl2 === playUrl && (!hasInline2 || pb2.playlist === pb.playlist)) {
            warnings.push(`第 ${secondEp} 集与第 ${det.episodes[0].ep_num} 集返回了完全相同的播放地址，请核对 playback() 是否忽略了 ep 参数`);
          }
          const probe2 = await probeMedia(manifest, pb2);
          report.checks.playbackEp2 = { ep: secondEp, ...probe2 };
          if (!probe2.ok) {
            if (probe2.status === 401 && !manifest.capabilities?.account) {
              throw new VerifyError(
                `第 ${secondEp} 集直链探活返回 HTTP 401（登录门槛且未在 playback() 预检），且 manifest.capabilities.account 为 false`,
                "禁止盲拼直链跳过鉴权；若登录可解锁请按配方 6 启用 capabilities.account: true 并透传凭据，同时在 playback() 预检状态码并显式抛错",
              );
            }
            if (probe2.status === 401 || probe2.status === 402 || probe2.status === 403) {
              throw new VerifyError(
                `第 ${secondEp} 集直链探活返回 HTTP ${probe2.status}（playback() 疑似盲拼直链跳过了上游 401/402/403 状态判定）`,
                "在 playback() 中先预检播放地址或调用上游鉴权接口，遇 401 登录墙或 402/403 付费集时显式 throw makeUserError(...)，不要盲返不可播 URL",
              );
            }
            throw new VerifyError(
              `第 ${secondEp} 集播放真链探活失败（阶段=${probe2.stage}，HTTP ${probe2.status}）`,
              "核对第 2 集播放地址、防盗链头或非首集鉴权逻辑",
            );
          }
          if (probe2.unlisted?.length) {
            throw new VerifyError(
              `第 ${secondEp} 集播放媒体域名未声明在 manifest.network.mediaOrigins：${probe2.unlisted.join(", ")}`,
              "将上述域名（或 https://*.主域）补入 manifest.network.mediaOrigins",
            );
          }
          emitRow("PASS", "多集第 2 集校验", Date.now() - t0, `ep=${secondEp} ${probe2.stage} HTTP ${probe2.status} (${probe2.bytes} B)`);
        }
      }

      const maxEp = det.episodes.reduce((m, e) => Math.max(m, Number(e?.ep_num) || 0), 0);
      const outOfRangeEp = maxEp + 9999;
      let outOfRangeThrew = false;
      try {
        await coldSandbox.call("playback", { id: sampleId, ep: outOfRangeEp });
      } catch {
        outOfRangeThrew = true;
      }
      report.checks.outOfRangeEpThrew = outOfRangeThrew;
      if (!outOfRangeThrew) {
        warnings.push(`playback() 传入越界集号 ep=${outOfRangeEp} 时未抛错（请确认未用 Math.min(ep, len) 静默夹紧到末集，不存在的分集应 throw makeUserError(...)）`);
      }
    }
  }

  if (stats.syncFetchCalls > 0) {
    warnings.push(`本次共触发 ${stats.syncFetchCalls} 次同步 host.fetch，如存在并发场景建议优先改用 host.fetchAsync`);
  }
  report.storageKeys = storage.size;

  // 9. Optional --pack <out-dir> (only when all checks above passed!)
  if (args.packDir) {
    const packed = packAndRecheck(pkg, args.packDir);
    report.packed = packed;
    emitRow("PASS", "单文件打包自检", packed.ms, `回读一致 sha256=${packed.sha256Prefix} (${packed.bytes} B)`);
  }

  const totalSec = ((Date.now() - totalStart) / 1000).toFixed(2);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(hr);
    if (warnings.length) {
      console.log("  [WARN] 建议排查：");
      for (const w of warnings) console.log(`         - ${w}`);
      console.log(hr);
    }
    console.log(`  汇总：${rows.length} 通过 / 0 失败  |  耗时：${totalSec}s  |  storageKeys=${storage.size}`);
    if (report.packed) {
      console.log(`  成品：${report.packed.jsonPath}`);
    }
    console.log(eq);
  }
}

main().catch((err) => {
  const hr = "─".repeat(78);
  const eq = "═".repeat(78);
  if (err?.isStage0) {
    console.error(`  [FAIL]  ${err.message}`);
    console.error(hr);
    console.error(`  下一步：${err.fixHint}`);
    console.error(eq);
    process.exit(1);
  }
  console.error(hr);
  console.error(`  [FAIL]  验收失败`);
  console.error(`          原因：${err?.message || err}`);
  if (err?.fixHint) {
    console.error(`          修法：${err.fixHint}`);
  }
  console.error(eq);
  process.exit(1);
});
