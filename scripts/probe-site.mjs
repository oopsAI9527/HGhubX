#!/usr/bin/env node
/**
 * Generic zero-dependency target site reconnaissance tool for HGhubX source plugins.
 * Usage: node scripts/probe-site.mjs <https://target-site.com> [--detail <url>] [--json]
 *
 * Performs a fast, bounded, 100% site-agnostic recon pass (~3-6s):
 *   [1] Entry HTML (status, WAF/CF check, HTML entity decoding, inline state, auto category fallback)
 *   [2] Live JSON API / MacCMS / SSR auto-probing (page 1 vs page 2, detail, play, search hit/miss, unknown ID)
 *   [3] 3-hop dynamic JS & Web Worker tracking + generic obfuscated key/IV extraction + in-memory cover decrypt proof
 *   [4] Live HLS/MP4 stream & Referer verification
 *   [5] Copy-ready manifest.json recommendation card
 */
import crypto from "node:crypto";
import fs from "node:fs";

const argv = process.argv.slice(2);
let targetRaw = "";
let detailOverride = "";
let homeHtmlPath = "";
let detailHtmlPath = "";
let jsonMode = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--detail" && argv[i + 1]) detailOverride = argv[++i];
  else if (argv[i] === "--home-html" && argv[i + 1]) homeHtmlPath = argv[++i];
  else if (argv[i] === "--detail-html" && argv[i + 1]) detailHtmlPath = argv[++i];
  else if (argv[i] === "--json") jsonMode = true;
  else if (argv[i] === "--help" || argv[i] === "-h") {
    console.log("用法：node scripts/probe-site.mjs <https://example.com> [--detail <url>] [--home-html <file>] [--detail-html <file>] [--json]");
    process.exit(0);
  } else if (!argv[i].startsWith("-") && !targetRaw) {
    targetRaw = argv[i];
  }
}

if (!targetRaw || !/^https?:\/\//i.test(targetRaw)) {
  console.error("Usage: node scripts/probe-site.mjs <https://example.com> [--detail <url>] [--home-html <file>] [--detail-html <file>] [--json]");
  process.exit(1);
}

const UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

function uniq(arr, limit = 30) {
  return [...new Set(arr.filter(Boolean))].slice(0, limit);
}

function decodeHtmlEntities(str) {
  return String(str || "").replace(/&(?:amp|quot|apos|lt|gt|#(\d+)|#x([0-9a-f]+));/gi, (full, dec, hex) => {
    if (dec || hex) {
      const cp = Number.parseInt(dec || hex, dec ? 10 : 16);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    switch (full.toLowerCase()) {
      case "&amp;": return "&";
      case "&quot;": return "\"";
      case "&apos;": return "'";
      case "&lt;": return "<";
      case "&gt;": return ">";
      default: return full;
    }
  });
}

function resolveUrl(base, rel) {
  if (!rel) return "";
  try {
    return new URL(decodeHtmlEntities(rel).trim(), base).href;
  } catch {
    return "";
  }
}

function getOrigin(u) {
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}

async function fetchRaw(url, headers = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "*/*", ...headers },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const ct = res.headers.get("content-type") || "";
    const cfMitigated = res.headers.get("cf-mitigated") || "";
    const server = res.headers.get("server") || "";
    const cfRay = res.headers.get("cf-ray") || "";
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: res.ok, status: res.status, finalUrl: res.url, contentType: ct, cfMitigated, server, cfRay, buf };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      finalUrl: url,
      contentType: "",
      cfMitigated: "",
      server: "",
      cfRay: "",
      buf: Buffer.alloc(0),
      error: err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, referer, timeoutMs = 8000, accept = "*/*") {
  const h = { Accept: accept };
  if (referer) h.Referer = referer;
  const r = await fetchRaw(url, h, timeoutMs);
  const text = r.buf.length > 512 * 1024 ? r.buf.subarray(0, 512 * 1024).toString("utf8") : r.buf.toString("utf8");
  return { ...r, text };
}

/** 1:1 parity with src-tauri/src/media_unwrap.rs::image_kind */
function detectPlainImageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return "JPEG";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "PNG";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "GIF";
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "WebP";
  }
  if (buf.length >= 16 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii");
    if (/^(?:avif|avis|heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return `AVIF/HEIF(${brand})`;
  }
  return null;
}

function classifyMagic(buf) {
  if (!buf || buf.length < 4) return "EMPTY/SHORT";
  const img = detectPlainImageKind(buf);
  if (img) return `${img} (plaintext)`;
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    return `MP4 ftyp (${buf.subarray(8, 12).toString("ascii")})`;
  }
  if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return "MPEG-TS (0x47 sync)";
  const hex = buf.subarray(0, 12).toString("hex");
  return `NON-STANDARD/ENCRYPTED (hex=${hex})`;
}

/** 1:1 parity with src-tauri/src/media_unwrap.rs::strip_pkcs7_padding */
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

/** 1:1 parity with src-tauri/src/media_unwrap.rs::scan_image_magic_offset */
function scanImageMagicOffset(buf, maxScanBytes = 4096) {
  if (!buf || buf.length < 12) return null;
  const limit = Math.min(maxScanBytes, buf.length - 12);
  for (let i = 1; i <= limit; i++) {
    const s = buf.subarray(i);
    if (s[0] === 0xff && s[1] === 0xd8 && s[2] === 0xff && s[3] >= 0xc0) return { offset: i, kind: "JPEG" };
    if (s[0] === 0x89 && s[1] === 0x50 && s[2] === 0x4e && s[3] === 0x47) return { offset: i, kind: "PNG" };
    if (s[0] === 0x47 && s[1] === 0x49 && s[2] === 0x46 && s[3] === 0x38) return { offset: i, kind: "GIF" };
    if (s[0] === 0x52 && s[1] === 0x49 && s[2] === 0x46 && s[3] === 0x46 && s.subarray(8, 12).toString("ascii") === "WEBP") {
      return { offset: i, kind: "WebP" };
    }
    if (s.length >= 16 && s.subarray(4, 8).toString("ascii") === "ftyp") {
      const brand = s.subarray(8, 12).toString("ascii");
      if (/^(?:avif|avis|heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return { offset: i, kind: `AVIF/HEIF(${brand})` };
    }
  }
  return null;
}

function tryAesDecryptImage(rawBuf, algorithm, keyBuf, ivBuf) {
  if (!rawBuf || rawBuf.length === 0 || rawBuf.length % 16 !== 0) return null;
  try {
    const isEcb = algorithm.endsWith("-ecb");
    const decipher = crypto.createDecipheriv(algorithm, keyBuf, isEcb ? null : ivBuf);
    decipher.setAutoPadding(false);
    const plain = stripPkcs7Lenient(Buffer.concat([decipher.update(rawBuf), decipher.final()]));
    const kind = detectPlainImageKind(plain);
    return kind ? { kind, bytes: plain.length } : null;
  } catch {
    return null;
  }
}

function trimJson(val, depth = 0, keyName = "") {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") {
    const isUrl = /^https?:\/\//i.test(val);
    const maxLen = isUrl ? 120 : /desc|intro|content|summary|text|keywords|page_/i.test(keyName) ? 28 : 60;
    if (val.length <= maxLen) return val;
    if (isUrl) {
      const hashIdx = val.indexOf("#");
      if (hashIdx > 0 && hashIdx < 110) {
        return val.slice(0, hashIdx + 14) + `...(+${val.length - hashIdx - 14}c)`;
      }
    }
    return val.slice(0, maxLen) + `...(+${val.length - maxLen}c)`;
  }
  if (typeof val !== "object") return val;
  if (Array.isArray(val)) {
    const limit = /episode/i.test(keyName) ? 2 : 1;
    const sliced = val.slice(0, limit).map((x) => trimJson(x, depth + 1, keyName));
    if (val.length > limit) sliced.push(`...(${val.length} total)`);
    return sliced;
  }
  if (depth >= 4) return "{...}";
  const out = {};
  const entries = Object.entries(val);
  entries.sort((a, b) => {
    const rank = ([k, v]) =>
      /^(status|code|ok|msg|message|pagination|page|pages|total|size|count|id|vod_id|ep_num|title|cover|video_url|video_url_hevc|play_url|episodes|items|list)$/i.test(k)
        ? 0
        : Array.isArray(v) || (v && typeof v === "object")
          ? 2
          : 1;
    return rank(a) - rank(b);
  });
  for (const [k, v] of entries.slice(0, 18)) {
    out[k] = trimJson(v, depth + 1, k);
  }
  if (entries.length > 18) out.__moreKeys = entries.length - 18;
  return out;
}

function findArrayAndPath(obj, prefix = "", depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 3) return null;
  if (Array.isArray(obj)) {
    if (obj.length > 0 && obj[0] && typeof obj[0] === "object" && !Array.isArray(obj[0])) {
      return { path: prefix || "(root)", items: obj };
    }
    return null;
  }
  for (const k of ["items", "list", "videos", "records", "results", "data"]) {
    if (k in obj) {
      const hit = findArrayAndPath(obj[k], prefix ? `${prefix}.${k}` : k, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function findFirstStringByKey(obj, keyRe, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 5) return "";
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 5)) {
      const hit = findFirstStringByKey(item, keyRe, depth + 1);
      if (hit) return hit;
    }
    return "";
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && keyRe.test(k) && /^https?:\/\//i.test(v)) return v;
  }
  for (const v of Object.values(obj)) {
    const hit = findFirstStringByKey(v, keyRe, depth + 1);
    if (hit) return hit;
  }
  return "";
}

