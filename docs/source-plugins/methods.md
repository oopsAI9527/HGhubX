# 视频源插件方法参考

[插件开发入口](README.md) · [开发流程与自检清单](checklist.md) · [制源教训库](lessons.md) · [宿主 API 与限额](host.md) · [插件类型声明](../../sdk/source-plugin/v1/index.d.ts)

本页描述 `apiVersion: "1"` 已有的插件方法。它们是 `source.js` 的 JavaScript 导出方法，不是
客户端的 `api_*` IPC 命令名，也不是插件上游服务的 HTTP 接口。方法的输入以 Rust 委托为准，
常用返回结构以客户端实际读取字段为准；不要把源站原始 JSON 信封直接返回给客户端。

## 调用与返回约定

- 用 `module.exports = { ... }` 暴露方法。宿主以 `fn.call(source, input, host)` 调用：
  第一个参数是表格中的对象，第二个参数与脚本环境中的 `host` 相同，`this` 指向导出对象。
- 返回可 JSON 序列化的结果，支持同步返回或返回 `Promise`（`async` 方法会在同一次调用的超时与内存限额内由宿主驱动微任务队列等待其落定，异常拒绝与同步 `throw` 共用同一套错误映射；永不落定的 `Promise` 会在微任务队列排空后明确报错）。不要返回函数或循环引用；未返回值会被转换成 `null`，不能当作有效的列表响应。
- `init({})` 可省略，缺省由宿主视为成功。导入和更新会先加载代码并执行它；实现时返回
  `{ ok: true }`，失败用 `throw`，不要在初始化时清空旧数据。其余方法未导出时，宿主报
  「当前视频源未实现该方法」；不要为不支持的操作伪造成功。
- 只有成功查询且确实没有条目时才返回空数组。网络超时、鉴权失效、限流、服务器故障、数据格式错误、
  依赖的映射写入失败应报告错误；不要在通用 `catch` 中一律返回空列表。使用不带敏感信息的错误文字；
  宿主识别 `HTTP 401`/状态 `401` 和以 `HTTP 三位状态码` 开头的错误；若站点需要用户通过应用内浏览器获取/导入站点 Cookie 或完成人机过检，
  请直接抛出 `new Error("SRC_COOKIE_REQUIRED: <简短原因>")` 或 `new Error("SRC_SITE_VERIFY: <简短原因>")`（**切勿在报错文案里硬编码「设置 → …」等客户端菜单路径**）：
  客户端会剥离前缀并展示简短原因，高亮原地「站点验证与 Cookie」（TV 端高亮局域网同步 Cookie），在用户完成应用内浏览器获取、手动导入（含 Netscape `cookies.txt`）或局域网推送后自动持久化并注入后续授权 `host.fetch` 请求，同时原地自动重试；
  若需把其他上游业务错误（如密码错误、验证码失效、冷却提示）
  原样展示给用户而不包裹为 `SRC_RUNTIME`，可抛出带 `err.code = "APP_ERROR"`（或 `err.userFacing = true`）的异常，
  宿主会做单行、去控制字符与 160 字符截断清洗后直接返回。不要使用以 `__` 开头的宿主内部错误标记。
- 影片、帖子、作者和记录的 ID 用正的 JavaScript 安全整数。不同影片不能共用同一 ID，
  同一影片从首页、搜索、排行、历史及收藏进入时应有同一 ID；不要用临时列表下标、标题或随版本
  变化的随机值。设备重启、插件升级或历史/收藏在未刷列表时打开，都应能用原数字 ID 解析。
  详情和播放必须按传入 ID 查找，找不到就明确报错，不要回退到列表第一条。若依赖编号映射，
  映射不能只在浏览列表时临时建立，也不能每条占一个无限增长的键。
- 下面 `Page<T>` 表示 `{ items: T[], pagination: { page, pages, size, total } }`。
  `page` 从 1 开始，并与实际服务页匹配；`pages` 是总页数，`total` 是整个结果集的条目数，
  不要把本页条目数当作总数。分页字段都是数值整数，`size`、`page` 为正；确定没有结果可以返回
  `{ items: [], pagination: { page: 1, pages: 0, size: 20, total: 0 } }`。
  对于超出范围的请求，返回该请求页对应的空结果以及实际页数，不要把第一页重复返回。

## 核心方法

