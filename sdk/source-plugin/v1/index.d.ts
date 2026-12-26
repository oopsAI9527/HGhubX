// HGhubX 视频源 API v1：供 JavaScript 的 JSDoc 或 TypeScript 编辑器使用。
// 这是类型声明，不是运行时；打包入口仍是 QuickJS 可执行的 JavaScript。

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type HlsUnwrapEncoding = "flag-zlib" | "raw" | "zlib";

export type ImageDecryptKeyEncoding = "utf8" | "hex" | "base64";

export type ImageDecryptConfig =
  | { algorithm: "aes-128-cbc"; key: string; iv: string; keyEncoding?: ImageDecryptKeyEncoding }
  | { algorithm: "aes-128-ecb"; key: string; keyEncoding?: ImageDecryptKeyEncoding }
  | { algorithm: "aes-256-cbc"; key: string; iv: string; keyEncoding?: ImageDecryptKeyEncoding }
  | { algorithm: "aes-256-ecb"; key: string; keyEncoding?: ImageDecryptKeyEncoding }
  | {
      algorithm: "xor";
      /** 重复异或密钥（按 keyEncoding 解码后 1~256 字节）。 */
      key: string;
      /** 密钥编码，默认 "utf8"，可选 "hex" | "base64"。 */
      keyEncoding?: ImageDecryptKeyEncoding;
      /** 起始字节偏移（0~65536，默认 0）。 */
      offset?: number;
      /** 最多参与异或的字节数（1~16777216；省略则持续至末尾）。 */
      limit?: number;
    }
  | {
      /** 剥离固定前缀字节（stripBytes），或省略 stripBytes 时按图片魔数扫描前 maxScanBytes（<= 4096）字节。 */
      algorithm: "prefix-strip";
      stripBytes?: number;
      maxScanBytes?: number;
    }
  | {
      /** 扫描前 maxScanBytes（16~4096，默认 4096）字节定位 JPEG/PNG/WebP/GIF/AVIF/HEIF 魔数并剥离前缀。 */
      algorithm: "magic-scan";
      maxScanBytes?: number;
    };

export interface SourceImageHeaders {
  /** 仅接受公网且不含控制字符/认证信息的 https:// 地址（最多 2048 字节）。 */
  Referer?: string;
  /** 仅接受单行可打印 ASCII（最多 256 字节）。 */
  "User-Agent"?: string;
}

export type SourceNetworkMode = "http" | "browser";

export type SourceCoverAspect = "portrait" | "landscape" | "square" | "auto";

export type HlsUnwrapConfig =
  | {
      /** 从 PNG 响应的自定义辅助 chunk 提取 HLS 播放列表或分片字节。 */
      kind: "png-chunk";
      /** 4 位 ASCII 字母且首字母小写的 PNG 辅助 chunk 类型名（如 `hlSd`）。 */
      chunk: string;
      /** chunk 载荷编码：`flag-zlib`（首字节 0x00 原文 / 0x01 zlib）、`raw` 或 `zlib`。 */
      encoding: HlsUnwrapEncoding;
    }
  | {
      /** 从伪装图片/自定义前缀封装的 HLS 分片剥离固定 N 字节前缀（1~65536；自动跳过 m3u8 清单与小体积密钥）。 */
      kind: "prefix-strip";
      stripBytes: number;
    }
  | {
      /** 在前 maxScanBytes（1~8192，默认 8192）字节内扫描 188 字节步进 MPEG-TS `0x47` 同步节拍，可选回退识别 fMP4（`ftyp`/`styp`/`moof`）。 */
      kind: "ts-sync";
      maxScanBytes?: number;
      allowFmp4?: boolean;
    };

export interface SourceManifest {
  schemaVersion: 1;
  /** 发布后保留此 ID；同 ID 更新会继承源的本地状态。 */
  id: string;
  name: string;
  version: string;
  apiVersion: "1";
  description?: string;
  author?: string;
  runtime: { kind: "quickjs"; entry?: string };
  network?: {
    /** 业务 API 固定线路或受限子域通配符（https://*.example.com，至少两级域名）；最多 64 项。 */
    origins?: string[];
    /** 媒体/CDN 域名或受限子域通配符（https://*.example.com）；最多 64 项。 */
    mediaOrigins?: string[];
    /** 镜像发布页精确 HTTPS origin（不支持通配符）；最多 16 项。 */
    publishOrigins?: string[];
    /** 可选请求模式：默认 "http"；设为 "browser" 时常规 GET 文本类 host.fetch 自动经应用内隔离 WebView 取页（首次预热会话后同源走并发 window.fetch() 快路径，保留原始 JSON/HTML 与安全请求头，遇验证页自动升级全页协作）。 */
    mode?: SourceNetworkMode;
  };
  capabilities: SourceCapabilities;
  media?: {
    imageDecrypt?: ImageDecryptConfig;
    /** 可选；仅在 HLS 播放列表或分片使用 PNG 辅助 chunk 或伪装图片头封装时声明。 */
    hlsUnwrap?: HlsUnwrapConfig;
    /** 可选；仅对匹配这些 HTTPS origin（或 `https://*.domain.tld` 通配符）的封面附加 `imageHeaders`；省略时默认限定于 `network.origins` 与 `network.mediaOrigins`。 */
    imageHosts?: string[];
    /** 可选；/img 封面防盗链安全请求头白名单（仅允许 Referer 与 User-Agent，严格拒绝 Cookie、Authorization、Host 及其他头）。 */
    imageHeaders?: SourceImageHeaders;
    /** 可选封面比例提示：默认 "auto"（客户端按实际加载封面自动识别并缓存）；也可显式声明 "portrait"（3:4）、"landscape"（16:9）或 "square"（1:1）。 */
    coverAspect?: SourceCoverAspect;
  };
  /** List sort options (`sorts` for channel/tag/author-profile/topic menus; see `catalogSortDefaultKey`). `authorSorts` is deprecated: still parsed, no longer rendered. */
  catalog?: { shortcuts?: CatalogShortcut[]; channels?: CatalogChannel[]; sorts?: CatalogSort[]; /** @deprecated Parsed for compatibility only; the authors directory no longer renders server sorts. */ authorSorts?: CatalogSort[] };
  links?: { videoIdPathPattern?: string };
  account?: SourceAccountConfig;
}

export type AuthFieldType = "text" | "email" | "tel" | "password" | "code" | "captcha" | "turnstile";

export type AuthFieldAutoComplete =
  | "username"
  | "email"
  | "tel"
  | "current-password"
  | "new-password"
  | "one-time-code"
  | "nickname"
  | "off";

