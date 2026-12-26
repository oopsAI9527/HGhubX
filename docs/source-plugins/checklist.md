# 视频源开发流程与验收清单

[插件开发入口](README.md) · [制源教训库](lessons.md) · [插件方法参考](methods.md) · [包格式与宿主接口](host.md) · [v1 类型声明](../../sdk/source-plugin/v1/index.d.ts)

## 快速执行卡

先选路径，再写代码。**交付的是单个 v1 JSON 源包，不是修改后的客户端。** 不把具体站点、凭据或账号数据写进客户端仓库。

| 任务 | 先做什么 | 交付前核对 |
| --- | --- | --- |
| 第一次制源 | [复制离线示例](README.md#1-从离线示例开始)，认清目录、清单和成品 | 离线目录可浏览，不宣称具备播放能力 |
| 新建联网源 | 读[制源教训库](lessons.md)，按步骤 1 核实数据，步骤 2 替换示例字段 | 步骤 3 验收与打包，再在目标端导入 |
| 修复已有源 | 保留原包，先复现具体失败，区分网络、账号、单集和列表解析问题 | 原 ID 增版覆盖，检查历史、收藏和旧线路 |
| 多季或无编号续作 | [两季示例与识别规则](series.md)，核对本季 ID、组号、季号和集号 | 分别检查选季、续播和末集提示 |
| 纯图文或混排 | 查看[方法参考](methods.md)，按内容声明 `posts` 和 `kind` | 帖子能直开，不伪造视频分集 |

### 步骤 1：准备 SDK，核实数据来源

已有 HGhubX 仓库可直接使用其 `scripts/`，以下示例假设仓库位于 `/tmp/hghubx-sdk`，源目录与成品放在仓库外。首次准备时执行：

```sh
git clone --depth 1 https://github.com/zxsos/HGhubX.git /tmp/hghubx-sdk
```

已有副本先确认版本；需要更新时在干净的主分支运行 `git -C /tmp/hghubx-sdk pull --ff-only`，失败时先排查，不静默沿用旧契约。离线示例跳过联网步骤。联网源先核对获准使用的接口、站点说明和样本；仅在有权测试的目标上使用仓库工具，报告只是线索，不能替代逐项核实。需要自动报告时见[预检与打包命令](README.md#3-预检打包和导入)中的 `probe-site.mjs`。遇到要求人工验证的页面，转到配方 7。

### 逐模块核对

对照下表记录每项是否支持、如何验证、缺少什么。能力开关、导出方法和实际可用范围必须一致。仅实现部分能力时明确说明缺口，不用占位数据伪装成功。

| 模块 | 核对内容 |
| :--- | :--- |
| **首页功能**（`home` / `shortcuts`） | 锁定正文列表主容器与独立卡片节点（禁整页裸抓 `<a>`、禁误取作者头像当封面）；完整提取标题、缩略图 `cover`（优先 `srcset`）+ `cover_fallbacks`、简介、标签、集数、热度、评分、完结态；按海报比例设置 `media.coverAspect`（竖版短剧填 `"portrait"`）；核实第 1/2 页真实分页参数且越界返空；站点首页有「最新/热门/推荐」等分区时配齐 `manifest.catalog.shortcuts` |
| **搜索功能**（`search`） | 接入真实搜索接口/页面并核实**搜索第 2 页真实分页路径**（禁硬猜 `?page=`）；固定回传 `keyword: q`，空词或 0 命中严格返 `items: [], pages: 0, total: 0`；限定搜索结果主容器（排除底部猜你喜欢/热榜），避免仅按标题子串误杀标签/演员命中；开 `posts: true` 时同步处理 `kind: "post"`（纯图文源默认接收 `kind: "post"`，混合站在 `kind: "video"` 或各列表混排帖子须加 `kind: "post"`）；仅支持精确编号时在 `manifest.description` 明示 |
| **分类体系**（`catalog.categories`） | 站点有频道/分区/剧种时**必须开启**并接入全部主要频道（不得只配 1～2 个敷衍）：成对声明非空 `manifest.catalog.channels`（含频道内二级分类 `sorts`），有动态全部分类接口另实现 `categories()`；支持列表排序（最新/最热/评分）时在顶层声明 `manifest.catalog.sorts` 并在 `category({ cate, page, size, sort, order })` 同时正确消费 `sort` 与 `order`；多频道实测返回各自真实数据 |
| **标签体系**（`catalog.tags` 与 `tags` 字段） | 站点有标签页/按标签筛选时**必须开启**并做全 `tags()`、`hotTags()`、`tagVideos({ tag, page, size, sort })` 三件套（含翻页与顶层 `catalog.sorts`）；注意客户端传给 `tagVideos` 的 `tag` 是 **`TagItem.name`（显示名）而非 `slug`/`id`**，脚本须维护名称到上游参数的映射；`tags()` 建议填准 `video_count`；同时确保列表卡片与 `detail()` 的 `tags` 真实提取非空 |
| **详情与多集播放**（`detail` / `playback`） | 详情元数据（简介、标签、完结态、作者、计数）限定在详情主区域提取并剥离「剧情简介：」等前缀；`episodes[].ep_num` 为 1 起始真实集号（纯图文源无需声明 `detail.episodes`/`playback`，直接声明 `search: true` + `posts: true` 并导出 `post({ id })`，严禁为纯图文贴造假集）；`playback({ id, ep })` 按真实 `ep` 定位且越界 `ep` 必须 `throw`，**实测第 1 集与第 2+ 集**，`capabilities.playback` 开关覆盖全部真实流格式；扩展能力（专题 `topics`、榜单 `rank`+`searchHot` 按 `kind` 映射、相关 `related`、评论 `comments`/`commentSend`、作者、图文 `posts`）站点有就按[参考 A](#参考-a能力声明与导出方法-11-对照表)补全 |
| **多季和标题** | 卡片和详情都映射同一字符串 `series_id`，已知季号用正整数 `season`。有可靠清单时在详情返回 `seasons: VideoCard[]`；每季仍有独立 ID、集表和进度。标题无编号不要猜。详见[两季示例](series.md)。 |
| **专题和作者** | 顶层 `catalog.sorts` 对应 `topic`、`userVideos` 的 `sort`，频道页则传 `order`。作者目录的 `popularAuthors` 用 `catalog.authorSorts` 的默认项，不要混同作者作品排序。见[清单配置](host.md)。 |
| **是否需要登录与注册细节**（`account` / `manifest.account`） | 必须实查**第 2 集及以上**、高清画质、评论、收藏/历史是否需登录（勿因第 1 集免费就误判无需登录）；站点开放登录/注册且可解锁内容时开启 `account: true` 并按真实页面声明 `manifest.account`：① 登录标识（用户名/邮箱/手机号）与密码长度规则（`minLength`/`maxLength`/`hint`）；② **注册确认密码（输入两次）**：HGhubX 软件默认注册页**只需输入一次密码**，若站点注册需要输入两次确认密码，**必须在源清单 `manifest.account.register.fields` 中通过 `confirmOf` 声明确认密码字段**，若不需要输入两次则保持单次密码字段即可，不开放注册设 `register.enabled: false`；③ 核实邮箱/短信验证码（`type: "code"` + `authSendCode`）、图形验证码（`type: "captcha"` + `authCaptcha`）及邀请码等字段；④ 按实有云端能力设置 `manifest.account.features`（`favorites`/`history`/`following`/`profile`）；⑤ 凭据一律走宿主 `SessionStore`（`host.auth.token`），禁写 `host.storage`，并按[配方 6](#配方-6cookie-会话登录站点交由宿主-sessionstore-托管)完成真实端到端闭环验收 |

### 步骤 2：同时写入 `./mysource/manifest.json` 与 `./mysource/source.js`

**标准 `manifest.json` 骨架（纯 JSON 无注释；按步骤 1.5 盘点结果与探站实测替换 `network`、`media`、`catalog` 与 `account`，站点实际支持的能力均须设为 `true`；仅真正单流无分类站点才设 `categories: false` 并删去 `catalog` 块）**

```json
{
  "schemaVersion": 1, "id": "com.example.mysite", "name": "示例站点", "version": "1.0.0", "apiVersion": "1",
  "description": "一句话准确说明实际已接入的频道、搜索与能力", "author": "你的署名",
  "runtime": { "kind": "quickjs", "entry": "source.js" },
  "network": { "origins": ["https://api.example.com"], "mediaOrigins": ["https://*.cdn.example.com"], "publishOrigins": [] },
  "capabilities": {
    "home": true, "search": true,
    "catalog": { "categories": true, "topics": false, "tags": false, "rankings": false, "authors": false },
    "detail": { "episodes": true, "related": false, "comments": false },
    "playback": { "hls": true, "mp4": false, "subtitles": false },
    "posts": false, "account": false, "lines": false
  },
  "catalog": { "channels": [{ "id": "1", "label": "推荐" }, { "id": "2", "label": "最新" }] },
  "media": { "coverAspect": "auto" }
}
```

**QuickJS 视频源骨架**。下例假定接口直接返回安全整数视频 ID、真实作者 ID 和名称、分集和播放信息；路径、分页、业务错误和字段均需按真实响应调整。只为已经确认是单集的内容构造单集表。若上游会把非法集号重定向到首集，还要在请求播放前核对实际集表。脚本用 `module.exports` 导出方法，网络请求优先用 `host.fetchAsync`，不要调用浏览器或 Node 专属 API。

```js
"use strict";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

function getBaseUrl() {
  var fb = (host.info && Array.isArray(host.info.origins) && host.info.origins[0]) || "https://api.example.com";
  return String((host.info && host.info.baseUrl) || fb).replace(/\/+$/, "");
}
function absHttpsUrl(raw) {
  var s = String(raw || "").trim();
  if (!s) return "";
  if (s.indexOf("//") === 0) return "https:" + s;
  return s.charAt(0) === "/" ? getBaseUrl() + s : s.replace(/^http:\/\//i, "https://");
}
function splitCover(raw) {
  var s = String(raw || "").trim(), idx = s.indexOf("#");
  if (idx === -1) return { cover: absHttpsUrl(s), fallbacks: [] };
  var fb = [];
  if (s.slice(idx + 1, idx + 4) === "fb=") { try { fb.push(absHttpsUrl(decodeURIComponent(s.slice(idx + 4)))); } catch (e) {} }
  return { cover: absHttpsUrl(s.slice(0, idx)), fallbacks: fb.filter(Boolean) };
}
function toInt(v, d) { var n = parseInt(v, 10); return isNaN(n) ? (d || 0) : n; }
function makeUserError(msg) { var e = new Error(String(msg)); e.code = "APP_ERROR"; return e; }
function fetchJsonAsync(path) {
  return host.fetchAsync({
    url: getBaseUrl() + path, method: "GET", timeoutMs: 10000,
    headers: { "User-Agent": UA, "Accept": "application/json", "Referer": getBaseUrl() + "/" }
  }).then(function (res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    var j; try { j = JSON.parse(String(res.text || "{}")); } catch (e) { throw new Error("上游返回非有效 JSON"); }
    if (j && j.status === 0) throw makeUserError(j.msg || "上游业务失败");
    return j;
  });
}
// 示例假定上游使用相同字段名，且组号已无损解析为字符串。
function addSeries(target, row) {
  if (typeof row.series_id === "string" && row.series_id.trim()) target.series_id = row.series_id.trim();
  if (Number.isSafeInteger(row.season) && row.season > 0) target.season = row.season;
}
function readAuthor(row) {
  var id = Number(row.author_id || (row.author && row.author.id));
  var name = typeof row.author === "string" ? row.author : (row.author && row.author.name);
  if (!Number.isSafeInteger(id) || id <= 0 || typeof name !== "string" || !name.trim()) return null;
  return { id: id, name: name.trim() };
}
function mapCard(r) {
  var id = Number(r && (r.id || r.vod_id));
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  var c = splitCover(r.cover || r.cover_full || r.pic), eps = Math.max(1, toInt(r.episode_count, 1));
  var item = {
    id: id, title: String(r.title || r.name || "").trim() || String(id), cover: c.cover,
    description: String(r.description || "").trim(),
    tags: Array.isArray(r.tags) ? r.tags.map(String).filter(Boolean).slice(0, 6) : [],
    score: Number(r.score) || 0, episode_count: eps, total_episodes: Math.max(eps, toInt(r.total_episodes, eps)),
    hot: toInt(r.hot), like_count: toInt(r.like_count), collect_count: toInt(r.collect_count),
    comment_count: toInt(r.comment_count), is_finished: Boolean(r.is_finished), is_original: toInt(r.is_original)
  };
  if (c.fallbacks.length) item.cover_fallbacks = c.fallbacks;
  var author = readAuthor(r);
  if (author) item.author = author;
  addSeries(item, r);
  return item;
}
function buildPage(res, page, size) {
  var d = res.data || res, raw = Array.isArray(d.items) ? d.items : (Array.isArray(d.list) ? d.list : []);
  var items = raw.map(mapCard).filter(Boolean), pg = d.pagination || d;
  var total = Math.max(toInt(pg.total), items.length);
  var pages = toInt(pg.pages || pg.pagecount) || (total > 0 ? Math.ceil(total / size) : 0);
  if (pages > 0 && page > pages) items = [];
  return { items: items, pagination: { page: page, pages: pages, size: size, total: total } };
}
module.exports = {
  init: function () { return { ok: true }; },
  home: function (input) {
    var page = Math.max(1, toInt(input && input.page, 1)), size = Math.min(40, Math.max(1, toInt(input && input.size, 20)));
    return fetchJsonAsync("/api/videos?page=" + page + "&size=" + size).then(function (r) { return buildPage(r, page, size); });
  },
  search: function (input) {
    var q = String((input && input.q) || "").trim();
    var page = Math.max(1, toInt(input && input.page, 1)), size = Math.min(40, Math.max(1, toInt(input && input.size, 20)));
    if (!q) return { keyword: "", items: [], pagination: { page: 1, pages: 0, size: size, total: 0 } };
    return fetchJsonAsync("/api/search?q=" + encodeURIComponent(q) + "&page=" + page + "&size=" + size).then(function (r) {
      var p = buildPage(r, page, size);
      return { keyword: q, items: p.items, pagination: p.pagination };
    });
  },
  category: function (input) {
    var cate = String((input && input.cate) || "1").trim();
    var page = Math.max(1, toInt(input && input.page, 1)), size = Math.min(40, Math.max(1, toInt(input && input.size, 20)));
    return fetchJsonAsync("/api/videos?cate=" + encodeURIComponent(cate) + "&page=" + page + "&size=" + size).then(function (r) { return buildPage(r, page, size); });
  },
  detail: function (input) {
    var id = Number(input && input.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw makeUserError("无效影片编号");
    return fetchJsonAsync("/api/videos/" + id).then(function (res) {
      var d = res.data || res;
      if (!d || Array.isArray(d) || Number(d.id || d.vod_id) !== id) throw makeUserError("未找到该影片");
      var c = splitCover(d.cover || d.cover_full || d.pic), counts = d.counts || {};
      var seen = new Set();
      var eps = (Array.isArray(d.episodes) ? d.episodes : []).map(function (e) {
        var n = Number(e.ep_num);
        if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) throw makeUserError("分集编号无效或重复");
        seen.add(n);
        return { ep_num: n, title: String(e.title || "").trim(), duration: Math.max(0, toInt(e.duration)), status: 1 };
      });
      if (!eps.length) throw makeUserError("未取得有效集表");
      var author = readAuthor(d);
      if (!author) throw makeUserError("请核对详情作者字段映射");
      var out = {
        id: id, title: String(d.title || "").trim() || String(id), description: String(d.description || "").trim(), cover: c.cover,
        tags: Array.isArray(d.tags) ? d.tags.map(String).filter(Boolean).slice(0, 6) : [], score: Number(d.score) || 0,
        episode_count: eps.length, total_episodes: Math.max(eps.length, toInt(d.total_episodes, eps.length)), episodes: eps,
        counts: { like: toInt(counts.like), collect: toInt(counts.collect), comment: toInt(counts.comment), hot: toInt(counts.hot) },
        author: author,
        duration: Math.max(0, toInt(d.duration, eps[0] ? eps[0].duration : 0)),
        is_finished: Boolean(d.is_finished), is_original: toInt(d.is_original)
      };
      addSeries(out, d);
      if (Array.isArray(d.seasons)) out.seasons = d.seasons.map(mapCard).filter(Boolean);
      if (c.fallbacks.length) out.cover_fallbacks = c.fallbacks;
      return out;
    });
  },
  playback: function (input) {
    var id = Number(input && input.id), ep = Number(input && input.ep);
    if (!Number.isSafeInteger(ep) || ep <= 0) throw makeUserError("无效集号");
    if (!Number.isSafeInteger(id) || id <= 0) throw makeUserError("无效影片编号");
    return fetchJsonAsync("/api/videos/" + id + "/play?ep=" + ep).then(function (res) {
      var d = res.data || res, url = absHttpsUrl(d && (d.video_url || d.url || d.play_url));
      if (d && d.ep != null && Number(d.ep) !== ep) throw makeUserError("返回集号与请求不符");
      if (!/^https:\/\//i.test(url)) throw makeUserError("未找到可用的播放地址");
      var out = { id: id, ep: ep, title: String((d && d.title) || ("第 " + ep + " 集")), duration: Math.max(0, toInt(d && d.duration)), video_url: url, streams: { main: url } };
      var hevc = absHttpsUrl(d && d.video_url_hevc);
      if (/^https:\/\//i.test(hevc)) { out.video_url_hevc = hevc; out.streams.hevc = hevc; }
      return out;
    });
  }
};
```

### 步骤 3：验收、打包和客户端复核

```sh
node /tmp/hghubx-sdk/scripts/pack-source.mjs ./mysource --check
node /tmp/hghubx-sdk/scripts/verify-source.mjs ./mysource --search "替换成能命中的词" --pack ./out
# 改为本次实际生成的文件名
node /tmp/hghubx-sdk/scripts/pack-source.mjs --check-package ./out/com.example.mysite-v1.0.0.json
```

1. `--check` 只做离线预检。确认源是自己编写或已审阅的代码后再运行 `verify-source.mjs`；联网源会请求上游。Node 模拟宿主不是客户端 QuickJS，也不提供真机 WebView。
2. `--pack` 会生成 `<源ID>-v<版本>.json` 和 `.share.txt`，回读比对脚本内容。使用新输出目录或核对本次退出状态，避免误发上次遗留的成品。若要签名，按[打包说明](README.md#3-预检打包和导入)另行签发，再对最终文件执行 `--check-package`。
3. 退出码为 0 也可能有 `[WARN]`。逐条处理重复分页、无结果返回热榜、两集同链等警告。`--skip-media`、`--skip-extended` 只适合定位问题，跳过的项目要写成未验。需要用户在客户端完成交互的源，按配方 7 单独记录。
4. 在目标客户端导入成品，核对预览中的作者、ID、域名、版本和签名，测试首次安装与覆盖更新。能打包、能导入、能播放、已上架是四个不同结果。

> [!IMPORTANT]
> **分流路标：按站点形态查阅配方**
> - **有导航分类 / 频道 / 榜单的站点（默认必接）**：若探站第 `[1]`/`[2]` 节发现了导航分类、频道栏、MacCMS `class` 或分类接口，**必须启用 `catalog.categories: true`、配齐 `manifest.catalog.channels` 并实现 `category()`**（有全量分类接口还可补可选 `categories()`）；若站点明显提供热门/榜单、标签或相关推荐，顺手查阅[参考 A](#参考-a能力声明与导出方法-11-对照表)一并接入，不能只实现首页和搜索却声明其他能力，且 `description` 须与实际开启的能力一致。
> - **`REST_JSON`** → **按本卡骨架直接编码**（同步接入实测分类频道）。
> - **`MacCMS_JSON`** → **仅续读「[配方 1：MacCMS v10](#配方-1maccms-v10-json-接口与选集解析)」**。
> - **`SSR_HTML`** → **仅续读「[配方 2：SSR HTML](#配方-2ssr-html-网页解析hosthtmlquery)」**，勿猜 JSON 接口。
> - **`WAF_BLOCKED`** → **立刻停手，禁猜接口或绕过**；仅续读「[配方 7：CF/人机验证](#配方-7cloudflare--人机验证站点networkmode-browser)」。
> - **多集源第 2 集起需登录**：多集源务必顺手探活 `ep >= 2`（别只验第 1 集试看）；若第 2 集起报 `401` / `need_login` 且站点开放登录或注册，**严禁置 `account: false` 交付只能看第 1 集的半成品**，须转读「[配方 6：Cookie 会话登录站点](#配方-6cookie-会话登录站点交由宿主-sessionstore-托管)」接入 `account: true` 与 `manifest.account` 并实测解锁受限集（仅免费登录仍无法观看的纯付费 VIP/金币墙才保持 `account: false` 并抛清晰付费提示）。
> - **修复 / 升级旧源**：保留原 `manifest.id` 不变（原地更新保留点赞），按三段 semver 递增 `manifest.version`；签名源须由原签发方重新签名，不把去掉签名当作等价更新；仅重探失效接口/域名最小化修复，仍按步骤 3 全绿打包交付（报错查阅[参考 C](#参考-c常见验收报错排障表)）。
> - 仅当扩展能力、字符串 ID、账号或报错时跳读下方目录。

---

## 按需速查目录

- [制源教训库（抓取前必看，发现新坑必须追加）](lessons.md)
- [参考 A：能力声明与导出方法 1:1 对照表](#参考-a能力声明与导出方法-11-对照表)
- [参考 B：QuickJS 禁用 API 与替代速查表](#参考-bquickjs-禁用-api-与替代速查表)
- [参考 C：常见验收报错排障表](#参考-c常见验收报错排障表)
- [参考 D：常用实战代码配方](#参考-d常用实战代码配方)
- [参考 E：交付前自检清单](#参考-e交付前自检清单)

---

## 参考 A：能力声明与导出方法 1:1 对照表

在 `manifest.capabilities` 中把某项设为 `true` 时，必须补齐对应全部方法；拿不到真实数据时一律保持 `false`。

| `manifest.capabilities` 开关 | 必选导出方法 | 最容易写错的点 |
| :--- | :--- | :--- |
| `home: true` | `home({ page, size })` | 客户端「检测」默认调它，第 1 页必须返回 ≥ 1 条；翻页越界须返回 `items: []` |
| `search: true` | `search({ q, page, size, kind })` | 必须回传 `keyword: q`；纯图文源默认接收 `kind: "post"`；混合站若在视频结果混排帖子须标注 `kind: "post"` 并启用 `posts: true`；仅当上游乱码词兜底吐热榜时加本地过滤，避免误杀演员/别名命中 |
| `detail.episodes: true` | `detail({ id })` | 仅在线视频源必选（纯图文源可省略）；`episodes[].ep_num` 是从 1 起始的正整数集号；未知 ID 必须 `throw`，禁回退第 1 条 |
| `playback.hls`/`mp4`/`flv: true` | `playback({ id, ep })` | 仅在线视频源必选（纯图文源可省略）；按真实集号 `ep` 定位，越界集号必须 `throw` 禁静默夹紧；返回上游原始 `https://` 地址且 `hls`/`mp4`/`flv` 开关与实际流格式一致，禁拼 `/hls` 本地前缀 |
| `catalog.categories: true` | `category({ cate, page, size, sort, order?, jsonOnly })`（可选 `categories()`） | 须在 `manifest.catalog.channels` 声明频道列表 `[{ id, label, icon? }]`（满足 `verify-source.mjs` 校验与频道展示）；另可实现可选 `categories()` 返回 `{ items: { id, name }[] }`，在标准版分类总览顶部额外展示「全部分类」；`category()` 只返回 `{ items, pagination }`；不支持专题须显式写 `"topics": false` |
| `catalog.topics: true` | `topics()`、`topic({ slug, page, size })` | `TopicCard` 须有 `id`、`slug`、`title`、`cover`；`topic()` 返回 `{ topic, videos }` |
| `catalog.tags: true` | `tags()`、`hotTags()`、`tagVideos({ tag, page, size, sort })` | `tagVideos` 收到的 `tag` 是 `TagItem.name`（显示名）而非 `slug`；`tags()` 建议填准 `video_count` |
| `catalog.rankings: true` | `rank({ kind })`、`searchHot()` | 两个方法缺一不可；`rank({ kind })` 须按 `kind` 映射对应榜单/排序（禁忽略 `kind` 返同一列表）；条目影片编号字段是 `video_id`（不是 `id` 或排名序号） |
| `catalog.authors: true` | `popularAuthors()`、`user()`、`userStats()`、`userVideos()` | 作者主页与列表均使用稳定正整数作者 ID |
| `detail.related: true` | `related({ id })` | 返回 `{ items: VideoCard[] }`，去重并排除失效条目 |
| `detail.comments: true` | `comments({ id, ep, page, size })`（有 `posts` 时补 `postComments`） | 返回 `{ ep, items, pagination }`；评论时间字段是 `time`，头像字段是 `avatar` |
| `posts: true` | `posts()`、`post()`（按需补分类/标签/播放方法） | 同步在 `search` 中处理 `kind: "post"`；列表/搜索混排帖子时为条目加 `kind: "post"`；纯图文源仅需 `search: true` + `posts: true` |
| `account: true` | `login()`、`logout()`、`me()` 与实际支持的互动/历史方法 | 多集源第 2 集起仅需登录即可解锁时必须启用本能力并声明 `manifest.account`；登录态交由宿主 `SessionStore`（`host.auth.token`），禁存 `host.storage` |
| `lines: true` | `discoverMirrors()`、`probeLine({ baseUrl })` | `discoverMirrors` 只返回业务镜像 HTTPS origin，不返回媒体 CDN |

### 稳定正整数 ID 选型（冷沙箱直开必查）

| 上游标识形态 | 推荐方案 | 示例 |
| :--- | :--- | :--- |
| 纯正整数（≤ 15 位） | 直接转 `Number`，零存储 | `123456` → `123456` |
| 多源聚合「源代号 + 正整数」 | 固定源编号表双射编码，零存储 | `sourceCode * 1e9 + vodId`（`Math.floor(id / 1e9)` 还原源，`id % 1e9` 还原原 ID） |
| 仅字符串 slug / UUID | 确定性 52-bit 哈希 + 4 桶 × 250 条持久化映射（见配方 3） | 绝不每条影片单占一键（`host.storage` 限 64 键、每值 32 KiB） |

---

## 参考 B：QuickJS 禁用 API 与替代速查表

HGhubX 插件运行在纯净 QuickJS ECMAScript 沙箱中（非 Node.js、非浏览器）。下表左侧写法一律禁止出现在 `source.js` 中：

| 禁止写法 | QuickJS 运行结果 | 正确替代写法 |
| :--- | :--- | :--- |
| `fetch(...)` / `XMLHttpRequest` | `ReferenceError` | `host.fetchAsync(req)` / `host.fetch(req)` / `host.browserFetch(req)` |
| `new URL(u, base)` / `new URLSearchParams(...)` | `ReferenceError` | 字符串拼接 + `encodeURIComponent` / `decodeURIComponent` |
| `atob(...)` / `btoa(...)` | `ReferenceError` | `host.crypto.base64Decode` / `host.crypto.base64Encode` |
| `Buffer.from(...)` / `TextEncoder` / `TextDecoder` | `ReferenceError` | `host.crypto.utf8ToBytes` / `bytesToUtf8` / `base64DecodeBytes` / `hexEncodeBytes` |
| `console.log(...)` / `.warn` / `.error` | `ReferenceError` | 直接删除调试输出 |
| `setTimeout` / `setInterval` / `AbortController` | `ReferenceError` | 使用 `host.fetchAsync` 的 `timeoutMs` 参数 |
| `require(...)` / `import` / `export default` | `ReferenceError` 或语法错误 | 单文件自包含，末尾写 `module.exports = { ... }` |
| `DOMParser` / `document` / `window` | `ReferenceError` | `host.htmlQuery(html, selector)` |
| `crypto.subtle` / `crypto.createHash` | `ReferenceError` | `host.crypto.*`（完整列表见 [host.md](host.md#宿主接口)） |
| `host.storage.remove(k)` / `.delete(k)` / `.clear()` | `TypeError` | `host.storage.set(k, null)` |
| `eval(...)` / `new Function(...)` | 高危且易被上游语法击穿 | 用正则或纯状态机解析 JSON/对象数据 |

---

## 参考 C：常见验收报错排障表

| 验收报错或客户端现象 | 常见根因 | 一行修法 |
| :--- | :--- | :--- |
| 检测到 QuickJS 沙箱禁用 API / `is not defined` | 残留 `fetch`、`URL`、`atob`、`Buffer`、`console`、`setTimeout` 等 | 按参考 B 逐行替换并重跑 `verify-source.mjs` |
| 封面响应非明文图片且未声明 `imageDecrypt` | 封面经过 AES/XOR/前缀伪装，或缺少防盗链 `Referer` | 把 `probe-site.mjs` 第 `[5]` 节生成的 `imageDecrypt` / `imageHeaders` 粘贴进 `manifest.media` |
| `imageDecrypt` 解密后非有效图片 | `algorithm`、`key`、`iv` 或 `keyEncoding` 与上游不一致 | 对照 `probe-site.mjs` 第 `[3]` 节内存试解结果核对密钥与编码 |
| 封面或播放域名未声明在 `mediaOrigins` | 封面、子清单、密钥或分片跳转到了未登记的 CDN 域名 | 将报错列出的域名（或 `https://*.主域`）加入 `manifest.network.mediaOrigins` |
| 播放真链探活失败（403/404/非 `#EXTM3U`） | 拿到的是 HTML 播放页、坏线路或缺少防盗链 `Referer` | 返回真实上游 `.m3u8`/`.mp4`；需防盗链时在 `playback()` 返回 `headers: { Referer }` |
| 取播放地址成功，主清单、子清单或分片仍返回 403 | 播放地址需要本次请求下发的会话 Cookie，或中途已跨域 | 在同一次 `playback()` 内等待原生会话请求完成，核对签发源、路径、过期时间及逐跳重定向；分别验证三层请求，不记录 Cookie 或完整 URL。见[播放方法](methods.md)。 |
| 冷沙箱 `detail()` 失败或未知 ID 未抛错 | 依赖内存缓存建立映射，或未检查上游错误信封/空列表 | 改用稳定数字 ID / 持久化分桶映射；空列表或 `status === 0` 时 `throw makeUserError(...)` |
| `home` 第 2 页与第 1 页重复或翻页死循环 | 分页参数名写错（`page`/`pg`/`p`），或越界页未拦截 | 对照 `probe-site.mjs` 实测分页参数，并在 `page > pages` 时返回 `items: []` |
| 乱码词搜索返回大量结果 | 上游无命中时兜底返回热榜/最新列表 | 在 `search()` 中限定搜索结果容器并做相关性过滤，无匹配返回 `items: []` |
| 客户端「分类」页看不到频道 | 开了 `catalog.categories: true` 但未在 `manifest.catalog.channels` 声明频道 | 在 `manifest.json` 顶层补充 `catalog.channels: [{ id, label }]` |
| 封面单图体积过大（> 512 KiB） | 直接取 `<img src>` 原图未用 `srcset` 缩略图 | 优先解析 `srcset` 中 `360w`/`720w` 缩略图作 `cover`，原图放入 `cover_fallbacks` |
| 第 1 集能播，第 2 集起报需要登录或 `401/402` | 只测了第 1 集试看；登录限制未适配，仍设为 `account: false`，或 `playback()` 盲拼直链跳过状态检查 | 探活 `ep >= 2`；登录可解锁的站点按[配方 6](#配方-6cookie-会话登录站点交由宿主-sessionstore-托管)接入 `account: true` 并透传凭据；纯付费墙预检后抛清晰 `APP_ERROR` |
| 命中 Cloudflare/WAF 人机验证（HTTP 403/503）或需要浏览器/OAuth 站点 Cookie | 站点开启了人机验证，或依赖浏览器登录/站点级 Cookie 访问 | 禁绕过或编造接口，且**禁在报错里硬编码设置菜单路径**；按[配方 7](#配方-7cloudflare--人机验证站点networkmode-browser)配置 `network.mode: "browser"`，或在缺少有效站点 Cookie/需人工过检时抛出 `new Error("SRC_COOKIE_REQUIRED: <简短原因>")` / `new Error("SRC_SITE_VERIFY: <简短原因>")` 触发客户端原地获取、自动持久化注入与自动重试 |

---

## 参考 D：常用实战代码配方

以下代码均遵循纯净 QuickJS 约束，可直接复制到 `source.js` 或 `manifest.json` 改写使用。

### 配方 1：MacCMS v10 JSON 接口与选集解析

MacCMS v10 接口通常为 `/api.php/provide/vod/`（列表 `?ac=detail&pg={page}` 或 `?ac=list&pg={page}`，搜索 `?ac=detail&wd={q}&pg={page}`，详情 `?ac=detail&ids={id}`）；选集与地址在 `vod_play_from` / `vod_play_url` 中按 `$$$`（线路）→ `#`（分集）→ `$`（标题与直链）切分，优先选择含 `m3u8` 的直链线路：

```js
var MACCMS_API = "/api.php/provide/vod/";

function parseMacCmsEpisodes(vod) {
  var froms = String((vod && vod.vod_play_from) || "").split("$$$");
  var groups = String((vod && vod.vod_play_url) || "").split("$$$");
  var best = [];
  var bestScore = -1;
  for (var g = 0; g < groups.length; g++) {
    var segs = groups[g].split("#").filter(Boolean);
    var parsed = [];
    for (var i = 0; i < segs.length; i++) {
      var parts = segs[i].split("$");
      var url = absHttpsUrl(parts.length > 1 ? parts[parts.length - 1] : parts[0]);
      if (!/^https:\/\//i.test(url)) continue;
      parsed.push({
        ep_num: parsed.length + 1,
        title: String(parts.length > 1 ? parts[0] : ("第 " + (parsed.length + 1) + " 集")).trim(),
        url: url
      });
    }
    if (!parsed.length) continue;
    var hasM3u8 = /m3u8/i.test(froms[g] || "") || /\.m3u8(\?|$)/i.test(parsed[0].url);
    var score = (hasM3u8 ? 10000 : 0) + parsed.length;
    if (score > bestScore) { bestScore = score; best = parsed; }
  }
  return best;
}

function mapMacCard(v) {
  var id = Number(v && v.vod_id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  var eps = parseMacCmsEpisodes(v);
  return {
    id: id, title: String(v.vod_name || id).trim(), cover: absHttpsUrl(v.vod_pic),
    description: String(v.vod_blurb || v.vod_content || "").replace(/<[^>]+>/g, "").trim(),
    tags: String(v.vod_class || "").split(/[,/，\s]+/).filter(Boolean).slice(0, 6),
    score: Number(v.vod_score) || 0, episode_count: Math.max(1, eps.length),
    total_episodes: Math.max(1, eps.length), hot: parseInt(v.vod_hits, 10) || 0,
    like_count: 0, collect_count: 0, comment_count: 0, is_finished: true, is_original: 0
  };
}

// detail({ id }) 与 playback({ id, ep }) 均请求 MACCMS_API + "?ac=detail&ids=" + id：
// 若 !res.list || !res.list.length 则 throw makeUserError("未找到该影片")；
// playback 按 ep_num === ep 定位对应项的 url 返回 { id, ep, title, duration: 0, video_url: url, streams: { main: url } }。
```

### 配方 2：SSR HTML 网页解析（`host.htmlQuery`）

`host.htmlQuery(html, selector)` 返回 `{ text, html, attrs }[]`（单次最多 5000 条），宿主对同一份 HTML 自动复用解析缓存。按探站第 `[1]`/`[2]` 节给出的分类页、卡片选择器、图片属性与详情/播放页路径改写即可：

```js
function fetchHtmlAsync(path) {
  return host.fetchAsync({
    url: absHttpsUrl(path), method: "GET", timeoutMs: 10000,
    headers: { "User-Agent": UA, "Accept": "text/html,*/*", "Referer": getBaseUrl() + "/" }
  }).then(function (res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    return String(res.text || "");
  });
}

function parseHtmlList(html) {
  var cards = host.htmlQuery(html, ".video-card");
  var items = [];
  var seen = Object.create(null);
  for (var i = 0; i < cards.length; i++) {
    var boxHtml = cards[i].html;
    var link = host.htmlQuery(boxHtml, "a[href]")[0];
    if (!link) continue;
    var m = String(link.attrs.href || "").match(/(?:\/(?:voddetail|video|detail|watch)\/|[?&]id=)(\d+)/);
    var id = m ? Number(m[1]) : 0;
    if (!Number.isSafeInteger(id) || id <= 0 || seen[id]) continue;
    seen[id] = true;
    var img = host.htmlQuery(boxHtml, "img")[0];
    var cover = img ? (img.attrs["data-original"] || img.attrs["data-src"] || img.attrs.src || "") : "";
    var titleNode = host.htmlQuery(boxHtml, ".title, h3")[0];
    items.push({
      id: id,
      title: String((titleNode && titleNode.text) || link.attrs.title || link.text || id).trim(),
      cover: absHttpsUrl(cover),
      description: "", tags: [], score: 0, episode_count: 1, total_episodes: 1,
      hot: 0, like_count: 0, collect_count: 0, comment_count: 0, is_finished: true, is_original: 0
    });
  }
  return items;
}

// 1) 首页仅有导航栏无卡片时：home() 直接请求探站第 [1] 节跟进的分类页（如 "/vodtype/1-" + page + ".html"）；
// 2) 详情页/播放页提取内联 .m3u8/.mp4 时先反转义 \/ 与 \u0026：
function extractStreamFromHtml(html) {
  var unescaped = String(html || "").replace(/\\\//g, "/").replace(/\\u0026/gi, "&");
  var m = unescaped.match(/https?:\/\/[^"'\\\s<>]+\.(?:m3u8|mp4)(?:\?[^"'\\\s<>]*)?/i);
  return m ? absHttpsUrl(m[0]) : "";
}
```

### 配方 3：字符串 ID / Slug 固定 4 桶映射（≤ 4 键，不爆 64 键配额）

仅当上游无纯数字 ID 且无法双射编码时使用（4 桶 × 250 条 = 1000 条，远小于 32 KiB/键上限）：

```js
var BUCKET_COUNT = 4;
var BUCKET_LIMIT = 250;

function slugToId(slug) {
  var hex = host.crypto.sha256Hex(String(slug || "").trim());
  var id = parseInt(hex.slice(0, 13), 16);
  return id > 0 ? id : 1;
}

function saveSlugMapping(slug) {
  var s = String(slug || "").trim();
  if (!s) return 0;
  var id = slugToId(s);
  var key = "sm_" + (id % BUCKET_COUNT);
  var map = {};
  try { map = JSON.parse(host.storage.get(key) || "{}"); } catch (e) { map = {}; }
  var idKey = String(id);
  if (map[idKey] === s) return id;
  delete map[idKey];
  map[idKey] = s;
  var keys = Object.keys(map);
  while (keys.length > BUCKET_LIMIT) delete map[keys.shift()];
  host.storage.set(key, JSON.stringify(map));
  return id;
}

function resolveSlugById(id) {
  var key = "sm_" + (Number(id) % BUCKET_COUNT);
  var map = {};
  try { map = JSON.parse(host.storage.get(key) || "{}"); } catch (e) { map = {}; }
  return map[String(id)] || "";
}
```

### 配方 4：`host.fetchAsync` 多线路健康降级（并发 ≤ 8 路）

```js
function resolveHealthyPlayUrl(candidateUrls) {
  var list = candidateUrls.slice(0, 4);
  return Promise.allSettled(list.map(function (u) {
    return host.fetchAsync({
      url: u,
      method: "GET",
      headers: { "User-Agent": UA, "Referer": getBaseUrl() + "/" },
      timeoutMs: 5000
    }).then(function (res) {
      if (!res.ok || String(res.text || "").indexOf("#EXTM3U") === -1) throw new Error("HTTP " + res.status);
      return u;
    });
  })).then(function (results) {
    for (var i = 0; i < results.length; i++) {
      if (results[i].status === "fulfilled") return results[i].value;
    }
    throw makeUserError("所有播放线路均不可用");
  });
}
```

### 配方 5：封面防盗链/解密、HLS 封装解包与流级声明式解密

静态规则写在 `manifest.json` 的 `media` 下（客户端代理自动处理）：

```json
{
  "media": {
    "coverAspect": "auto",
    "imageHosts": ["https://*.img.example.com"],
    "imageHeaders": { "Referer": "https://api.example.com/" },
    "imageDecrypt": { "algorithm": "aes-128-cbc", "key": "16bytesecretkey!", "iv": "16bytesecretiv!!" },
    "hlsUnwrap": { "kind": "png-chunk", "chunk": "hlSd", "encoding": "flag-zlib" }
  }
}
```

每集密钥不同或需在脚本内解出清单文本时，在 `playback()` 返回值里使用内联 `playlist` 与 `decrypt`：

```js
return {
  id: id,
  ep: ep,
  title: "第 " + ep + " 集",
  duration: 0,
  video_url: "https://cdn.example.com/" + id + "/index.m3u8",
  playlist: "#EXTM3U\n#EXT-X-VERSION:3\n...",
  playlistBaseUrl: "https://cdn.example.com/" + id + "/",
  headers: { "Referer": "https://api.example.com/", "Origin": "https://api.example.com" },
  decrypt: [
    { kind: "bytes", target: "segment", steps: [{ op: "strip-prefix", bytes: 64 }] },
    { kind: "hls-key", key: "00112233445566778899aabbccddeeff", encoding: "hex" }
  ]
};
```

### 配方 6：Cookie 会话登录站点（交由宿主 `SessionStore` 托管）

不要把登录 Cookie 存进 `host.storage`；`login()` 返回 `res.cookieHeader` 作为 `token`，后续受鉴权接口经 `cookies: host.auth.token` 透传：

```js
login: function (input) {
  var body = "username=" + encodeURIComponent(input.username || "") + "&password=" + encodeURIComponent(input.password || "");
  return host.fetchAsync({
    url: getBaseUrl() + "/api/login",
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
    body: body,
    timeoutMs: 10000
  }).then(function (res) {
    if (!res.ok) throw makeUserError("登录失败（HTTP " + res.status + "）");
    var data = JSON.parse(String(res.text || "{}"));
    var cookieToken = String(res.cookieHeader || "").trim();
    if (!cookieToken || !data.user || !Number.isSafeInteger(Number(data.user.id))) {
      throw makeUserError(String(data.message || "账号或密码错误"));
    }
    return {
      token: cookieToken,
      user: {
        id: Number(data.user.id),
        username: String(data.user.username || input.username || ""),
        nickname: String(data.user.nickname || data.user.username || ""),
        avatar: absHttpsUrl(data.user.avatar),
        avatar_color: "#4f46e5"
      }
    };
  });
}
```

**`manifest.account` 登录与注册表单声明（含确认密码规则）**：

- **HGhubX 软件内置默认注册表单仅包含一次密码输入**（用户名 + 单次密码 + 选填邮箱），无需改动客户端。
- 核对目标站点真实的登录页、注册页与接口校验后，在 `manifest.account` 如实声明：
  - 注册需要**确认密码（输入两次）**时：在 `register.fields` 中声明第二个 `type: "password"` 字段并设置 `"confirmOf": "<主密码字段name>"`（客户端自动渲染确认框、校验两次输入一致并将字段传给 `register()`）；
  - 注册**不需要确认密码**时：只声明单个密码字段（或字段与默认表单一致时直接省略 `register.fields` 沿用软件默认单次输入）；
  - 站点不开放注册时：显式设置 `"register": { "enabled": false }`；
  - 同步核对邮箱/短信验证码（`type: "code"` + `targetField` + `cooldownSecs` + `authSendCode`）、图形验证码（`type: "captcha"` + `authCaptcha`）、密码长度限制（`minLength`/`maxLength`/`hint`）与真实云端能力 `features`（不支持的项显式设 `false`）。

```json
"account": {
  "login": {
    "fields": [
      { "name": "email", "type": "email", "label": "邮箱", "required": true, "autoComplete": "email" },
      { "name": "password", "type": "password", "label": "密码", "required": true, "autoComplete": "current-password" }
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
  "features": { "favorites": true, "history": true, "following": false, "profile": true }
}
```

**账号模块真实端到端验收（公开临时邮箱收码闭环）**：

启用 `account: true` 且上游支持无验证码邮箱注册时，不要只停留在错误账密探测或本地 Mock，须按以下顺序跑通线上真实登录态：

1. **获取一次性测试邮箱**：调用公开无验证码的临时邮箱 REST/GraphQL API 申请测试邮箱；若首个临时邮箱域名命中上游邮箱黑名单（如 `email_domain_blocked`），顺次切换其他公开临时邮箱提供方重试（不得绕过任何图形验证码或人机验证；若上游注册本身带人机验证且无法无感收码，再改请维护者提供测试号或实机验证）。
2. **收码与全链路实测**：在沙箱内调用 `authSendCode` 触发发信后轮询临时邮箱收件箱（预留 60–90 秒投递时间，注意部分邮箱 API 路径段要求保留原始 `@` 而非 `%40`），提取验证码并串行跑通 `register` → `logout` → `login` → `me` → 受限分集 `playback`（实测返回流 HTTP `200` 且解除试看）→ 云端 `collect`/`like`/`accountHistory` → `logout` 后验证旧 `token` 调 `me`/`playback` 返回 `HTTP 401:`。
3. **清理与脱敏**：实测结束后及时取消测试收藏/点赞并删除测试历史记录；终端输出与交付报告中只写状态码、Cookie 名称与验证结果，严禁泄露原始 Cookie 值、`token` 或测试密码。

### 配方 7：Cloudflare / 人机验证站点（`network.mode: "browser"`）

当 `probe-site.mjs` 报告 **`判型：WAF_BLOCKED`**（如 `Just a moment...` 或 `cf-mitigated: challenge`）时，说明目标站点启用了人机验证：

1. **立刻停手，严禁猜测或绕过**：不得编造不存在的 `/api/...` 接口或占位源码，也不得尝试调用绕过脚本或无头浏览器绕过人机验证。
2. **由用户提供真实过检样本（离线分析）**：告知用户该站点受人机验证拦截，请用户在自己的浏览器中正常打开站点并完成人机验证后，保存**首页/列表页 HTML** 与 **1 个详情页 HTML** 发给 AI，再用离线模式分析真实结构：
   ```sh
   node /tmp/hghubx-sdk/scripts/probe-site.mjs "<目标网址>" --home-html ./home.html --detail-html ./detail.html
   ```
3. **声明 `network.mode: "browser"` 或抛出标准站点访问错误信号**：插件脚本仍正常调用 `host.fetchAsync(...)`，并在 `manifest.json` 声明浏览器模式；用户导入 HGhubX 后，客户端会在命中验证页时自动弹出应用内隔离 WebView 由用户完成验证并复用同源会话（详情见 [host.md](host.md#宿主接口)）。若站点因风控、人机验证或浏览器/OAuth 登录而缺少有效站点 Cookie，直接抛出 `new Error("SRC_COOKIE_REQUIRED: <简短原因>")` 或 `new Error("SRC_SITE_VERIFY: <简短原因>")`（**严禁在错误文案里硬编码设置页路径**）：客户端会在当前页原地高亮「站点验证与 Cookie」（TV 端高亮局域网推送同步），用户经应用内浏览器完成登录/验证、粘贴导入（支持 `key=value;`、Cookie JSON 与 Netscape `cookies.txt`）或经局域网推送后，Cookie 会自动持久化到该源的 `cookies.json` 并在后续授权 `origins` 的 `host.fetch` / `host.fetchAsync` 请求中自动注入，随后原地自动重试：
   ```json
   {
     "network": {
       "mode": "browser",
       "origins": ["https://example.com"],
       "mediaOrigins": ["https://*.cdn.example.com"],
       "publishOrigins": []
     }
   }
   ```
4. **交付前核验边界**：离线 Node 环境不含交互 WebView，`verify-source.mjs` 执行到联网步骤遇到人机验证会中止并给出明确提示；请先确保 **Stage 0 静态契约与 QuickJS 净度**及 `node /tmp/hghubx-sdk/scripts/pack-source.mjs ./mysource --check` 全部通过，再执行 `pack-source.mjs ./mysource --out-dir ./out` 打包，并在回复中明确告知用户「已通过静态与语法预检，需导入 HGhubX 客户端完成人机验证与播放实测」。

---

## 参考 E：交付前自检清单

交付前逐项标明已通过、未通过、未测或不适用，写明成品路径、源 ID、版本、测试平台和限制。自动检查不覆盖全部交互。

- [ ] **静态与净度**：`manifest` 符合 v1 Schema（三段版本号、填写真实署名禁留占位词 `"author"`、`description` 与实际开启的能力一致、未实现能力为 `false`、`mediaOrigins` 覆盖封面与播放全链路、`media.coverAspect` 匹配实际海报比例），`source.js` QuickJS 禁用 API 为 0。
- [ ] **首页完善度**：锁定主列表与单卡容器（无轮播隐藏链接占位、白图假标题或误取作者头像），卡片元数据（标题、缩略图 `cover`、简介、标签、集数、热度、完结态）完整；第 1 页 ≥ 1 条且第 1/2 页无重复、越界返空；站点有首页快捷分区时已配 `manifest.catalog.shortcuts`。
- [ ] **搜索完善度**：`search` 传入真实分页参数、回传 `keyword: q`，命中词有结果且第 2 页无重复，乱码/空结果严格返回 `items: []` 与 `pages: 0, total: 0`（且不误杀标签/演员命中）；启用 `posts` 时支持 `kind: "post"`（混排帖子条目带 `kind: "post"` 且按 `kind:id` 去重，纯图文源默认以 `kind: "post"` 验收）。
- [ ] **分类与标签完善度**：凡站点存在导航分类、频道栏或分类接口，已启用 `catalog.categories: true`、完整配置非空 `manifest.catalog.channels`（含频道内二级 `sorts`）、顶层 `catalog.sorts` 及按需 `categories()`，实测多个频道与排序均返回差异化真实数据；站点有标签筛选时已启用 `catalog.tags: true` 并做全 `tags()`、`hotTags()`、`tagVideos()`（正确处理 `TagItem.name` 入参与分页/排序，卡片与详情 `tags` 非空）。
- [ ] **详情、多集播放与扩展模块**：视频源冷沙箱直调 `detail({ id })` 返回准确详情元数据与按实际顺序排列的 `episodes`（集号为唯一正整数，可跳号），未知 ID 与越界 `ep` 均明确抛错；纯图文源无需 `detail.episodes`/`playback`，冷沙箱直调 `post({ id })` 验证；混排站须确保 `kind: "post"` 条目可被 `post({ id })` 直开；封面返回有效明文图片或经 `imageDecrypt` 解出真实图片魔数；视频源 `playback()` 返回上游 `https://` 真实 HLS/MP4（与 `capabilities.playback` 开关一致）且分片可达，多集源实测**首集与后续一集**；站点真实具备的专题、榜单+热搜（按 `kind` 映射）、相关推荐、评论、作者或图文帖子均已接入不漏项。
- [ ] **账号与注册表单细节（多集源第 2 集起需登录时必须启用 `account: true`）**：已按站点真实页面声明 `manifest.account`（登录标识、密码长度、验证码、`features`，以及注册需要输入两次确认密码时在源清单 `register.fields` 声明 `confirmOf`、不需要时保持单次密码、不开放注册设 `register.enabled: false`），并通过获准使用的测试账号实测「注册/登录 → `me` → 受限分集播放 → 退出后 `HTTP 401:`」真实闭环，清理测试互动记录且未把凭据写入 `host.storage` 或日志。
- [ ] **换季与分集**：若有独立季，核对两季冷启动直开、换季后目标进度、缺季或同季多版本不误跳、无编号可确认或解除。切集时检查真实集名；若只测试了手机，不把 TV 标成通过。
- [ ] **成品闭环**：`verify-source.mjs <目录> --search "<词>" --pack ./out` 退出码 `0`，生成的 `./out/<源ID>-v<版本>.json` 回读后脚本 SHA-256 一致，JSON 文件 ≤ 2 MiB。
- [ ] **教训沉淀**：本次抓取、解析或排障若遇到 [`lessons.md`](lessons.md) 未覆盖的新通用坑，已按脱敏格式追加记录（或仓库外交付时在总结中列出建议沉淀条目）。