JSON 包校验要求 `capabilities.search` 为 `true`，并二选一满足：① 视频核心（`capabilities.detail.episodes: true`，且联网源须启用 `capabilities.playback.hls`、`capabilities.playback.mp4` 或 `capabilities.playback.flv`；三类网络声明均为空的离线源可不提供播放能力）；② 纯图文源（`capabilities.posts: true`，无需伪造 `detail.episodes` 或 `playback`）。能力声明通过包校验，不等于方法已实现；要在壳里走通声明的每条路径。

| 导出方法 | 输入 | 成功响应 |
| --- | --- | --- |
| `init` | `{}` | `{ ok: true }`；选配，只在对应的安装与更新流程调用，不应依赖它提供永久内存。 |
| `home` | `{ page, size }` | `Page<VideoCard>`；启用 `home` 时实现。未实现线路探活时，宿主另可能调用此方法，见下文。 |
| `search` | `{ q, page, size, kind }` | `{ items, pagination, keyword }`；按 `kind` 返回 `VideoCard[]` 或 `Post[]`。 |
| `detail` | `{ id }` | `Detail`；返回该影片及实际可供选择的集数。 |
| `playback` | `{ id, ep }` | `PlayInfo`；`ep` 是实际集号，不是数组索引。 |

### 搜索

`q` 是客户端提交给插件的搜索文字，`kind: "video"` 或 `null` 对应视频，`kind: "post"` 对应图文帖子。
只有声明 `posts` 的源才会在标准版展示帖子搜索入口；**纯图文或无视频入口的图文主站源**在全局搜索页与页内搜索中会默认请求 `kind: "post"`（纯图文源隐藏无效的「视频」标签，跨源搜索仍按源能力分别请求并仅在存在支持 `posts` 的源时显示切换栏）。无论是否命中，`keyword` 都回传本次请求的
`q`；正常空结果仍必须带 `items` 和 `pagination`。

**列表与搜索混排帖子卡片（`VideoCard.kind`）**：混合站若要在 `search(kind="video")` 或 `category`、`topic`、`tagVideos`、`userVideos`、`following`、`related` 等列表返回图文帖子，只需在对应条目上补充可选字段 `kind: "post"`（缺省视为 `"video"`）并确保已声明 `capabilities.posts: true` 与导出 `post({ id })`：
- 标准版各列表与跨源搜索会将其渲染为帖子卡片（`coverRole="post"`、「帖子」角标，隐藏集数/评分），按 `kind:id` 独立去重避免视频与帖子同号撞车，点击后直接打开图文详情（`post({ id })`），点视频时自动过滤掉混排帖子不进入上下滑视频 `Feed`；
- 竖屏全屏 `home()` 会自动跳过 `kind: "post"` 条目，避免播放器误请求图文 ID；
- 独立 Android TV 版会保留 `kind: "post"` 并在 `Home`/`Browse` 混排页执行 `qualifyVisiblePosts` 校验（无播放段的纯图文帖不会打断电视播放）。

目前 `capabilities.search` 只是布尔值，不表示标题、题材或精确编号匹配范围；没有已投产的
`searchMode` 声明。只支持编号的源应在自己的介绍里写明范围；支持关键词的源要实际匹配，
不要把任意文字一概当成编号查询。客户端不会替源做远端搜索、转换编号或合并不同源的结果。
[离线示例](../../examples/sources/demo-offline/source.js)提供标题与标签的本地搜索示范。

### 详情与播放

- [VideoCard / Detail / Episode](../../src/shared/api/types.ts)：卡片常用字段为
  `id`、可选 `kind`（`"video"` | `"post"`，缺省 `"video"`；标注 `"post"` 时须开启 `capabilities.posts: true` 并实现 `post({ id })`）、`title`、`cover`、`tags`、`episode_count`、`total_episodes`、可选 `update_label`、`score`、
  `hot`、`like_count`、`collect_count`、`comment_count`、`is_finished`、`is_original`；
  卡片、详情、榜单、帖子与专题均支持可选 `cover_fallbacks: string[]`，在主封面加载失败时由客户端按序回退。
  `update_label?: string` 是非数字最新集的完整显示名（如 `20261224`、`阿巴阿巴`），不要带“更新至”前缀或“集”后缀；
  未完结卡片非空时由客户端按当前语言显示“更新至 {update_label}”，缺省仍使用 `episode_count` 的数字模板。
  没有标签时返回 `tags: []`。详情另外提供 `description`、`author`、`counts` 和 `episodes`；
  `episodes` 的条目是 `{ ep_num, title, duration, status }`。集号用唯一的正整数并按实际选集
  顺序返回；不要为了填齐缺号伪造不存在的集。时长数值用秒。