export interface SourceAuthField {
  /** 提交键名：1~40 位 ASCII，/^[a-zA-Z][a-zA-Z0-9_]*$/，表单内唯一，禁保留键。 */
  name: string;
  type: AuthFieldType;
  label: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  autoComplete?: AuthFieldAutoComplete;
  /** 仅 type="password"：声明为同表单内另一 password 字段的确认框。 */
  confirmOf?: string;
  /** 仅 type="code"：必填，指向同表单内目标 text/email/tel 字段名。 */
  targetField?: string;
  /** 仅 type="code" | "captcha"：可选业务用途标识（1~32 位 [a-zA-Z0-9_-]）。 */
  purpose?: string;
  /** 仅 type="code"：发送按钮文案（最多 24 字符）。 */
  sendLabel?: string;
  /** 仅 type="code"：默认冷却秒数（10~600，默认 60）。 */
  cooldownSecs?: number;
  /** 仅 type="turnstile"（预留）：上游站点 Turnstile siteKey。 */
  siteKey?: string;
  /** 仅 type="turnstile"（预留）：可选 Turnstile action。 */
  action?: string;
}

export interface SourceAuthFormConfig {
  /** 是否启用该模式；仅 register 允许设为 false（login 不可关闭）。 */
  enabled?: boolean;
  /** 表单字段定义（启用时 1~12 项；省略时使用默认表单）。 */
  fields?: SourceAuthField[];
  submitLabel?: string;
  notice?: string;
}

export interface SourceAccountFeatures {
  /** 是否支持云端收藏同步与 collect 写接口；默认 true。 */
  favorites?: boolean;
  /** 是否支持云端观看历史读写删；默认 true。 */
  history?: boolean;
  /** 是否支持关注列表与关注作者；默认 true。 */
  following?: boolean;
  /** 是否支持「我的主页」（user / userStats / userVideos）；默认 true。 */
  profile?: boolean;
}

export interface SourceAccountConfig {
  login?: SourceAuthFormConfig;
  register?: SourceAuthFormConfig;
  features?: SourceAccountFeatures;
}

export interface SourceCapabilities {
  home?: boolean;
  search: true;
  catalog?: { categories?: boolean; topics?: boolean; tags?: boolean; rankings?: boolean; authors?: boolean };
  /** 在线视频源须启用 `detail.episodes: true` 与至少一种播放格式；纯图文源只需 `search: true` 与 `posts: true`，无需伪造 `detail.episodes` 或 `playback`。 */
  detail?: { episodes?: boolean; related?: boolean; comments?: boolean };
  /** 联网视频源至少要支持 hls、mp4、flv 之一；纯图文源可省略或全置 false；qualities 表示源会返回动态多档画质列表；subtitles 为保留字段，当前暂未启用。 */
  playback?: { hls?: boolean; mp4?: boolean; flv?: boolean; subtitles?: boolean; qualities?: boolean };
  posts?: boolean;
  account?: boolean;
  lines?: boolean;
}

export type CatalogSort = string | { key: string; name: string; default?: boolean };
/** 客户端内置识别的 8 个图标名，未命中时回退为 "film"。 */
export type CatalogIcon = "clock" | "star" | "spark" | "award" | "flame" | "film" | "layers" | "trophy" | (string & {});
export interface CatalogShortcut {
  id: string;
  label: string;
  icon?: CatalogIcon;
  sorts?: CatalogSort[];
}
export interface CatalogChannel extends CatalogShortcut {
  /** "post" 表示图文频道（受 capabilities.posts 控制），其余视为视频频道。 */
  kind?: "video" | "post" | (string & {});
  preview?: { limit?: number; cate?: string; moreLabel?: string; moreCate?: string; moreName?: string; moreKind?: "channel" | "ranks" };
}

/** 开发目录的 manifest.json；打包器把 updateUrls 移到成品包顶层。 */
export interface AuthoringManifest extends SourceManifest {
  $schema?: string;
  updateUrls?: string[];
}

export interface SourcePackage {
  schemaVersion: 1;
  manifest: SourceManifest;
  code: string;
  updateUrls?: string[];
  signature?: { algorithm: "ed25519"; keyId?: string; publicKey?: string; sig: string };
}

export interface HostFetchRequest {
  url: string;
  method?: "GET" | "POST" | "HEAD" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  /**
   * 仅向允许发送凭据的同源业务域附带的 Cookie（对象键值对或 "a=1; b=2" 串；null/空值删除同名项）；
   * 不会发送到 publishOrigins、一键检测或跨 origin 重定向目标。
   * 宿主会自动将该源统一持久化（应用内浏览器获取、手动/Netscape cookies.txt 导入、自动过检回写或局域网推送）的同源 Cookie
   * 注入授权 `origins` 的请求，并与本字段显式传入的 Cookie 合并（显式字段优先）。
   */
  cookies?: Record<string, string | null> | string;
  body?: string;
  /** 请求体的原始字节（标准 Base64 编码）；设置且非空时优先于 `body` 使用，按解码后的字节原样发送（适用于加密/二进制请求体）；非法 Base64 时抛错；与 `body` 同受 256 KiB 请求体上限约束。 */
  bodyB64?: string;
  timeoutMs?: number;
  /** 默认 "follow"（最多 5 跳，同源重定向自动延续当次 Set-Cookie，跨 origin 剥离 Cookie 与 Authorization）；设为 "manual" 时直接返回 3xx 响应与本次 Set-Cookie。 */
  redirect?: "follow" | "manual";
  /** 默认 "text"；设为 "base64" 时返回原始字节的标准 Base64（bodyBase64），text 置空。 */
  responseType?: "text" | "base64";
  /**
   * 浏览器模式下普通文本 GET 进入整页导航时的可选 HTML 就绪提示：仅在普通页面已可读且全部 Rust 正则表达式匹配时提前返回快照。
   * 最多 4 条，每条最多 256 UTF-8 字节；请匹配解析所需的完整内容。无匹配或任一表达式无效时沿用正常等待；不改变同源快速取页或站点验证。
   */
  browserReadyHtml?: string[];
}

export interface HostFetchResponse {
  ok: boolean;
  status: number;
  /** 通过宿主重定向检查后的最终地址。 */
  url: string;
  headers: Record<string, string>;
  /** 本次请求链路中同源业务域通过 Set-Cookie 下发/更新的 Cookie 映射（清除型 Set-Cookie 对应空字符串 ""）。 */
  cookies: Record<string, string>;
  /** 根据非空 cookies 拼装好的 "k=v; ..." 串，便于多 Cookie 站点直接回传或存入 SessionStore token。 */
  cookieHeader: string;
  text: string;
  /** 仅当请求 responseType="base64" 时提供。 */
  bodyBase64?: string;
}

