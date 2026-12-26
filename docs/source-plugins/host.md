# 源包与宿主接口 v1

这是 [视频源插件开发指南](README.md) 的包和宿主参考。开发步骤与自检见[开发流程与自检清单](checklist.md)，抓取与解析避坑见[制源教训库](lessons.md)，业务方法见[插件方法参考](methods.md)。实际边界由
[包校验](../../src-tauri/src/source/manifest.rs)、[签名](../../src-tauri/src/source/verify.rs)及
[QuickJS 宿主](../../src-tauri/src/source/runtime.rs)决定。

## 包与清单

| 字段 | v1 规则 |
| --- | --- |
| `schemaVersion` | 包和 `manifest` 两处均是数字 `1` |
| `manifest.id` | 3～96 位小写 ASCII 字母、数字、点、横杠、下划线；首尾是字母或数字；不含连续点 |
| `manifest.name` | 非空，不超过 80 个字符且不含尖括号；`description` 和 `author` 可省 |
| `manifest.version`、`manifest.apiVersion` | **必须**符合三段语义化版本 `major.minor.patch`（如 `1.0.0`，不可带 `v` 前缀或仅两段，最多 32 字节且不含 `..`/`/`/`\`；允许 `-prerelease` 后缀，但自动更新比较只看前三段数字）；API 版本用字符串 `"1"` |
| `manifest.runtime` | `kind: "quickjs"`；开发目录可用相对入口，成品 `entry: "inline"` |
| `manifest.capabilities` | 用布尔值声明支持的模块和播放格式（在线源需 `search: true`，并启用视频核心 `detail.episodes` + `playback.hls`/`mp4`/`flv` 或纯图文 `posts: true`；`playback.qualities` 声明动态多档画质支持，不影响 v1 签名载荷；`playback.subtitles` 为保留字段，当前暂未启用）；声明与方法的关系见[方法参考](methods.md) |
| `manifest.catalog` | 可选 `shortcuts`（最多 8 项）、`channels`（最多 24 项）；每项 `id`、`label` 非空且最多 64 字符、不含尖括号；`icon` 最多 24 字符；`sorts` 最多 16 项；频道可额外配置 `kind`、`preview`；另可选顶层 `sorts`（最多 16 项，用于频道/标签页/作者主页/专题详情页服务端排序）；`authorSorts` 声明后作者目录保持源返回顺序、不渲染排序菜单 |
| `manifest.links.videoIdPathPattern` | 可选；匹配当前源的 URL 路径，首个捕获组应是可用的数字影片 ID；字段最多 128 字节 |
| `manifest.account` | 可选；声明登录/注册表单（`login`、`register`）与账号子能力（`features`）。`login.enabled` 不可为 `false`；`register.enabled: false` 可隐藏注册入口；启用且提供 `fields` 时为 1～12 项（类型支持 `text`/`email`/`tel`/`password`/`code`/`captcha`/`turnstile`，单表单最多 2 个 `code`、2 个 `captcha`、1 个 `turnstile`），`name` 须为 1～40 位 ASCII 标识符且禁保留键（`__proto__`/`prototype`/`constructor`/`fields`/`challenges`/`expectedUserId`/`expectedOrigin`/`credentialOrigin`），`code` 须声明指向 `text`/`email`/`tel` 的 `targetField`（`cooldownSecs` 限 10～600），`confirmOf` 仅可用于 `password` 且不可自引用/循环，UI 文案不含 `<`/`>` 与控制字符，`autoComplete` 须在白名单内；`features` 含 `favorites`/`history`/`following`/`profile`（默认全 `true`）；`turnstile` 当前为预留槽位 |
| `manifest.media.imageDecrypt` | 可选；仅在封面实际需要解密或剥离伪装前缀时使用。支持 `aes-128-cbc`（16 字节 `key`+`iv`）、`aes-128-ecb`（16 字节 `key`）、`aes-256-cbc`（32 字节 `key`+16 字节 `iv`）、`aes-256-ecb`（32 字节 `key`）、`xor`（重复异或 1～256 字节 `key`，可选 `keyEncoding: "utf8" \| "hex" \| "base64"`、`offset` 0～65536、`limit` 1～16777216）、`prefix-strip`（固定剥离 `stripBytes` 1～65536 字节，或省略 `stripBytes` 时在前 `maxScanBytes` 16～4096 字节内按图片魔数扫描）及 `magic-scan`（扫描前 16～4096 字节定位 JPEG/PNG/WebP/GIF/AVIF/HEIF 魔数）；AES 未声明 `keyEncoding` 时沿用既有 16/32 字节 ASCII 或 Base64/Base64URL 解码，声明 `keyEncoding` 时按对应编码校验 |
| `manifest.media.imageHosts` | 可选；声明允许 `/img` 附带 `imageHeaders` 的 HTTPS origin 或受限子域通配符（`https://*.example.com`，最多 64 项，拒绝内网/回环与保留主机）；省略时默认限定于 `network.origins` 与 `network.mediaOrigins` |
| `manifest.media.imageHeaders` | 可选；`/img` 封面防盗链安全请求头白名单，仅允许 `Referer`（公网 HTTPS、无控制字符/认证信息、最多 2048 字节）与 `User-Agent`（单行可见 ASCII、最多 256 字节）；严格拒绝 `Cookie`、`Authorization`、`Host` 及一切其他请求头，且仅在目标及重定向各跳命中允许的图片 origin 时附带 |
| `manifest.media.hlsUnwrap` | 可选；支持三种封装解包模式：`kind: "png-chunk"`（4 位首字母小写 ASCII 辅助 `chunk` + `encoding: "flag-zlib" \| "raw" \| "zlib"`，仅对 PNG 响应解包）；`kind: "prefix-strip"`（剥离固定 `stripBytes` 1～65536 字节伪装头，自动跳过 `#EXTM3U` 与小体积密钥）；`kind: "ts-sync"`（在前 `maxScanBytes` 1～8192 字节内扫描 188 字节步进 MPEG-TS `0x47` 同步节拍，可选 `allowFmp4: true` 回退识别 `ftyp`/`styp`/`moof`）。同源内的标准未封装 HLS 分片与密钥仍原样透传 |
| `manifest.media.coverAspect` | 可选；声明视频封面默认比例档位：`"auto"`（默认，客户端按首批加载封面宽高自动识别并按源缓存）、`"portrait"`（`3:4` 竖版）、`"landscape"`（`16:9` 横版）或 `"square"`（`1:1` 方图）；纯展示提示，不影响签名载荷 |
| `code` | 内联 JavaScript，非空，最多 2 MiB；单源 JSON 与 `hghubx-src://` 口令各最多 2 MiB；多源分享包、短链、远程链接、订阅与外部源文件导入上限 20 MiB |
| `updateUrls` | 可选，成品顶层的 HTTPS 地址数组，最多 8 项；开发目录里写在 `manifest.json` 顶层，由打包工具移到包顶层 |
| `signature` | 可选；含 `algorithm`、`keyId`、`publicKey` 和 `sig`，自签包必须附公钥 |