- 同源系列可在视频卡片、详情上返回一致的 `series_id?: string`（系列组号，非单季视频 ID）和
  `season?: number`（从 1 开始的整数）。详情也可返回 `seasons?: VideoCard[]` 直接列出同源各季，
  适合没有关键词搜索或各季不同名的源。未知值省略；大整数必须在解析时保留原字符串。
  每季独立使用原视频 ID 和集号，客户端不把不同季度的视频拼接为同一份集表。
  当前作品以 `detail()` 为准，不能只在列表上填组号。分集名称来自 `episodes[].title`，不是季名或播放 URL。
  完整示例和搜索、缺季、重名处理见[选季与分集标题](series.md)。
- `PlayInfo` 提供 `id`、`ep`、`title`、`duration`（秒，未知可填 `0`）和 `video_url`，可附
  `video_url_hevc`、可选动态画质列表 `qualities`、可选内联清单 `playlist` / `playlistHevc` / `inlinePlaylists`（及 `playlistBaseUrl`）、可选流级声明式解密 `decrypt`（兼容旧单流简写 `hlsKey`）与可选 `headers?: { Referer?: string; "User-Agent"?: string; Origin?: string }`。返回 `streams.main` / `streams.hevc` 也可由客户端归一化为相应地址；
  提供 `qualities`（最多 16 项；每项含 `id` 1～48 位 `[A-Za-z0-9._-]`、`label` 1～32 字符不含 `<>`、可选 `badge` 1～16 字符、`isAuto`/`default`/`width`/`height`/`bandwidth`，以及上游 `url` 或内联 `#EXTM3U` `playlist` + 可选 `playlistBaseUrl`）时，若 `video_url` 为空，宿主按 `default` → `isAuto` → 首项自动回填 `video_url`/`streams.main`；若 `video_url_hevc` 为空，按最高非自动档（`height`/`bandwidth` 优先且不同于主地址）自动回填 `video_url_hevc`/`streams.hevc`；只返回 HEVC 时宿主会用它补主地址。旧包的 `ep_num` 仍可读取，新包优先用 `ep`。
  播放地址应直接返回上游 HTTPS 媒体地址（切勿拼接本地协议前缀），并符合 [宿主媒体规则](host.md)；
  当插件需在脚本内自行解密或组装 HLS 清单（含音画分离多轨 fMP4/HLS 清单），或对直链/HLS 清单与分片声明运行时解密规则时，可返回 `playlist` / `playlistHevc`（各上限 1 MiB）、多轨内联子清单映射 `inlinePlaylists`（最多 16 项；键为 1～64 位 `[A-Za-z0-9._-]`，值须以 `#EXTM3U` 开头，单份上限 512 KiB、总计上限 2 MiB；主清单、`playlistHevc` 与 `qualities[].playlist` 中独立行或 `#EXT-X-MEDIA:...,URI="..."` 精确引用这些键时会自动改写为同作用域内联子清单并经 `/seg?u=` 改写分发，同时向下游传播 `headers`/`decrypt`/`hlsKey` 与同组预读上下文）、可选 `playlistBaseUrl` 与/或统一 `decrypt`（单条对象或最多 8 条有序数组，兼容旧简写 `hlsKey`）：
  - `kind: "hls-key"`：单条 `{ key, encoding?, iv?, uri? }` 或多条 `{ entries: [...] }`（最多 8 项），在内存按 128 位随机令牌绑定流作用域的 `#EXT-X-KEY` 注入或按 URI 精准覆写，经 `/hls` 与 `/seg` 全端一致改写分发；
  - `kind: "mp4-cenc"`：支持全部 4 种 ISO/IEC 23001-7 方案（`cenc`/`cens`/`cbc1`/`cbcs`，`scheme` 默认 `"auto"` 自动识别），支持单密钥（`key` + 可选 `kid` 过滤）与多轨道多 KID 映射（`keys`，最多 32 项）；原位解密并改写 `encv`/`enca` 及加密元数据 box（保持字节偏移与 `Content-Length` 不变），覆盖快启/片尾 `moov` 任意 `Range` 拖动（`cbc1`/`cbcs` 自动按样本边界对齐扩展读取）、分片 `moof` 整包解密及 HLS-fMP4（`#EXT-X-MAP` + `.m4s`）跨段轨道共享；
  - `kind: "bytes"`：指定 `target`（默认 `"segment"`，可选 `"playlist"`/`"all"`）与 1～8 步有序 `steps`（`strip-prefix`、`magic-scan`、`png-chunk`、`decompress`（`gzip`/`zlib`/`deflate-raw`）、`xor`、`rc4`、`aes`（`cbc`/`ctr`/`ecb`，AES-128/192/256，`pkcs7`/`none`，可选 `offset`/`limit`））；全流为 `xor` 或 `aes` CTR 时直接支持原生 HTTP `Range` 随机访问窗口解密，且可与 `mp4-cenc` 串联组合（先执行字节变换再解 CENC）。
  宿主在返回前端前一律剥离原始 `inlinePlaylists`/`playlist`/`playlistHevc`/`playlistBaseUrl`、各画质项的 `playlist`/`playlistBaseUrl` 及 `hlsKey`/`decrypt` 字段，仅在内存中绑定当前源与请求作用域（LRU 有界且随清缓存/切线/切源/代理变更清空，绝不落盘或写入日志）；
  `headers` 仅白名单放行合法 `https://` `Referer`（不含控制字符、认证信息或本机/私网主机）、单行可打印 ASCII `User-Agent`（最多 256 字节）与合法 RFC 6454 `http(s)` `Origin`（不含路径、查询串、认证信息或本机/私网主机），`Cookie`、`Authorization` 与其他任意请求头都会被宿主剥离丢弃；有效头仅缓存在短生命周期有界表中供本流 `/hls`、`/seg` 代理附带，并在切换线路、代理或视频源时清空。
  **播放会话 Cookie**：如果取播放地址时还要建立会话，在同一次 `playback()` 里用 `host.fetch` 或 `host.fetchAsync` 发起原生 HTTPS 请求，等待成功响应后返回播放 URL 即可。宿主从业务源允许的响应中读取新下发的 `Set-Cookie`，仅在其协议、主机、端口及 Cookie 路径和有效期匹配时，供对应的媒体请求使用。主清单、子清单、分片和 Range 均适用；跨域 CDN、封面和其他播放不会借用此会话。不要把 Cookie 放进返回值、URL 或插件存储。仅在 `detail()` 中请求、读取浏览器 Cookie 或复用上次播放地址，均不会建立本次媒体会话。
  声明 `capabilities.playback.mp4` 提供 MP4 等直链时，上游建议支持标准 HTTP `Range` 请求以便拖动与分段加载；
  声明 `capabilities.playback.danmaku: true` 时，`PlayInfo` 可额外返回可选 `danmaku`：支持 `https://` 地址字符串、`{ url, headers?, format? }` 对象（`headers` 沿用同一白名单清洗）、`{ items }` 对象或非空弹幕条目数组；
  `capabilities.playback.subtitles` 为保留字段，当前客户端暂未消费外挂字幕。
  不要把本机代理地址、凭据或内部请求写入日志。