export interface HostBrowserFetchRequest {
  url: string;
  headers?: Record<string, string>;
  /** 仅向允许发送凭据的同源业务域附带的 Cookie（对象键值对或 "a=1; b=2" 串）。 */
  cookies?: Record<string, string | null> | string;
  /** 后台静默加载超时毫秒数，默认 15000，夹紧至 5000~30000。 */
  timeoutMs?: number;
  /** 可选 CSS 选择器：页面加载后额外等待该元素出现（最多 256 字节）；传入时自动按 render=true 走完整页面渲染。 */
  waitForSelector?: string;
  /** 页面加载完成后额外等待渲染的毫秒数（夹紧至 0~5000）；大于 0 时自动按 render=true 走完整页面渲染。 */
  waitMs?: number;
  /** 是否强制走完整页面导航与 DOM 渲染；默认 false（会话预热后同源请求优先走隔离 WebView 内并发 window.fetch() 快路径以保留原始 JSON/HTML 与安全请求头；传 waitForSelector 或 waitMs > 0 时自动视为 true）。 */
  render?: boolean;
  /** 遇到人机验证等交互页时是否允许弹出隔离 WebView 由用户完成验证；默认 true（source_test / 线路探测与 Android TV 下强制 false；Android TV 仍支持后台静默取页）。 */
  interactive?: boolean;
}

export interface HostInfo {
  readonly sourceId: string;
  readonly name: string;
  readonly version: string;
  readonly baseUrl: string;
  readonly origins: readonly string[];
  readonly mediaOrigins: readonly string[];
  readonly publishOrigins: readonly string[];
  readonly networkMode: SourceNetworkMode;
  readonly limits: { maxHtmlBytes: number; maxResponseBytes: number; timeoutMs: number };
}

export type CryptoHashAlg = "md5" | "sha1" | "sha256" | "sha384" | "sha512";
export type CryptoPbkdf2Alg = "sha1" | "sha256" | "sha384" | "sha512";
export type CryptoHkdfAlg = "sha256" | "sha384" | "sha512";
export type CryptoAesBits = 128 | 192 | 256;
export type CryptoAesPadding = "pkcs7" | "none";
export type CryptoBytesInput = Uint8Array | Uint8ClampedArray | ArrayBuffer | number[];

export interface CryptoDataInput {
  dataUtf8?: string;
  dataB64?: string;
  dataB64Url?: string;
  dataHex?: string;
}

export interface CryptoHmacInput extends CryptoDataInput {
  keyB64?: string;
  keyB64Url?: string;
  keyHex?: string;
  keyUtf8?: string;
}

export interface CryptoAesKeyInput {
  /** 可选显式校验密钥位宽（128 / 192 / 256）；省略时按实际字节长度（16 / 24 / 32）自动选择。 */
  bits?: CryptoAesBits;
  keyB64?: string;
  keyB64Url?: string;
  keyHex?: string;
  keyUtf8?: string;
}

export interface CryptoAesPlaintextInput {
  plaintextB64?: string;
  plaintextB64Url?: string;
  plaintextHex?: string;
  plaintextUtf8?: string;
}

export interface CryptoAesCiphertextInput {
  ciphertextB64?: string;
  ciphertextB64Url?: string;
  ciphertextHex?: string;
}

export interface CryptoAesEncryptResult {
  ciphertextB64: string;
  ciphertextB64Url: string;
  ciphertextHex: string;
}

export interface CryptoAesDecryptResult {
  plaintextB64: string;
  plaintextHex: string;
  plaintextUtf8: string;
}

export interface CryptoAesPaddingOption {
  /** 默认 "pkcs7"；设为 "none" 时关闭填充并要求输入为 16 字节整数倍。 */
  padding?: CryptoAesPadding;
  /** 设为 true 时等价于 padding: "none"（不可与 padding: "pkcs7" 同时传入）。 */
  noPadding?: boolean;
}

export interface CryptoAesIvInput {
  ivB64?: string;
  ivB64Url?: string;
  ivHex?: string;
  ivUtf8?: string;
}

export interface CryptoAesCbcEncryptInput extends CryptoAesKeyInput, CryptoAesIvInput, CryptoAesPlaintextInput, CryptoAesPaddingOption {}
export interface CryptoAesCbcDecryptInput extends CryptoAesKeyInput, CryptoAesIvInput, CryptoAesCiphertextInput, CryptoAesPaddingOption {}
export interface CryptoAesEcbEncryptInput extends CryptoAesKeyInput, CryptoAesPlaintextInput, CryptoAesPaddingOption {}
export interface CryptoAesEcbDecryptInput extends CryptoAesKeyInput, CryptoAesCiphertextInput, CryptoAesPaddingOption {}

export interface CryptoAesCtrBaseInput extends CryptoAesKeyInput, CryptoAesIvInput {
  counterB64?: string;
  counterB64Url?: string;
  counterHex?: string;
  counterUtf8?: string;
  nonceB64?: string;
  nonceB64Url?: string;
  nonceHex?: string;
  nonceUtf8?: string;
  /** 大端计数器低位递增位宽（32~128，默认 128）。 */
  counterBits?: number;
}
export interface CryptoAesCtrEncryptInput extends CryptoAesCtrBaseInput, CryptoAesPlaintextInput {}
export interface CryptoAesCtrDecryptInput extends CryptoAesCtrBaseInput, CryptoAesCiphertextInput {}

export interface CryptoAesGcmBaseInput extends CryptoAesKeyInput, CryptoAesIvInput {
  /** 12 字节（96 位）GCM Nonce；也兼容经 iv* 字段传入。 */
  nonceB64?: string;
  nonceB64Url?: string;
  nonceHex?: string;
  nonceUtf8?: string;
  aadUtf8?: string;
  aadB64?: string;
  aadB64Url?: string;
  aadHex?: string;
}
export interface CryptoAesGcmEncryptInput extends CryptoAesGcmBaseInput, CryptoAesPlaintextInput {}
export interface CryptoAesGcmDecryptInput extends CryptoAesGcmBaseInput, CryptoAesCiphertextInput {
  /** 可选分离式 16 字节 GCM 认证标签；省略时视为已拼接在密文末尾。 */
  tagB64?: string;
  tagB64Url?: string;
  tagHex?: string;
}

export interface CryptoPbkdf2Input {
  /** 默认 "sha256"。 */
  alg?: CryptoPbkdf2Alg;
  passwordUtf8?: string;
  passwordB64?: string;
  passwordB64Url?: string;
  passwordHex?: string;
  saltUtf8?: string;
  saltB64?: string;
  saltB64Url?: string;
  saltHex?: string;
  /** 迭代次数，必须为 1~250000 的正整数。 */
  iterations: number;
  /** 派生长度（1~256 字节，默认 32）；也兼容 len 字段。 */
  keyLen?: number;
  len?: number;
}

export interface CryptoHkdfInput {
  /** 默认 "sha256"。 */
  alg?: CryptoHkdfAlg;
  ikmB64?: string;
  ikmB64Url?: string;
  ikmHex?: string;
  ikmUtf8?: string;
  keyB64?: string;
  keyB64Url?: string;
  keyHex?: string;
  keyUtf8?: string;
  saltB64?: string;
  saltB64Url?: string;
  saltHex?: string;
  saltUtf8?: string;
  infoB64?: string;
  infoB64Url?: string;
  infoHex?: string;
  infoUtf8?: string;
  /** 派生长度（1~1024 字节，默认 32）；也兼容 keyLen 字段。 */
  len?: number;
  keyLen?: number;
}