`catalog.shortcuts` 和 `catalog.channels` 的 `sorts` 最多 16 项，可为字符串 key 或
`{ key, name, default? }`。每组至多一个 `default: true`；未指定时用第一项。
顶层 `catalog.sorts` 用同一形状与同一上限声明列表排序选项：源声明时标准版频道页右上角漏斗菜单显示
声明的选项（显示名用声明的 `name`，不翻译），请求 `category` 时通过独立可选字段 `order` 传入当前
排序 key，频道二级分类仍走 `sort` 互不冲突；未声明时省略 `order`，漏斗菜单保持原有的本地指标排序。
顶层 `catalog.authorSorts` 按同一形状与同一上限解析校验：声明后作者目录页不渲染排序菜单，请求
`popularAuthors` 时把默认项（`default: true`，未指定时第一项）的 key 作为 `sort` 传入，目录保持源
返回顺序、不再按粉丝数重排（多项声明只认默认序）；未声明时省略 `sort`，目录保持客户端按粉丝数排序。源声明顶层
`catalog.sorts` 时，标准版标签页、作者主页与专题详情页的排序菜单同样显示声明的选项，选中后把该 key
分别作为 `tagVideos`、`userVideos`、`topic` 的 `sort` 传入（含默认项）；未声明时省略 `sort`。
源可实现可选 `categories()` 返回运行时分类列表（`{ items: { id, name }[] }`）：`capabilities.catalog.categories`
启用时标准版分类总览调用它，并与 `manifest.catalog.shortcuts` 按归一化 `id`/`label` 去重——总分类数不超过 8 项时直接并入顶部快捷条，超过 8 项时在频道区块前另列「全部分类」展示其余项；点选某项后把该项 `id` 作为 `category` 的 `cate`
进入已有频道页；未实现时宿主返回 `supported: false`，总览保持 manifest 频道不变。实现该方法的源无需在
manifest 里声明分类，`categories()` 返回的条目直接作为频道键使用。
`icon` 支持 8 个内置图标名：`clock`、`star`、`spark`、`award`、`flame`、`film`、`layers`、`trophy`（其余回退 `film`）。
频道 `kind` 为 `"post"` 时作为图文频道（受 `capabilities.posts` 控制），其余视为视频频道。
频道 `preview` 可配 `limit`（1～20）、`cate`、`moreLabel`、`moreCate`、`moreName`
及 `moreKind: "channel" | "ranks"`。字段类型见[类型声明](../../sdk/source-plugin/v1/index.d.ts)。
分享口令由打包工具生成；是 `hghubx-src://` 加上 gzip 后的 Base64URL 文本。