#### 核心对象最小返回示例

下面是客户端最常读取的 3 个核心返回结构示例（均须直接返回，不要再包一层站点原始 `{ code, data }` 信封）：

```json
// VideoCard（用于 home / category / search / related / userVideos / topic.videos 的 items 元素）
// 混排图文帖子时补充 "kind": "post"（缺省 "video"），且须声明 capabilities.posts: true 并实现 post({ id })
{
  "id": 10001,
  "kind": "video",
  "title": "影片标题",
  "cover": "https://img.example.com/cover.jpg",
  "description": "一句话简介",
  "tags": ["剧情", "2026"],
  "score": 8.6,
  "episode_count": 12,
  "total_episodes": 24,
  "hot": 12800,
  "like_count": 0,
  "collect_count": 0,
  "comment_count": 0,
  "is_finished": false,
  "is_original": 0
}
```

```json
// Detail（detail({ id }) 返回值；episodes[].ep_num 必须是 1 起始的正整数集号）
{
  "id": 10001,
  "title": "影片标题",
  "description": "完整简介",
  "cover": "https://img.example.com/cover.jpg",
  "tags": ["剧情", "2026"],
  "score": 8.6,
  "episode_count": 2,
  "total_episodes": 2,
  "episodes": [
    { "ep_num": 1, "title": "启程", "duration": 2700, "status": 1 },
    { "ep_num": 2, "title": "归途", "duration": 2680, "status": 1 }
  ],
  "counts": { "collect": 0, "comment": 0, "hot": 12800, "like": 0 },
  "author": { "id": 1, "name": "导演或来源名", "avatar": "" },
  "duration": 2700,
  "is_finished": true,
  "is_original": 0
}
```