export interface CryptoDerivedResult {
  b64: string;
  b64url: string;
  hex: string;
}

export interface CryptoCompressInput extends CryptoDataInput {
  /** 压缩级别 0~9，默认 6。 */
  level?: number;
}

export interface CryptoDecompressInput {
  dataB64?: string;
  dataB64Url?: string;
  dataHex?: string;
  /** 解压输出字节上限（1~8388608，默认 8 MiB），超限即中止以防压缩炸弹。 */
  maxBytes?: number;
}

export interface CryptoDecompressResult {
  b64: string;
  text: string;
}

export interface HostCrypto {
  sha256Hex(text: string): string;
  md5Hex(text: string): string;
  sha1Hex(text: string): string;
  sha384Hex(text: string): string;
  sha512Hex(text: string): string;
  hash(input: CryptoDataInput & { alg: CryptoHashAlg }): { hex: string; b64: string; b64url: string };
  hashHex(alg: CryptoHashAlg, data: string | CryptoDataInput): string;
  /** len 会被夹紧至 1~256 字节，默认 16。 */
  randomBytes(len?: number): { b64: string; b64url: string; hex: string };
  base64Encode(text: string): { b64: string; b64url: string };
  /** 按 UTF-8 宽容解码返回文本（保留历史行为）；二进制载荷请使用 base64DecodeBytes / base64ToHex。 */
  base64Decode(b64: string): string;
  base64DecodeBytes(b64: string): Uint8Array;
  base64EncodeBytes(bytes: CryptoBytesInput): { b64: string; b64url: string };
  hexDecodeBytes(hex: string): Uint8Array;
  hexEncodeBytes(bytes: CryptoBytesInput): string;
  utf8ToBytes(text: string): Uint8Array;
  bytesToUtf8(bytes: CryptoBytesInput): string;
  base64ToHex(b64: string): string;
  hexToBase64(hex: string): { b64: string; b64url: string };
  utf8ToHex(text: string): string;
  hexToUtf8(hex: string): string;
  /** 单次脚本执行最多创建 16 个临时密钥对。 */
  ecdhP256Create(): { handle: number; publicKeyB64Url: string; publicKeyB64: string };
  /** handle 为一次性消费（派生后立即销毁）；infos 限 1~8 项。 */
  ecdhP256Derive(handle: number, peerPubB64Url: string, saltB64Url: string, infos: string[]): string[];
  aes256GcmEncrypt(input: {
    keyB64: string;
    nonceB64: string;
    plaintextB64?: string;
    plaintextUtf8?: string;
    aadUtf8?: string;
    aadB64?: string;
    aadB64Url?: string;
    aadHex?: string;
  }): {
    ciphertextB64: string;
    ciphertextB64Url: string;
  };
  aes256GcmDecrypt(input: {
    keyB64: string;
    nonceB64: string;
    ciphertextB64?: string;
    ciphertextB64Url?: string;
    aadUtf8?: string;
    aadB64?: string;
    aadB64Url?: string;
    aadHex?: string;
    tagB64?: string;
    tagB64Url?: string;
    tagHex?: string;
  }): {
    plaintextB64: string;
    plaintextUtf8: string;
  };
  aesGcmEncrypt(input: CryptoAesGcmEncryptInput): CryptoAesEncryptResult;
  aesGcmDecrypt(input: CryptoAesGcmDecryptInput): CryptoAesDecryptResult;
  aesCbcEncrypt(input: CryptoAesCbcEncryptInput): CryptoAesEncryptResult;
  aesCbcDecrypt(input: CryptoAesCbcDecryptInput): CryptoAesDecryptResult;
  aesEcbEncrypt(input: CryptoAesEcbEncryptInput): CryptoAesEncryptResult;
  aesEcbDecrypt(input: CryptoAesEcbDecryptInput): CryptoAesDecryptResult;
  aesCtrEncrypt(input: CryptoAesCtrEncryptInput): CryptoAesEncryptResult;
  aesCtrDecrypt(input: CryptoAesCtrDecryptInput): CryptoAesDecryptResult;
  hmacSha256(input: CryptoHmacInput): { b64: string; hex: string };
  hmacMd5(input: CryptoHmacInput): { b64: string; hex: string };
  hmacSha1(input: CryptoHmacInput): { b64: string; hex: string };
  hmacSha512(input: CryptoHmacInput): { b64: string; hex: string };
  hmac(input: CryptoHmacInput & { alg: CryptoHashAlg }): { b64: string; b64url: string; hex: string };
  pbkdf2(input: CryptoPbkdf2Input): CryptoDerivedResult;
  hkdf(input: CryptoHkdfInput): CryptoDerivedResult;
  gzipCompress(input: string | CryptoCompressInput): CryptoDerivedResult;
  gzip(input: string | CryptoCompressInput): CryptoDerivedResult;
  gzipDecompress(input: string | CryptoDecompressInput): CryptoDecompressResult;
  gunzip(input: string | CryptoDecompressInput): CryptoDecompressResult;
  zlibDeflate(input: string | CryptoCompressInput): CryptoDerivedResult;
  zlibInflate(input: string | CryptoDecompressInput): CryptoDecompressResult;
  deflateRaw(input: string | CryptoCompressInput): CryptoDerivedResult;
  inflateRaw(input: string | CryptoDecompressInput): CryptoDecompressResult;
}

export interface SourceHost {
  readonly info: HostInfo;
  readonly auth: { readonly token: string | null };
  /**
   * 同步；timeoutMs 默认 10000 且转秒后夹紧至 2~20 秒；body 仅 POST/PUT/DELETE 发送；HTTP 非 2xx 仍返回响应，网络或策略错误会抛出。
   * 对授权 `origins` 的请求，宿主自动注入该源已持久化的站点 Cookie（含应用内浏览器获取、手动导入、自动过检与局域网接收）与学习到的 User-Agent，显式传参优先。
   */
  fetch(input: HostFetchRequest): HostFetchResponse;
  /**
   * 异步并发；返回真实 Promise，沿用与 fetch 完全一致的安全白名单、SSRF/DNS 固定、同源 Cookie 持久化自动注入与隔离、重定向、超时与浏览器模式路由规则；
   * 单次调用最多 8 路并发在途（最多 32 个未决请求），适合配合 Promise.all / Promise.race 并行拉取上游接口。
   */
  fetchAsync(input: HostFetchRequest): Promise<HostFetchResponse>;
  /** 同步；经应用内隔离 WebView 以 GET 方式获取白名单 HTTPS 响应与同源 Cookie（响应体上限 2 MiB UTF-8；默认在同源会话预热后优先走并发 window.fetch() 快路径保留原始 JSON/HTML，需 DOM 渲染时传 render: true 或 waitForSelector/waitMs）。 */
  browserFetch(input: HostBrowserFetchRequest): HostFetchResponse;
  /** 同步；输入 HTML 上限 2 MiB、CSS 选择器上限 256 字节，单次最多返回 5000 个匹配节点（同一调用内复用文档解析缓存）。 */
  htmlQuery(html: string, selector: string): { text: string; html: string; attrs: Record<string, string> }[];
  readonly crypto: HostCrypto;
  readonly storage: {
    get(key: string): string | null;
    /** null 删除键。单源最多 64 键；配额或写入失败会抛出。 */
    set(key: string, value?: string | null): void;
  };
}

