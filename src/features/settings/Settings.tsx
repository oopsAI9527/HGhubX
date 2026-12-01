import { Button, SegmentedControl, Surface, TextArea } from "../../shared/ui/ios/controls";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, APP_VERSION, hostOf, isMobile, logLine, platform, type CacheStatsReport, type UpdateInfo } from "../../shared/api/api";
import { useStore } from "../../shared/model/store";
import { Modal, Toggle } from "../../shared/ui/ui";
import LinePicker from "./LinePicker";
import ProxySettings from "./ProxySettings";
import SourceManager from "./SourceManager";
import TvQrSyncModal from "./TvQrSyncModal";
import ContentPreferencesSettings from "./ContentPreferencesSettings";
import SettingsSection from "./SettingsSection";
import SettingsDisclosure from "./SettingsDisclosure";
import ReleaseNotes from "./ReleaseNotes";
import { UsageAgreementText } from "../../shared/ui/UsageAgreement";
import { USAGE_AGREEMENT_VERSION } from "../../shared/storage/usageAgreement";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { copyPlaybackLog, formatLogSize, initPlaybackLog, setPlaybackLog, sharePlaybackLog, tracePlayback, usePlaybackLog } from "../../shared/diagnostics/playbackDiagnostics";
import { formatNetDiag, shortVerdict } from "../../shared/diagnostics/netDiagReport";
import { copyText } from "../../shared/lib/clipboard";
import { HAPTIC_LEVELS, setHapticLevel, triggerHaptic, useHapticLevel, type HapticLevel } from "../../shared/lib/haptics";
import { Loader } from "../../shared/ui/ios/effects";
import { isAmbientGlowSupported } from "../playback/AmbientGlow";
import { isBalanceVolumeSupported } from "../playback/balanceVolume";
import { PictureEnhanceSetting } from "../playback/PictureEnhanceSetting";
import SkipIntroOutroSetting from "./SkipIntroOutroSetting";
import IdleControlsSetting from "./IdleControlsSetting";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { IBack, IBoltF, IBroom, IChevR, ICompress, IClose, IFileText, IFilm, IFilter, IGlobe, IHeart, IInfo, ILink, ILockF, IMoon, IRefresh, IScan, IShare, ISpark, ISun, IVol, IVolMute, Logo } from "../../shared/ui/icons";
import { LOCALE_OPTIONS, N_, setLocale, tr, useLocale, type Locale } from "../../shared/i18n";
import { setSystemFont, useSystemFont } from "../../shared/ui/systemFont";

const SETTING_GROUP_TITLES = {
  general: N_("通用"),
  playback: N_("播放"),
  content: N_("内容偏好"),
  sources: N_("视频源与连接"),
  storage: N_("存储与缓存"),
  diagnostics: N_("诊断与日志"),
  about: N_("更新与关于"),
} as const;
type SettingGroup = keyof typeof SETTING_GROUP_TITLES;
const CACHE_LIMIT_TIERS = [128, 256, 512, 1024, 0] as const;