function extractScripts(html, baseUrl) {
  const skip = /google-analytics|googletagmanager|hm\.baidu|cnzz|cloudflareinsights|clarity\.ms|analytics\.|yandex|telemetry|(?:^|\/)cdn-cgi\/|ad-carousel|direct-ads|popup|ads\.js|jquery|bootstrap|gsap|require\.js/i;
  const srcs = [];
  for (const m of html.matchAll(/<script(?=\s)[^>]*?\s+src\s*=\s*["']([^"']+)["']/gi)) {
    const u = resolveUrl(baseUrl, m[1]);
    if (u && !skip.test(u)) srcs.push(u);
  }
  for (const m of html.matchAll(/<script(?=\s)[^>]*?\s+data-main\s*=\s*["']([^"']+)["']/gi)) {
    const u = resolveUrl(baseUrl, m[1]);
    if (u && !skip.test(u)) srcs.push(u);
  }
  return uniq(srcs, 12);
}

function extractRequireBaseUrls(html, origin) {
  const bases = [];
  for (const m of html.matchAll(/baseUrl\s*:\s*["']([^"']+)["']/g)) {
    const u = resolveUrl(origin, m[1].replace(/\/?$/, "/"));
    if (u) bases.push(u);
  }
  for (const m of html.matchAll(/(?:public_path|static_url|asset_base|assetsBase)\s*=\s*["']([^"']+)["']/gi)) {
    const u = resolveUrl(origin, m[1].replace(/\/?$/, "/"));
    if (u) bases.push(u);
  }
  return uniq(bases, 6);
}