declare global {
  /** 仅在 HGhubX QuickJS 环境中由宿主注入；Node.js 或浏览器没有此全局变量。 */
  const host: SourceHost;
}

/** 影片和帖子以源内稳定的正安全整数标识；历史、收藏等据此关联。 */
export type SourceId = number;
export interface SourcePageRequest { page: number; size: number }
export interface SourcePagination extends SourcePageRequest { pages: number; total: number }
export interface SourcePage<T> { items: T[]; pagination: SourcePagination }
export interface SourceItems<T> { items: T[] }

export interface SourceAuthor {
  id: SourceId;
  name: string;
  avatar?: string;
  followers?: number;
}
export interface SourceVideoCard {
  /** Stable series identifier within this source; preserve large IDs as strings. */
  series_id?: string;
  season?: number;
  id: SourceId;
  /** 可选内容类型：缺省为 `"video"`；设为 `"post"` 时须同时开启 `capabilities.posts: true` 并实现 `post({ id })`。在搜索与列表（频道、专题、标签、关注、作者作品、相关推荐）中会渲染为帖子卡片并直接打开图文详情，按 `kind:id` 独立去重且不会混入视频滑动 Feed；竖屏全屏 `home()` 会自动跳过 `"post"` 条目。 */
  kind?: "video" | "post";
  title: string;
  cover: string;
  /** 主封面加载失败时客户端按序尝试的备选 HTTPS 封面地址。 */
  cover_fallbacks?: string[];
  description?: string;
  tags: string[];
  score: number;
  episode_count: number;
  total_episodes: number;
  /** 可选：非数字最新集的完整显示名（如 `20261224`、`阿巴阿巴`），不含“更新至”前缀和“集”后缀；未完结卡片非空时由客户端按当前语言格式化为「更新至 {update_label}」。 */
  update_label?: string;
  duration?: string;
  hot: number;
  like_count: number;
  collect_count: number;
  comment_count: number;
  is_finished: boolean;
  is_original: number;
  is_hot?: number | boolean;
  created_at?: string;
  last_ep_at?: number;
  new_at?: number;
  author?: SourceAuthor;
}
export interface SourceEpisode { ep_num: number; title: string; duration: number; status: number }
export interface SourceVideoDetail {
  /** Stable series identifier within this source; preserve large IDs as strings. */
  series_id?: string;
  season?: number;
  seasons?: SourceVideoCard[];
  id: SourceId;
  title: string;
  description: string;
  cover: string;
  cover_fallbacks?: string[];
  tags: string[];
  tag_links?: { name: string; url: string }[];
  score: number;
  episode_count: number;
  total_episodes: number;
  /** 可选：非数字最新集的完整显示名（不含“更新至”前缀和“集”后缀），未完结卡片非空时按当前语言显示为「更新至 {update_label}」。 */
  update_label?: string;
  episodes: SourceEpisode[];
  counts: { collect: number; comment: number; hot: number; like: number };
  comment_count?: number | string;
  author: SourceAuthor & { is_following?: boolean; following?: number; like_count?: number };
  interaction?: { collected: boolean; liked: boolean; liked_ep?: number };
  video_url?: string;
  video_url_hevc?: string;
  is_finished: boolean;
  is_original: number;
  video_type?: number;
  duration?: number;
  created_at?: string;
  updated_at?: string;
  last_ep_at?: number;
  tracking_episodes?: Record<string, { video_id?: string | number }>;
}
export interface SourcePlaybackHeaders {
  /** 仅接受合法 https:// 地址（无控制字符、认证信息或私网主机），由宿主媒体代理附带。 */
  Referer?: string;
  /** 仅接受单行可打印 ASCII（最多 256 字节），由宿主媒体代理附带。 */
  "User-Agent"?: string;
  /** 仅接受合法 RFC 6454 http(s) origin（无路径、查询串、认证信息或私网主机），由宿主媒体代理附带。 */
  Origin?: string;
}
export interface SourcePlaybackDecryptHlsKeyEntry {
  /** 16 字节 AES-128 HLS 密钥（默认支持 Base64/Base64URL、32 位 Hex 或 16 字节 ASCII）。 */
  key: string;
  encoding?: ImageDecryptKeyEncoding;
  /** 可选 16 字节十六进制 IV（`0x` + 32 位十六进制或 32 位十六进制）。 */
  iv?: string;
  /** 可选；仅覆写匹配该 URI 的 `#EXT-X-KEY` 条目；省略时覆写本流所有非 NONE `#EXT-X-KEY`（或无 KEY 标签时自动注入）。 */
  uri?: string;
}
export type SourcePlaybackHlsKey = string | SourcePlaybackDecryptHlsKeyEntry;
export type SourcePlaybackDecryptHlsKey =
  | ({ kind: "hls-key" } & SourcePlaybackDecryptHlsKeyEntry)
  | {
      kind: "hls-key";
      /** 同一播放列表包含多个不同 `#EXT-X-KEY` URI 时按序声明（最多 8 项）。 */
      entries: SourcePlaybackDecryptHlsKeyEntry[];
    };
export type SourcePlaybackDecryptMp4CencKeySpec =
  | string
  | {
      /** 16 字节 ISO/IEC 23001-7 密钥。 */
      key: string;
      encoding?: ImageDecryptKeyEncoding;
    };
