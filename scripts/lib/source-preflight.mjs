import { Script } from "node:vm";

// 静态开发预检；导入、QuickJS 执行、验签和真实网络仍由 Rust 宿主负责。
// 字节上限和 v1 字段约束参照 src-tauri/src/source/manifest.rs。
const MAX_CODE_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
const MAX_U32 = 0xffff_ffff;

function fail(field, reason) {
  throw new Error(`${field}：${reason}`);
}

// Rust str::trim 使用 Unicode White_Space；不要用包含 BOM 的 JS trim 替代。
const trim = (value) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const absent = (value) => value === undefined || value === null;
const isBoolean = (value) => typeof value === "boolean";
const chars = (value) => Array.from(value).length;

function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(field, "必须是对象");
  return value;
}

function string(value, field) {
  if (typeof value !== "string") fail(field, "必须是字符串");
  return value;
}

function fields(record, path, names, predicate, reason) {
  for (const name of names) {
    if (record[name] !== undefined && !predicate(record[name])) fail(`${path}.${name}`, reason);
  }
}

function list(value, field, max) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(field, "必须是数组");
  if (value.length > max) fail(field, `最多 ${max} 项`);
  return value;
}

function text(value, field, max, noHtml = false) {
  const normalized = trim(string(value, field));
  if (!normalized || chars(normalized) > max || (noHtml && (/[<>]/u.test(normalized) || /\p{Cc}/u.test(normalized)))) {
    fail(field, `不能为空，最多 ${max} 字符${noHtml ? "，且不能包含 HTML 标签或控制字符" : ""}`);
  }
  return normalized;
}

const RESERVED_AUTH_FIELD_NAMES = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "fields",
  "challenges",
  "expectedUserId",
  "expectedOrigin",
  "credentialOrigin",
]);
const AUTH_FIELD_TYPES = new Set(["text", "email", "tel", "password", "code", "captcha", "turnstile"]);
const ALLOWED_AUTO_COMPLETE = new Set([
  "username",
  "email",
  "tel",
  "current-password",
  "new-password",
  "one-time-code",
  "nickname",
  "off",
]);