#### `manifest.catalog` 与 `manifest.account` 配置示例

```json
// manifest.catalog：声明快捷入口、频道（二级分类/预览）与顶层排序菜单
"catalog": {
  "shortcuts": [
    { "id": "latest", "label": "最新更新", "icon": "clock" }
  ],
  "channels": [
    {
      "id": "drama",
      "label": "剧集",
      "icon": "film",
      "sorts": [
        { "key": "all", "name": "全部", "default": true },
        { "key": "romance", "name": "言情" },
        { "key": "suspense", "name": "悬疑" }
      ],
      "preview": { "limit": 8, "moreKind": "channel", "moreCate": "drama", "moreName": "剧集" }
    }
  ],
  "sorts": [
    { "key": "latest", "name": "最新", "default": true },
    { "key": "hot", "name": "最热" }
  ]
}
```

```json
// manifest.account：按站点实际登录/注册字段与云端能力声明（不支持的云端能力显式设 false）
// 说明：HGhubX 客户端内置默认注册表单仅包含一次密码输入；
// 若目标站点注册需要确认密码（输入两次），须在源清单 register.fields 中显式声明 confirmOf 字段，
// 若不需要确认密码则仅声明单个密码字段（或省略 fields 沿用默认单次密码）；不开放注册时设 register.enabled: false。
"account": {
  "login": {
    "fields": [
      { "name": "email", "type": "email", "label": "邮箱", "required": true, "autoComplete": "email" },
      { "name": "password", "type": "password", "label": "密码", "required": true, "autoComplete": "current-password" },
      { "name": "captcha", "type": "captcha", "label": "图形验证码", "required": true }
    ]
  },
  "register": {
    "enabled": true,
    "fields": [
      { "name": "email", "type": "email", "label": "邮箱", "required": true, "autoComplete": "email" },
      { "name": "emailCode", "type": "code", "label": "邮箱验证码", "required": true, "targetField": "email", "purpose": "register", "cooldownSecs": 60 },
      { "name": "password", "type": "password", "label": "密码", "required": true, "minLength": 8, "maxLength": 64, "autoComplete": "new-password" },
      { "name": "confirmPassword", "type": "password", "label": "确认密码", "required": true, "minLength": 8, "maxLength": 64, "confirmOf": "password", "autoComplete": "new-password" }
    ]
  },
  "features": { "favorites": true, "history": false, "following": false, "profile": true }
}
```

### 网络地址分流