export interface SourcePlaybackDecryptMp4Cenc {
  kind: "mp4-cenc";
  /** 可选加密方案过滤；省略或 `"auto"` 时自动按 `schm` 识别 `cenc`、`cens`、`cbc1`、`cbcs`。 */
  scheme?: "auto" | "cenc" | "cens" | "cbc1" | "cbcs";
  /** 单密钥或默认 16 字节密钥（默认支持 Base64/Base64URL、32 位 Hex 或 16 字节 ASCII）。 */
  key?: string;
  encoding?: ImageDecryptKeyEncoding;
  /** 可选 16 字节 Key ID（32 位 Hex、标准 UUID 或 Base64）；指定时仅解密匹配该 KID 的轨道。 */
  kid?: string;
  /** 可选多轨道多 KID 密钥表（键为 16 字节 KID 的 Hex/UUID/Base64，最多 32 项）。 */
  keys?: Record<string, SourcePlaybackDecryptMp4CencKeySpec>;
}
export type SourcePlaybackDecryptByteStep =
  | {
      op: "strip-prefix";
      /** 固定剥离前导字节数（1～65536）。 */
      bytes: number;
    }
  | {
      op: "magic-scan";
      /** 目标容器魔数；默认 `"auto"`（按序匹配 `m3u8`/`ts`/`fmp4`/`mp4`/`webm`）。 */
      magic?: "auto" | "mp4" | "ts" | "fmp4" | "webm" | "m3u8";
      /** 最大前导扫描字节数（16～65536，默认 8192）。 */
      maxScanBytes?: number;
    }
  | {
      op: "png-chunk";
      /** 4 字节首字母小写 PNG 辅助 chunk 名。 */
      chunk: string;
      /** chunk 载荷编码，默认 `"flag-zlib"`。 */
      encoding?: "flag-zlib" | "raw" | "zlib";
    }
  | {
      op: "decompress";
      /** 有界解压编码（播放列表上限 8 MiB、分片上限 64 MiB）。 */
      codec: "gzip" | "zlib" | "deflate-raw";
    }
  | {
      op: "xor";
      /** 重复异或密钥（最长 256 字节）；支持原生 HTTP Range 随机访问窗口解密。 */
      key: string;
      encoding?: ImageDecryptKeyEncoding;
      /** 可选起始字节偏移（0～65536，默认 0）。 */
      offset?: number;
      /** 可选最大作用字节数（1～67108864；省略表示直到流尾）。 */
      limit?: number;
    }
  | {
      op: "rc4";
      /** RC4 密钥（最长 256 字节）。 */
      key: string;
      encoding?: ImageDecryptKeyEncoding;
      offset?: number;
      limit?: number;
    }
  | {
      op: "aes";
      /** `"ctr"` 支持原生 HTTP Range 随机访问窗口解密（128-bit 大端计数器）；`"cbc"`/`"ecb"` 走整包缓冲解密。 */
      mode: "cbc" | "ctr" | "ecb";
      /** 16 / 24 / 32 字节 AES-128/192/256 密钥。 */
      key: string;
      encoding?: ImageDecryptKeyEncoding;
      /** `"cbc"` / `"ctr"` 必填 16 字节 IV；`"ecb"` 省略。 */
      iv?: string;
      /** 可选 IV 编码；省略时沿用 `encoding` 或自动识别。 */
      ivEncoding?: ImageDecryptKeyEncoding;
      /** `"cbc"`/`"ecb"` 默认 `"pkcs7"`；`"ctr"` 固定无填充。 */
      padding?: "pkcs7" | "none";
      offset?: number;
      limit?: number;
    };
export interface SourcePlaybackDecryptBytes {
  kind: "bytes";
  /** 作用目标：默认 `"segment"`（直链或 HLS 分片/初始化段）；`"playlist"` 仅作用于播放列表；`"all"` 同时作用于播放列表与分片。 */
  target?: "segment" | "playlist" | "all";
  /** 按序执行的字节变换步骤（1～8 步）。 */
  steps: SourcePlaybackDecryptByteStep[];
}
export type SourcePlaybackDecrypt =
  | SourcePlaybackDecryptHlsKey
  | SourcePlaybackDecryptMp4Cenc
  | SourcePlaybackDecryptBytes;
export interface SourcePlaybackQuality {
  /** 稳定档位标识（1～48 位 ASCII `[A-Za-z0-9._-]`，同一次返回内唯一）。 */
  id: string;
  /** 界面展示名（1～32 字符，不含 `<>` 与控制字符，如 `"自动"`、`"4K"`、`"1080P"`）。 */
  label: string;
  /** 可选上游 HTTP(S) 播放地址；省略时必须提供内联 `playlist`。 */
  url?: string;
  /** 可选内联 `#EXTM3U` 播放列表文本（上限 1 MiB，可引用 `inlinePlaylists` 中的键）；宿主注册并改写为 `url` 后剥离。 */
  playlist?: string;
  /** 可选；解析本档 `playlist` 中相对 URI 的上游 HTTP(S) 基址。 */
  playlistBaseUrl?: string;
  /** 可选；标记为自适应/自动档位。 */
  isAuto?: boolean;
  /** 可选；标记为默认档位。 */
  default?: boolean;
  /** 可选视频宽度（像素正整数）。 */
  width?: number;
  /** 可选视频高度（像素正整数）。 */
  height?: number;
  /** 可选码率（bps 正整数）。 */
  bandwidth?: number;
  /** 可选短角标（1～16 字符，不含 `<>` 与控制字符，如 `"Auto"`、`"HDR"`）。 */
  badge?: string;
}
export interface SourcePlayback {
  id: SourceId | string;
  ep?: number | string;
  ep_num?: number | string;
  /** 视频时长（秒）；未知或直播时建议返回 0。 */
  duration?: number;
  /** 可选；标记当前流为直播流（如 HTTP-FLV 直播）。 */
  isLive?: boolean;
  title: string;
  /** 可播放时必须有非空上游 HTTPS 地址（勿写本地协议前缀）；也可经 video_url_hevc、streams.main / streams.hevc、qualities 或内联 playlist 返回。 */
  video_url?: string;
  video_url_hevc?: string;
  streams?: { main?: string; hevc?: string; preview?: string };
  /** 可选；动态声明的多档画质列表（最多 16 项）；未显式提供 `video_url`/`video_url_hevc` 时宿主自动按默认/最高非自动档回填兼容字段。 */
  qualities?: SourcePlaybackQuality[];
  /** 可选；插件已解密/拼装好的内联 `#EXTM3U` 播放列表文本（上限 1 MiB，可引用 `inlinePlaylists` 中的键）。由宿主驻留内存并经现有 `/hls` 路由改写分发，绝不落盘或写入日志。 */
  playlist?: string;
  /** 可选；对应 `hevc` 槽位的内联 `#EXTM3U` 播放列表文本（上限 1 MiB，可引用 `inlinePlaylists` 中的键），宿主注册后剥离。 */
  playlistHevc?: string;
  /** 可选；多轨/分片内联子清单映射表（最多 16 项；键 1～64 位 `[A-Za-z0-9._-]`，值须以 `#EXTM3U` 开头，单份上限 512 KiB、总计上限 2 MiB）。主清单或 `qualities[].playlist` 中的独立行及 `URI="..."` 精确匹配键时自动改写为同作用域内联子清单，宿主在返回前端前剥离。 */
  inlinePlaylists?: Record<string, string>;
  /** 可选；用于解析内联 `playlist`/`playlistHevc`/`inlinePlaylists` 中相对分片/密钥 URI 的上游 HTTP(S) 基址（省略时回退使用 `video_url`）。 */
  playlistBaseUrl?: string;
  /** 可选；统一的流级声明式解密管线（单条或最多 8 条有序数组，支持 `hls-key`、`mp4-cenc` 与可组合 `bytes` 变换）。宿主在返回前端前剥离该字段并按当前源与请求作用域驻留内存（随清缓存/切源/代理变更清空，绝不落盘或写入日志）。 */
  decrypt?: SourcePlaybackDecrypt | SourcePlaybackDecrypt[];
  /** 可选（兼容简写，等价于 `decrypt: { kind: "hls-key", ... }`）；单流作用域的 16 字节 AES-128 `#EXT-X-KEY` 密钥。 */
  hlsKey?: SourcePlaybackHlsKey;
  /** 可选流媒体请求头白名单（仅允许 Referer、User-Agent 与 Origin，其余头会被宿主静默丢弃）。 */
  headers?: SourcePlaybackHeaders;
}