/* 独立设置页：由桌面侧栏或移动端「我的」进入。 */
export default function Settings({ onBack, initialSection }: { onBack: () => void; wide: boolean; initialSection?: "内容偏好" }) {
  const locale = useLocale();
  const hapticLevel = useHapticLevel();
  const systemFont = useSystemFont();
  const [localeBusy, setLocaleBusy] = useState(false);
  const { theme, themePreference, setTheme, favs, history, muteOnStartup, setMuteOnStartup, preferHevc, setPreferHevc, balanceVolume, setBalanceVolume, startupTab, setStartupTab, ambientGlow, setAmbientGlow, skipIntroSecs, skipOutroSecs, oledGuard, setOledGuard, strictSecurity, strictSecurityReady, securityPending, setStrictSecurity, toast, capabilities, activeSource, stack } = useStore();
  const { preferences: contentPrefs } = useContentPreferences();
  const [scrolled, setScrolled] = useState(false);
  const canCategory = capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const startupTabs = ([
    ...(capabilities.home ? [["home", tr("首页")] as const] : []),
    ...(capabilities.search ? [["search", tr("搜索")] as const] : []),
    ...(canCategory ? [["category", tr("分类")] as const] : []),
    ["profile", tr("我的")] as const,
  ]);
  const [about, setAbout] = useState(false);
  const [agreementOpen, setAgreementOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [lineOpen, setLineOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [pairedCount, setPairedCount] = useState(0);
  const [sourceHint, setSourceHint] = useState("");
  const [lineBase, setLineBase] = useState("");
  const [lineLoaded, setLineLoaded] = useState(false);
  const [autoLineOn, setAutoLineOn] = useState(autoLineEnabled);
  const clearBusy = useRef(false);
  const [clearError, setClearError] = useState("");
  const [cacheInfo, setCacheInfo] = useState<CacheStatsReport | null>(null);
  const [cacheSavingLimit, setCacheSavingLimit] = useState(false);
  const [lineError, setLineError] = useState("");
  const [clearing, setClearing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  /** 应用内更新进行到哪一步（空串=没在更新） */
  const [updating, setUpdating] = useState("");
  const playbackLog = usePlaybackLog();
  const [copyingLog, setCopyingLog] = useState(false);
  const [sharingLog, setSharingLog] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagReport, setDiagReport] = useState<string | null>(null);
  const [copyingReport, setCopyingReport] = useState(false);
  const initialGroup: SettingGroup | undefined = initialSection === "内容偏好" ? "content" : undefined;
  const [openGroups, setOpenGroups] = useState(() => new Set<SettingGroup>(initialGroup ? [initialGroup] : []));
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!initialGroup) return;
    const frame = requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${initialGroup}`);
      target?.scrollIntoView({ block: "start", behavior: "instant" });
      target?.querySelector<HTMLElement>(".ios-settings-trigger")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialGroup]);
  const section = (group: SettingGroup, icon: ReactNode, summary: string | undefined, children: ReactNode) => <SettingsSection
    key={group} group={group} title={SETTING_GROUP_TITLES[group]} icon={icon} summary={summary}
    open={openGroups.has(group)} onToggle={() => setOpenGroups(previous => {
      const next = new Set(previous);
      if (next.has(group)) next.delete(group); else next.add(group);
      return next;
    })}>{children}</SettingsSection>;

  useEffect(() => { void initPlaybackLog(); }, []);

  const readLine = () => { api.lineState().then((state) => { setLineBase(state.base); setLineError(""); setLineLoaded(true); }).catch(() => setLineError(tr("线路读取失败，点击重新选择"))); };
  const readSource = () => {
    api.sourceState().then((s) => {
      const active = s.sources.find((x) => x.active);
      setSourceHint(active ? `${active.name} v${active.version}` : tr("未设置"));
    }).catch(() => setSourceHint(""));
  };
  const refreshPeers = () => {
    if (!isMobile) return;
    void api.tvPeerList().then((list) => setPairedCount(list.length)).catch(() => {});
  };
  const readCache = () =>
    api.cacheStats().then((s) => { if (s && typeof s.usedBytes === "number") setCacheInfo(s); }).catch(() => {});
  const formatCacheBytes = (bytes: number) => {
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 * 1024 ? 1 : 2).replace(/\.0+$/, "")} GB`;
    }
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return bytes > 0 ? "< 1 KB" : "0 KB";
  };
  const formatCacheLimitLabel = (mb: number) =>
    mb === 0 ? tr("无上限") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
  const cacheLimitMb = cacheInfo
    ? (cacheInfo.unlimited || cacheInfo.limitMb === 0 ? 0 : (cacheInfo.limitMb ?? Math.round(cacheInfo.limitBytes / (1024 * 1024))))
    : 128;
  const cacheUnlimited = cacheLimitMb === 0;
  useEffect(() => {
    const sync = () => { if (capabilities.lines) readLine(); readSource(); refreshPeers(); void readCache(); setAutoLineOn(autoLineEnabled()); };
    sync();
    window.addEventListener("hg:line-changed", sync);
    window.addEventListener("hg:auto-line-changed", sync);
    window.addEventListener("hg:source-changed", sync);
    return () => {
      window.removeEventListener("hg:line-changed", sync);
      window.removeEventListener("hg:auto-line-changed", sync);
      window.removeEventListener("hg:source-changed", sync);
    };
  }, [capabilities.lines]);

  const checkUpdate = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const info = await api.checkUpdate();
      if (info.has_update) setUpdate(info);
      else toast(tr("已是最新版本 v{0}", info.current), "ok");
    } catch (e) {
      toast((e as Error).message || tr("检查更新失败"), "info");
    } finally {
      setChecking(false);
    }
  };
  /** 更新：用系统浏览器打开下载页，由系统/浏览器完成下载与安装。
   *
   * 不再自己下载 APK 并调安装器 —— 那条路在安卓上要额外过 FileProvider
   * 与「安装未知应用」授权，失败点多，体验并不比浏览器好。
   */
  const doUpdate = async () => {
    if (!update) return;
    setUpdating(tr("打开中…"));
    try {
      await api.openUrl(update.url);
    } catch (e) {
      await copyText(update.url)
        .then(() => toast(tr("下载地址已复制，可在浏览器粘贴打开"), "ok"))
        .catch(() => toast((e as Error).message || tr("打开失败"), "info"));
    } finally {
      setUpdating("");
    }
  };

  const showBack = isMobile || stack.length > 1;
  const themeSummary = themePreference === "system" ? tr("跟随") : theme === "dark" ? tr("深色") : tr("浅色");
  const localeSummary = LOCALE_OPTIONS.find((o) => o.id === locale)?.label ?? locale;
  const playbackSummary = [
    preferHevc && tr("优先高清"),
    skipIntroSecs > 0 && tr("片头 {0}秒", skipIntroSecs),
    skipOutroSecs > 0 && tr("片尾 {0}秒", skipOutroSecs),
  ].filter(Boolean).join(" · ");
  const contentSummary = contentPrefs.paused
    ? tr("屏蔽已暂停")
    : contentPrefs.blockedTags.length > 0
      ? tr("已屏蔽 {0} 个标签", contentPrefs.blockedTags.length)
      : tr("未设置屏蔽");
  const dataSummary = cacheInfo
    ? `${formatCacheBytes(cacheInfo.usedBytes)} / ${formatCacheLimitLabel(cacheLimitMb)}`
    : tr("{0} 部收藏 · {1} 条观看记录", favs.length, history.length);
  const sourceSummary = sourceHint || (lineBase ? hostOf(lineBase) : tr("未设置"));
  const diagSummary = playbackLog.enabled ? tr("详细日志已开启") : tr("仅基础日志");

  return (
    <div className="ios-page ios-settings-page absolute inset-0 bg-bg flex flex-col">
      {showBack ? (
        <div data-settings-header className="ios-subpage-header shrink-0" style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0 }}>
          <div className="ios-subpage-bar ios-settings-column">
            <Button onClick={onBack} aria-label={tr("返回")} className="ios-nav-btn"><IBack size={20} /></Button>
            <h1 className="text-[17px] font-bold text-on">{tr("设置")}</h1>
          </div>
        </div>
      ) : (
        <div data-settings-header className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className="ios-settings-column">
            <h1 className="ios-page-title text-on">{tr("设置")}</h1>
          </div>
        </div>
      )}
      <div data-settings-scroll className="ios-page-body flex-1 min-h-0 scroll-y pt-3" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)}>
        <div ref={contentRef} className="ios-settings-column ios-settings-content">
          {section("general", <ISpark size={16} />, `${themeSummary} · ${localeSummary}${systemFont ? ` · ${tr("系统字体")}` : ""}`, <>
            <div className="ios-appearance-row items-center">
              <span className="ios-setting-icon">{themePreference === "system" ? <IRefresh size={16} /> : theme === "dark" ? <IMoon size={16} /> : <ISun size={16} />}</span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("外观模式")}</div>
                <div className="text-[12px] text-mut">{themePreference === "system" ? tr("跟随系统（当前{0}）", theme === "dark" ? tr("深色") : tr("浅色")) : theme === "dark" ? tr("深色外观") : tr("浅色外观")}</div>
              </div>
              <SegmentedControl className="ios-appearance-picker" aria-label={tr("外观模式")} activeIndex={(["system", "light", "dark"] as const).indexOf(themePreference)}>
                {([['system', tr("跟随")], ['light', tr("浅色")], ['dark', tr("深色")]] as const).map(([value, label]) => (
                  <Button key={value} type="button" aria-pressed={themePreference === value}
                    onClick={() => setTheme(value)}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <div className="ios-appearance-row items-center">
              <span className="ios-setting-icon"><IGlobe size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("语言")}</div>
                <div className="text-[12px] text-mut">{tr("默认简体中文；切换后立即生效")}</div>
              </div>
              <SegmentedControl className="ios-language-picker" aria-label={tr("界面语言")} activeIndex={LOCALE_OPTIONS.findIndex((o) => o.id === locale)}>
                {LOCALE_OPTIONS.map((option) => (
                  <Button key={option.id} type="button" disabled={localeBusy} aria-pressed={locale === option.id}
                    onClick={() => {
                      if (localeBusy || option.id === locale) return;
                      setLocaleBusy(true);
                      void setLocale(option.id as Locale)
                        .catch((e) => toast(e instanceof Error ? e.message : tr("语言包加载失败"), "info"))
                        .finally(() => setLocaleBusy(false));
                    }}>
                    {option.label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IFileText size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("使用系统字体")}</div>
                <div className="text-[12px] text-mut">{tr("开启后使用系统默认界面字体")}</div>
              </div>
              <Toggle desktop on={systemFont} onChange={(on) => {
                if (!setSystemFont(on)) toast(tr("字体已生效，保存失败，请重试"), "info");
              }} label={tr("使用系统字体")} />
            </div>
            {isMobile && <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("按键震动反馈")}</div>
                <div className="text-[12px] text-mut">{tr("点击按键与手势操作时的触感反馈强度")}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("按键震动反馈")} activeIndex={HAPTIC_LEVELS.indexOf(hapticLevel)}>
                {([["off", tr("关")], ["light", tr("轻")], ["medium", tr("中")], ["strong", tr("强")]] as readonly [HapticLevel, string][]).map(([level, label]) => (
                  <Button key={level} type="button" data-no-haptic aria-pressed={hapticLevel === level}
                    onClick={() => {
                      setHapticLevel(level);
                      if (level !== "off") triggerHaptic("tap", level);
                    }}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>}
            <div className="ios-settings-row flex-wrap">
              <div className="w-full text-[14px] text-on">{tr("启动时打开的页面")}</div>
              <SegmentedControl className="w-full" aria-label={tr("启动时打开的页面")} activeIndex={Math.max(0, startupTabs.findIndex(([value]) => value === startupTab))}>
                {startupTabs.map(([value, label]) => (
                  <Button key={value} type="button" aria-pressed={startupTab === value} onClick={() => setStartupTab(value)}>{label}</Button>
                ))}
              </SegmentedControl>
            </div>
          </>)}

          {section("playback", <IFilm size={16} />, playbackSummary, <>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVolMute size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("启动时静音")}</div>
                <div className="text-[12px] text-mut">{tr("默认开启，每次启动均静音；关闭后记住上次静音状态。下次启动生效。")}</div>
              </div>
              <Toggle desktop on={muteOnStartup} onChange={setMuteOnStartup} label={tr("启动时静音")} />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("优先高清")}</div>
                <div className="text-[12px] text-mut">{tr("有高清就用 HEVC，播不了会自动切回标准")}</div>
              </div>
              <Toggle desktop on={preferHevc} onChange={setPreferHevc} label={tr("优先高清")} />
            </div>
            <PictureEnhanceSetting />
            {isAmbientGlowSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><ISun size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("微光效果")}</div>
                <div className="text-[12px] text-mut">{tr("画面颜色会轻微扩散到黑边，关闭可省电")}</div>
              </div>
              <Toggle desktop on={ambientGlow} onChange={setAmbientGlow} label={tr("微光效果")} />
            </div>}
            {isMobile && isBalanceVolumeSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVol size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("平衡音量")}</div>
                <div className="text-[12px] text-mut">{tr("自动压低突然变大的音效，让台词更稳；音乐和现场内容可能被轻微压缩")}</div>
              </div>
              <Toggle desktop on={balanceVolume} onChange={setBalanceVolume} label={tr("平衡音量")} />
            </div>}
            <SkipIntroOutroSetting />
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IMoon size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("OLED 防烧屏")}</div>
              </div>
              <Toggle desktop on={oledGuard} onChange={setOledGuard} label={tr("OLED 防烧屏")} />
            </div>
            <IdleControlsSetting />
          </>)}

          {section("content", <IFilter size={16} />, contentSummary, <ContentPreferencesSettings />)}

          {section("sources", <IGlobe size={16} />, sourceSummary, <>
            <Button onClick={() => setSourceOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("视频源")}</div>
                <div className="text-[12px] text-mut truncate">{sourceHint || tr("未设置")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {isMobile && (
              <Button onClick={() => setQrOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IScan size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("连接 TV")}</div>
                  {pairedCount > 0 && <div className="text-[12px] text-mut">{tr("已配对 {0} 台", pairedCount)}</div>}
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {capabilities.lines && (
              <Button onClick={() => setLineOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IBoltF size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("播放线路")}</div>
                  <div className="text-[12px] text-mut truncate">{lineError || (lineBase ? hostOf(lineBase) : lineLoaded ? tr("未设置") : tr("读取中…"))}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {capabilities.lines && (
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IRefresh size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("自动选择线路")}</div>
                  <div className="text-[12px] text-mut">{tr("默认线路不可用时检测备选线路；关闭后保留手动选择")}</div>
                </div>
                <Toggle desktop label={tr("自动选择线路")} on={autoLineOn} onChange={(on) => {
                  void setAutoLine(on).catch(() => toast(tr("自动选线暂停失败，请重试"), "info"));
                  setAutoLineOn(on);
                  toast(on ? tr("已开启自动选择线路") : tr("已关闭自动选线，可手动选择播放线路"), "info");
                }} />
              </div>
            )}
            <ProxySettings />
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><ILockF size={15} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("严格安全模式")}</div>
                <div className="text-[12px] text-mut">
                  {strictSecurityReady && !strictSecurity
                    ? tr("当前为兼容模式，可重新开启保护")
                    : tr("为外部内容和网络请求提供额外保护")}
                </div>
              </div>
              <Toggle desktop
                on={strictSecurity}
                disabled={!strictSecurityReady || securityPending}
                onChange={(on) => {
                  void setStrictSecurity(on).then(() => {
                    toast(on ? tr("已开启严格安全模式") : tr("已切换为兼容模式"), "info");
                  }).catch(() => toast(tr("安全设置保存失败，已保持原模式"), "info"));
                }}
                label={tr("严格安全模式")}
              />
            </div>
          </>)}

          {section("storage", <IBroom size={16} />, dataSummary, <>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IHeart size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("本地片库")}</div>
                <div className="text-[12px] text-mut">{tr("{0} 部收藏 · {1} 条观看记录", favs.length, history.length)}</div>
              </div>
            </div>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("缓存上限")}</div>
                <div className="text-[12px] text-mut">{cacheUnlimited
                  ? tr("当前不限制缓存大小，建议空间充足时使用")
                  : tr("超出 {0} 后自动淘汰较早缓存", formatCacheLimitLabel(cacheLimitMb))}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("缓存上限")}
                activeIndex={CACHE_LIMIT_TIERS.indexOf(cacheLimitMb as typeof CACHE_LIMIT_TIERS[number])}>
                {CACHE_LIMIT_TIERS.map((mb) => (
                  <Button key={mb} type="button" disabled={cacheSavingLimit} aria-pressed={cacheLimitMb === mb}
                    onClick={() => {
                      if (cacheSavingLimit || cacheLimitMb === mb) return;
                      setCacheSavingLimit(true);
                      void api.setCacheLimit(mb)
                        .then((next) => {
                          setCacheInfo(next);
                          toast(mb === 0
                            ? tr("缓存上限已设为无上限")
                            : tr("缓存上限已设为 {0}", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(e instanceof Error ? e.message : tr("保存失败，请重试"), "info"))
                        .finally(() => setCacheSavingLimit(false));
                    }}>
                    {formatCacheLimitLabel(mb)}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <Button onClick={() => { setClearError(""); void readCache(); setClearOpen(true); }} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("清理缓存")}</div>
                <div className="text-[12px] text-mut">{cacheInfo && cacheInfo.usedBytes > 0
                  ? (cacheUnlimited
                      ? tr("当前已占用 {0} · 无上限", formatCacheBytes(cacheInfo.usedBytes))
                      : tr("当前已占用 {0} / {1}", formatCacheBytes(cacheInfo.usedBytes), formatCacheLimitLabel(cacheLimitMb)))
                  : (cacheUnlimited
                      ? tr("当前无缓存占用 · 上限无上限")
                      : tr("当前无缓存占用 · 上限 {0}", formatCacheLimitLabel(cacheLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          </>)}

          {section("diagnostics", <IFileText size={16} />, diagSummary, <>
            {/* 打不开时先点这里：把 DNS / 代理 / HTTP 结果复制给维护者 */}
            <Button disabled={diagnosing} onClick={async () => {
              setDiagnosing(true);
              try {
                const diag = await api.netDiag();
                // 落盘走原始 JSON（便于脚本统计），复制给对方的是分段可读报告。
                logLine(`[net_diag] ${JSON.stringify(diag)}`);
                const http = (diag.http ?? {}) as { ms?: number; status?: number };
                const dns = (diag.dns ?? {}) as { count?: number; has_fake_ip?: boolean };
                const env = (diag.env ?? {}) as Record<string, unknown>;
                tracePlayback("net.diag", {
                  verdict: String(diag.verdict ?? ""),
                  host: hostOf(String(diag.host ?? "")), http_status: http.status ?? null, http_ms: http.ms ?? null,
                  dns_count: dns.count ?? null, fake_ip: dns.has_fake_ip ?? null,
                  proxy: Object.values(env).some(Boolean), strict: strictSecurity,
                });
                const report = formatNetDiag(diag);
                try {
                  await copyText(report);
                  toast(tr("诊断已复制 · {0}", shortVerdict(diag)), "ok");
                } catch {
                  setDiagReport(report);
                  toast(tr("诊断已完成，复制失败，可在报告中重试"), "info");
                }
              } catch (e) {
                const detail = e instanceof Error ? e.message : typeof e === "string" ? e : tr("请稍后重试");
                toast(tr("网络诊断失败：{0}", detail), "info");
              } finally {
                setDiagnosing(false);
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{diagnosing ? tr("正在诊断…") : tr("网络诊断")}</div>
                <div className="text-[12px] text-mut">{tr("检查连接并复制诊断报告")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("播放诊断日志")}</div>
                <div className="text-[12px] text-mut">{tr("版本、平台、当前线路和播放失败原因始终记录；开关只额外记录拖动与缓冲细节")}</div>
                {playbackLog.error && <div role="alert" className="text-[12px] text-danger">{playbackLog.error}</div>}
              </div>
              <Toggle desktop label={tr("播放诊断日志")} on={playbackLog.enabled} disabled={!playbackLog.ready || playbackLog.pending}
                onChange={(on) => { void setPlaybackLog(on).then(() => toast(on ? tr("已开启播放诊断，请复现问题") : tr("已关闭播放诊断，已有日志保留"), "ok")).catch(() => toast(tr("日志设置保存失败，请重试"), "info")); }} />
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || copyingLog} onClick={async () => {
              setCopyingLog(true);
              try { await copyPlaybackLog(); toast(tr("播放诊断日志已复制"), "ok"); }
              catch (e) { toast((e as Error).message ? tr((e as Error).message) : tr("复制日志失败"), "info"); }
              finally { setCopyingLog(false); }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{copyingLog ? tr("正在复制…") : tr("复制播放诊断日志")}</div>
                <div className="text-[12px] text-mut">{tr("含版本、平台、当前线路和播放失败原因")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button disabled={!playbackLog.ready || playbackLog.pending || sharingLog} onClick={async () => {
              setSharingLog(true);
              try {
                const res = await sharePlaybackLog({ title: tr("HGhubX 全量诊断日志"), isMobile, platform });
                if (res.method === "cancelled") return;
                const size = formatLogSize(res.bytes);
                if (res.method === "share") toast(tr("已调起分享（{0}）", size), "ok");
                else if (res.method === "reveal") toast(tr("全量日志已保存并打开位置（{0}）", size), "ok");
                else if (res.path && !isMobile) toast(tr("全量日志已保存（{0}）：{1}", size, res.path), "ok");
                else toast(tr("全量日志已导出（{0}）", size), "ok");
              } catch (e) {
                toast((e as Error).message ? tr((e as Error).message) : tr("分享日志失败"), "info");
              } finally {
                setSharingLog(false);
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IShare size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{sharingLog ? tr("正在导出…") : tr("分享全量诊断日志")}</div>
                <div className="text-[12px] text-mut">{(isMobile || platform === "harmony") ? tr("导出完整日志（含轮转与错误记录），直接调起系统分享") : tr("导出完整日志到下载目录并打开位置，不受剪贴板长度限制")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {playbackLog.path && <SettingsDisclosure title={tr("查看日志保存位置")} icon={<IFileText size={16} />}>
              {playbackLog.path}
            </SettingsDisclosure>}
          </>)}
          {section("about", <IInfo size={16} />, `v${APP_VERSION}`, <>
            <Button onClick={checkUpdate} disabled={checking} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon">{checking ? <Loader label={tr("正在检查更新")} className="size-4" /> : <IRefresh size={16} />}</span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("检查更新")}</div>
                <div className="text-[12px] text-mut">{checking ? tr("检查中…") : tr("当前版本 v{0}", APP_VERSION)}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button onClick={() => setAbout(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("关于 HGhubX")}</div>
                <div className="text-[12px] text-mut">{tr("版本 {0} · 仅限非商业使用", APP_VERSION)}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button onClick={() => setAgreementOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><ILockF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("使用条款与免责声明")}</div>
                <div className="text-[12px] text-mut">{tr("查看完整协议与中国大陆下载传播限制")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          </>)}

          {isMobile && <div className="text-center text-[12px] text-dim mt-5">{tr("HGhubX {0} · {1} 客户端", APP_VERSION, platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "harmony" ? "HarmonyOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows")}</div>}
        </div>
      </div>

      {capabilities.lines && <LinePicker open={lineOpen} onClose={() => { setLineOpen(false); readLine(); }} />}
      <SourceManager open={sourceOpen} onClose={() => { setSourceOpen(false); readSource(); }} />
      {isMobile && <TvQrSyncModal open={qrOpen} initialView={pairedCount > 0 ? "hub" : "scan"} onClose={() => { setQrOpen(false); readSource(); refreshPeers(); }} onSuccess={() => { readSource(); refreshPeers(); }} />}

      <Modal label={tr("使用条款与免责声明")} open={agreementOpen} onClose={() => setAgreementOpen(false)} width={680}>
        <div className="flex flex-col min-h-0 max-h-[78dvh]">
          <div className="shrink-0 flex items-center justify-between gap-3 p-4 border-b border-s3">
            <h2 className="text-[17px] font-bold text-on">{tr("使用条款与免责声明")}</h2>
            <Button className="ios-icon-button" aria-label={tr("关闭")} onClick={() => setAgreementOpen(false)}><IClose size={18} /></Button>
          </div>
          <div className="flex-1 min-h-0 scroll-y p-4 select-text" tabIndex={0} aria-label={tr("协议正文")}>
            <p className="text-[12px] text-mut mb-4">{tr("协议版本 {0} · 查看协议不会更改本机确认记录", USAGE_AGREEMENT_VERSION)}</p>
            <UsageAgreementText />
          </div>
        </div>
      </Modal>

      <Modal label={tr("网络诊断报告")} open={diagReport !== null} onClose={() => setDiagReport(null)} width={520}>
        <div className="p-5">
          <h2 className="text-[15px] font-bold text-on">{tr("网络诊断报告")}</h2>
          <p className="text-[13px] text-mut mt-2">{tr("诊断已完成，自动复制未成功。可以重试复制，或在下方选择报告文字。")}</p>
          <TextArea readOnly aria-label={tr("网络诊断报告")} value={diagReport ?? ""}
            className="w-full h-64 mt-3 p-3 rounded-(--r-sm) bg-s3 text-[12px] text-on resize-none" />
          <div className="flex gap-2 mt-4">
            <Button variant="secondary" onClick={() => setDiagReport(null)} className="flex-1 min-h-11">{tr("关闭")}</Button>
            <Button variant="primary" disabled={copyingReport} onClick={async () => {
              if (diagReport === null) return;
              setCopyingReport(true);
              try { await copyText(diagReport); toast(tr("网络诊断报告已复制"), "ok"); setDiagReport(null); }
              catch { toast(tr("复制失败，请选择报告文字手动复制"), "info"); }
              finally { setCopyingReport(false); }
            }} className="flex-1 min-h-11">{copyingReport ? tr("正在复制…") : tr("复制报告")}</Button>
          </div>
        </div>
      </Modal>

      <Modal label={tr("关于 HGhubX")} open={about} onClose={() => setAbout(false)} width={392}>
        <div className="p-5">
          <div className="flex items-center gap-3">
            <Logo size={44} className="shrink-0 rounded-(--r-sm) glow-neon" />
            <div>
              <div className="text-[16px] font-bold text-on leading-tight">HGhubX</div>
              <div className="text-[12px] text-mut mt-0.5">v{APP_VERSION}</div>
            </div>
          </div>

          <Surface className="mt-4 rounded-(--r-sm) bg-s3/60 p-3 text-[12px] text-mut leading-relaxed">{tr("仅限符合使用条款的成年人使用；禁止在中国大陆地区下载和传播本软件及相关资源。 第三方内容的权利属于各自权利人，访问内容不代表获得下载或传播授权。")}</Surface>

          <div className="mt-4 divide-y divide-s3">
            <Button aria-label={tr("打开项目仓库")} onClick={() => { api.openUrl("https://github.com/zxsos/HGhubX").catch(() => { copyText("https://github.com/zxsos/HGhubX").then(() => toast(tr("仓库地址已复制"), "ok")).catch(() => {}); }); }}
              className="w-full flex items-center gap-2 py-2.5 text-left pressable">
              <ILink size={15} className="text-mut" />
              <span className="text-[13px] text-on/85">github.com/zxsos/HGhubX</span>
              <span className="ml-auto text-[12px] text-primary">{tr("打开")}</span>
            </Button>
            <div className="flex items-center gap-2 py-2.5">
              <IInfo size={15} className="text-mut" />
              <span className="text-[13px] text-on/85">PolyForm Noncommercial 1.0.0</span>
              <span className="ml-auto text-[12px] text-mut">{tr("仅限非商业")}</span>
            </div>
          </div>

          <Button variant="secondary" onClick={() => setAbout(false)} className="mt-4 w-full min-h-11">{tr("知道了")}</Button>
        </div>
      </Modal>

      <Modal label={tr("清理缓存")} open={clearOpen} onClose={() => { if (!clearBusy.current) setClearOpen(false); }} width={330}>
        <div className="p-5">
          <div className="text-[15px] font-bold text-on">{tr("清理缓存")}</div>
          <p className="text-[13px] text-mut leading-relaxed mt-2">
            {cacheUnlimited
              ? tr("将彻底清理已缓存的图片、视频缓冲与网页媒体文件，释放占用空间。当前上限为无上限；登录状态、收藏、观看记录与设置均会保留。")
              : tr("将彻底清理已缓存的图片、视频缓冲与网页媒体文件，释放占用空间。超出 {0} 时也会自动淘汰较早缓存；登录状态、收藏、观看记录与设置均会保留。", formatCacheLimitLabel(cacheLimitMb))}
          </p>
          {clearError && <p role="alert" className="text-[13px] text-danger mt-3">{clearError}</p>}
          <div className="flex gap-2 mt-5">
            <Button variant="secondary" disabled={clearing} onClick={() => setClearOpen(false)} className="flex-1 min-h-11">{tr("取消")}</Button>
            <Button variant="primary" disabled={clearing} onClick={async () => {
              if (clearBusy.current) return;
              clearBusy.current = true;
              setClearing(true); setClearError("");
              try {
                const res = await api.clearCache();
                await readCache();
                setClearOpen(false);
                toast(
                  res.freedBytes && res.freedBytes > 0
                    ? tr("缓存已清理，释放 {0}", formatCacheBytes(res.freedBytes))
                    : tr("缓存已清理"),
                  "ok",
                );
              } catch (error) {
                setClearError(error instanceof Error ? error.message : String(error || tr("清理失败，请重试")));
              } finally { clearBusy.current = false; setClearing(false); }
            }} className="flex-1 min-h-11 font-semibold">
              {clearing ? tr("清理中…") : tr("确定清理")}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal label={tr("发现新版本")} open={!!update?.has_update} onClose={() => setUpdate(null)} width={392}>
        <div className="p-5">
          <h2 className="text-[16px] font-bold text-on">{tr("发现新版本")}</h2>
          <p className="text-[12px] text-mut mt-1.5">
            v{update?.current} → <b className="text-on">v{update?.latest}</b>
            {update?.published_at ? ` · ${update.published_at.slice(0, 10)}` : ""}
          </p>
          {!!update?.notes && <ReleaseNotes notes={update.notes} />}
          <div className="flex gap-2 mt-4">
            <Button variant="secondary" onClick={() => setUpdate(null)} disabled={!!updating} className="flex-1 min-h-11">{tr("稍后")}</Button>
            <Button variant="primary" onClick={() => void doUpdate()} disabled={!!updating} className="flex-1 min-h-11 font-semibold">
              {updating || tr("前往下载")}
            </Button>
          </div>
          <div className="mt-2.5">
            <SettingsDisclosure title={tr("下载地址")} icon={<ILink size={16} />}>{update?.url}</SettingsDisclosure>
          </div>
        </div>
      </Modal>
    </div>
  );
}
