/** Serialized into Chromium before the actual application module loads. */
export function installTvFixture({ accepted = false, legacy, contentPreferences, detailDelay = 0, failDetailIds = [], heldDetailIds = [], updateInfo = null, i18nRegistryError = null, i18nExtraPacks = [] } = {}) {
  const base = "https://tv.fixture.invalid";
  if (accepted) localStorage.setItem("hghubx_usage_agreement", JSON.stringify({ version: "2026-11-15-v1", accepted: true, acceptedAt: new Date().toISOString() }));
  localStorage.setItem("hghubx_auto_line", "off");
  if (legacy && !sessionStorage.getItem("tv-metadata-seeded")) {
    localStorage.setItem("hghubx_app_v1", JSON.stringify(legacy));
    sessionStorage.setItem("tv-metadata-seeded", "1");
  }
  if (contentPreferences) localStorage.setItem("hghubx_content_preferences_v1", JSON.stringify(contentPreferences));
  const titles = ["我的时间", "我的时间 第二季", "新的时间", "WDSJ", "我的AI时间2", "夜晚故事"];
  const cards = titles.map((title, index) => ({ id: index + 1, title, cover: `${base}/poster/${index + 1}`, tags: index === 5 ? ["夜晚"] : ["都市"],
    score: 8.5, episode_count: 2, total_episodes: 2, hot: 100 - index, like_count: 0, collect_count: 0, comment_count: 0, is_finished: true, is_original: 0,
    description: "遥控器回归用故事简介", author: { id: 1, name: "Fixture" } }));
  const posts = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, title: `我的时间视频${index + 1}`, cover: `${base}/post/${index + 1}`, tags: ["视频"], hot: 20 - index, video_url: "" }));
  const fixture = { base, cards, posts, calls: [], unknown: [], failAck: false, failPosts: false, postActive: 0, postMax: 0, startupReady: 0, keyboardListeners: 0,
    detailDelay, failDetailIds, detailActive: 0, detailMax: 0, heldDetailIds, detailReleases: [],
    releaseDetails() { const releases = fixture.detailReleases.splice(0); releases.forEach(release => release()); },
    nativeListeners: 0, exits: 0, catalogMode: "normal", holdCatalog: false, releaseCatalog: null, failPostIds: [], backChannel: null,
    updateInfo, downloadHandler: null, i18nRegistryError, i18nExtraPacks,
    back() { if (!fixture.backChannel) throw new Error("Missing native back listener"); fixture.backChannel.onmessage({}); } };
  Object.defineProperty(window, "__tvFixture", { value: fixture });
  let startup;
  Object.defineProperty(window, "__HG_STARTUP__", { configurable: true, get: () => startup, set(value) {
    const original = value.ready;
    value.ready = function () { fixture.startupReady++; return original.apply(this, arguments); };
    startup = value;
  } });
  const add = window.addEventListener.bind(window);
  window.addEventListener = (type, ...rest) => { if (type === "keydown") fixture.keyboardListeners++; return add(type, ...rest); };
  const callbacks = new Map(); let callbackId = 0;
  const eventListeners = new Map(); let nextEventId = 0;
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
    const extras = [
      ...(Array.isArray(fixture.i18nExtraPacks) ? fixture.i18nExtraPacks : []),
      ...(Array.isArray(cfg.extraPacks) ? cfg.extraPacks : []),
    ];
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
  const paged = (items, args = {}, pages = 1) => ({ items, pagination: { page: args.page || 1, pages, size: args.size || 20, total: items.length * pages } });
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(_event, eventId) { eventListeners.delete(eventId); },
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback(callback) { const id = ++callbackId; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args = {}) {
      fixture.calls.push({ command, args });
      if (command === "debug_log" || command === "playback_log_write" || command === "line_cancel") return null;
      if (command === "media_rx_bytes") return 0;
      if (command === "playback_log_status") return { enabled: false, path: null, error: null };
      if (command === "plugin:app|register_listener" && args.event === "back-button") { fixture.nativeListeners++; fixture.backChannel = args.handler; return null; }
      if (command === "plugin:app|remove_listener") return null;
      if (command === "plugin:app|exit") { fixture.exits++; return null; }
      if (command === "app_boot") return { base: fixture.base, user: null, logged_in: false, local_mode: true, pending_migration_identity: null };
      if (command === "tv_migration_complete") { if (fixture.failAck) throw new Error("fixture acknowledgement interrupted"); return null; }
      if (command === "line_state") return { base: fixture.base, default: base, fixed: [{ name: "测试线路", url: base }] };
      if (command === "line_health") return { base: fixture.base, ok: true, ms: 1, status: 200 };
      if (command === "proxy_state") return { mode: "off", url: "", effective: null, system_proxy: false, env_proxy: false };
      if (command === "proxy_set") return { mode: args.mode, url: "", effective: null, system_proxy: false, env_proxy: false };
      if (command === "cache_stats") return { usedBytes: 0, memoryBytes: 0, diskBytes: 0, limitBytes: 134217728, limitMb: 128, unlimited: false, imageCount: 0, segmentCount: 0, playlistCount: 0 };
      if (command === "cache_set_limit") return { usedBytes: 0, memoryBytes: 0, diskBytes: 0, limitBytes: args.limitMb === 0 ? 0 : (args.limitMb || 128) * 1024 * 1024, limitMb: args.limitMb ?? 128, unlimited: args.limitMb === 0, imageCount: 0, segmentCount: 0, playlistCount: 0 };
      if (command === "cache_clear") return { webCache: true, platform: "android", freedBytes: 0, remainingBytes: 0 };
      if (command === "check_update") {
        const cur = args.currentVersion || "2.2.3";
        return fixture.updateInfo || { current: cur, latest: cur, tag: `tv-v${cur}`, has_update: false, asset: null, url: "https://github.com/zxsos/HGhubX/releases" };
      }
      if (command === "download_tv_update") {
        if (fixture.downloadHandler) return await fixture.downloadHandler(args);
        args.onProgress?.onmessage?.({ phase: "downloading", source: "gh-proxy.com", attempt: 1, totalAttempts: 3, downloaded: 5000000, total: 10000000, percent: 50 });
        args.onProgress?.onmessage?.({ phase: "ready", source: "gh-proxy.com", attempt: 1, totalAttempts: 3, downloaded: 10000000, total: 10000000, percent: 100 });
        return { ok: true, size: args.size || 10000000, sha256: args.sha256 || "", source: "gh-proxy.com" };
      }
      if (command === "cancel_tv_update") return null;
      if (command === "api_feed" && args.size === 50) {
        if (fixture.holdCatalog) await new Promise(resolve => { fixture.releaseCatalog = resolve; });
        if (fixture.catalogMode === "error") throw new Error("fixture catalog offline");
        if (fixture.catalogMode === "repeat") return paged(cards, args, 3);
        return paged(cards, args);
      }
      if (["api_feed", "api_category", "api_original_videos", "api_tag_videos"].includes(command)) return paged(cards, args);
      if (command === "api_rank") return { type: args.kind, items: cards.map((item, index) => ({ ...item, video_id: item.id, rank: index + 1, metric_value: item.hot })) };
      if (command === "api_posts") { if (fixture.failPosts) throw new Error("fixture post channel offline"); return paged(posts, args); }
      if (command === "api_video" || command === "api_post") {
        fixture.detailActive++; fixture.detailMax = Math.max(fixture.detailMax, fixture.detailActive);
        try {
          if (fixture.detailDelay) await new Promise(resolve => setTimeout(resolve, fixture.detailDelay));
          if (fixture.heldDetailIds.includes(args.id)) await new Promise(resolve => fixture.detailReleases.push(resolve));
          // Tauri invoke rejects with a host string. Keep this a string so the
          // app's network-only one-shot retry does not swallow the UI retry test.
          if (fixture.failDetailIds.includes(args.id)) throw "fixture detail unavailable";
          if (command === "api_post") {
            const post = posts.find(item => item.id === args.id); if (!post) throw new Error("Unknown post identity");
            return { ...post, content: "ARTICLE_BODY_MUST_NOT_RENDER" };
          }
          const card = cards.find(item => item.id === args.id); if (!card) throw new Error("Unknown video identity");
          // Episode 2 carries a deliberately long title so the episode grid is
          // exercised with a wrapping label next to a short one.
          const titles = { 1: "", 2: "这是一个非常长的剧集标题用于验证选集格子高度一致且不会撑破布局" };
          return { ...card, counts: { hot: card.hot, collect: 0, comment: 0, like: 0 }, episodes: [1, 2].map(ep => ({ ep_num: ep, title: titles[ep] ?? `第 ${ep} 集`, duration: 60, status: 1 })) };
        } finally { fixture.detailActive--; }
      }
      if (command === "api_play") {
        // Match the current upstream shape: string id, `ep`, and streams.main.
        return { id: String(args.id), ep: args.ep, title: cards.find(item => item.id === args.id)?.title, duration: 60,
          streams: { main: `http://hg.localhost/seg?u=${encodeURIComponent(`${base}/video-${args.id}-${args.ep}.mp4`)}` } };
      }
      if (command === "api_post_playback") {
        fixture.postActive++; fixture.postMax = Math.max(fixture.postMax, fixture.postActive);
        try {
          await new Promise(resolve => setTimeout(resolve, 40));
          if (fixture.failPostIds.includes(args.id)) throw new Error("视频不存在或不可播放");
          return { videos: [7, 12].map(index => ({ index, url: `http://hg.localhost/seg?u=${encodeURIComponent(`${base}/post-${args.id}-${index}.mp4`)}` })) };
        } finally { fixture.postActive--; }
      }
      if (command === "api_topics") return { items: [] };
      if (command === "api_tags") return { categories: [] };
      if (command === "library_saved_list") return [];
      if (command === "source_state") return {
        activeSourceId: "tv-fixture",
        allowUntrusted: true,
        sources: [{
          id: "tv-fixture",
          name: "TV Fixture Source",
          version: "1.0.0",
          description: "TV fixture source",
          author: "Fixture",
          apiVersion: "1",
          runtimeKind: "quickjs",
          origins: [base],
          capabilities: {
            home: true,
            search: true,
            catalog: { categories: true, tags: true, rankings: true, authors: false },
            detail: { episodes: true, related: true, comments: true },
            playback: { hls: true, mp4: true, subtitles: false },
            posts: true,
            account: false,
            lines: true,
          },
          updateUrls: [],
          signature: { status: "unsigned", keyId: "", fingerprint: "" },
          installedAt: 0,
          active: true,
        }],
      };
      if (command === "source_take_deep_link") return null;
      if (command === "source_browser_fetch_complete") return null;
      if (command === "source_cookie_list_all") return [];
      if (command === "source_cookie_status" || command === "source_clear_cookies") {
        return {
          cookieCount: 0,
          manualCount: 0,
          clearanceCount: 0,
          hasClearance: false,
          hasLearnedUa: false,
          preferBrowser: false,
          updatedAt: null,
          origins: [],
        };
      }
      if (command === "source_clear_all_cookies") return null;
      if (command === "source_check_update") return { updated: false, fromVersion: "1.0.0", toVersion: "1.0.0", summary: null };
      if (command === "tv_peer_start") return { url: "", ip: "127.0.0.1", port: 0, token: "" };
      if (command === "source_lan_push_status") return { active: false, pairing: false, url: null, code: null, lastImported: null, lastSync: null };
      if (command === "source_lan_push_start") return { url: "http://192.168.1.50:17656/?t=fixture", ip: "192.168.1.50", port: 17656, code: "1234", token: "fixture" };
      if (command === "source_lan_push_stop") return null;
      if (command === "lan_get_config") {
        fixture.lanConfig ||= { deviceId: "tv-fixture-device", deviceName: "Fixture TV", allowBackground: false };
        return { ...fixture.lanConfig };
      }
      if (command === "lan_session_update_config") {
        fixture.lanConfig ||= { deviceId: "tv-fixture-device", deviceName: "Fixture TV", allowBackground: false };
        if (typeof args.deviceName === "string" && args.deviceName.trim()) fixture.lanConfig.deviceName = args.deviceName.trim();
        if (typeof args.allowBackground === "boolean") fixture.lanConfig.allowBackground = args.allowBackground;
        return { ...fixture.lanConfig };
      }
      if (command === "lan_session_start") {
        fixture.lanConfig ||= { deviceId: "tv-fixture-device", deviceName: "Fixture TV", allowBackground: false };
        if (typeof args.deviceName === "string" && args.deviceName.trim()) fixture.lanConfig.deviceName = args.deviceName.trim();
        if (typeof args.allowBackground === "boolean") fixture.lanConfig.allowBackground = args.allowBackground;
        return {
          deviceId: fixture.lanConfig.deviceId,
          deviceName: fixture.lanConfig.deviceName,
          deviceKind: args.deviceKind || "tv",
          edition: args.edition || "tv",
          discoverable: Boolean(args.discoverable),
          allowBackground: Boolean(fixture.lanConfig.allowBackground),
          ip: "192.168.1.50",
          ips: ["192.168.1.50"],
          port: 17656,
          qrUrl: "http://192.168.1.50:17656/?t=fixture-token&v=2",
          pairCode: "1234",
          expiresInSec: 600,
          localNetworkError: null,
        };
      }
      if (command === "lan_session_stop" || command === "lan_update_local_snapshot" || command === "lan_connect_cancel" || command === "lan_respond_request" || command === "lan_disconnect") return null;
      if (command === "lan_discover_refresh" || command === "lan_list_peers" || command === "lan_unpair_peer") return [];
      if (command === "lan_connect") return { status: "rejected", sessionId: null, peer: null, pairId: null, sas: null };
      if (command === "lan_fetch_peer_catalog") return { peerDeviceId: "", peerName: "", peerKind: "phone", peerEdition: "standard", localSources: [], peerSources: [] };
      if (command === "lan_push_sources" || command === "lan_pull_sources") return { ok: true, imported: [], skipped: [], failed: [] };
      if (command === "lan_push_source_cookies") {
        return { sourceId: String(args.sourceId || ""), cookieCount: 0, originCount: 0 };
      }
      if (command === "lan_sync_state") return { ok: true, remotePayload: null };
      if (command === "lan_send_handoff") return { ok: true, sourceInstalled: true };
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
        const err = cfg.registryError ?? fixture.i18nRegistryError;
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
      if (command === "tv_peer_update_snapshot") return null;
      fixture.unknown.push(command);
      throw new Error(`Unexpected TV fixture IPC: ${command}`);
    },
  };
}