export interface SourcePost {
  id: SourceId;
  title: string;
  desc?: string;
  content?: string;
  cover: string;
  cover_fallbacks?: string[];
  tags: string[];
  hot: number;
  video_url?: string;
  video_id?: SourceId;
  author?: Omit<SourceAuthor, "followers"> & { is_following?: boolean };
  counts?: { like: number; comment: number; collect: number; share?: number; hot?: number };
  comment_count?: number | string;
  created_at?: string | number;
  publish_time?: string | number;
  published_at?: string | number;
  updated_at?: string | number;
  time?: string | number;
}
export interface SourceSearchRequest extends SourcePageRequest {
  q: string;
  /** 省略或为 null 时搜索视频；纯图文源默认传入 `"post"`；混合站可在 `"video"` 结果条目中标注 `kind: "post"` 以直开图文详情。 */
  kind?: "video" | "post" | null;
}
export interface SourceSearchResult<T> extends SourcePage<T> { keyword: string }

export interface SourceRankItem {
  rank: number;
  video_id: SourceId;
  title: string;
  cover: string;
  cover_fallbacks?: string[];
  tags: string[];
  score: number;
  cate_name: string;
  episode_count: number;
  is_finished: boolean;
  metric_label: string;
  metric_value: number;
  /** 前端排行榜排序与展示使用，建议提供完整四项数值。 */
  metrics?: { collect: number; comment: number; like: number; play: number };
}
export interface SourceTopic {
  id: SourceId;
  title: string;
  slug: string;
  cover: string;
  cover_fallbacks?: string[];
  intro?: string;
  video_count?: number;
}
export interface SourceTopicDetail { topic: SourceTopic; videos: SourcePage<SourceVideoCard>; related?: SourceTopic[] }
export interface SourceTag {
  id: SourceId;
  /** 标准版「全部标签」点击与空标签探测均以 name 作为 tagVideos 的入参 tag。 */
  name: string;
  slug: string;
  cate_id?: number;
  cate_name?: string;
  hot_score?: number;
  is_hot?: boolean;
  sort?: number;
  trend?: number;
  /** 省略时，标准版「全部标签」页会并发调用 tagVideos(name, 1, 1) 探测是否有作品。 */
  video_count?: number;
}
export interface SourceTagGroup { code?: string; id?: SourceId; name: string; sort?: number; tags: SourceTag[] }
/** 运行时视频分类（`categories()` 的 items 元素）；`id` 会作为 `category` 的 `cate` 传入。 */
export interface SourceCategory { id: string; name: string }
export interface SourcePostCategory { id: SourceId; name: string; route: string; intro?: string; sort?: number }
export interface SourceComment {
  id: SourceId;
  user_id: SourceId;
  nickname: string;
  avatar: string;
  avatar_color: string;
  text: string;
  time: string;
  created_at?: string;
  like_count: number;
  liked: boolean;
  reply_count: number;
  reply_id: number;
  reply_list?: SourceComment[];
  is_pinned?: boolean;
  ip_region?: string;
}
export interface SourceCommentPage extends SourcePage<SourceComment> {
  ep: number;
  revision?: string;
  reset?: boolean;
}

export interface SourceUser {
  id: SourceId;
  username?: string;
  nickname?: string;
  avatar?: string;
  avatar_color?: string;
  sign?: string;
  desc?: string;
  user_type?: string;
  counts?: Record<string, number>;
}
/** 作者目录也接受 name / user_id 作为展示名、ID 的兼容字段。 */
export type SourceDirectoryAuthor = Omit<SourceUser, "id"> & (
  { id: SourceId; user_id?: SourceId } | { id?: SourceId; user_id: SourceId }
) & { name?: string; followers?: number };

export interface SourceAccountInteractions {
  like_video_ids?: SourceId[];
  favorite_video_ids?: SourceId[];
  follow_user_ids?: SourceId[];
  like_video_episodes?: { video_id: SourceId; ep: number }[];
  like_post_ids?: SourceId[];
  favorite_post_ids?: SourceId[];
}
export type SourceAccountUser = SourceUser & { interactions?: SourceAccountInteractions };
export type SourceAccountSnapshot = SourceAccountUser | { user: SourceAccountUser; interactions?: SourceAccountInteractions };
export type SourceLoginResult = SourceAccountSnapshot & { token: string };
export interface SourceAuthSubmitInput {
  username: string;
  password: string;
  fields?: Record<string, string>;
  challenges?: Record<string, string>;
  [fieldName: string]: unknown;
}
export interface SourceAuthRegisterInput extends SourceAuthSubmitInput {
  email: string;
}
export interface SourceAuthSendCodeInput {
  mode: "login" | "register";
  field: string;
  target: string;
  purpose?: string;
  fields: Record<string, string>;
  challenges?: Record<string, string>;
}
export interface SourceAuthSendCodeResult {
  ok?: boolean;
  cooldownSecs?: number;
  message?: string;
}
export interface SourceAuthCaptchaInput {
  mode: "login" | "register";
  field: string;
  purpose?: string;
}
export interface SourceAuthCaptchaResult {
  challengeId?: string;
  /** 仅接受 data:image/(png|jpeg|jpg|webp|gif);base64,...（上限 256 KiB）。 */
  image: string;
  expiresInSecs?: number;
}

export interface SourceAccountHistory {
  id: SourceId;
  video_id: SourceId;
  target_type: "video";
  last_ep?: number;
  updated_at?: string;
}

export type SourceMethod<Input, Output> = (input: Input, runtime: SourceHost) => Output | Promise<Output>;
type NoInput = Record<string, never>;
type ById = { id: SourceId };
type ByEpisode = ById & { ep: number };
type CategoryRequest = SourcePageRequest & {
  cate: string;
  /** Channel sort/tab key from `channel.sorts`, or `null` when the channel declares no `sorts`. */
  sort?: string | null;
  /** Active list sort key from top-level `catalog.sorts` (omitted when undeclared or called from preview/TV). */
  order?: string | null;
  jsonOnly?: boolean;
};
type WriteResult = JsonValue | void;