function validateAuthForm(value, mode, allowDisable) {
  const path = `manifest.account.${mode}`;
  const form = object(value, path);
  if (!absent(form.enabled) && !isBoolean(form.enabled)) fail(`${path}.enabled`, "必须是布尔值");
  if (form.enabled === false && !allowDisable) fail(`${path}.enabled`, "不能设为 false");
  if (!absent(form.submitLabel)) text(form.submitLabel, `${path}.submitLabel`, 32, true);
  if (!absent(form.notice)) text(form.notice, `${path}.notice`, 200, true);
  if (absent(form.fields)) return;
  const entries = list(form.fields, `${path}.fields`, 12);
  if (form.enabled !== false && entries.length === 0) fail(`${path}.fields`, "至少需要 1 个字段");

  const seen = new Map();
  let codeCount = 0;
  let captchaCount = 0;
  let turnstileCount = 0;

  entries.forEach((entry, index) => {
    const fp = `${path}.fields[${index}]`;
    const f = object(entry, fp);
    const name = string(f.name, `${fp}.name`);
    if (name.length < 1 || name.length > 40 || !/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(name) || RESERVED_AUTH_FIELD_NAMES.has(name)) {
      fail(`${fp}.name`, "必须是 1 至 40 位 ASCII 字母开头的标识符且不可使用保留字段名");
    }
    const type = string(f.type, `${fp}.type`);
    if (!AUTH_FIELD_TYPES.has(type)) fail(`${fp}.type`, "不支持的字段类型");
    if (seen.has(name)) fail(`${fp}.name`, `存在重复字段名：${name}`);
    seen.set(name, type);

    text(f.label, `${fp}.label`, 40, true);
    if (!absent(f.placeholder)) text(f.placeholder, `${fp}.placeholder`, 80, true);
    if (!absent(f.hint)) text(f.hint, `${fp}.hint`, 120, true);
    if (!absent(f.required) && !isBoolean(f.required)) fail(`${fp}.required`, "必须是布尔值");

    if (type === "turnstile") {
      turnstileCount += 1;
      if (!absent(f.minLength) || !absent(f.maxLength) || !absent(f.autoComplete)) {
        fail(fp, "turnstile 字段不支持 minLength/maxLength/autoComplete");
      }
    } else {
      if (!absent(f.minLength) && (!Number.isInteger(f.minLength) || f.minLength < 0 || f.minLength > 256)) {
        fail(`${fp}.minLength`, "必须是 0 至 256 之间的整数");
      }
      if (!absent(f.maxLength) && (!Number.isInteger(f.maxLength) || f.maxLength < 0 || f.maxLength > 256)) {
        fail(`${fp}.maxLength`, "必须是 0 至 256 之间的整数");
      }
      if (!absent(f.minLength) && !absent(f.maxLength) && f.minLength > f.maxLength) {
        fail(`${fp}.minLength`, "不能大于 maxLength");
      }
      if (!absent(f.autoComplete) && !ALLOWED_AUTO_COMPLETE.has(string(f.autoComplete, `${fp}.autoComplete`))) {
        fail(`${fp}.autoComplete`, "不在允许白名单内");
      }
    }

    if (type === "code") codeCount += 1;
    if (type === "captcha") captchaCount += 1;

    if (!absent(f.confirmOf) && type !== "password") fail(`${fp}.confirmOf`, "仅允许用于 password 字段");
    if (!absent(f.targetField) && type !== "code") fail(`${fp}.targetField`, "仅允许用于 code 字段");
    if (!absent(f.sendLabel) && type !== "code") fail(`${fp}.sendLabel`, "仅允许用于 code 字段");
    if (!absent(f.cooldownSecs) && type !== "code") fail(`${fp}.cooldownSecs`, "仅允许用于 code 字段");
    if (!absent(f.purpose) && type !== "code" && type !== "captcha") fail(`${fp}.purpose`, "仅允许用于 code 或 captcha 字段");
    if ((!absent(f.siteKey) || !absent(f.action)) && type !== "turnstile") {
      fail(fp, "siteKey/action 仅允许用于 turnstile 字段");
    }

    if (!absent(f.sendLabel)) text(f.sendLabel, `${fp}.sendLabel`, 24, true);
    if (!absent(f.cooldownSecs) && (!Number.isInteger(f.cooldownSecs) || f.cooldownSecs < 10 || f.cooldownSecs > 600)) {
      fail(`${fp}.cooldownSecs`, "必须是 10 至 600 之间的整数");
    }
    if (!absent(f.purpose)) {
      const purpose = string(f.purpose, `${fp}.purpose`);
      if (!/^[a-zA-Z0-9_-]{1,32}$/u.test(purpose)) fail(`${fp}.purpose`, "必须是 1 至 32 位 ASCII 字母/数字/下划线/横杠");
    }
    if (!absent(f.siteKey)) {
      const siteKey = string(f.siteKey, `${fp}.siteKey`);
      if (siteKey.length < 1 || siteKey.length > 128 || !/^[\x21-\x7e]+$/u.test(siteKey) || /[<>]/u.test(siteKey)) {
        fail(`${fp}.siteKey`, "必须是 1 至 128 位可见 ASCII 字符");
      }
    }
    if (!absent(f.action)) {
      const action = string(f.action, `${fp}.action`);
      if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(action)) fail(`${fp}.action`, "必须是 1 至 64 位 ASCII 字母/数字/下划线/横杠");
    }
  });

  if (codeCount > 2) fail(`${path}.fields`, "code 字段最多 2 个");
  if (captchaCount > 2) fail(`${path}.fields`, "captcha 字段最多 2 个");
  if (turnstileCount > 1) fail(`${path}.fields`, "turnstile 字段最多 1 个");

  const confirmMap = new Map();
  entries.forEach((f) => {
    if (!absent(f.confirmOf)) confirmMap.set(f.name, f.confirmOf);
  });

  entries.forEach((f, index) => {
    const fp = `${path}.fields[${index}]`;
    if (f.type === "code") {
      if (absent(f.targetField)) fail(`${fp}.targetField`, "为必填项");
      const target = string(f.targetField, `${fp}.targetField`);
      if (target === f.name) fail(`${fp}.targetField`, "不能指向自身");
      const targetType = seen.get(target);
      if (!["text", "email", "tel"].includes(targetType)) {
        fail(`${fp}.targetField`, "必须指向同表单内的 text/email/tel 字段");
      }
    }
    if (!absent(f.confirmOf)) {
      const target = string(f.confirmOf, `${fp}.confirmOf`);
      if (target === f.name) fail(`${fp}.confirmOf`, "不能指向自身");
      if (seen.get(target) !== "password") fail(`${fp}.confirmOf`, "必须指向同表单内另一 password 字段");
      let cur = target;
      const visited = new Set([f.name]);
      while (confirmMap.has(cur)) {
        const next = confirmMap.get(cur);
        if (visited.has(cur) || next === f.name) fail(`${fp}.confirmOf`, "存在循环引用");
        visited.add(cur);
        cur = next;
      }
    }
  });
}