function extractDynamicJsRefs(code, origin, baseUrls) {
  const candidates = [];
  const highSignal = /worker|crypto|decrypt|cipher|lazy|api|http|play|video|source|search|util|config/i;

  for (const m of code.matchAll(/require(?:js)?\s*\(\s*\[([^\]]{1,300})\]/g)) {
    for (const s of m[1].matchAll(/["']([a-zA-Z0-9_./-]+)["']/g)) {
      const mod = s[1];
      if (!highSignal.test(mod)) continue;
      const file = mod.endsWith(".js") ? mod : `${mod}.js`;
      for (const b of baseUrls) candidates.push(resolveUrl(b, file));
      candidates.push(resolveUrl(origin, file));
    }
  }
  for (const m of code.matchAll(/(?:new\s+(?:Shared)?Worker|importScripts|import)\s*\(\s*["'`]([^"'`]{3,160})["'`]/g)) {
    const ref = m[1].split("?")[0];
    if (ref.endsWith(".js") || highSignal.test(ref)) {
      candidates.push(resolveUrl(origin, ref));
      for (const b of baseUrls) candidates.push(resolveUrl(b, ref.replace(/^\/+/, "")));
    }
  }
  for (const m of code.matchAll(/["'`]([a-zA-Z0-9_./-]+\.js(?:\?[^"'`]*)?)["'`]/g)) {
    const ref = m[1].split("?")[0];
    if (!highSignal.test(ref) || ref.length > 140) continue;
    const clean = ref.replace(/^\/+/, "");
    candidates.push(resolveUrl(origin, ref));
    for (const b of baseUrls) {
      candidates.push(resolveUrl(b, clean));
      const parent = b.replace(/[^/]+\/$/, "");
      if (parent && parent !== b) candidates.push(resolveUrl(parent, clean));
      if (clean.startsWith("js/")) candidates.push(resolveUrl(b, clean.slice(3)));
    }
  }
  return uniq(candidates, 24);
}

function extractApiPathTemplates(jsCode) {
  const raw = [];
  const pat = /["'`](\/(?:api(?:\.php)?|v1|v2|ajax|_serverFn|_next\/data)\/[a-zA-Z0-9_./:${}?=&-]{1,120})["'`]/g;
  for (const m of jsCode.matchAll(pat)) {
    raw.push(m[1].replace(/\$\{[^}]+\}/g, "{param}"));
  }
  const concatPat = /["'](\/(?:api|v1|v2)\/[a-zA-Z0-9_/-]+\/)["']\s*\+\s*[^"'+\n]{1,40}(?:\+\s*["'](\/[a-zA-Z0-9_./?=&-]+)["'])?/g;
  for (const m of jsCode.matchAll(concatPat)) {
    raw.push(`${m[1]}{id}${m[2] || ""}`);
  }
  return uniq(raw, 35);
}

function extractCryptoSnippets(files) {
  const hits = [];
  const seen = new Set();
  const sorted = [...files].sort((a, b) => {
    const s = (u) => (/worker|crypto|decrypt|cipher/i.test(u) ? 0 : 1);
    return s(a.url) - s(b.url);
  });
  const tiers = [
    /(?:AES\.decrypt|subtle\.decrypt|subtle\.importKey|createDecipher(?:iv)?|CryptoJS\.AES)/g,
    /(?:decrypto_image|imageDecrypt|AES-CBC|AES-ECB)/g,
  ];
  for (const re of tiers) {
    for (const f of sorted) {
      if (!f.text || hits.length >= 3) continue;
      re.lastIndex = 0;
      let m;
      let fileHits = 0;
      while ((m = re.exec(f.text)) && fileHits < 1 && hits.length < 3) {
        const start = Math.max(0, m.index - 520);
        const end = Math.min(f.text.length, m.index + 280);
        const snippet = f.text.slice(start, end).replace(/\r/g, "").replace(/[ \t]+/g, " ").trim();
        const sig = snippet.slice(0, 80);
        if (seen.has(sig)) continue;
        seen.add(sig);
        hits.push({ url: f.url, snippet });
        fileHits++;
      }
    }
    if (hits.length >= 2) break;
  }
  return hits;
}

/**
 * Generic obfuscated 16/24/32-byte key/IV material decoder inside crypto snippets.
 * Handles delimited decimal char-code strings ("102_53_..."), numeric arrays ([102,53,...]),
 * String.fromCharCode(...), and nearby 16/32-char UTF-8 or 32/64-hex string literals.
 */
function extractCryptoMaterials(cryptoSnippets) {
  const materials = [];
  const seen = new Set();

  function addMat(name, sourceUrl, kind, buf) {
    if (![16, 24, 32].includes(buf.length)) return;
    const isAscii = buf.every((b) => b >= 0x20 && b <= 0x7e);
    const utf8 = isAscii ? buf.toString("ascii") : null;
    const hex = buf.toString("hex");
    const role = /iv\b|nonce|vector/i.test(name) ? "iv" : /key|secret|pass/i.test(name) ? "key" : "material";
    const sig = `${role}:${hex}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    materials.push({ name, role, sourceUrl, kind, bytes: buf.length, utf8, hex, buf });
  }

  for (const cs of cryptoSnippets) {
    const s = cs.snippet;
    // 1) Delimited decimal char-code strings: key: "102_53_100_..." or "102,53,..."
    for (const m of s.matchAll(/([a-zA-Z0-9_$]{1,28})\s*[:=]\s*["'](\d{2,3}(?:[_,\s-]\d{2,3}){15,31})["']/g)) {
      const nums = m[2].split(/[_,\s-]+/).map((n) => Number.parseInt(n, 10));
      if ([16, 24, 32].includes(nums.length) && nums.every((n) => n >= 0 && n <= 255)) {
        addMat(m[1], cs.url, "decimal-charcodes", Buffer.from(nums));
      }
    }
    // 2) Byte arrays: [102, 53, ...] or [0x66, 0x35, ...]
    for (const m of s.matchAll(/([a-zA-Z0-9_$]{1,28})\s*[:=]\s*(?:new\s+Uint8Array\s*\()?\s*\[([^\]]{25,260})\]/g)) {
      const parts = m[2].split(",").map((x) => x.trim()).filter(Boolean);
      const nums = parts.map((x) => (/^0x/i.test(x) ? Number.parseInt(x, 16) : Number.parseInt(x, 10)));
      if ([16, 24, 32].includes(nums.length) && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        addMat(m[1], cs.url, "byte-array", Buffer.from(nums));
      }
    }
    // 3) String.fromCharCode(102, 53, ...)
    for (const m of s.matchAll(/([a-zA-Z0-9_$]{1,28})\s*[:=]\s*String\.fromCharCode\s*\(([^)]{25,260})\)/g)) {
      const nums = m[2].split(",").map((x) => Number.parseInt(x.trim(), 10));
      if ([16, 24, 32].includes(nums.length) && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        addMat(m[1], cs.url, "fromCharCode", Buffer.from(nums));
      }
    }
    // 4) Direct 16/32-byte ASCII, 32/64-char hex, or 24/44-char base64 string literals assigned to key/iv names
    for (const m of s.matchAll(/([a-zA-Z0-9_$]*(?:key|iv|secret|nonce)[a-zA-Z0-9_$]*)\s*[:=]\s*["']([\x21-\x7e]{16,64})["']/gi)) {
      const val = m[2];
      if (/^[0-9a-f]{32}$/i.test(val)) {
        addMat(m[1], cs.url, "hex-16b", Buffer.from(val, "hex"));
        addMat(m[1], cs.url, "utf8-32b", Buffer.from(val, "utf8"));
      } else if (/^[0-9a-f]{64}$/i.test(val)) {
        addMat(m[1], cs.url, "hex-32b", Buffer.from(val, "hex"));
      } else if (val.length === 16 || val.length === 32) {
        addMat(m[1], cs.url, "utf8", Buffer.from(val, "utf8"));
      } else if (/^[A-Za-z0-9+/_-]{22,44}={0,2}$/.test(val)) {
        const b = Buffer.from(val.replace(/-/g, "+").replace(/_/g, "/"), "base64");
        if (b.length === 16 || b.length === 24 || b.length === 32) {
          addMat(m[1], cs.url, `base64-${b.length}b`, b);
        }
      }
    }
  }
  return materials;
}

function toWildcardOrigin(orig) {
  try {
    const u = new URL(orig);
    if (u.protocol !== "https:" || u.port) return orig;
    const host = u.hostname;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return orig;
    const parts = host.split(".");
    if (parts.length < 3) return orig;
    const last2 = parts.slice(-2).join(".");
    if (/^(?:com|net|org|gov|edu|co)\.[a-z]{2}$/i.test(last2)) {
      if (parts.length < 4) return orig;
      return `https://*.${parts.slice(-3).join(".")}`;
    }
    return `https://*.${last2}`;
  } catch {
    return orig;
  }
}

function decodePathSafe(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function normalizeSameOriginHref(href, baseOrigin) {
  const s = decodeHtmlEntities(href).trim();
  if (!s || s === "/" || /^javascript:|^mailto:|^tel:|^data:|^blob:|^#/i.test(s) || /^\/\\/.test(s)) return "";
  const isRootRel = s.startsWith("/") && !s.startsWith("//");
  const isAbsOrProtoRel = s.startsWith("//") || /^https?:\/\//i.test(s);
  if (!isRootRel && !isAbsOrProtoRel) return "";
  const parseBase = baseOrigin || (isRootRel ? "https://probe.invalid" : "");
  if (!parseBase) return "";
  try {
    const expectedOrigin = new URL(parseBase).origin;
    const u = new URL(s, expectedOrigin);
    if (u.origin !== expectedOrigin || u.username || u.password) return "";
    const rest = `${u.pathname}${u.search}`;
    return rest === "/" ? "" : rest;
  } catch {
    return "";
  }
}

function extractPageLinks(html, baseOrigin = "") {
  const skipUtilRe = /(?:^|\/)(?:cdn-cgi|cgi-bin|wp-json|wp-admin|wp-login|wp-includes|wp-content|wp-cron|wp-comments-post|wp-signup|wp-activate|wp-trackback|wp-register|wp-mail|wp-links-opml|xmlrpc|\.well-known|_next|_nuxt)(?:\/|\.|$)/i;
  const skipUtilQueryRe = /[?&](?:rest_route|rsd|wlwmanifest)=|[?&]feed=(?:rss|rss2|atom|rdf)(?:&|$)/i;
  const staticExtRe = /\.(?:js|css|map|png|jpg|jpeg|webp|avif|gif|bmp|svg|ico|woff2?|ttf|eot|otf|xml|rss|atom|txt|json|pdf|zip|rar|7z|gz|apk|ipa|exe|dmg|webmanifest)$/i;
  const allHrefs = uniq(
    [...html.matchAll(/<a(?=\s)[^>]*?\s+href\s*=\s*(?:"([^"#][^"]*)"|'([^'#][^']*)'|([^\s"'<>#][^\s"'<>]*))/gi)]
      .map((m) => normalizeSameOriginHref(m[1] ?? m[2] ?? m[3], baseOrigin))
      .filter((h) => {
        if (!h) return false;
        const qIdx = h.indexOf("?");
        const pathname = qIdx >= 0 ? h.slice(0, qIdx) : h;
        const query = qIdx >= 0 ? h.slice(qIdx) : "";
        const decodedPath = decodePathSafe(pathname);
        if (skipUtilRe.test(pathname) || skipUtilRe.test(decodedPath)) return false;
        if (staticExtRe.test(pathname) || staticExtRe.test(decodedPath)) return false;
        if (query && skipUtilQueryRe.test(query)) return false;
        return true;
      }),
    100,
  );
  const detailRe = /(?:^|\/)(?:video|voddetail|vodplay|play|watch|details?|series|movie|drama|anime|film|show|item|v)(?:\/[a-zA-Z0-9_.-]{2,}){1,2}|(?:^|\/)(?:video|voddetail|vodplay|play|watch|details?|series|movie|drama|anime|film|show|item|v)\?[^"'\s]*(?:id|vid|vod_id)=[a-zA-Z0-9_-]+|[?&](?:id|vid|vod_id)=[a-zA-Z0-9_-]+/i;
  const playRe = /(?:^|\/)(?:vodplay|play|watch)(?:\/[a-zA-Z0-9_.-]+|\?[^"'\s]+)/i;
  const skipNavRe = /(?:^|\/)(?:log[-_]?in|sign[-_]?in|sign[-_]?up|register|log[-_]?out|search|vodsearch|profile|account|user|about|help|contact|privacy|terms|tos|legal|disclaimer|compliance|cookies?|app|download|rss|sitemap|feedback|faq|dmca|api(?:\.php)?|ajax)(?![a-z0-9])/i;

  const detailLinks = allHrefs.filter((h) => detailRe.test(h)).slice(0, 6);
  const playLinks = allHrefs.filter((h) => playRe.test(h)).slice(0, 4);
  const navLinks = allHrefs
    .filter((h) => {
      if (detailRe.test(h)) return false;
      const qIdx = h.indexOf("?");
      const pathname = qIdx >= 0 ? h.slice(0, qIdx) : h;
      const decodedPath = decodePathSafe(pathname);
      if (skipNavRe.test(pathname) || skipNavRe.test(decodedPath)) return false;
      return /^\/[a-zA-Z0-9_./?=&%-]{1,128}$/.test(h) && decodePathSafe(h).length <= 64;
    })
    .slice(0, 14);
  const imgs = uniq(
    [...html.matchAll(/<img[^>]+(?:data-original|data-src|data-lazy|src)=["'](https?:\/\/[^"']+)["']/gi)]
      .map((m) => decodeHtmlEntities(m[1]).trim())
      .filter((u) => !/logo|avatar|gravatar|favicon|\.svg|placeholder|loading\.gif/i.test(u)),
    8,
  );
  // Extract first meaningful card title for suggested search keyword on SSR pages
  let sampleCardTitle = "";
  const titleAttrMatch = html.match(/<a[^>]+href=["'][^"']*(?:video|voddetail|details?|series|watch|play)[^"']*["'][^>]+(?:title|aria-label)=["']([^"']{2,60})["']/i)
    || html.match(/<a[^>]+(?:title|aria-label)=["']([^"']{2,60})["'][^>]+href=["'][^"']*(?:video|voddetail|details?|series|watch|play)[^"']*["']/i)
    || html.match(/<img[^>]+alt=["']《?([^"'》]{2,40})》?(?:封面)?["']/i);
  if (titleAttrMatch) {
    sampleCardTitle = decodeHtmlEntities(titleAttrMatch[1]).replace(/^播放\s*/i, "").trim();
  }
  return { detailLinks, playLinks, navLinks, imgs, sampleCardTitle };
}

function extractHtmlStreams(html, baseOrigin = "") {
  if (!html) return [];
  const streams = [];
  const unescaped = html.replace(/\\\//g, "/").replace(/\\u0026/gi, "&");
  for (const m of unescaped.matchAll(/https?:\/\/[^"'\\\s<>]+\.(?:m3u8|mp4)(?:\?[^"'\\\s<>]*)?/gi)) {
    streams.push(decodeHtmlEntities(m[0]));
  }
  if (baseOrigin) {
    for (const rm of unescaped.matchAll(/(?:data-video-src|data-play-url|data-stream-url|data-hls|data-src|\bsrc)\s*=\s*["'](\/[^"'\\\s<>]+\.(?:m3u8|mp4)(?:\?[^"'\\\s<>]*)?)["']/gi)) {
      const abs = resolveUrl(baseOrigin, decodeHtmlEntities(rm[1]));
      if (/^https?:\/\//i.test(abs)) streams.push(abs);
    }
  }
  // Generic player_* config object (URL-encoded or Base64-encoded url when encrypt=1/2)
  for (const pm of unescaped.matchAll(/var\s+player_[a-z0-9_]+\s*=\s*(\{[\s\S]{10,2000}?\})\s*;/gi)) {
    try {
      const cfg = JSON.parse(pm[1]);
      let u = String(cfg?.url || "").trim();
      if (!u) continue;
      if (String(cfg.encrypt) === "1" || /%3A%2F%2F/i.test(u)) {
        try { u = decodeURIComponent(u); } catch {}
      } else if (String(cfg.encrypt) === "2" || /^aHR0c/i.test(u)) {
        try {
          const dec = Buffer.from(u, "base64").toString("utf8");
          u = /%3A%2F%2F/i.test(dec) ? decodeURIComponent(dec) : dec;
        } catch {}
      }
      if (/^https?:\/\/.+\.(?:m3u8|mp4)(?:\?|$)/i.test(u)) streams.unshift(u);
    } catch {}
  }
  return uniq(streams, 4);
}

function extractMacCmsStreamUrl(data) {
  const item = findArrayAndPath(data)?.items?.[0];
  if (!item || typeof item.vod_play_url !== "string") return "";
  const groups = item.vod_play_url.split("$$$");
  const froms = String(item.vod_play_from || "").split("$$$");
  const ordered = groups.map((g, idx) => ({ g, pref: /m3u8/i.test(froms[idx] || "") ? 0 : 1 })).sort((a, b) => a.pref - b.pref);
  for (const { g } of ordered) {
    for (const seg of g.split("#")) {
      const parts = seg.split("$");
      const candidate = (parts.length > 1 ? parts[parts.length - 1] : parts[0]).trim();
      if (/^https?:\/\/.+\.(?:m3u8|mp4)(?:\?|$)/i.test(candidate)) return candidate;
    }
  }
  return "";
}

async function probeCover(coverUrl, referers, mediaOrigins, cryptoMaterials) {
  if (!coverUrl) return null;
  const hashIdx = coverUrl.indexOf("#");
  const hasFragment = hashIdx > 0;
  const fragmentPreview = hasFragment ? coverUrl.slice(hashIdx, hashIdx + 24) : "";
  const cleanUrl = hasFragment ? coverUrl.slice(0, hashIdx) : coverUrl;
  const hostOrigin = getOrigin(cleanUrl);
  if (hostOrigin) mediaOrigins.add(hostOrigin);

  let okRes = null;
  let refUsed = "";
  const refStatus = {};
  for (const ref of [...referers, ""]) {
    const label = ref || "(none)";
    const r = await fetchRaw(cleanUrl, ref ? { Referer: ref } : {}, 8000);
    refStatus[label] = r.status;
    if (r.finalUrl && getOrigin(r.finalUrl)) mediaOrigins.add(getOrigin(r.finalUrl));
    if (!okRes && (r.status === 200 || r.status === 206) && r.buf.length > 0) {
      okRes = r;
      refUsed = label;
    }
  }
  if (!okRes) {
    return { cleanUrl: cleanUrl.slice(0, 140), hasFragment, status: 0, refStatus, magic: "FAILED" };
  }

  const plainKind = detectPlainImageKind(okRes.buf);
  let verifiedDecrypt = null;

  if (!plainKind && cryptoMaterials.length > 0) {
    const keys = cryptoMaterials.filter((m) => m.role === "key" || m.role === "material");
    const ivs = cryptoMaterials.filter((m) => m.role === "iv" || m.role === "material");
    outer: for (const k of keys) {
      const algCbc = k.bytes === 32 ? "aes-256-cbc" : k.bytes === 16 ? "aes-128-cbc" : null;
      const algEcb = k.bytes === 32 ? "aes-256-ecb" : k.bytes === 16 ? "aes-128-ecb" : null;
      if (algCbc) {
        for (const iv of ivs) {
          if (iv.bytes !== 16) continue;
          const hit = tryAesDecryptImage(okRes.buf, algCbc, k.buf, iv.buf);
          if (hit) {
            const useUtf8 = Boolean(k.utf8 && iv.utf8);
            verifiedDecrypt = {
              algorithm: algCbc,
              key: useUtf8 ? k.utf8 : k.hex,
              iv: useUtf8 ? iv.utf8 : iv.hex,
              ...(useUtf8 ? {} : { keyEncoding: "hex" }),
              decryptedKind: hit.kind,
              decryptedBytes: hit.bytes,
              source: `${k.name}/${iv.name}`,
            };
            break outer;
          }
        }
      }
      if (algEcb) {
        const hit = tryAesDecryptImage(okRes.buf, algEcb, k.buf, null);
        if (hit) {
          const useUtf8 = Boolean(k.utf8);
          verifiedDecrypt = {
            algorithm: algEcb,
            key: useUtf8 ? k.utf8 : k.hex,
            ...(useUtf8 ? {} : { keyEncoding: "hex" }),
            decryptedKind: hit.kind,
            decryptedBytes: hit.bytes,
            source: k.name,
          };
          break outer;
        }
      }
    }
  }

  if (!plainKind && !verifiedDecrypt) {
    const scanHit = scanImageMagicOffset(okRes.buf, 4096);
    if (scanHit) {
      verifiedDecrypt = {
        algorithm: "prefix-strip",
        stripBytes: scanHit.offset,
        decryptedKind: scanHit.kind,
        decryptedBytes: okRes.buf.length - scanHit.offset,
        source: `prefix-strip(${scanHit.offset}B)`,
      };
    }
  }

  const needsReferer = refStatus["(none)"] !== 200 && refStatus["(none)"] !== 206 && refUsed !== "(none)";
  return {
    cleanUrl: cleanUrl.slice(0, 140),
    origin: getOrigin(okRes.finalUrl || cleanUrl),
    hasFragment,
    fragmentPreview,
    status: okRes.status,
    contentType: okRes.contentType,
    bytes: okRes.buf.length,
    plainKind,
    magic: classifyMagic(okRes.buf),
    refererUsed: refUsed,
    needsReferer,
    refStatus,
    verifiedDecrypt,
  };
}

async function probeStream(streamUrl, referers, mediaOrigins) {
  if (!streamUrl) return null;
  const streamOrigin = getOrigin(streamUrl);
  if (streamOrigin) mediaOrigins.add(streamOrigin);

  const isMp4 = /\.mp4(?:$|\?)/i.test(streamUrl);
  let okRes = null;
  let refUsed = "";
  const refStatus = {};

  for (const ref of [...referers, ""]) {
    const label = ref || "(none)";
    const headers = {};
    if (ref) headers.Referer = ref;
    if (isMp4) headers.Range = "bytes=0-1023";
    const r = await fetchRaw(streamUrl, headers, 10000);
    refStatus[label] = r.status;
    if (r.finalUrl && getOrigin(r.finalUrl)) mediaOrigins.add(getOrigin(r.finalUrl));
    if (!okRes && (r.status === 200 || r.status === 206) && r.buf.length > 0) {
      okRes = r;
      refUsed = label;
      // Stop probing extra referers once we have a working response & checked no-referer if needed
      if (ref === "") break;
    }
  }

  if (!okRes) return { url: streamUrl.slice(0, 140), status: 0, refStatus, type: "failed" };

  const activeRef = refUsed === "(none)" ? "" : refUsed;
  const needsReferer = refStatus["(none)"] !== undefined && refStatus["(none)"] !== 200 && refStatus["(none)"] !== 206 && Boolean(activeRef);

  if (isMp4) {
    return {
      type: "mp4",
      url: streamUrl.slice(0, 140),
      status: okRes.status,
      bytes: okRes.buf.length,
      magic: classifyMagic(okRes.buf),
      refererUsed: refUsed,
      needsReferer,
    };
  }

  const body = okRes.buf.toString("utf8");
  const isHls = body.trimStart().startsWith("#EXTM3U");
  const out = {
    type: isHls ? "hls" : "other",
    url: streamUrl.slice(0, 140),
    status: okRes.status,
    bytes: okRes.buf.length,
    isExtM3u: isHls,
    refererUsed: refUsed,
    needsReferer,
  };
  if (!isHls) {
    out.magic = classifyMagic(okRes.buf);
    return out;
  }

  let mediaPlaylistText = body;
  let playlistBase = okRes.finalUrl || streamUrl;
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
    const subRel = lines.find((l) => !l.startsWith("#"));
    if (subRel) {
      const subUrl = resolveUrl(playlistBase, subRel);
      if (getOrigin(subUrl)) mediaOrigins.add(getOrigin(subUrl));
      const subR = await fetchRaw(subUrl, activeRef ? { Referer: activeRef } : {}, 8000);
      if (subR.status === 200) {
        mediaPlaylistText = subR.buf.toString("utf8");
        playlistBase = subR.finalUrl || subUrl;
        out.subPlaylistStatus = subR.status;
      }
    }
  }

  const pLines = mediaPlaylistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const keyLine = pLines.find((l) => l.startsWith("#EXT-X-KEY:"));
  const segLines = pLines.filter((l) => !l.startsWith("#"));
  out.segmentCount = segLines.length;

  if (keyLine) {
    const km = keyLine.match(/URI="([^"]+)"/);
    if (km) {
      const keyUrl = resolveUrl(playlistBase, km[1]);
      if (getOrigin(keyUrl)) mediaOrigins.add(getOrigin(keyUrl));
      const kr = await fetchRaw(keyUrl, activeRef ? { Referer: activeRef } : {}, 7000);
      out.keyProbe = { origin: getOrigin(keyUrl), status: kr.status, bytes: kr.buf.length };
    }
  }

  if (segLines[0]) {
    const segUrl = resolveUrl(playlistBase, segLines[0]);
    if (getOrigin(segUrl)) mediaOrigins.add(getOrigin(segUrl));
    const sr = await fetchRaw(
      segUrl,
      activeRef ? { Referer: activeRef, Range: "bytes=0-1023" } : { Range: "bytes=0-1023" },
      8000,
    );
    if (sr.finalUrl && getOrigin(sr.finalUrl)) mediaOrigins.add(getOrigin(sr.finalUrl));
    out.segmentProbe = {
      origin: getOrigin(sr.finalUrl || segUrl),
      status: sr.status,
      bytes: sr.buf.length,
      magic: classifyMagic(sr.buf),
    };
  }
  return out;
}

function makeSuggestedSearchKeyword(sampleTitle) {
  const cleaned = String(sampleTitle || "").replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  if (cleaned.length >= 2) return cleaned.slice(0, 2);
  return "电影";
}

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) w += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  return w;
}

function padDisplay(str, width) {
  const s = String(str);
  return s + " ".repeat(Math.max(0, width - displayWidth(s)));
}

function renderReport(r) {
  const hr = "─".repeat(78);
  const eq = "═".repeat(78);
  const lines = [];
  const wafStr = r.offlineHtmlMode
    ? "离线 HTML 样本分析"
    : r.cloudflareChallenge
      ? `命中人机验证 (HTTP ${r.status})`
      : `无拦截 (HTTP ${r.status})`;
  const row = (tag, label, val) => `  ${tag.padEnd(7)} ${padDisplay(label, 14)} ${val}`;

  lines.push(eq);
  lines.push(` HGhubX 通用探站报告  |  目标：${r.target}`);
  lines.push(` 判型：${r.archetype}  |  耗时：${(r.elapsedMs / 1000).toFixed(2)}s  |  WAF：${wafStr}`);
  lines.push(eq);

  // [1] Entry & Pages
  lines.push("");
  lines.push("[1] 站点入口与页面链路");
  lines.push(hr);
  lines.push(row("[INFO]", "标题与终址", `${r.title}  (${r.finalUrl})`));
  if (r.inlineStates.length) lines.push(row("[INFO]", "内嵌状态", r.inlineStates.join(", ")));
  if (r.categoryFollowed) {
    lines.push(row("[INFO]", "自动跟进分类", `首页详情链 0 条 -> 已跟进 ${r.categoryFollowed}（发现 ${r.detailLinks.length} 条详情链）`));
  } else {
    lines.push(row("[INFO]", "详情样链", r.detailLinks.slice(0, 3).join(" | ") || "(none)"));
  }
  if (r.navLinks.length) lines.push(row("[INFO]", "导航分类", r.navLinks.slice(0, 8).join(" | ")));
  lines.push(row("[INFO]", "脚本追踪", `共抓取 ${r.jsBundlesCount} 个 JS/Worker，候选业务域：${r.candidateApiHosts.slice(0, 4).join(" | ") || r.activeApiOrigin}`));

  // [2] Live API Probes
  lines.push("");
  lines.push("[2] 实测接口与数据结构");
  lines.push(hr);
  if (r.liveProbes.length > 0) {
    for (const p of r.liveProbes) {
      const tag = p.status === 200 ? "[OK]" : "[INFO]";
      lines.push(row(tag, p.label, `HTTP ${p.status} ${p.url}`));
      if (p.note) lines.push(`          说明：${p.note}`);
      const s = JSON.stringify(p.sample);
      lines.push(`          样例：${s.length > 900 ? s.slice(0, 900) + "..." : s}`);
    }
    if (r.paginationCheck) {
      const pc = r.paginationCheck;
      const pTag = pc.realPagination ? "[OK]" : "[WARN]";
      lines.push(row(pTag, "分页实测", `page=1 首条=${pc.p1First} vs page=2 首条=${pc.p2First}（重合 ${pc.overlap}/${pc.p2Count}，${pc.realPagination ? "真分页" : "疑似重复第 1 页"}）`));
    }
  } else {
    lines.push(row("[MISS]", "公开 JSON", "未发现可直接探测的公开 JSON 列表接口（请检查下方样卡 HTML 或详情页直链）"));
    if (r.discoveredApiPaths.length) {
      lines.push(row("[INFO]", "JS 路径线索", r.discoveredApiPaths.slice(0, 12).join(" | ")));
    }
    if (r.sampleSsrCardHtml) {
      lines.push(row("[INFO]", "SSR 样卡片段", r.sampleSsrCardHtml.slice(0, 340)));
    }
    if (r.ssrHints) {
      if (r.ssrHints.selectors.length) lines.push(row("[INFO]", "候选选择器", r.ssrHints.selectors.join(" | ")));
      lines.push(row("[INFO]", "图片与搜索线索", `img 属性=${r.ssrHints.imgAttr}${r.ssrHints.searchForm ? ` | 搜索表单=${r.ssrHints.searchForm}` : ""}${r.ssrHints.playPageFollowed ? ` | 播放页=${r.ssrHints.playPageFollowed}` : ""}`));
    }
    if (r.detailHtmlStreams.length) {
      lines.push(row("[OK]", r.ssrHints?.playPageFollowed ? "播放页直出流" : "详情页直出流", r.detailHtmlStreams[0].slice(0, 140)));
    }
  }

  // [3] Cover & Crypto
  lines.push("");
  lines.push("[3] 封面探测与加密验证");
  lines.push(hr);
  if (r.coverProbe) {
    const c = r.coverProbe;
    const cTag = c.plainKind ? "[OK]" : c.verifiedDecrypt ? "[ENC]" : "[WARN]";
    lines.push(row(cTag, "封面响应", `HTTP ${c.status} | ${c.bytes} B | ${c.magic}`));
    lines.push(`          Referer 测试：${Object.entries(c.refStatus || {}).map(([k, v]) => `${k}=${v}`).join(" , ")}`);
    if (c.hasFragment) {
      lines.push(row("[WARN]", "URL 片段提示", `原封面含 "${c.fragmentPreview}..." -> source.js 须去掉 # 后缀作为 cover，并把解码后的备用地址放入 cover_fallbacks`));
    }
    if (c.verifiedDecrypt) {
      const vd = c.verifiedDecrypt;
      lines.push(row("[OK]", "内存试解成功", `${vd.algorithm} (${vd.source}) -> 解出明文 ${vd.decryptedKind} (${vd.decryptedBytes} B)`));
    } else if (!c.plainKind && r.cryptoMaterials.length > 0) {
      lines.push(row("[WARN]", "发现候选密钥", r.cryptoMaterials.map((m) => `${m.name}(${m.bytes}B)=${m.utf8 || m.hex}`).join(" ; ")));
    } else if (!c.plainKind && r.cryptoSnippets.length > 0) {
      lines.push(row("[WARN]", "加密线索", `${r.cryptoSnippets[0].url} -> ${r.cryptoSnippets[0].snippet.slice(0, 220)}`));
    }
  } else {
    lines.push(row("[MISS]", "封面探测", "未采集到样本封面 URL"));
  }

  // [4] Playback Stream
  lines.push("");
  lines.push("[4] 播放流实测");
  lines.push(hr);
  if (r.streamProbe && r.streamProbe.type !== "failed") {
    const sp = r.streamProbe;
    if (sp.type === "hls") {
      lines.push(row("[OK]", "HLS 主清单", `HTTP ${sp.status} | ${sp.bytes} B | #EXTM3U (${sp.segmentCount ?? "?"} 分片) | Referer=${sp.refererUsed}`));
      if (sp.keyProbe) {
        lines.push(row(sp.keyProbe.status === 200 ? "[OK]" : "[WARN]", "#EXT-X-KEY", `HTTP ${sp.keyProbe.status} | ${sp.keyProbe.bytes} B | ${sp.keyProbe.origin}`));
      }
      if (sp.segmentProbe) {
        const sOk = sp.segmentProbe.status === 200 || sp.segmentProbe.status === 206;
        const segMagic = sp.keyProbe && sp.segmentProbe.magic.startsWith("NON-STANDARD")
          ? "AES-128 标准加密分片（由 #EXT-X-KEY 自动解密，无需额外解包）"
          : sp.segmentProbe.magic;
        lines.push(row(sOk ? "[OK]" : "[WARN]", "首片分片", `HTTP ${sp.segmentProbe.status} | ${sp.segmentProbe.bytes} B | ${sp.segmentProbe.origin} | ${segMagic}`));
      }
    } else if (sp.type === "mp4") {
      lines.push(row("[OK]", "MP4 Range", `HTTP ${sp.status} | ${sp.bytes} B | ${sp.magic} | Referer=${sp.refererUsed}`));
    } else {
      lines.push(row("[WARN]", "非常规流", `HTTP ${sp.status} | ${sp.magic}`));
    }
    if (sp.needsReferer) {
      lines.push(row("[WARN]", "防盗链提示", `无 Referer 被拒 -> 在 playback() 返回 headers: { "Referer": "${sp.refererUsed}" }`));
    }
  } else if (r.streamProbe && r.streamProbe.type === "failed") {
    const refs = Object.entries(r.streamProbe.refStatus || {}).map(([k, v]) => `${k}=${v}`).join(" , ");
    lines.push(row("[WARN]", "样本流探活失败", `${r.streamProbe.url} (${refs || "timeout/network error"})`));
  } else {
    lines.push(row("[MISS]", "播放流", "暂未自动拿到可播直链（若播放页需二次请求，请检查 [2] 的路径模板）"));
  }

  // [5] Copy-ready manifest recommendation
  lines.push("");
  lines.push("[5] 清单配置建议摘要（可直接照抄到 manifest.json）");
  lines.push(hr);
  const routeText = r.archetype === "WAF_BLOCKED"
    ? "WAF_BLOCKED -> 目标站命中 Cloudflare/WAF 人机验证，严禁编造接口或尝试绕过！请立刻停手并转读 checklist.md「配方 7：Cloudflare / 人机验证站点」，提示用户在浏览器过检后保存首页与 1 个详情页 HTML，再用 --home-html / --detail-html 离线分析"
    : r.archetype === "SSR_HTML"
      ? r.offlineHtmlMode
        ? "SSR_HTML (离线样本) -> 使用 host.htmlQuery(res.text, selector)，续读 checklist.md「配方 2：SSR HTML」与「配方 7：Cloudflare / 人机验证站点」"
        : "SSR_HTML -> 使用 host.htmlQuery(res.text, selector)，仅续读 checklist.md「配方 2：SSR HTML」"
      : r.archetype === "MacCMS_JSON"
        ? "MacCMS_JSON -> 仅续读 checklist.md「配方 1：MacCMS v10」解析 vod_play_url，无需寻找 HTML 选择器"
        : r.archetype === "REST_JSON"
          ? "REST_JSON -> 直接按 checklist.md 首屏执行卡编码，无需寻找 HTML 选择器"
          : "UNKNOWN -> 未自动探测到公开 JSON 或详情链；请先检查第 [2] 节候选选择器与样卡 HTML（静态页按配方 2 用 host.htmlQuery，动态接口按首屏执行卡）";
  lines.push(`  模式路由：${routeText}`);
  lines.push(`  推荐能力：${r.recommendedCapabilities.join(", ")}`);
  lines.push(`  建议验收搜索词：--search "${r.suggestedSearchKeyword}"`);
  lines.push("  建议 network 与 media 配置片段（合法 JSON，可直接粘贴）：");
  const dec = r.coverProbe?.verifiedDecrypt;
  const recImageDecrypt = dec
    ? dec.algorithm === "prefix-strip"
      ? { algorithm: "prefix-strip", stripBytes: dec.stripBytes }
      : {
          algorithm: dec.algorithm,
          key: dec.key,
          ...(dec.iv ? { iv: dec.iv } : {}),
          ...(dec.keyEncoding ? { keyEncoding: dec.keyEncoding } : {}),
        }
    : null;
  const recBlock = {
    network: {
      ...(r.archetype === "WAF_BLOCKED" || r.offlineHtmlMode ? { mode: "browser" } : {}),
      origins: [r.activeApiOrigin],
      mediaOrigins: r.suggestedMediaOrigins,
      publishOrigins: [],
    },
    media: {
      coverAspect: "auto",
      ...(r.coverProbe?.needsReferer ? { imageHeaders: { Referer: r.coverProbe.refererUsed } } : {}),
      ...(recImageDecrypt ? { imageDecrypt: recImageDecrypt } : {}),
    },
  };
  for (const l of JSON.stringify(recBlock, null, 2).split("\n")) {
    lines.push(`  ${l}`);
  }
  lines.push(eq);
  return lines.join("\n");
}

function detectWafChallenge({ status = 0, contentType = "", cfMitigated = "", server = "", cfRay = "", title = "", html = "" }) {
  if (/challenge/i.test(String(cfMitigated || ""))) return true;
  const trimmed = String(html || "").trimStart();
  const isJson = /json/i.test(String(contentType || "")) || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (isJson) return false;
  const head = String(html || "").slice(0, 32768);
  const headLower = head.toLowerCase();
  const titleLower = String(title || "").trim().toLowerCase();
  if (/(?:just a moment|attention required|checking your browser|verifying you are human|verify you are human|one more step|please wait|un instant|einen moment|ddos-guard|请稍候|請稍候|安全检查|安全檢查|安全验证|安全驗證|人机验证|人機驗證|访问验证|訪問驗證|行为验证|行為驗證|机器人验证|機器人驗證|captcha)/i.test(titleLower)) {
    return true;
  }
  if (/__cf_chl_opt|cf-browser-verification|cf_chl_prog|id=["'](?:challenge-running|challenge-stage|cf-challenge-running|challenge-form)["']|cdn-cgi\/challenge-platform\/(?:orchestrate\/|[^"']*\/orchestrate\/chl_)/i.test(headLower)) {
    return true;
  }
  const isChallengeStatus = status === 403 || status === 429 || status === 503;
  if (!isChallengeStatus) return false;
  if (headLower.includes("cdn-cgi/challenge-platform") && !headLower.includes("/scripts/jsd")) return true;
  if (/challenges\.cloudflare\.com\/turnstile|cf-turnstile|h-captcha|g-recaptcha|verify you are human|enable javascript and cookies to continue|人机验证|人機驗證|安全验证|安全驗證|安全检查|安全檢查|完成验证|点击验证|滑动验证|geetest|safeline|edgeone|aliyun_waf/i.test(headLower)) {
    return true;
  }
  if (/cloudflare/i.test(String(server || "")) && head.length < 65536 && /<html|<!doctype/i.test(headLower)) {
    if (cfRay || /cloudflare|ray id|challenge|enable javascript/i.test(headLower)) return true;
  }
  return false;
}

async function main() {
  const start = Date.now();
  const mediaOrigins = new Set();

  // Stage 1: Homepage HTML (live fetch or user-saved offline HTML files)
  const offlineHtmlMode = Boolean(homeHtmlPath || detailHtmlPath);
  let home;
  if (offlineHtmlMode) {
    const homeText = homeHtmlPath ? fs.readFileSync(homeHtmlPath, "utf8") : "";
    home = { ok: true, status: 200, finalUrl: targetRaw, contentType: "text/html", cfMitigated: "", buf: Buffer.from(homeText, "utf8"), text: homeText };
  } else {
    home = await fetchText(targetRaw, undefined, 12000, "text/html,*/*");
  }
  const baseUrl = home.finalUrl || targetRaw;
  const origin = getOrigin(baseUrl) || targetRaw;

  if (home.error) {
    console.error(`probe-site 失败：无法访问 ${targetRaw} (${home.error})`);
    process.exit(1);
  }

  const titleMatch = home.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "(none)";
  const cfChallenge = !offlineHtmlMode && detectWafChallenge({
    status: home.status,
    contentType: home.contentType,
    cfMitigated: home.cfMitigated,
    server: home.server,
    cfRay: home.cfRay,
    title,
    html: home.text,
  });

  if (cfChallenge) {
    const report = {
      target: targetRaw,
      status: home.status,
      finalUrl: baseUrl,
      title,
      cloudflareChallenge: true,
      offlineHtmlMode: false,
      archetype: "WAF_BLOCKED",
      elapsedMs: Date.now() - start,
      inlineStates: [],
      categoryFollowed: "",
      navLinks: [],
      detailLinks: [],
      detailHtmlStreams: [],
      jsBundlesCount: 0,
      candidateApiHosts: [origin],
      discoveredApiPaths: [],
      cryptoSnippets: [],
      cryptoMaterials: [],
      liveProbes: [],
      listDataArrayPath: "",
      paginationCheck: null,
      sampleSsrCardHtml: "",
      ssrHints: null,
      coverProbe: null,
      streamProbe: null,
      activeApiOrigin: origin,
      observedMediaOrigins: [],
      suggestedMediaOrigins: [],
      recommendedCapabilities: ["home", "search", "detail.episodes", "playback.hls"],
      suggestedSearchKeyword: "电影",
    };
    console.log(jsonMode ? JSON.stringify(report, null, 2) : renderReport(report));
    return;
  }

  const inlineStates = uniq(
    [...home.text.matchAll(/(?:window\.(__[A-Z0-9_]+__|INITIAL_STATE|NUXT|NEXT_DATA)\s*=|id=["']__NEXT_DATA__["']|var\s+(player_[a-z0-9_]+)\s*=|(\$_TSR))/gi)]
      .map((m) => m[1] || m[2] || m[3] || "__NEXT_DATA__"),
    8,
  );

  // Generic <meta name="...api..." content="https://..."> discovery
  const metaApiHosts = uniq(
    [...home.text.matchAll(/<meta[^>]+name=["'][^"']*api[^"']*["'][^>]+content=["'](https?:\/\/[^"'/\s]+)["']/gi)]
      .map((m) => getOrigin(m[1])),
    4,
  );

  let { detailLinks, playLinks: homePlayLinks, navLinks, imgs: homeImgs, sampleCardTitle } = extractPageLinks(home.text, origin);
  let categoryFollowed = "";
  let categoryHtml = "";

  // Auto-follow up to 2 category nav links when homepage has 0 detail links (e.g. landing/portal SSR sites)
  if (!offlineHtmlMode && detailLinks.length === 0 && navLinks.length > 0) {
    const preferredCat = navLinks.find((l) =>
      /^\/(?:category|cat|list|vodtype|vod|type|channel|movies|videos|dramas|latest|hot)(?![a-z0-9])/i.test(l),
    );
    const catCandidates = uniq([preferredCat, ...navLinks], 2);
    for (const catCandidate of catCandidates) {
      const catUrl = resolveUrl(baseUrl, catCandidate);
      const catPage = await fetchText(catUrl, `${origin}/`, 8000, "text/html,*/*");
      const nonHtmlCt = /^(?:application\/(?:json|xml|pdf|octet-stream|zip)|image\/|video\/|audio\/)/i.test(catPage.contentType);
      if (catPage.status === 200 && !nonHtmlCt && catPage.text.length > 300) {
        const catExtracted = extractPageLinks(catPage.text, origin);
        if (!categoryFollowed || catExtracted.detailLinks.length > 0) {
          categoryFollowed = catCandidate;
          categoryHtml = catPage.text;
        }
        if (catExtracted.detailLinks.length) detailLinks = catExtracted.detailLinks;
        if (catExtracted.imgs.length) {
          // Prefer actual card covers from category page and record all observed card cover origins
          for (const u of catExtracted.imgs) {
            const orig = getOrigin(u);
            if (orig) mediaOrigins.add(orig);
          }
          homeImgs = uniq([...catExtracted.imgs, ...homeImgs], 8);
        }
        if (!sampleCardTitle && catExtracted.sampleCardTitle) sampleCardTitle = catExtracted.sampleCardTitle;
        if (detailLinks.length > 0) break;
      }
    }
  }

  // Stage 2: Sample detail page (+ optional 1-hop play page) + 3-hop JS & Worker discovery
  const sampleDetailUrl = detailOverride
    ? resolveUrl(baseUrl, detailOverride)
    : detailLinks[0]
      ? resolveUrl(baseUrl, detailLinks[0])
      : "";
  let detailPage = null;
  if (offlineHtmlMode) {
    if (detailHtmlPath) {
      const detText = fs.readFileSync(detailHtmlPath, "utf8");
      detailPage = { ok: true, status: 200, finalUrl: sampleDetailUrl || baseUrl, contentType: "text/html", text: detText };
    }
  } else if (sampleDetailUrl) {
    detailPage = await fetchText(sampleDetailUrl, `${origin}/`, 8000, "text/html,*/*");
  }
  let detailHtmlStreams = detailPage ? extractHtmlStreams(detailPage.text, sampleDetailUrl || origin) : [];
  let playPageFollowed = "";
  if (!offlineHtmlMode && detailPage && detailHtmlStreams.length === 0) {
    const detLinks = extractPageLinks(detailPage.text, origin);
    const playCandidate = detLinks.playLinks.find((l) => resolveUrl(sampleDetailUrl, l) !== sampleDetailUrl)
      || homePlayLinks.find((l) => resolveUrl(baseUrl, l) !== sampleDetailUrl);
    if (playCandidate) {
      const playUrl = resolveUrl(sampleDetailUrl, playCandidate);
      const playPage = await fetchText(playUrl, sampleDetailUrl, 8000, "text/html,*/*");
      if (playPage.status === 200 && playPage.text.length > 100) {
        playPageFollowed = playCandidate;
        detailHtmlStreams = extractHtmlStreams(playPage.text, playUrl || origin);
        const playStates = [...playPage.text.matchAll(/var\s+(player_[a-z0-9_]+)\s*=/gi)].map((m) => m[1]);
        for (const st of playStates) if (!inlineStates.includes(st)) inlineStates.push(st);
      }
    }
  }

  const baseUrls = uniq([
    ...extractRequireBaseUrls(home.text, origin),
    ...(detailPage ? extractRequireBaseUrls(detailPage.text, origin) : []),
  ], 8);

  const level1Urls = uniq([
    ...extractScripts(home.text, baseUrl),
    ...(detailPage ? extractScripts(detailPage.text, sampleDetailUrl) : []),
  ], 10);

  const fetchedMap = new Map();
  async function fetchJsBatch(urls, maxCount) {
    const todo = urls.filter((u) => u && !fetchedMap.has(u)).slice(0, maxCount);
    const res = await Promise.all(
      todo.map(async (u) => {
        const r = await fetchText(u, `${origin}/`, 7000);
        const okJs = r.status === 200 && !r.contentType.includes("text/html") && r.buf.length > 40;
        const entry = { url: u, ok: okJs, text: okJs ? r.text : "" };
        fetchedMap.set(u, entry);
        return entry;
      }),
    );
    return res.filter((x) => x.ok);
  }

  const hop1 = offlineHtmlMode ? [] : await fetchJsBatch(level1Urls, 10);
  const hop1Code = [home.text, detailPage?.text || "", ...hop1.map((x) => x.text)].join("\n");
  const hop2 = offlineHtmlMode ? [] : await fetchJsBatch(extractDynamicJsRefs(hop1Code, origin, baseUrls), 8);
  const hop3 = offlineHtmlMode ? [] : await fetchJsBatch(extractDynamicJsRefs(hop2.map((x) => x.text).join("\n"), origin, baseUrls), 4);

  const allJsFiles = [...hop1, ...hop2, ...hop3];
  const allJsCode = allJsFiles.map((f) => f.text).join("\n");

  // Stage 3: Extract API bases, paths, crypto snippets & decoded key/IV material
  const inlineScriptText = [
    ...[...home.text.matchAll(/<script(?![^>]+src=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]),
    ...(detailPage ? [...detailPage.text.matchAll(/<script(?![^>]+src=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]) : []),
  ].join("\n");
  const imgOriginSet = new Set(homeImgs.map(getOrigin).filter(Boolean));
  const skipHostRe = /w3\.org|schema\.org|github\.com|googleapis|gstatic|jquery|bootstrap|cdnjs|cloudflare\.com|requirejs\.org|analytics\.|yandex\.|googletagmanager|x\.com|t\.me|twitter\.com|facebook\.com|gravatar\.com|react\.dev/i;
  const hostCandidates = uniq(
    [
      ...metaApiHosts,
      ...[...(allJsCode + "\n" + inlineScriptText).matchAll(/https?:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d+)?/g)]
        .map((m) => m[0])
        .filter((h) => !skipHostRe.test(h) && !imgOriginSet.has(h)),
    ],
    12,
  );
  hostCandidates.sort((a, b) => {
    const score = (h) => (metaApiHosts.includes(h) ? 0 : /^https?:\/\/api/i.test(h) ? 1 : h === origin ? 2 : 3);
    return score(a) - score(b);
  });

  const apiPaths = extractApiPathTemplates(`${allJsCode}\n${inlineScriptText}`);
  const cryptoSnippets = extractCryptoSnippets(allJsFiles);
  const cryptoMaterials = extractCryptoMaterials(cryptoSnippets);

  // Stage 4: Live JSON API Auto-Probe (generic REST + standard MacCMS v10 fallback)
  const apiBases = uniq([...metaApiHosts, ...hostCandidates.filter((h) => /^https?:\/\/api/i.test(h)), origin], 3);
  const liveProbes = [];
  let sampleItem = null;
  let sampleCoverUrl = homeImgs[0] || "";
  let sampleStreamUrl = "";
  let activeApiOrigin = apiBases[0] || origin;
  let activeListEndpoint = "";
  let paginationCheck = null;
  let listDataArrayPath = "";

  const listCandidates = [];
  for (const p of apiPaths) {
    if (p.includes("{id}") || p.includes("{param}")) continue;
    if (/\/(?:videos|video|vod|list|home|movies|dramas|feed|provide\/vod)\/?$/i.test(p)) {
      const clean = p.replace(/\/$/, "");
      if (clean.includes("provide/vod")) listCandidates.push(`${clean}/?ac=list&pg=1`);
      else listCandidates.push(`${clean}?page=1&size=5`);
    }
  }
  if (apiPaths.some((p) => /^\/api\/videos\/?/.test(p))) {
    listCandidates.unshift("/api/videos?page=1&size=5");
  }
  const uniqueListEndpoints = uniq(listCandidates, 5);

  async function probeJson(url, label, note = "") {
    const r = await fetchText(url, `${origin}/`, 7000, "application/json,text/plain,*/*");
    if (r.status === 0) return null;
    try {
      const data = JSON.parse(r.text);
      liveProbes.push({ label, url, status: r.status, note, sample: trimJson(data) });
      return { status: r.status, data };
    } catch {
      return null;
    }
  }

  let page1Items = [];
  if (offlineHtmlMode) {
    for (const u of [...homeImgs, ...detailHtmlStreams]) {
      const orig = getOrigin(u);
      if (orig) mediaOrigins.add(orig);
    }
  } else {
    for (const base of apiBases) {
      let hitList = false;
      for (const ep of uniqueListEndpoints) {
        const res = await probeJson(`${base}${ep}`, "LIST(p1)");
        if (res && res.status === 200) {
          const found = findArrayAndPath(res.data);
          if (found && found.items.length > 0) {
            activeApiOrigin = base;
            activeListEndpoint = ep;
            listDataArrayPath = found.path;
            page1Items = found.items;
            sampleItem = found.items[0];
            const pEntry = liveProbes[liveProbes.length - 1];
            pEntry.note = `数组路径=${found.path}（${found.items.length} 条），关键字段=${Object.keys(sampleItem).slice(0, 10).join(",")}`;
            const cov = findFirstStringByKey(sampleItem, /cover|pic|poster|thumb|img/i);
            if (cov) sampleCoverUrl = cov;
            hitList = true;
            break;
          }
        }
      }
      if (hitList) break;
    }
  }

  // Standard MacCMS v10 fallback probe on origin (MacCMS SSR frontends rarely reference /api.php/provide/vod in homepage JS)
  if (!offlineHtmlMode && !activeListEndpoint) {
    const macEp = "/api.php/provide/vod/?ac=list&pg=1";
    const r = await fetchText(`${origin}${macEp}`, `${origin}/`, 4000, "application/json,text/plain,*/*");
    if (r.status === 200 && r.text.trimStart().startsWith("{")) {
      try {
        const data = JSON.parse(r.text);
        const found = findArrayAndPath(data);
        if (found && found.items.length > 0 && ("vod_id" in found.items[0] || "vod_name" in found.items[0])) {
          activeApiOrigin = origin;
          activeListEndpoint = macEp;
          listDataArrayPath = found.path;
          page1Items = found.items;
          sampleItem = found.items[0];
          liveProbes.push({
            label: "LIST(p1)",
            url: `${origin}${macEp}`,
            status: r.status,
            note: `MacCMS v10 标准接口，数组路径=${found.path}（${found.items.length} 条），关键字段=${Object.keys(sampleItem).slice(0, 10).join(",")}`,
            sample: trimJson(data),
          });
          const cov = findFirstStringByKey(sampleItem, /cover|pic|poster|thumb|img/i);
          if (cov) sampleCoverUrl = cov;
        }
      } catch {}
    }
  }

  let sampleId = sampleItem?.id ?? sampleItem?.vod_id ?? "";
  if (!sampleId && detailLinks[0]) {
    const idm = detailLinks[0].match(/\/(\d+)(?:\/|\.html|$)/) || detailLinks[0].match(/[?&](?:id|vod_id)=(\d+)/);
    if (idm) sampleId = idm[1];
  }
  const sampleTitle = sampleItem?.title || sampleItem?.vod_name || sampleCardTitle || "";
  const suggestedSearchKeyword = makeSuggestedSearchKeyword(sampleTitle);

  // Parallel follow-up probes: page=2 pagination, detail, play, unknown-ID envelope, search hit & miss
  const extraTasks = [];
  if (!offlineHtmlMode && activeListEndpoint && /[?&](?:page|pg)=1\b/.test(activeListEndpoint)) {
    const p2Url = `${activeApiOrigin}${activeListEndpoint.replace(/([?&](?:page|pg)=)1\b/, "$12")}`;
    extraTasks.push(
      fetchText(p2Url, `${origin}/`, 7000, "application/json,text/plain,*/*").then((r) => {
        try {
          const d = JSON.parse(r.text);
          const arr = findArrayAndPath(d)?.items || [];
          const p1Ids = new Set(page1Items.map((x) => x.id ?? x.vod_id));
          const overlap = arr.filter((x) => p1Ids.has(x.id ?? x.vod_id)).length;
          paginationCheck = {
            p1First: page1Items[0]?.id ?? page1Items[0]?.vod_id ?? null,
            p2First: arr[0]?.id ?? arr[0]?.vod_id ?? null,
            p2Count: arr.length,
            overlap,
            realPagination: arr.length > 0 && overlap < arr.length,
          };
        } catch {}
        return null;
      }),
    );
  }

  const isMacCms = Boolean(sampleId) && activeListEndpoint.includes("provide/vod");
  const isGenericRest = Boolean(sampleId) && Boolean(activeListEndpoint) && !isMacCms;

  if (!offlineHtmlMode && isMacCms) {
    const basePath = activeListEndpoint.split("?")[0];
    extraTasks.push(
      probeJson(`${activeApiOrigin}${basePath}?ac=detail&ids=${sampleId}`, "DETAIL"),
      probeJson(`${activeApiOrigin}${basePath}?ac=detail&ids=999999999`, "UNKNOWN_ID", "注意空 list：未知 ID 时 detail() 必须 throw 报错"),
      probeJson(`${activeApiOrigin}${basePath}?ac=detail&wd=${encodeURIComponent(suggestedSearchKeyword)}&pg=1`, "SEARCH_HIT"),
      probeJson(`${activeApiOrigin}${basePath}?ac=detail&wd=zzqx998877notfound&pg=1`, "SEARCH_MISS"),
    );
  } else if (!offlineHtmlMode && isGenericRest) {
    const listBase = activeListEndpoint.split("?")[0].replace(/\/$/, "");
    const escBase = listBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const detailTmpl = apiPaths.find((p) => new RegExp(`^${escBase}/\\{id\\}/?$`).test(p));
    const playTmpl = apiPaths.find((p) => new RegExp(`^${escBase}/\\{id\\}/play(?:\\b|$)`, "i").test(p));
    const detailUrl = detailTmpl
      ? `${activeApiOrigin}${detailTmpl.replace("{id}", String(sampleId))}`
      : `${activeApiOrigin}${listBase}/${sampleId}`;
    let playPath = playTmpl
      ? playTmpl.replace("{id}", String(sampleId))
      : `${listBase}/${sampleId}/play?ep=1`;
    if (playPath.endsWith("=")) playPath += "1";
    else if (!playPath.includes("?")) playPath += "?ep=1";
    const playUrl = `${activeApiOrigin}${playPath}`;
    const unknownUrl = detailTmpl
      ? `${activeApiOrigin}${detailTmpl.replace("{id}", "999999999")}`
      : `${activeApiOrigin}${listBase}/999999999`;

    extraTasks.push(
      probeJson(detailUrl, "DETAIL"),
      probeJson(playUrl, "PLAY"),
      probeJson(unknownUrl, "UNKNOWN_ID", "注意 HTTP 状态与 status/code：未知 ID 时 detail() 必须 throw 报错"),
    );
    const searchCandidates = apiPaths
      .filter((p) => /^\/(?:api|v\d+)\/search(?:$|[/?])/i.test(p) && !/\/(?:dropdown|suggest|hot|autocomplete|recommend)\b/i.test(p))
      .map((p) => p.split("?")[0].replace(/\/$/, ""))
      .sort((a, b) => a.length - b.length);
    const cleanSearch = searchCandidates[0] || (apiPaths.some((p) => /^\/api\/search/i.test(p)) ? "/api/search" : "");
    if (cleanSearch) {
      extraTasks.push(
        probeJson(`${activeApiOrigin}${cleanSearch}?q=${encodeURIComponent(suggestedSearchKeyword)}&page=1&size=3`, "SEARCH_HIT"),
        probeJson(`${activeApiOrigin}${cleanSearch}?q=zzqx998877notfound&page=1&size=3`, "SEARCH_MISS"),
      );
    }
  } else if (!offlineHtmlMode && apiPaths.some((p) => /^\/api\/search/i.test(p))) {
    const searchPath = apiPaths.find((p) => /^\/api\/search/i.test(p)) || "/api/search";
    const sep = searchPath.includes("?") ? "&" : "?";
    const sUrl = searchPath.endsWith("=")
      ? `${activeApiOrigin}${searchPath}${encodeURIComponent(suggestedSearchKeyword)}`
      : `${activeApiOrigin}${searchPath}${sep}q=${encodeURIComponent(suggestedSearchKeyword)}`;
    extraTasks.push(probeJson(sUrl, "SEARCH_SAMPLE"));
  }

  const extraRes = await Promise.all(extraTasks);
  for (const r of extraRes) {
    if (!r?.data) continue;
    if (!sampleStreamUrl) {
      const macStream = isMacCms ? extractMacCmsStreamUrl(r.data) : "";
      if (macStream) {
        sampleStreamUrl = macStream;
      } else {
        const s = findFirstStringByKey(r.data, /video_url|play_url|m3u8|stream|url/i);
        if (s && /\.(?:m3u8|mp4)(?:\?|$)/i.test(s)) sampleStreamUrl = s;
      }
    }
    if (!sampleCoverUrl) {
      const c = findFirstStringByKey(r.data, /cover|pic|poster|thumb/i);
      if (c) sampleCoverUrl = c;
    }
  }

  const candidateStreams = uniq([sampleStreamUrl, ...detailHtmlStreams].filter(Boolean), 2);

  // Stage 5: Live cover + in-memory auto-decrypt proof + stream probe (try up to 2 stream candidates if first fails)
  const referers = uniq([`${activeApiOrigin}/`, `${origin}/`], 3);
  async function probeBestStream() {
    let last = null;
    for (const sUrl of candidateStreams) {
      const sp = await probeStream(sUrl, referers, mediaOrigins);
      last = sp;
      if (sp && sp.type !== "failed") return sp;
    }
    return last;
  }
  const [coverProbe, streamProbe] = offlineHtmlMode
    ? [null, null]
    : await Promise.all([
        probeCover(sampleCoverUrl, referers, mediaOrigins, cryptoMaterials),
        probeBestStream(),
      ]);

  const ssrSourceHtml = categoryHtml || home.text;
  let sampleSsrCardHtml = "";
  let ssrHints = null;
  if (liveProbes.length === 0) {
    if (detailLinks[0]) {
      const rawTarget = detailLinks[0].replace(/&/g, "&amp;");
      const idx = ssrSourceHtml.indexOf(detailLinks[0]) >= 0
        ? ssrSourceHtml.indexOf(detailLinks[0])
        : ssrSourceHtml.indexOf(rawTarget);
      if (idx >= 0) {
        sampleSsrCardHtml = ssrSourceHtml
          .slice(Math.max(0, idx - 120), Math.min(ssrSourceHtml.length, idx + 280))
          .replace(/\s+/g, " ")
          .trim();
      }
    }
    // Generic repeating card container (inspect ALL class tokens, prefer semantic card classes over layout grid classes)
    const classCounts = new Map();
    const semanticRe = /(?:card|item|vod|video|movie|drama|film|post|box)/i;
    const layoutNoiseRe = /^(?:col(?:-[a-z0-9]+)*|row|grid|flex|container|wrapper|inner|body|meta|title|header|footer|nav)$/i;
    for (const m of ssrSourceHtml.matchAll(/<(article|div|li)[^>]+class=["']([^"']{2,100})["']/gi)) {
      const tag = m[1].toLowerCase();
      const tokens = m[2].trim().split(/\s+/).filter(Boolean);
      const semantic = tokens.filter((c) => semanticRe.test(c) && !layoutNoiseRe.test(c));
      for (const cls of semantic) {
        const sel = `${tag}.${cls}`;
        classCounts.set(sel, (classCounts.get(sel) || 0) + 1);
      }
    }
    const topSelectors = [...classCounts.entries()].filter(([, n]) => n >= 4).sort((a, b) => b[1] - a[1]).slice(0, 3);
    const imgAttr = /<img[^>]+data-original=/i.test(ssrSourceHtml)
      ? "data-original"
      : /<img[^>]+data-src=/i.test(ssrSourceHtml)
        ? "data-src"
        : "src";
    const formMatch = home.text.match(/<form[^>]+action=["']([^"']*search[^"']*)["'][^>]*>[\s\S]{0,600}<input[^>]+name=["']([^"']+)["']/i);
    let searchForm = "";
    if (formMatch) {
      const act = decodeHtmlEntities(formMatch[1]);
      searchForm = `${act}${act.includes("?") ? "&" : "?"}${formMatch[2]}={q}`;
    }
    ssrHints = {
      selectors: topSelectors.map(([s, n]) => `${s} (${n}x)`),
      imgAttr,
      searchForm,
      playPageFollowed,
    };
  }

  const archetype = isMacCms
    ? "MacCMS_JSON"
    : liveProbes.length > 0
      ? "REST_JSON"
      : detailHtmlStreams.length > 0 || detailLinks.length > 0 || Boolean(ssrHints?.selectors?.length)
        ? "SSR_HTML"
        : "UNKNOWN";

  const exactOrigins = [...mediaOrigins];
  const suggestedMediaOrigins = uniq(exactOrigins.map(toWildcardOrigin), 20);
  const recommendedCapabilities = ["home", "search", "detail.episodes"];
  if (streamProbe?.type === "hls") recommendedCapabilities.push("playback.hls");
  else if (streamProbe?.type === "mp4") recommendedCapabilities.push("playback.mp4");
  else if (streamProbe?.type === "flv") recommendedCapabilities.push("playback.flv");
  else recommendedCapabilities.push("playback.hls");

  const report = {
    target: targetRaw,
    status: home.status,
    finalUrl: baseUrl,
    title,
    cloudflareChallenge: cfChallenge,
    offlineHtmlMode,
    archetype,
    elapsedMs: Date.now() - start,
    inlineStates,
    categoryFollowed,
    navLinks,
    detailLinks,
    detailHtmlStreams,
    jsBundlesCount: allJsFiles.length,
    candidateApiHosts: hostCandidates,
    discoveredApiPaths: apiPaths,
    cryptoSnippets: cryptoSnippets.map((x) => ({ url: x.url.replace(origin, ""), snippet: x.snippet })),
    cryptoMaterials: cryptoMaterials.map(({ buf, ...rest }) => rest),
    liveProbes,
    listDataArrayPath,
    paginationCheck,
    sampleSsrCardHtml,
    ssrHints,
    coverProbe,
    streamProbe,
    activeApiOrigin,
    observedMediaOrigins: exactOrigins,
    suggestedMediaOrigins,
    recommendedCapabilities,
    suggestedSearchKeyword,
  };

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderReport(report));
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