```json
// PlayInfo（playback({ id, ep }) 返回值；video_url 必须是上游 https:// 地址）
{
  "id": 10001,
  "ep": 1,
  "title": "影片标题 第 1 集",
  "duration": 2700,
  "video_url": "https://cdn.example.com/10001/1/index.m3u8",
  "streams": { "main": "https://cdn.example.com/10001/1/index.m3u8" },
  "headers": { "Referer": "https://api.example.com/" }
}
```

#### 扩展对象最小返回示例

启用排行榜、标签、专题、评论或图文帖子能力时，按以下字段名直接返回（完整可选字段见 [前端契约类型](../../src/shared/api/types.ts)）：

```json
// RankItem（rank({ kind }) 的 items 元素；video_id 必须可直接传给 detail({ id })）
{
  "rank": 1,
  "video_id": 10001,
  "title": "影片标题",
  "cover": "https://img.example.com/cover.jpg",
  "tags": ["剧情"],
  "score": 8.6,
  "cate_name": "剧集",
  "episode_count": 12,
  "is_finished": false,
  "metric_label": "热度",
  "metric_value": 12800,
  "metrics": { "collect": 320, "comment": 45, "like": 890, "play": 12800 }
}
```

```json
// TagGroup（tags() 的 categories 元素；tagVideos 收到的 tag 为 TagItem.name）
{
  "id": 1,
  "name": "题材",
  "sort": 1,
  "tags": [
    { "id": 101, "name": "剧情", "slug": "drama", "video_count": 128 }
  ]
}
```

```json
// TopicDetail（topic({ slug, page, size }) 返回值）
{
  "topic": {
    "id": 501,
    "slug": "annual-picks",
    "title": "年度精选",
    "cover": "https://img.example.com/topic.jpg",
    "intro": "专题简介",
    "video_count": 20
  },
  "videos": {
    "items": [],
    "pagination": { "page": 1, "pages": 1, "size": 20, "total": 0 }
  }
}
```

```json
// CommentPage（comments({ id, ep, page, size }) 返回值）
{
  "ep": 1,
  "items": [
    {
      "id": 80001,
      "user_id": 1001,
      "nickname": "观众A",
      "avatar": "https://img.example.com/avatar.jpg",
      "avatar_color": "#4f46e5",
      "text": "这一集节奏很好",
      "time": "2026-12-09 12:00",
      "like_count": 12,
      "liked": false,
      "reply_count": 0,
      "reply_id": 0,
      "reply_list": []
    }
  ],
  "pagination": { "page": 1, "pages": 1, "size": 20, "total": 1 }
}
```

```json
// Post（posts() / post({ id }) 条目；带视频时填 video_url 或实现 postPlayback）
{
  "id": 20001,
  "title": "图文标题",
  "desc": "摘要",
  "content": "正文内容",
  "cover": "https://img.example.com/post.jpg",
  "tags": ["幕后"],
  "hot": 520,
  "author": { "id": 1, "name": "官方", "avatar": "" },
  "counts": { "like": 20, "comment": 3, "collect": 8, "hot": 520 },
  "created_at": "2026-12-09"
}
```

## 分类、标签、榜单与作者

这里的请求由已声明的能力或目录配置触发。未启用的功能可以不实现，已启用则要实现使用的整条链路。
例如，标准版 `catalog.rankings` 同时启用排行榜和搜索页热搜，不能只实现 `rank`；
`catalog.topics` 省略时，客户端按 `catalog.categories` 兼容旧包。