| 清单字段 | 作用 |
| --- | --- |
| `network.origins` | 业务 API 固定线路与受限子域通配符（`https://*.example.com`），最多 64 项；首个非通配符项是默认地址。通配符项仅用于 `host.fetch` / 诊断白名单匹配，不作为固定线路展示、默认 `baseUrl` 或 `trusted_auth_origin`。正常业务应读取 `host.info.baseUrl`，不要在脚本里覆盖用户的线路选择 |
| `network.mediaOrigins` | 声明封面、媒体及播放链所使用的 HTTPS origin 或受限子域通配符（`https://*.example.com`），最多 64 项，参与清单校验、离线源判定、签名载荷和 `host.info.mediaOrigins`；**不会加入 `host.fetch` 白名单**，当前客户端本地媒体路由也不以此字段拦截媒体域名 |
| `network.publishOrigins` | `discoverMirrors` 读取发布页所需的精确 HTTPS origin（最多 16 项，不支持通配符）；另可使用 `origins` 中的地址 |
| `network.mode` | 可选；`"http"`（默认）或 `"browser"`。默认 `"http"` 走原生 HTTP 客户端，对授权业务域（非 `publishOrigins`）的常规 `GET` 文本请求（`responseType: "text"`、`redirect: "follow"` 且无 `body`）命中 Cloudflare 等人机验证拦截（如 `cf-mitigated: challenge` 或 403/503 验证页）时，会自动按需调起应用内隔离 WebView 过检，并将通过后的同源 Cookie 与真实 `User-Agent` 增量合并写入该源统一持久化 `cookies.json`（保留既有登录 Cookie），供后续 `host.fetch`/`host.fetchAsync` 复用；若严格 TLS 指纹校验导致回写后原生请求仍被拦截，会在内存启用 15 分钟浏览器快路径租约（失败冷却 30 秒）。设为 `"browser"` 后，上述常规 `GET` 文本请求默认直接走隔离 WebView 取页（预热隔离会话并清理残留 DOM 后，同源请求并发走 `window.fetch()` 快路径，保留原始 JSON/HTML、真实状态码、`Content-Type` 与安全自定义请求头，遇验证页或跨域跳转自动升级全页导航）；`POST`/`PUT`/`DELETE`/`HEAD`、`base64` 或 `manual` 重定向在两种模式下均走原生 HTTP |
| `updateUrls` | 独立的包更新地址（最多 8 项，不支持通配符）；不自动加入业务请求白名单 |

`network.origins` 与 `network.mediaOrigins` 各自最多 64 项，`network.publishOrigins` 最多 16 项；精确项用 HTTPS origin 声明域名和可选端口，不把路径或凭据写进 origin。通配符项仅允许 `https://*.<domain>.<tld>` 形式（严格 HTTPS、通配符后至少两级合法域名标签，拒绝 `https://*`、`https://*.com`、嵌套 `*`、端口、路径、查询串、认证信息、IP 字面量与本机/保留域），且运行期每次请求仍须经宿主 `network_policy`、DNS 固定与私网/SSRF 检查。重定向也必须经过宿主的地址与网络校验。登录凭据只用于所属且获授权的线路；不要自行把凭据转发给发布页、第三方媒体域或其他镜像。详见[线路子系统](../subsystems/upstream-lines.md)。

## 宿主接口

每次调用都会加载源脚本和建立独立 QuickJS 上下文，`host` 既是全局对象，也作为方法第二个参数传入。
方法可直接返回可序列化的 JSON 值，也可返回 `Promise`（如 `async` 方法）：宿主会在同一次调用的超时与内存限额内驱动 QuickJS 微任务队列等待其完成，并沿用相同的错误映射规则；永不落定的 `Promise` 会在微任务队列排空后直接报错。全局变量不是跨调用存储。

