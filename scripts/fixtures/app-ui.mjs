export function installFixture({ theme, titles, metrics = [], metricPages = 1, metricPageSize = 2, tagGroups = null, follows = [], finished = [], i18nRegistryError = null, i18nExtraPacks = [] }) {
  const cards = titles.map((title, i) => ({
    id: i + 1, title, cover: `https://fixture.invalid/poster/${i}`, tags: ["都市", "剧情"], score: metrics[i]?.score ?? (i % 2 === 0 ? 8.5 : 0),
    episode_count: 24, total_episodes: 24,
    hot: metrics[i]?.hot ?? 286000, like_count: metrics[i]?.like_count ?? 1800, collect_count: metrics[i]?.collect_count ?? 900,
    comment_count: 20, is_finished: finished[i] ?? true, is_original: 0, description: "界面回归示例数据",
    author: { id: 1, name: "示例作者" },
  }));
  const topic = { id: 1, title: "本周精选", slug: "weekly", cover: cards[0].cover, intro: "城市与故事", video_count: cards.length };
  const paged = items => ({ items, pagination: { page: 1, pages: 1, size: 30, total: items.length } });
  const metricPaged = page => {
    if (metricPages <= 1) return paged(cards);
    const start = (page - 1) * metricPageSize;
    return {
      items: cards.slice(start, start + metricPageSize),
      pagination: { page, pages: metricPages, size: metricPageSize, total: cards.length },
    };
  };
  localStorage.setItem("hghubx_theme", theme);
  localStorage.setItem("hghubx_app_v1", JSON.stringify({ favs: [1, 2, 3, 4, 5, 6], follows, history: [{ id: 1, ep: 3, t: 55, dur: 180, at: 123 }], searchHist: ["都市"] }));
  localStorage.setItem("hghubx_swipe_ep_v2", "1");
  const callbacks = new Map();
  let nextCallback = 0;
  const eventListeners = new Map();
  let nextEventId = 0;
  const emitEvent = (event, payload) => {
    for (const [id, entry] of [...eventListeners.entries()]) {
      if (entry.event !== event) continue;
      const cb = callbacks.get(entry.handlerId);
      if (typeof cb === "function") cb({ event, id, payload });
    }
  };
  const I18N_INSTALLED_KEY = "__fixture_i18n_installed_v1";
  const I18N_OFFICIAL_PACKS = [
    {
      locale: "zh-TW",
      name: "Chinese (Traditional)",
      nativeName: "繁體中文",
      htmlLang: "zh-Hant",
      dir: "ltr",
      tier: "official",
      packVersion: "2.0.0",
      author: "@zxsos",
      translatedKeys: 1500,
      totalKeys: 1500,
      coverage: 100,
      sizeBytes: 68000,
      fileSha256: "a".repeat(64),
      asset: "zh-TW.v2.aaaaaaaa.json",
    },
    {
      locale: "en",
      name: "English",
      nativeName: "English",
      htmlLang: "en",
      dir: "ltr",
      tier: "official",
      packVersion: "2.0.0",
      author: "@zxsos",
      translatedKeys: 1500,
      totalKeys: 1500,
      coverage: 100,
      sizeBytes: 68000,
      fileSha256: "b".repeat(64),
      asset: "en.v2.bbbbbbbb.json",
    },
  ];
  const readI18nInstalled = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(I18N_INSTALLED_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const writeI18nInstalled = (list) => {
    const sorted = [...list].sort((a, b) => String(a.locale).localeCompare(String(b.locale)));
    localStorage.setItem(I18N_INSTALLED_KEY, JSON.stringify(sorted));
    return sorted;
  };
  const getI18nConfig = () => window.__I18N_FIXTURE__ || {};
  const getI18nRegistryPacks = () => {
    const cfg = getI18nConfig();
    const extras = [...(Array.isArray(i18nExtraPacks) ? i18nExtraPacks : []), ...(Array.isArray(cfg.extraPacks) ? cfg.extraPacks : [])];
    const merged = new Map(I18N_OFFICIAL_PACKS.map((p) => [p.locale, { ...p }]));
    for (const p of extras) {
      if (p && p.locale) merged.set(p.locale, { ...p });
    }
    return [...merged.values()];
  };
  const loadI18nPackPayload = async (locale) => {
    const cfg = getI18nConfig();
    if (cfg.packPayloads && cfg.packPayloads[locale]) {
      const payload = cfg.packPayloads[locale];
      return { pack: payload, sizeBytes: JSON.stringify(payload).length };
    }
    const resp = await fetch(`/i18n/packs/${encodeURIComponent(locale)}.json`);
    if (!resp.ok) throw `语言包加载失败（HTTP ${resp.status}）`;
    const rawText = await resp.text();
    return { pack: JSON.parse(rawText), sizeBytes: new TextEncoder().encode(rawText).length };
  };
  let authorDirectoryCalls = 0;
  // Real Tauri keeps every registered listener: the app shell and the launch
  // overlay can both listen for back-button, and unregister removes exactly one.
  const backChannels = new Map();
  window.__IOS_UI_FIXTURE__ = {
    hardwareBack() {
      if (!backChannels.size) throw new Error("Android back listener was not registered");
      for (const channel of [...backChannels.values()]) channel.onmessage({});
    },
    hasHardwareBack() { return backChannels.size > 0; },
  };
  window.__AUTHOR_DIRECTORY_CALLS__ = () => authorDirectoryCalls;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(_event, eventId) { eventListeners.delete(eventId); },
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback(callback) { const id = ++nextCallback; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args = {}) {
      if (command === "app_boot") return { user: null, logged_in: false, strict_security: true, base: "https://fixture.invalid" };
      if (command === "source_state") return {
        activeSourceId: "fixture-source",
        allowUntrusted: true,
        sources: [{
          id: "fixture-source",
          name: "Fixture Source",
          version: "1.0.0",
          description: "UI fixture source",
          author: "Fixture",
          apiVersion: "1",
          runtimeKind: "quickjs",
          origins: ["https://fixture.invalid"],
          capabilities: {
            home: true,
            search: true,
            catalog: { categories: true, tags: true, rankings: true, authors: true },
            detail: { episodes: true, related: true, comments: true },
            playback: { hls: true, mp4: true, subtitles: true },
            posts: true,
            account: true,
            lines: true,
          },
          catalog: {
            shortcuts: [
              { id: "latest", label: "最新上线", icon: "clock" },
              { id: "featured-pick", label: "精选推荐", icon: "star" },
            ],
            channels: [
              { id: "featured", label: "精选频道", icon: "film", sorts: ["latest", "hot_window", "random"] },
              { id: "archive", label: "片库频道", icon: "spark", sorts: ["latest", "hot_window", "random"] },
              { id: "special", label: "专题频道", icon: "award", sorts: ["全部专题", "热门专题", "最新专题"] },
            ],
          },
          updateUrls: [],
          signature: { status: "unsigned", keyId: "", fingerprint: "" },
          installedAt: 0,
          active: true,
        }],
      };
      if (command === "playback_log_status") return { enabled: false, path: null, error: null };
      if (command === "media_rx_bytes") return 0;
      if (command === "cache_stats") return { usedBytes: 0, memoryBytes: 0, diskBytes: 0, limitBytes: 134217728, limitMb: 128, unlimited: false, imageCount: 0, segmentCount: 0, playlistCount: 0 };
      if (command === "cache_set_limit") return { usedBytes: 0, memoryBytes: 0, diskBytes: 0, limitBytes: args.limitMb === 0 ? 0 : (args.limitMb || 128) * 1024 * 1024, limitMb: args.limitMb ?? 128, unlimited: args.limitMb === 0, imageCount: 0, segmentCount: 0, playlistCount: 0 };
      if (command === "cache_clear") return { webCache: true, platform: "linux", freedBytes: 0, remainingBytes: 0 };
      if (command === "check_update") return { current: "3.3.0", latest: "3.3.0", tag: "v3.3.0", has_update: false, asset: null, url: "https://github.com/zxsos/HGhubX/releases/tag/v3.3.0" };
      if (command === "source_check_update") return { updated: false, fromVersion: "1.0.0", toVersion: "1.0.0", summary: null };
      if (command === "line_auto") return { base: "https://fixture.invalid", previous: "https://fixture.invalid", switched: false, pick: { tier: "main", ms: 1, reason: "fixture", candidates: [] } };
      if (command === "api_feed") {
        return args.size === 100 ? metricPaged(args.page || 1) : paged([]);
      }
      if (command === "api_popular_authors") {
        authorDirectoryCalls += 1;
        const names = [
          "都市阿城", "古风小满", "悬疑老K", "甜宠七月", "逆袭阿岚", "校园小北", "职场安姐", "奇幻阿泽",
          "仙侠青禾", "现代老周", "脑洞小鹿", "都市阿梨", "反派阿川", "人间阿杏", "作者小满", "路人甲",
          "悬疑阿夏", "古风阿棠", "甜宠阿宁", "逆袭阿野", "校园阿星", "职场阿月", "奇幻阿岭", "仙侠阿松",
          "都市阿青", "古风阿兰", "悬疑阿秋", "甜宠阿夏", "逆袭阿成", "校园阿冬", "职场阿峰", "奇幻阿川",
          "仙侠阿海", "现代阿山", "脑洞阿云",
        ];
        const page = Math.max(1, Number(args.page) || 1);
        const pageSize = 20;
        const total = names.length;
        const pages = Math.ceil(total / pageSize);
        const start = (page - 1) * pageSize;
        const items = names.slice(start, start + pageSize).map((name, offset) => {
          const index = start + offset;
          return {
            id: 100 + index,
            name,
            avatar: "",
            followers: 1500000 - index * 25000,
          };
        });
        return { items, pagination: { page, pages, size: pageSize, total }, supported: true };
      }
      if (["api_category", "api_original_videos", "api_search", "api_posts", "api_post_category", "api_tag_videos"].includes(command)) {
        return args.size === 100 ? metricPaged(args.page || 1) : paged(cards);
      }
      if (command === "api_post_categories") return { items: [] };
      if (command === "api_topics") return paged([topic]);
      if (command === "api_topic") return { topic, videos: paged(cards), related: [] };
      if (command === "api_tags") return { categories: tagGroups ?? [{ name: "题材", tags: [{ id: 1, name: "都市", slug: "city" }] }] };
      if (command === "api_hot_tags") return { items: [{ name: "都市", slug: "dushi" }] };
      if (command === "api_user") return { id: args.id, username: `author-${args.id}`, nickname: "示例作者", avatar: "", counts: {} };
      if (command === "api_user_stats") {
        return {
          user_id: args.id, like_count: 178000, following: 0,
          followers: args.id >= 100 && args.id < 160 ? 1500000 - (args.id - 100) * 25000 : 1157,
          video_count: cards.length, post_count: 0,
        };
      }
      if (command === "api_user_videos") return args.size === 100 ? metricPaged(args.page || 1) : paged(cards);
      if (command === "api_rank") return paged(cards.map((card, index) => ({ ...card, rank: index + 1, video_id: card.id, metric_value: card.hot, metric_label: "热度" })));
      if (command === "api_search_hot") return paged(titles.map((title, index) => ({ video_id: index + 1, title, plays: `${550 - index * 10}.1w播放量` })));
      if (command === "api_video") return { ...cards[(args.id - 1) % cards.length], counts: { collect: 900, comment: 20, hot: 286000, like: 1800 }, episodes: [] };
      if (command === "source_sessions") return {};
      if (command === "source_video_detail") return { ...cards[(args.id - 1) % cards.length], counts: { collect: 900, comment: 20, hot: 286000, like: 1800 }, episodes: [] };
      if (command === "source_post_detail") return { id: args.id, title: `帖子 ${args.id}`, cover: "", tags: [], hot: 0 };
      if (command === "source_search") return paged(args.kind === "post" ? [] : cards);
      if (command === "api_login") {
        if (args.username === "profile-fixture") return { user: { id: 9, username: "fixture", nickname: "示例用户", avatar: "", avatar_color: "#63748b", counts: {} } };
        throw "账号或密码不正确";
      }
      if (command === "api_logout") return { ok: true };
      if (command === "security_set") return args.strict;
      if (command === "api_play") throw "UI fixture has no media";
      if (command === "plugin:app|register_listener" && args.event === "back-button") { backChannels.set(args.handler.id, args.handler); return null; }
      if (command === "plugin:app|remove_listener" && args.event === "back-button") { backChannels.delete(args.channelId); return null; }
      if (command === "plugin:event|listen") {
        const id = ++nextEventId;
        eventListeners.set(id, { event: args.event, handlerId: args.handler });
        return id;
      }
      if (command === "plugin:event|unlisten") {
        eventListeners.delete(args.eventId);
        return null;
      }
      if (command === "i18n_fetch_registry") {
        const cfg = getI18nConfig();
        const err = cfg.registryError ?? i18nRegistryError;
        if (err) throw typeof err === "string" ? err : "获取语言目录失败（fixture offline）";
        const packs = getI18nRegistryPacks();
        return {
          revision: Number(cfg.revision) || 1,
          generatedAt: "2026-12-05T00:00:00.000Z",
          sourceKeyCount: 1500,
          packs,
          stale: Boolean(cfg.stale),
          verifiedSignature: Boolean(cfg.verifiedSignature),
          fetchedAt: Math.floor(Date.now() / 1000),
        };
      }
      if (command === "i18n_list_installed") return readI18nInstalled();
      if (command === "i18n_download_pack") {
        const locale = String(args.locale || "");
        if (!locale || locale.toLowerCase() === "zh-cn") throw "简体中文为内置基准语言，无需下载或移除";
        const cfg = getI18nConfig();
        emitEvent("i18n:download-progress", { locale, phase: "connecting", downloaded: 0, total: null, percent: 0 });
        try {
          const dlErr = typeof cfg.downloadError === "string" ? cfg.downloadError : cfg.downloadError?.[locale];
          if (dlErr) throw dlErr;
          const entry = getI18nRegistryPacks().find((p) => p.locale === locale);
          if (!entry) throw "官方语言目录中未找到该语言包";
          if (cfg.downloadDelayMs > 0) await new Promise((r) => setTimeout(r, cfg.downloadDelayMs));
          const { pack, sizeBytes } = await loadI18nPackPayload(locale);
          emitEvent("i18n:download-progress", { locale, phase: "downloading", downloaded: Math.floor(sizeBytes / 2), total: sizeBytes, percent: 50 });
          emitEvent("i18n:download-progress", { locale, phase: "verifying", downloaded: sizeBytes, total: sizeBytes, percent: 99 });
          emitEvent("i18n:download-progress", { locale, phase: "saving", downloaded: sizeBytes, total: sizeBytes, percent: 99 });
          const summary = {
            locale: pack.locale || entry.locale,
            name: pack.name || entry.name,
            nativeName: pack.nativeName || entry.nativeName,
            htmlLang: pack.htmlLang || entry.htmlLang,
            dir: pack.dir || entry.dir || "ltr",
            packVersion: pack.packVersion || entry.packVersion,
            author: pack.author || entry.author,
            fileSha256: entry.fileSha256,
            sizeBytes,
            installedAt: Math.floor(Date.now() / 1000),
            coverage: entry.coverage,
            tier: entry.tier,
          };
          const list = readI18nInstalled().filter((item) => item.locale !== summary.locale);
          list.push(summary);
          writeI18nInstalled(list);
          emitEvent("i18n:download-progress", { locale, phase: "ready", downloaded: sizeBytes, total: sizeBytes, percent: 100 });
          return summary;
        } catch (err) {
          emitEvent("i18n:download-progress", { locale, phase: "error", downloaded: 0, total: null, percent: null });
          throw err;
        }
      }
      if (command === "i18n_read_pack") {
        const locale = String(args.locale || "");
        if (!locale || locale.toLowerCase() === "zh-cn") throw "简体中文为内置基准语言，无需下载或移除";
        const installed = readI18nInstalled().find((item) => item.locale === locale);
        if (!installed) throw "未安装该语言包";
        const { pack } = await loadI18nPackPayload(locale);
        return {
          locale: pack.locale || installed.locale,
          name: pack.name || installed.name,
          nativeName: pack.nativeName || installed.nativeName,
          htmlLang: pack.htmlLang || installed.htmlLang,
          dir: pack.dir || installed.dir || "ltr",
          packVersion: pack.packVersion || installed.packVersion,
          author: pack.author || installed.author,
          fileSha256: installed.fileSha256,
          messages: pack.messages || {},
        };
      }
      if (command === "i18n_remove_pack") {
        const locale = String(args.locale || "");
        if (!locale || locale.toLowerCase() === "zh-cn") throw "简体中文为内置基准语言，无需下载或移除";
        return writeI18nInstalled(readI18nInstalled().filter((item) => item.locale !== locale));
      }
      if (command === "plugin:window|is_maximized" || command === "plugin:window|is_fullscreen") return false;
      if (command === "desktop_portrait_enter") return { active: true, width: 460, height: 800, x: 820, y: 0 };
      if (command === "desktop_portrait_capture_dock") return null;
      if (command === "desktop_portrait_exit") return false;
      if (command === "lan_get_config") return { deviceId: "std-fixture-device", deviceName: "Fixture Device", allowBackground: false };
      if (command === "lan_session_update_config") return { deviceId: "std-fixture-device", deviceName: args.deviceName || "Fixture Device", allowBackground: Boolean(args.allowBackground) };
      if (command === "lan_session_start") {
        return {
          deviceId: "std-fixture-device",
          deviceName: args.deviceName || "Fixture Device",
          deviceKind: args.deviceKind || "desktop",
          edition: args.edition || "standard",
          discoverable: Boolean(args.discoverable),
          allowBackground: Boolean(args.allowBackground),
          ip: "192.168.1.20",
          ips: ["192.168.1.20"],
          port: 17656,
          qrUrl: "http://192.168.1.20:17656/?t=fixture-token&v=2",
          pairCode: "1234",
          expiresInSec: 600,
          localNetworkError: null,
        };
      }
      if (command === "lan_list_peers" || command === "lan_discover_refresh" || command === "lan_unpair_peer" || command === "tv_peer_list" || command === "tv_peer_discover" || command === "source_cookie_list_all") return [];
      if (command === "source_cookie_status" || command === "source_clear_cookies") {
        return { cookieCount: 0, manualCount: 0, clearanceCount: 0, hasClearance: false, hasLearnedUa: false, preferBrowser: false, updatedAt: null, origins: [] };
      }
      if (command === "source_clear_all_cookies" || command === "browser_verify_focus" || command === "browser_verify_cancel" || command === "browser_verify_confirm" || command === "browser_verify_reload" || command === "browser_verify_bounds") return null;
      if (command === "lan_session_stop" || command === "lan_update_local_snapshot" || command === "lan_connect_cancel" || command === "lan_respond_request" || command === "lan_disconnect") return null;
      if (command === "lan_send_handoff") return { ok: true, sourceInstalled: true };
      if (command === "scan_qr_native") return { outcome: "unavailable" };
      return null;
    },
  };
}