| 导出方法 | 输入 | 成功响应及使用条件 |
| --- | --- | --- |
| `category` | `{ cate, page, size, sort, order?, jsonOnly }` | `Page<VideoCard>`；`cate` 为频道或分类键，`sort` 是 `channel.sorts` 声明的频道内分类/排序键或 `null`，`jsonOnly` 为布尔值；源声明顶层 `catalog.sorts` 时，标准版频道页另通过可选 `order` 字段传入当前选中的列表排序 key（未声明该字段或由预览/TV 入口调用时省略 `order`）。 |
| `categories` | `{}` | `{ items: { id, name }[] }`；`id` 会作为 `category` 的 `cate` 传入，点选后进入已有频道页。未实现时宿主会标为 `supported: false`，标准版分类总览保持 manifest 频道不变；实现时与 `manifest.catalog.shortcuts` 去重，总分类数不超过 8 项时并入顶部快捷条，超过 8 项时在频道区块前另列「全部分类」展示溢出项。 |
| `originalVideos` | `{ cate, page, size, sort, jsonOnly }` | `Page<VideoCard>`；由使用独立原创视频入口的目录触发，不需要站点提供该入口时可省略。 |
| `topics` | `{}` | `{ items: TopicCard[] }`。 |
| `topic` | `{ slug, page, size, sort? }` | `{ topic: TopicCard, videos: Page<VideoCard>, related?: TopicCard[] }`；`slug` 来自专题列表。源声明顶层 `catalog.sorts` 时，专题详情页将当前选中项（含默认项）的 key 作为 `sort` 传入；未声明时省略 `sort`。 |
| `tags` | `{}` | `{ categories: TagGroup[] }`；若条目省略 `video_count`，标准版「全部标签」页会并发调用 `tagVideos(tag.name, 1, 1)` 探测非空标签，慢源建议填准 `video_count`。 |
| `hotTags` | `{}` | `{ items: { name, slug }[] }`；按源返回的顺序展示。 |
| `tagVideos` | `{ tag, page, size, sort }` | `Page<VideoCard>`；标准版标签页点击与空标签探测传入的 `tag` 均为 **`TagItem.name`**（显示名，不是 `id` 或 `slug`）；`sort` 可为 `"latest"`、`"hot"`、`null`，或源声明的顶层 `catalog.sorts` 中任一 key（声明时标准版标签页在排序菜单中显示声明的选项，选中后把该 key 作为 `sort` 传入）。 |
| `rank` | `{ kind }` | `{ type, items: RankItem[] }`；`kind` 为 `"hot"`、`"recommend"` 或 `"potential"`；建议每项补齐 `metrics`。 |
| `searchHot` | `{}` | `{ items: { video_id, title, plays }[] }`；`plays` 为展示文本。 |
| `related` | `{ id }` | `{ items: VideoCard[] }`；`detail.related` 启用时在影片详情链路使用。 |
| `popularAuthors` | `{ page, size, sort? }` | `{ items: UserProfile[], pagination? }`；作者目录分页应提供 `pagination`，单页列表可以省略。未实现时宿主会标为 `supported: false`。源声明 `catalog.authorSorts` 时宿主传入其默认 key 作为 `sort` 并保持源返回顺序（不渲染排序菜单）；未声明时省略 `sort`，作者目录保持客户端按粉丝数排序。 |
| `user` | `{ id }` | `UserProfile`；返回作者资料。 |
| `userStats` | `{ id }` | `{ user_id, like_count, following, followers, video_count, post_count }`。 |
| `userVideos` | `{ id, page, size, sort? }` | `Page<VideoCard>`。源声明顶层 `catalog.sorts` 时，作者主页将当前选中项（含默认项）的 key 作为 `sort` 传入；未声明时省略 `sort`。 |

参见 [TopicCard、TagGroup、RankItem 与 UserProfile](../../src/shared/api/types.ts)：
专题卡片至少给 `id`、`slug`、`title` 和 `cover`；标签组含 `name` 和 `tags`；
榜单中的 `video_id` 必须与详情 ID 一致，不是榜单排行号。
宿主在委托 `topic`、`postTag`、`popularAuthors` 与 `accountHistory` 前会自动把 `page` 夹紧至 `>= 1`、`size` 夹紧至 `1～100`。

## 帖子与评论

声明 `posts` 才会启用图文入口；帖子视频可来自详情的 `video_url`，也可由 `postPlayback`
给出分段。评论的入口还受 `detail.comments` 控制。没有上游评论功能就不启用该能力。