/**
 * 标准站点访问 / Cookie 错误前缀约定。
 * 当上游站点要求站点 Cookie（如浏览器登录 / OAuth）或人工过检时，插件应抛出：
 * - `new Error("SRC_COOKIE_REQUIRED: <简短原因>")`
 * - `new Error("SRC_SITE_VERIFY: <简短原因>")`
 *
 * 切勿在错误文案中硬编码客户端设置菜单路径。宿主与前端会剥离前缀并原地展示简短原因，
 * 自动高亮「站点验证与 Cookie」（Android TV 端高亮「通过局域网从手机/电脑同步 Cookie」），
 * 用户在应用内浏览器完成获取、手动导入（含 Netscape `cookies.txt`）或经局域网同步后，
 * Cookie 自动按源持久化并注入授权 `origins` 的后续 `host.fetch` / `host.fetchAsync` 请求，同时原地自动重试。
 */
export type SourceSiteAccessErrorCode = "SRC_COOKIE_REQUIRED" | "SRC_SITE_VERIFY";

/**
 * 赋给 module.exports；在同一进程的不同调用之间不要依赖 JS 全局变量。
 * 站点需 Cookie 或人工验证时请抛出 `SRC_COOKIE_REQUIRED: <简短原因>` 或 `SRC_SITE_VERIFY: <简短原因>`，见 `SourceSiteAccessErrorCode`。
 */
export interface SourcePlugin {
  init?: SourceMethod<NoInput, WriteResult>;
  home?: SourceMethod<SourcePageRequest, SourcePage<SourceVideoCard>>;
  search: SourceMethod<SourceSearchRequest, SourceSearchResult<SourceVideoCard> | SourceSearchResult<SourcePost>>;
  /** 在线视频源必选；纯图文源可省略（改为实现 `post({ id })`）。 */
  detail?: SourceMethod<ById, SourceVideoDetail>;
  playback?: SourceMethod<ByEpisode, SourcePlayback>;

  category?: SourceMethod<CategoryRequest, SourcePage<SourceVideoCard>>;
  /** 可选；`capabilities.catalog.categories` 启用时标准版分类总览调用，返回运行时分类列表；返回项的 `id` 会作为 `category` 的 `cate` 传入。未实现时宿主返回 `supported: false`，总览保持 manifest 频道不变。 */
  categories?: SourceMethod<NoInput, SourceItems<SourceCategory> & { supported?: boolean }>;
  originalVideos?: SourceMethod<CategoryRequest, SourcePage<SourceVideoCard>>;
  topics?: SourceMethod<NoInput, SourceItems<SourceTopic>>;
  /** 声明顶层 catalog.sorts 时传入当前选中的排序 key（含默认项）；未声明时省略 sort。 */
  topic?: SourceMethod<SourcePageRequest & { slug: string; sort?: string }, SourceTopicDetail>;
  tags?: SourceMethod<NoInput, { categories: SourceTagGroup[] }>;
  hotTags?: SourceMethod<NoInput, SourceItems<{ name: string; slug: string }>>;
  /** 标准版「全部标签」页传入的 tag 为 SourceTag.name（显示名），而非 id 或 slug；声明顶层 catalog.sorts 时 sort 可为其中任一 key。 */
  tagVideos?: SourceMethod<SourcePageRequest & { tag: string; sort?: string | null }, SourcePage<SourceVideoCard>>;
  rank?: SourceMethod<{ kind: "hot" | "recommend" | "potential" }, SourceItems<SourceRankItem> & { type: string }>;
  searchHot?: SourceMethod<NoInput, SourceItems<{ video_id: SourceId; title: string; plays: string }>>;
  related?: SourceMethod<ById, SourceItems<SourceVideoCard>>;

  comments?: SourceMethod<ByEpisode & SourcePageRequest, SourceCommentPage>;
  commentSend?: SourceMethod<ByEpisode & { text: string; replyId?: SourceId | null }, WriteResult>;
  posts?: SourceMethod<SourcePageRequest & { sort?: string | null }, SourcePage<SourcePost>>;
  post?: SourceMethod<ById, SourcePost>;
  postPlayback?: SourceMethod<ById, { mode?: number; videos?: { index: number; url: string }[] }>;
  postCategories?: SourceMethod<NoInput, SourceItems<SourcePostCategory>>;
  postCategory?: SourceMethod<SourcePageRequest & { route: string; sort?: string | null }, SourcePage<SourcePost>>;
  postTag?: SourceMethod<SourcePageRequest & { tag: string }, SourcePage<SourcePost>>;
  postComments?: SourceMethod<ById & SourcePageRequest, Omit<SourceCommentPage, "ep"> & { ep?: number }>;

  popularAuthors?: SourceMethod<SourcePageRequest, SourceItems<SourceDirectoryAuthor> & { pagination?: SourcePagination; supported?: boolean }>;
  user?: SourceMethod<ById, SourceUser>;
  userStats?: SourceMethod<ById, { user_id: SourceId; like_count: number; following: number; followers: number; video_count: number; post_count: number }>;
  /** 声明顶层 catalog.sorts 时传入当前选中的排序 key（含默认项）；未声明时省略 sort。 */
  userVideos?: SourceMethod<ById & SourcePageRequest & { sort?: string }, SourcePage<SourceVideoCard>>;
  following?: SourceMethod<SourcePageRequest, SourcePage<SourceVideoCard>>;

  login?: SourceMethod<SourceAuthSubmitInput, SourceLoginResult>;
  register?: SourceMethod<SourceAuthRegisterInput, SourceLoginResult>;
  authSendCode?: SourceMethod<SourceAuthSendCodeInput, SourceAuthSendCodeResult>;
  authCaptcha?: SourceMethod<SourceAuthCaptchaInput, SourceAuthCaptchaResult>;
  me?: SourceMethod<NoInput, SourceAccountSnapshot>;
  logout?: SourceMethod<NoInput, WriteResult>;
  accountHistory?: SourceMethod<SourcePageRequest, SourcePage<SourceAccountHistory>>;
  accountHistoryRecord?: SourceMethod<{ videoId: SourceId; ep: number }, WriteResult>;
  accountHistoryDelete?: SourceMethod<{ ids: SourceId[] }, WriteResult>;
  like?: SourceMethod<ByEpisode & { on: boolean }, WriteResult>;
  collect?: SourceMethod<ById & { on: boolean }, WriteResult>;
  follow?: SourceMethod<{ uid: SourceId; on: boolean }, WriteResult>;
  postLike?: SourceMethod<ById & { on: boolean }, WriteResult>;
  postCollect?: SourceMethod<ById & { on: boolean }, WriteResult>;

  discoverMirrors?: SourceMethod<NoInput, SourceItems<{ url: string; name?: string }> & { source?: string; script?: string; errors?: JsonValue }>;
  probeLine?: SourceMethod<{ baseUrl: string }, { ok: boolean } | SourcePage<Pick<SourceVideoCard, "id" | "title">>>;
}