> [!WARNING]
> **QuickJS 沙箱不是 Node.js 或浏览器**：`fetch`、`URL`、`URLSearchParams`、`atob`/`btoa`、`Buffer`、`TextEncoder`/`TextDecoder`、`console`、`setTimeout`/`setInterval`、`AbortController`、`DOMParser`、`window`/`document`、`require`/`import`/`export` 与 `host.storage.remove` **均不存在**，调用会在客户端直接抛出 `ReferenceError`/`TypeError`。删除存储键请用 `host.storage.set(key, null)`；完整替代写法见 [QuickJS 禁用 API 与替代速查表](checklist.md#参考-bquickjs-禁用-api-与替代速查表)。

| 接口 | 入参、返回及边界 |
| --- | --- |
| `host.info` | 只读对象：`sourceId`、`name`、`version`、`baseUrl`、三类地址清单、`networkMode`（`"http"` 或 `"browser"`）和 `limits`（`maxHtmlBytes` 与 `maxResponseBytes` 单位为字节，`timeoutMs` 为毫秒） |
| `host.auth.token` | 当前调用受授权时的令牌，否则为 `null`；不要持久化，不要把它写入错误与返回数据 |
| `host.fetch(req)` | 同步；`req: { url, method?, headers?, cookies?, body?, bodyB64?, timeoutMs?, redirect?, responseType?, browserReadyHtml? }`；支持 GET、POST、HEAD、PUT、DELETE，默认 GET（`body` 仅在 POST/PUT/DELETE 时发送）；`bodyB64` 为请求体字节的标准 Base64 编码，设置且非空时优先于 `body` 使用，按解码后的原始字节发送（适用于加密/二进制请求体），非法 Base64 时抛错；`body`/`bodyB64` 同受 256 KiB 请求体上限约束；`cookies` 支持 `Record<string, string \| null>` 或 `"k=v; ..."` 串（`headers.Cookie` 也会走同一校验管道），对授权 `origins` 的请求会自动合并该源统一持久化的站点 Cookie 与学习到的 `User-Agent`（本次显式传参优先）；`redirect` 默认 `"follow"`，设为 `"manual"` 时直接返回 3xx 响应；`responseType` 默认 `"text"`，设为 `"base64"` 时对原始响应字节做标准 Base64 编码写入 `bodyBase64` 并将 `text` 置空（同样受 2 MiB 与网络策略约束）；返回 `{ ok, status, url, headers, cookies, cookieHeader, text, bodyBase64? }`；非 2xx 要检查 `ok`，网络和策略错误会抛出异常 |
| `host.fetchAsync(req)` | 异步并发；入参、返回结构及全部安全/网络/Cookie/重定向/响应体积/浏览器模式路由规则与 `host.fetch` 完全一致，返回真实 `Promise<HostFetchResponse>`；由 Tokio 异步并发执行，可配合 `Promise.all` / `Promise.allSettled` / `Promise.race` 并行拉取多个上游接口；单次调用最多 8 路并发在途、最多 32 个未决请求，调用结束、超时或切源取消时立即中止其余未完成任务；参数校验、网络与策略错误会以 rejected Promise 返回 |
| `host.browserFetch(req)` | 同步；`req: { url, headers?, cookies?, timeoutMs?, waitForSelector?, waitMs?, render?, interactive? }`；仅支持 GET；经应用内零 IPC 隔离 WebView 获取白名单 HTTPS 响应，返回 `{ ok, status, url, headers, cookies, cookieHeader, text }`（响应体严格按精确 UTF-8 字节上限 2 MiB 截断，后台静默超时默认 15000 ms 夹紧至 5000～30000 ms，`waitMs` 夹紧至 0～5000 ms，`waitForSelector` 最多 256 字节）；`render` 默认 `false`，同源会话预热后优先走并发 `window.fetch()` 快路径（转发白名单安全头，其中 `Authorization` 仅对授权 `cookie_origins` 放行、`Referer` 仅放行同源），直接保留原始 HTML/JSON 与 `Content-Type`，遇到人机验证或跨域重定向自动升级全页导航；传入 `render: true`、`waitForSelector` 或 `waitMs > 0` 时强制走完整页面导航与 DOM 渲染；仅当宿主为本次前台操作授权且 `interactive !== false` 时，页面持续停留在验证页才显示隔离 WebView 供用户验证（单轮最多 90 秒）；`interactive: true` 不会给后台请求增加权限。后台、`source_test`、线路探测和 Android TV 只静默取页，仍需人工验证时返回站点访问错误；Cookie 仍严格遵守授权业务域同源隔离边界 |
| `host.htmlQuery(html, selector)` | 同步；返回 `{ text, html, attrs }[]`；输入最多 2 MiB，CSS 选择器最多 256 字节，最多返回 5000 项 |
| `host.crypto` | 摘要（`md5Hex`、`sha1Hex`、`sha256Hex`、`sha384Hex`、`sha512Hex`、`hash`、`hashHex`）、HMAC（`hmacMd5`、`hmacSha1`、`hmacSha256`、`hmacSha512`、`hmac`）、对称加密 AES-128/192/256（`aesCbcEncrypt`/`Decrypt` 与 `aesEcbEncrypt`/`Decrypt` 支持 PKCS7 默认填充与 `noPadding`/`padding: "none"`，`aesCtrEncrypt`/`Decrypt` 支持 32～128 位大端计数，`aesGcmEncrypt`/`Decrypt` 与既有 `aes256GcmEncrypt`/`Decrypt` 支持可选二进制 `aadB64` 与分离 `tagB64`）、KDF（`pbkdf2` 限 1～250000 次迭代与 1～256 字节输出、`hkdf` 限 1～1024 字节输出）、压缩与解压（`gzipCompress`/`gzip`/`gzipDecompress`/`gunzip`、`zlibDeflate`/`zlibInflate`、`deflateRaw`/`inflateRaw`，解压硬上限 8 MiB 防压缩炸弹）、随机数（`len` 夹紧至 1～256 字节，返回 `b64`/`b64url`/`hex`）、临时 ECDH（单次调用最多 16 个密钥，`ecdhP256Derive` 限 1～8 项 `infos` 且一次性消费 `handle`）、文本与二进制安全编解码（保留 `base64Encode`/`base64Decode` UTF-8 语义，新增 `base64DecodeBytes`/`base64EncodeBytes`、`hexDecodeBytes`/`hexEncodeBytes`、`utf8ToBytes`/`bytesToUtf8` 及 `base64ToHex`/`hexToBase64`/`utf8ToHex`/`hexToUtf8`，常规输入上限 4 MiB）；所有错误均不回显密钥或明文；参数和返回见[类型声明](../../sdk/source-plugin/v1/index.d.ts) |
| `host.storage.get(key)` | 返回字符串或 `null` |
| `host.storage.set(key, value)` | 存 UTF-8 字符串；传 `null` 删除；超限或落盘错误抛出异常 |

运行时内存上限 32 MiB、栈 512 KiB。常规脚本执行时限 12 秒，初始化（6 秒）、线路探测（常规 6 秒、主线路自动选线首探 3 秒）等调用可用更短时限；
`host.info.limits.timeoutMs` 是本次配置。`host.fetch` / `host.fetchAsync` 的 `timeoutMs` 默认 10000 毫秒，转秒后夹紧至 2～20 秒，最多跟随 5 次重定向；
所有调用（含普通业务调用与一键检测）均会按当前沙箱总 `deadline` 剩余时间夹紧单次请求超时，超时返回 `NET_TIMEOUT` 并中止后续脚本执行（交互式人机验证弹窗本身享有独立的最长 90 秒窗口）。
请求体最多 256 KiB、响应体最多 2 MiB。宿主会丢弃 6 个底层传输请求头（`Host`、`Connection`、`Keep-Alive`、`Transfer-Encoding`、`Upgrade`、`Proxy-Authorization`），且不向 `res.headers` 暴露原始 `Set-Cookie`。
Cookie 须通过单次请求的 `cookies`（对象或 `"k=v; ..."` 串，`headers.Cookie` 亦走同一校验管道）显式传入，并由响应的 `res.cookies` 与 `res.cookieHeader` 返回（同源重定向链路中的 `Set-Cookie` 按序合并并自动延续，清除型 `Max-Age<=0` 在 `res.cookies` 中记为 `""` 且不出现在 `res.cookieHeader`；插件显式传参上限 32 个 Cookie、单名 128 字节、单值 4 KiB、总头 8 KiB）。
**Cookie 隔离边界、统一持久化与标准错误信号**：
- **隔离范围**：仅对授权业务域（`network.origins`、已确认可信镜像及 `capabilities.lines` 下的当前线路）收发 Cookie；对 `publishOrigins`、一键检测（`source_test`）以及重定向跨出初始 origin 后的跳转一律静默不发送、不采集，且跨 origin 重定向会同步剥离 `Authorization`。
- **统一持久化 Cookie 罐**：插件脚本本身不拥有可写的跨调用持久化 Cookie Jar，常规账号密码登录态仍应交由 `SessionStore` 保存为 `token` 并经 `host.auth.token` 显式传入；但用户通过**应用内浏览器登录/验证**、**手动导入**（支持 `key=value;` / `Cookie:` 文本、Cookie JSON 数组及 Netscape/Mozilla `cookies.txt`）、**自动人机过检回写**或**已配对局域网加密推送**获取的站点 Cookie，会按源统一持久化在 `<app_data_dir>/sources/<id>/cookies.json`（v2 Schema，Unix `0600` 原子写入，单源按授权固定 HTTPS origin 隔离校验；永不纳入分享短链 `hghubx-src://` / `hghubx-bundle://` 或自动片库同步）。应用内浏览器捕获、手动导入与局域网接收均对该 origin 执行整域替换（防止旧账号 Cookie 混用），自动人机过检则增量合并以保留既有登录 Cookie。应用重启、切换视频源与清理缓存均保留持久化 Cookie；切换代理仅剥离 `cf_clearance`（保留其他登录 Cookie）并清空内存路由态；登出仅清理当前源瞬态；移除源或显式清除时删除磁盘文件。
- **自动注入顺序**：发起授权同源 `host.fetch`/`host.fetchAsync` 时，宿主自动将本源持久化 Cookie 与学习到的 `User-Agent` 注入请求，并与插件本次显式传入的 `cookies`/`User-Agent` 合并（显式传参始终优先）。
- **站点验证/Cookie 错误约定**：当上游因缺少站点 Cookie 或触发人机验证失败时，插件应直接抛出 `new Error("SRC_COOKIE_REQUIRED: <简短原因>")` 或 `new Error("SRC_SITE_VERIFY: <简短原因>")`，**切勿在错误文案里硬编码「请前往设置 → …」等客户端菜单路径**。客户端会自动剥离前缀展示原因、高亮原地「站点验证与 Cookie」（Android TV 端高亮「通过局域网从手机/电脑同步 Cookie」），并在用户保存或经局域网收到 Cookie 后自动原地重试。


**普通浏览器取页的内容就绪提示。** `host.fetch` / `host.fetchAsync` 可传可选的 `browserReadyHtml: string[]`。只对 `network.mode: "browser"` 的普通 GET 文本请求生效，并且只在回退到整页导航、已确认是正常页面且 DOM 为 `interactive` 时考虑。数组最多 4 项，每项至多 256 字节，使用 Rust 正则语法；整组有效且每项均命中当前 HTML 时才提前返回。无效、未命中或旧客户端忽略时按原有门槛等待。此提示不会强制渲染，不改变同源快取、原始响应读回、已有 `waitForSelector` 或验证行为。应匹配解析必需的数据，避免仅因标题或占位封面已出现就提前返回。

### 存储与稳定 ID

存储按源 ID 隔离，**一源最多 64 个键、键长最多 128 字节、单值最多 32 KiB**。同一源的各方法、
线路和版本共享这份配额。分类索引、榜单缓存等同样占键数；已过期的值不会自动释放键。

不要给每部影片单独占一个键，更不要在写入失败后返回已经失去映射的 ID。优先使用可直接从 ID
定位的上游标识；必须保存映射时，明确分桶、容量、迁移与重建规则，并保证历史与收藏中的旧 ID
可以访问。缓存缺失不是“上游无此影片”；两类失败应分开报告。

### 签名及信任

v1 自签使用 Ed25519。公钥为无填充 Base64URL 的 32 字节原始公钥，签名是同样编码的 64 字节签名。
[签名代码](../../src-tauri/src/source/verify.rs)定义被签名的字段：源 ID、版本、API 版本、运行时类型、
三类网络地址、更新地址、封面解密参数、脚本摘要、可选的 HLS 解包参数（未声明 `manifest.media.hlsUnwrap` 时省略该行）、可选的网络模式（仅当 `manifest.network.mode == "browser"` 时追加 `netmode=browser`，缺省或 `"http"` 时省略）以及仅在声明新扩展字段时按固定顺序追加的 `imgdec_opts=`、`hlsunwrap_opts=`、`imghosts=` 与 `imgheader.<name>=` 行（未声明这些新字段的既有 v1 清单保持逐字节完全兼容）；**不是整个清单**。当前客户端没有内置受信任公钥；
附带公钥且签名匹配代表自签完整性，不代表官方认证，不要仅凭 `keyId` 识别发布者。