| 导出方法 | 输入 | 成功响应 |
| --- | --- | --- |
| `posts` | `{ page, size, sort }` | `Page<Post>`；`sort` 可为 `null`。 |
| `post` | `{ id }` | `Post`；详情可附 `content`、`video_url`。 |
| `postPlayback` | `{ id }` | `{ mode?, videos?: { index, url }[] }`；有独立播放请求时提供，上游分段使用稳定的数值 `index`。 |
| `postCategories` | `{}` | `{ items: PostCategory[] }`；有帖子分类时提供。 |
| `postCategory` | `{ route, page, size, sort }` | `Page<Post>`；`route` 为分类路由或声明的频道键，`sort` 可为 `null`。 |
| `postTag` | `{ tag, page, size }` | `Page<Post>`；按标签获取帖子。 |
| `comments` | `{ id, ep, page, size }` | `CommentPage`；影片评论。 |
| `postComments` | `{ id, page, size }` | `CommentPage`；帖子评论。 |
| `commentSend` | `{ id, ep, text, replyId }` | 需要登录；`replyId` 可为 `null`。成功响应无固定业务字段，失败抛错。 |

`CommentPage` 为 `{ ep, items: Comment[], pagination, revision?, reset? }`。
帖子、分类和评论条目的完整字段见 [前端契约类型](../../src/shared/api/types.ts)。

## 账号与互动