function validateAccountConfig(value) {
  const account = object(value, "manifest.account");
  if (!absent(account.login)) validateAuthForm(account.login, "login", false);
  if (!absent(account.register)) validateAuthForm(account.register, "register", true);
  if (!absent(account.features)) {
    bools(account.features, "manifest.account.features", ["favorites", "history", "following", "profile"]);
  }
}

function validVersion(value) {
  const parts = trim(value).split("-", 1)[0].split(".");
  return parts.length === 3
    && parts.every((part) => /^\+?[0-9]+$/u.test(part) && Number(part) <= MAX_U32)
    && Buffer.byteLength(value) <= 32
    && !value.includes("..") && !/[\\/]/u.test(value);
}

const INTERNAL_WEBVIEW_HOSTS = new Set(["tauri.localhost", "hg.localhost", "ipc.localhost"]);
const RESERVED_LOCAL_SUFFIXES = ["localhost", "local", "internal", "home.arpa"];

function parseWildcardOrigin(raw) {
  if (/[\p{Cc}\s]/u.test(raw)) return null;
  if (!/^https:\/\/\*\./i.test(raw)) return null;
  const rest = raw.slice(10);
  if (!rest || rest.length > 253 || rest.startsWith(".") || rest.endsWith(".") || /[^\x00-\x7f]/.test(rest)) {
    return null;
  }
  const lower = rest.toLowerCase();
  const labels = lower.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
      return null;
    }
  }
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;
  try {
    const parsed = new URL(`https://${lower}`);
    if (parsed.hostname !== lower || /^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)) {
      return null;
    }
  } catch {
    return null;
  }
  if (INTERNAL_WEBVIEW_HOSTS.has(lower)) return null;
  if (RESERVED_LOCAL_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`))) {
    return null;
  }
  return lower;
}

function urls(value, field, max, allowWildcard = false) {
  const entries = list(value, field, max);
  entries.forEach((entry, index) => {
    const path = `${field}[${index}]`;
    const raw = string(entry, path);
    if (/\p{Cc}/u.test(raw)) fail(path, "地址不得包含控制字符");
    if (allowWildcard && /^https:\/\/\*\./i.test(raw)) {
      if (!parseWildcardOrigin(raw)) {
        fail(path, "通配符地址必须为 https://*.<domain>.<tld>（至少两级域名，不含端口、路径或认证信息）");
      }
      return;
    }
    if (allowWildcard && /^http:\/\/\*\./i.test(raw)) {
      fail(path, "必须是带主机名且不含认证信息的 HTTPS 地址");
    }
    let url;
    try {
      url = new URL(raw);
    } catch {
      fail(path, "必须是有效的 HTTPS 地址");
    }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
      fail(path, "必须是带主机名且不含认证信息的 HTTPS 地址");
    }
    const host = url.hostname.replace(/\.+$/u, "").toLowerCase();
    if (host.includes("*")) {
      fail(path, allowWildcard
        ? "通配符地址必须为 https://*.<domain>.<tld>（至少两级域名，不含端口、路径或认证信息）"
        : "该字段不支持通配符域名");
    }
    if (INTERNAL_WEBVIEW_HOSTS.has(host)) {
      fail(path, "不能使用应用内协议主机名");
    }
    // 不做 DNS、IP 路由或重定向探测；这些策略由宿主按当前模式执行。
  });
  return entries.length;
}

function bools(value, path, names, optionalNames = []) {
  if (value === undefined) return {};
  const record = object(value, path);
  fields(record, path, names, isBoolean, "必须是布尔值");
  for (const name of optionalNames) {
    if (!absent(record[name]) && !isBoolean(record[name])) fail(`${path}.${name}`, "必须是布尔值或 null");
  }
  return record;
}

function sortList(value, field) {
  let defaults = 0;
  list(value, field, 16).forEach((entry, index) => {
    const path = `${field}[${index}]`;
    if (typeof entry === "string") {
      text(entry, path, 32);
      return;
    }
    const sort = object(entry, path);
    text(sort.key, `${path}.key`, 32);
    text(sort.name, `${path}.name`, 32);
    fields(sort, path, ["default"], isBoolean, "必须是布尔值");
    if (sort.default === true && ++defaults > 1) fail(field, "最多只能指定一个默认排序");
  });
}

function catalogList(value, field, max, channel = false) {
  list(value, field, max).forEach((entry, index) => {
    const path = `${field}[${index}]`;
    const item = object(entry, path);
    text(item.id, `${path}.id`, 64);
    text(item.label, `${path}.label`, 64, true);
    if (!absent(item.icon)) text(item.icon, `${path}.icon`, 24, true);
    sortList(item.sorts, `${path}.sorts`);
    if (!channel) return;
    if (!absent(item.kind)) string(item.kind, `${path}.kind`);
    if (absent(item.preview)) return;
    const preview = object(item.preview, `${path}.preview`);
    if (!absent(preview.limit) && (!Number.isInteger(preview.limit) || preview.limit < 1 || preview.limit > 20)) {
      fail(`${path}.preview.limit`, "必须是 1 至 20 之间的整数");
    }
    for (const key of ["cate", "moreLabel", "moreCate", "moreName"]) {
      if (!absent(preview[key])) text(preview[key], `${path}.preview.${key}`, 64, true);
    }
    if (!absent(preview.moreKind) && !["channel", "ranks"].includes(preview.moreKind)) {
      fail(`${path}.preview.moreKind`, "必须是 channel 或 ranks");
    }
  });
}

function isCanonicalEncoding(value, encoding, size) {
  const decoded = Buffer.from(value, encoding);
  return decoded.length === size && decoded.toString(encoding) === value;
}

function isCanonicalBase64InRange(value, minBytes, maxBytes) {
  for (const encoding of ["base64", "base64url"]) {
    const decoded = Buffer.from(value, encoding);
    if (decoded.length >= minBytes && decoded.length <= maxBytes && decoded.toString(encoding) === value) {
      return true;
    }
  }
  return false;
}

function parseKeyEncoding(value, field) {
  if (absent(value)) return null;
  const enc = trim(string(value, field)).toLowerCase();
  if (!["utf8", "hex", "base64"].includes(enc)) {
    fail(field, "必须是 utf8、hex 或 base64");
  }
  return enc;
}

function fixedImageMaterial(value, size, encoding, field) {
  const raw = string(value, field);
  if (encoding === "utf8") {
    if (Buffer.byteLength(raw, "utf8") !== size) fail(field, `必须是 ${size} 字节 UTF-8`);
    return;
  }
  const normalized = trim(raw);
  if (encoding === "hex") {
    if (normalized.length !== size * 2 || !/^[0-9a-fA-F]+$/u.test(normalized)) {
      fail(field, `必须是 ${size * 2} 位十六进制字符串`);
    }
    return;
  }
  if (encoding === "base64") {
    if (!isCanonicalEncoding(normalized, "base64", size) && !isCanonicalEncoding(normalized, "base64url", size)) {
      fail(field, `必须是解码为 ${size} 字节的 Base64 / Base64URL`);
    }
    return;
  }
  if (raw.length === size && !/[^\x00-\x7f]/u.test(raw)) return;
  if (!isCanonicalEncoding(normalized, "base64", size) && !isCanonicalEncoding(normalized, "base64url", size)) {
    fail(field, `必须是 ${size} 字节 ASCII，或解码为 ${size} 字节的 Base64 / Base64URL`);
  }
}

function xorKeyMaterial(value, encoding, field) {
  const raw = string(value, field);
  const effective = encoding ?? "utf8";
  if (effective === "utf8") {
    const len = Buffer.byteLength(raw, "utf8");
    if (len < 1 || len > 256) fail(field, "必须是 1 至 256 字节 UTF-8");
    return;
  }
  const normalized = trim(raw);
  if (effective === "hex") {
    if (!normalized || normalized.length % 2 !== 0 || normalized.length > 512 || !/^[0-9a-fA-F]+$/u.test(normalized)) {
      fail(field, "必须是偶数位十六进制字符串（1 至 256 字节）");
    }
    return;
  }
  if (!isCanonicalBase64InRange(normalized, 1, 256)) {
    fail(field, "必须是解码为 1 至 256 字节的 Base64 / Base64URL");
  }
}

function isDisallowedPrivateOrLocalHost(hostname) {
  const host = hostname.replace(/^\[|\]$/gu, "").replace(/\.+$/u, "").toLowerCase();
  if (!host || INTERNAL_WEBVIEW_HOSTS.has(host)) return true;
  if (RESERVED_LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (v4) {
    const [a, b, c] = v4.slice(1).map(Number);
    if (a === 198 && (b === 18 || b === 19)) return false;
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 88 && c === 99)
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113);
  }
  if (host.includes(":")) {
    const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(host);
    if (mapped) return isDisallowedPrivateOrLocalHost(mapped[1]);
    const parts = host.split(":");
    const first = Number.parseInt(parts[0] || "0", 16);
    const second = Number.parseInt(parts[1] || "0", 16);
    if (Number.isNaN(first) || Number.isNaN(second)) return true;
    const globalUnicast = (first & 0xe000) === 0x2000
      && first !== 0x2002
      && !(first === 0x2001 && (second < 0x0200 || second === 0x0db8))
      && !(first === 0x3fff && second < 0x1000);
    return !globalUnicast;
  }
  return false;
}

function validateImageDecrypt(value) {
  const path = "manifest.media.imageDecrypt";
  const decrypt = object(value, path);
  const alg = trim(string(decrypt.algorithm, `${path}.algorithm`)).toLowerCase();
  const encoding = parseKeyEncoding(decrypt.keyEncoding, `${path}.keyEncoding`);
  const forbid = (names) => {
    for (const name of names) {
      if (!absent(decrypt[name])) fail(`${path}.${name}`, `算法 ${alg} 不支持该字段`);
    }
  };
  if (alg === "aes-128-cbc") {
    forbid(["offset", "limit", "stripBytes", "maxScanBytes"]);
    fixedImageMaterial(decrypt.key, 16, encoding, `${path}.key`);
    fixedImageMaterial(decrypt.iv, 16, encoding, `${path}.iv`);
  } else if (alg === "aes-128-ecb") {
    forbid(["iv", "offset", "limit", "stripBytes", "maxScanBytes"]);
    fixedImageMaterial(decrypt.key, 16, encoding, `${path}.key`);
  } else if (alg === "aes-256-cbc") {
    forbid(["offset", "limit", "stripBytes", "maxScanBytes"]);
    fixedImageMaterial(decrypt.key, 32, encoding, `${path}.key`);
    fixedImageMaterial(decrypt.iv, 16, encoding, `${path}.iv`);
  } else if (alg === "aes-256-ecb") {
    forbid(["iv", "offset", "limit", "stripBytes", "maxScanBytes"]);
    fixedImageMaterial(decrypt.key, 32, encoding, `${path}.key`);
  } else if (alg === "xor") {
    forbid(["iv", "stripBytes", "maxScanBytes"]);
    xorKeyMaterial(decrypt.key, encoding, `${path}.key`);
    if (!absent(decrypt.offset) && (!Number.isInteger(decrypt.offset) || decrypt.offset < 0 || decrypt.offset > 65536)) {
      fail(`${path}.offset`, "必须是 0 至 65536 之间的整数");
    }
    if (!absent(decrypt.limit) && (!Number.isInteger(decrypt.limit) || decrypt.limit < 1 || decrypt.limit > 16777216)) {
      fail(`${path}.limit`, "必须是 1 至 16777216 之间的整数");
    }
  } else if (alg === "prefix-strip") {
    forbid(["key", "iv", "keyEncoding", "offset", "limit"]);
    if (!absent(decrypt.stripBytes)) {
      forbid(["maxScanBytes"]);
      if (!Number.isInteger(decrypt.stripBytes) || decrypt.stripBytes < 1 || decrypt.stripBytes > 65536) {
        fail(`${path}.stripBytes`, "必须是 1 至 65536 之间的整数");
      }
    } else if (!absent(decrypt.maxScanBytes)
      && (!Number.isInteger(decrypt.maxScanBytes) || decrypt.maxScanBytes < 16 || decrypt.maxScanBytes > 4096)) {
      fail(`${path}.maxScanBytes`, "必须是 16 至 4096 之间的整数");
    }
  } else if (alg === "magic-scan") {
    forbid(["key", "iv", "keyEncoding", "offset", "limit", "stripBytes"]);
    if (!absent(decrypt.maxScanBytes)
      && (!Number.isInteger(decrypt.maxScanBytes) || decrypt.maxScanBytes < 16 || decrypt.maxScanBytes > 4096)) {
      fail(`${path}.maxScanBytes`, "必须是 16 至 4096 之间的整数");
    }
  } else {
    fail(`${path}.algorithm`, "必须是 aes-128-cbc、aes-128-ecb、aes-256-cbc、aes-256-ecb、xor、prefix-strip 或 magic-scan");
  }
}

function validateHlsUnwrap(value) {
  const path = "manifest.media.hlsUnwrap";
  const unwrap = object(value, path);
  const kind = trim(string(unwrap.kind, `${path}.kind`)).toLowerCase();
  const forbid = (names) => {
    for (const name of names) {
      if (!absent(unwrap[name])) fail(`${path}.${name}`, `模式 ${kind} 不支持该字段`);
    }
  };
  if (kind === "png-chunk") {
    forbid(["stripBytes", "maxScanBytes", "allowFmp4"]);
    const chunk = string(unwrap.chunk, `${path}.chunk`);
    if (!/^[a-z][A-Za-z]{3}$/u.test(chunk)) {
      fail(`${path}.chunk`, "必须是 4 位 ASCII 字母且首字母小写的 PNG 辅助 chunk 名");
    }
    const encoding = string(unwrap.encoding, `${path}.encoding`).toLowerCase();
    if (!["flag-zlib", "raw", "zlib"].includes(encoding)) {
      fail(`${path}.encoding`, "必须是 flag-zlib、raw 或 zlib");
    }
  } else if (kind === "prefix-strip") {
    forbid(["chunk", "encoding", "maxScanBytes", "allowFmp4"]);
    if (!Number.isInteger(unwrap.stripBytes) || unwrap.stripBytes < 1 || unwrap.stripBytes > 65536) {
      fail(`${path}.stripBytes`, "必须是 1 至 65536 之间的整数");
    }
  } else if (kind === "ts-sync") {
    forbid(["chunk", "encoding", "stripBytes"]);
    if (!absent(unwrap.maxScanBytes)
      && (!Number.isInteger(unwrap.maxScanBytes) || unwrap.maxScanBytes < 1 || unwrap.maxScanBytes > 8192)) {
      fail(`${path}.maxScanBytes`, "必须是 1 至 8192 之间的整数");
    }
    if (!absent(unwrap.allowFmp4) && !isBoolean(unwrap.allowFmp4)) {
      fail(`${path}.allowFmp4`, "必须是布尔值");
    }
  } else {
    fail(`${path}.kind`, "必须是 png-chunk、prefix-strip 或 ts-sync");
  }
}

function validateImageHeaders(value) {
  const path = "manifest.media.imageHeaders";
  const headers = object(value, path);
  let sawReferer = false;
  let sawUa = false;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = trim(rawKey).toLowerCase();
    const val = trim(string(rawVal, `${path}.${rawKey}`));
    if (key === "referer") {
      if (sawReferer) fail(path, "Referer 不能重复声明");
      sawReferer = true;
      if (!val || Buffer.byteLength(val, "utf8") > 2048 || /\p{Cc}/u.test(val)) {
        fail(`${path}.${rawKey}`, "必须是 1 至 2048 字节且不含控制字符的 HTTPS 地址");
      }
      let parsed;
      try {
        parsed = new URL(val);
      } catch {
        fail(`${path}.${rawKey}`, "必须是有效的 HTTPS 地址");
      }
      if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password
        || isDisallowedPrivateOrLocalHost(parsed.hostname)) {
        fail(`${path}.${rawKey}`, "必须是公网且不含认证信息的 HTTPS 地址");
      }
    } else if (key === "user-agent") {
      if (sawUa) fail(path, "User-Agent 不能重复声明");
      sawUa = true;
      if (!val || val.length > 256 || !/^[\x20-\x7e]+$/u.test(val)) {
        fail(`${path}.${rawKey}`, "必须是 1 至 256 字节的单行可见 ASCII");
      }
    } else {
      fail(`${path}.${rawKey}`, "仅允许 Referer 与 User-Agent（禁止 Cookie、Authorization、Host 及其他头）");
    }
  }
}

/** 仅检查形状，不验签，也不影响客户端的信任策略。 */
export function validateSourceSignatureShape(pkg) {
  if (absent(pkg.signature)) return;
  const signature = object(pkg.signature, "signature");
  if (string(signature.algorithm, "signature.algorithm").toLowerCase() !== "ed25519") {
    fail("signature.algorithm", "必须是 ed25519");
  }
  fields(signature, "signature", ["keyId"], (value) => typeof value === "string", "必须是字符串");
  const sig = string(signature.sig, "signature.sig");
  if (absent(signature.publicKey)) return;
  const publicKey = trim(string(signature.publicKey, "signature.publicKey"));
  // 正式宿主在没有受信公钥且包未附非空公钥时按未签名处理。
  if (!publicKey) return;
  if (!isCanonicalEncoding(publicKey, "base64url", 32)) fail("signature.publicKey", "必须是 32 字节无填充 Base64URL");
  if (!isCanonicalEncoding(trim(sig), "base64url", 64)) fail("signature.sig", "必须是 64 字节无填充 Base64URL");
}

/** 校验将要打包的 v1 对象；失败仅输出字段位置，不输出插件内容或网址。 */
export function validateSourcePackage(pkg) {
  object(pkg, "package");
  let serialized;
  try {
    serialized = JSON.stringify(pkg);
  } catch {
    fail("package", "必须能够序列化为 JSON");
  }
  if (Buffer.byteLength(serialized) > MAX_PACKAGE_BYTES) fail("package", "序列化后不能超过 2 MiB");
  if (pkg.schemaVersion !== 1) fail("schemaVersion", "必须是数字 1");
  const manifest = object(pkg.manifest, "manifest");
  if (manifest.schemaVersion !== 1) fail("manifest.schemaVersion", "必须是数字 1");
  if (trim(string(manifest.apiVersion, "manifest.apiVersion")) !== "1") fail("manifest.apiVersion", "必须是字符串 1");
  const id = string(manifest.id, "manifest.id");
  if (id.length < 3 || id.length > 96 || id.includes("..") || /[^a-z0-9._-]/u.test(id)
    || !/^[a-z0-9]/u.test(id) || !/[a-z0-9]$/u.test(id)) {
    fail("manifest.id", "必须是 3 至 96 位小写字母、数字、点、横杠或下划线；首尾为字母或数字且不含连续点");
  }
  if (!validVersion(string(manifest.version, "manifest.version"))) {
    fail("manifest.version", "必须是客户端支持的版本号，例如 1.0.0");
  }
  text(manifest.name, "manifest.name", 80, true);
  fields(manifest, "manifest", ["description", "author"], (value) => typeof value === "string", "必须是字符串");
  const runtime = object(manifest.runtime, "manifest.runtime");
  if (runtime.kind !== "quickjs") fail("manifest.runtime.kind", "必须是 quickjs");
  if (runtime.entry !== undefined) {
    const entry = string(runtime.entry, "manifest.runtime.entry");
    if (entry.includes("..") || /^[\\/]/u.test(entry)) fail("manifest.runtime.entry", "包含非法路径");
  }

  const network = manifest.network === undefined ? {} : object(manifest.network, "manifest.network");
  if (!absent(network.mode)) {
    const mode = trim(string(network.mode, "manifest.network.mode")).toLowerCase();
    if (mode !== "http" && mode !== "browser") {
      fail("manifest.network.mode", "必须是 http 或 browser");
    }
  }
  const hasNetwork = [
    ["origins", 64, true],
    ["mediaOrigins", 64, true],
    ["publishOrigins", 16, false],
  ]
    .map(([name, max, allowWildcard]) => urls(network[name], `manifest.network.${name}`, max, allowWildcard))
    .some(Boolean);
  urls(pkg.updateUrls, "updateUrls", 8, false);

  const caps = bools(manifest.capabilities, "manifest.capabilities", ["home", "search", "posts", "account", "lines"]);
  bools(caps.catalog, "manifest.capabilities.catalog", ["categories", "tags", "rankings", "authors"], ["topics"]);
  const detail = bools(caps.detail, "manifest.capabilities.detail", ["episodes", "related", "comments"]);
  const playback = bools(caps.playback, "manifest.capabilities.playback", ["hls", "mp4", "subtitles"], ["flv"]);
  if (caps.search !== true) fail("manifest.capabilities.search", "必须启用核心搜索能力");
  const hasVideoCore = detail.episodes === true && (!hasNetwork || playback.hls === true || playback.mp4 === true || playback.flv === true);
  if (!hasVideoCore && caps.posts !== true) {
    fail("manifest.capabilities", "联网源必须启用 detail.episodes + playback（hls/mp4/flv），或启用 posts");
  }

  const code = string(pkg.code, "code");
  if (!trim(code)) fail("code", "脚本不能为空");
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) fail("code", "脚本不能超过 2 MiB");
  if (!absent(manifest.media)) {
    const media = object(manifest.media, "manifest.media");
    if (!absent(media.imageDecrypt)) {
      validateImageDecrypt(media.imageDecrypt);
    }
    if (!absent(media.hlsUnwrap)) {
      validateHlsUnwrap(media.hlsUnwrap);
    }
    if (!absent(media.imageHosts)) {
      urls(media.imageHosts, "manifest.media.imageHosts", 64, true);
      for (let i = 0; i < media.imageHosts.length; i++) {
        const raw = media.imageHosts[i];
        if (/^https:\/\/\*\./i.test(raw)) continue;
        const parsed = new URL(raw);
        if (isDisallowedPrivateOrLocalHost(parsed.hostname)) {
          fail(`manifest.media.imageHosts[${i}]`, "不能使用内网、回环或保留主机");
        }
      }
    }
    if (!absent(media.imageHeaders)) {
      validateImageHeaders(media.imageHeaders);
    }
    if (!absent(media.coverAspect)) {
      const aspect = string(media.coverAspect, "manifest.media.coverAspect").toLowerCase();
      if (!["portrait", "landscape", "square", "auto"].includes(aspect)) {
        fail("manifest.media.coverAspect", "必须是 portrait、landscape、square 或 auto");
      }
    }
  }
  if (!absent(manifest.catalog)) {
    const catalog = object(manifest.catalog, "manifest.catalog");
    catalogList(catalog.shortcuts, "manifest.catalog.shortcuts", 8);
    catalogList(catalog.channels, "manifest.catalog.channels", 24, true);
    sortList(catalog.sorts, "manifest.catalog.sorts");
    sortList(catalog.authorSorts, "manifest.catalog.authorSorts");
  }
  if (!absent(manifest.links)) {
    const links = object(manifest.links, "manifest.links");
    if (!absent(links.videoIdPathPattern)) {
      const pathPattern = string(links.videoIdPathPattern, "manifest.links.videoIdPathPattern");
      if (!trim(pathPattern) || Buffer.byteLength(pathPattern) > 128) {
        fail("manifest.links.videoIdPathPattern", "不能为空或超过 128 字节");
      }
    }
  }
  if (!absent(manifest.account)) {
    validateAccountConfig(manifest.account);
  }
  validateSourceSignatureShape(pkg);
}

/** 按宿主包装编译 JavaScript，不执行插件；V8 检查不是 QuickJS 导入验证。 */
export function checkSourceScriptSyntax(code) {
  string(code, "code");
  const wrapped = `const __mod = { exports: {} };\n(function(module, exports, host) {\n${code}\n})(__mod, __mod.exports, globalThis.host);\nglobalThis.__SOURCE__ = (__mod.exports && Object.keys(__mod.exports).length) ? __mod.exports : (globalThis.source || __mod.exports);\n`;
  try {
    new Script(wrapped, { filename: "source.js", lineOffset: -2 });
  } catch (error) {
    const line = /^source\.js:(\d+)\b/u.exec(error.stack ?? "")?.[1];
    fail("code", `JavaScript 语法检查失败${line ? `（第 ${line} 行附近）` : ""}`);
  }
}