只在上游已有账号体系时声明 `account`（制作或升级源时须同步排查第 2 集及以上分集、评论或互动是否存在登录门槛，切勿因第 1 集免费而误判无需登录）。宿主管理凭据绑定的线路和会话代次；普通输入对象不附
`expectedUserId`、`expectedOrigin`，这些是客户端与宿主间的参数，不是插件方法入参。
HGhubX 客户端内置默认注册表单仅要求输入一次密码；若上游注册需要**确认密码（输入两次）**、邮箱/短信验证码、图形验证码或特定密码长度限制，须在源清单 [`manifest.account`](host.md#包与清单) 的 `register.fields` 中如实声明（确认密码使用 `confirmOf` 指向主密码字段），若无需确认密码则保持单次密码字段即可，不开放注册时显式设 `register.enabled: false`。
需登录的插件调用从 [`host.auth`](host.md) 获取宿主允许的凭据；不要另存一份、不写入日志，
也不要通过任意扩展线路或外部域名转发凭据。若上游站点采用普通表单 Cookie 会话（例如 `HttpOnly` `Set-Cookie`），
可在 `login`/`register` 中从 `res.cookies` 或 `res.cookieHeader` 读取会话值并作为 `token` 返回给宿主 `SessionStore`，
后续受鉴权请求从 `host.auth.token` 取回并通过 `host.fetch({ ..., cookies })` 显式附带（切勿写入 `host.storage`）。
若站点依赖第三方 OAuth、浏览器登录或站点级访问 Cookie 而无法经表单直登，插件无需在报错里指引用户翻找设置菜单，直接抛出 `new Error("SRC_COOKIE_REQUIRED: <简短原因>")` 即可；用户经应用内浏览器获取、手动导入或局域网同步的站点 Cookie 会自动按源持久化，并由宿主自动注入授权 `origins` 的 `host.fetch` / `host.fetchAsync` 请求。

| 导出方法 | 输入 | 成功响应 |
| --- | --- | --- |
| `login` | `{ username, password, fields?, challenges?, ... }` | `{ token, user, interactions? }`；`user.id` 必须是正整数。未声明 `manifest.account` 时仅传 `{ username, password }`；声明自定义字段时同时平铺字段键、回填顶层 `username`/`password`（及存在 `email` 字段时的 `email`），并附 `fields` 与可选 `challenges`（单次载荷上限 4 KiB）。 |
| `register` | `{ username, password, email, fields?, challenges?, ... }` | 同 `login`，`email` 可能是空字符串；自定义字段透传与回填约定同 `login`。 |
| `authSendCode` | `{ mode, field, target, purpose?, fields, challenges? }` | 可选；发送邮箱或短信验证码时调用。前端与宿主均自动剔除密码字段；返回 `{ ok?, cooldownSecs?, message? }`，`cooldownSecs` 夹紧至 10～600 秒（缺省采用字段声明或 60 秒）；失败直接抛错。 |
| `authCaptcha` | `{ mode, field, purpose? }` | 可选；拉取或刷新图形验证码时调用。返回 `{ challengeId?, image, expiresInSecs? }`，宿主严格校验 `image` 须为 `data:image/(png\|jpeg\|jpg\|webp\|gif);base64,...` 且不超过 256 KiB（拒绝 `svg+xml` 与外链），`challengeId` 不超过 256 字节且不含控制字符。 |
| `logout` | `{}` | 宿主尝试调用后清理当前会话，不读取插件返回值。 |
| `me` | `{}` | `{ user, interactions? }`；无须返回 token。 |
| `accountHistory` | `{ page, size }` | `Page<HistoryItem>`，四个分页字段必须有效。行结构为 `{ id, video_id, target_type: "video", last_ep, updated_at }`；`id` 是历史记录行 ID，不是影片 ID。 |
| `accountHistoryRecord` | `{ videoId, ep }` | 记录观看集号，成功响应无固定业务字段。 |
| `accountHistoryDelete` | `{ ids }` | 删除历史记录行；`ids` 为 1～200 个正整数，使用记录行 ID。成功响应无固定业务字段。 |
| `following` | `{ page, size }` | `Page<VideoCard>`；关注账号的视频列表。 |
| `like` | `{ id, ep, on }` | 设置视频点赞状态，成功响应无固定业务字段。 |
| `collect` | `{ id, on }` | 设置视频收藏状态，成功响应无固定业务字段。 |
| `follow` | `{ uid, on }` | 设置作者关注状态，成功响应无固定业务字段。 |
| `postLike` | `{ id, on }` | 设置帖子点赞状态，成功响应无固定业务字段。 |
| `postCollect` | `{ id, on }` | 设置帖子收藏状态，成功响应无固定业务字段。 |

账号资料优先按表中的 `user` 对象返回，宿主也兼容资料字段直接放在根对象。
`interactions` 可包含 `favorite_video_ids`、`like_video_ids`、`follow_user_ids`、
`like_video_episodes`、`favorite_post_ids`、`like_post_ids`。
缺字段表示没有取得状态，不是已查到空数组；如果没有读到收藏，不要返回 `favorite_video_ids: []`。
若上游账号体系不包含云端收藏、观看历史、关注或个人主页，可在 `manifest.account.features` 中将对应项（`favorites`/`history`/`following`/`profile`，均默认 `true`）显式设为 `false`：客户端会自动隐藏不支持的入口，并在关闭云端收藏/历史时仅保留本机账号记录而不误报缺少远端数据。
互动是把状态设为 `on`，不是无条件翻转；失败抛错，避免客户端把失败当成状态已提交。

## 线路

| 导出方法 | 输入 | 成功响应及约定 |
| --- | --- | --- |
| `discoverMirrors` | `{}` | `{ items: { url, name? }[], source?, script?, errors? }`；提供镜像的 HTTPS origin。宿主去重并取最多 20 条，有效结果记入当前源可信镜像集合（最多 256 条，自动纳入 `host.fetch` 白名单与跨镜像会话信任），勿返回用户自定义地址或媒体地址。 |
| `probeLine` | `{ baseUrl }` | `{ ok: true }` 或有效的 `Page<VideoCard>`，表示候选线路的业务服务可达；探测未通过应返回失败或抛错。常规探测时限 6 秒（主线路自动选线首探 3 秒），宿主给这次调用设置候选 `host.info.baseUrl`，不传账号凭据。 |

固定线路由 `manifest.network.origins` 声明；`lines` 控制线路入口。没有实现 `probeLine`
时，宿主使用候选线路调用 `home({ page: 1, size: 1 })`，因此仅凭站点首页能打开不能证明
视频接口可用。镜像发布地址、API 线路和媒体地址的职责见 [上游线路](../subsystems/upstream-lines.md)。

## 事实来源

- [Feed、搜索和帖子委托](../../src-tauri/src/api/feed.rs) · [详情与播放委托](../../src-tauri/src/api/video.rs) ·
  [作者目录](../../src-tauri/src/authors.rs)。
- [账号委托与归一化](../../src-tauri/src/api/account.rs) · [插件认证载荷与验证码校验](../../src-tauri/src/source/auth.rs) · [互动委托](../../src-tauri/src/api/interact.rs)。
- [镜像发现](../../src-tauri/src/lines/mirror.rs) · [线路探测](../../src-tauri/src/lines/probe.rs)。
- [脚本加载与执行](../../src-tauri/src/source/runtime.rs) · [能力声明校验](../../src-tauri/src/source/manifest.rs) ·
  [前端接口](../../src/shared/api/api.ts)。
