import { useLibrarySource } from "../shared/model/librarySource";
import { LiquidIndicator, Loader } from "../shared/ui/ios/effects";
import { Button } from "../shared/ui/ios/controls";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent as ReactAnimationEvent, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { NAV_BUCKETS, useAccount, useLoginModal, useNavigation, useNavigationActions, useNavigationStack, usePlaybackChrome, usePreferences, useSourceState, useToast, type NavBucket, type Page, type Tab } from "../shared/model/store";
import { PageCoveredContext, PageEnteringContext } from "../shared/model/pageVisibility";
import {
  clearDesktopVideoDimensions,
  exitPortraitDock,
  getPortraitDockSnapshot,
  isDesktopPortraitDockSupported,
  resetPortraitDockOnStartup,
  usePortraitDock,
} from "../shared/model/portraitDock";
import {
  exitDesktopMiniPip,
  getDesktopMiniPipSnapshot,
  isDesktopMiniPipActive,
  isDesktopMiniPipSupported,
  resetDesktopMiniPipOnStartup,
  useDesktopMiniPip,
} from "../shared/model/desktopMiniPip";
import {
  closeQuickOverlay,
  notifySiteAccessResolved,
  openSourceSwitcher as requestOpenSourceSwitcher,
  useQuickOverlay,
  useSiteAccessOverlay,
} from "../shared/model/quickOverlays";
import { ActiveSourcePill } from "../shared/ui/ActiveSourcePill";
import { api, APP_VERSION, isMobile, platform, selfTest, type SourceCookiesUpdatedEvent } from "../shared/api/api";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { exportSourceOrganizationMap } from "../shared/lan/merge";
import {
  LAN_EVENTS,
  type LanHandoffEvent,
  type LanSourcesReceivedEvent,
  type LanSyncPayload,
  type LanSyncReceivedEvent,
} from "../shared/lan/types";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { autoLineEnabled } from "../shared/network/autoLine";
import { readLanBgSync, writeLanBgSync } from "../shared/storage/storage";
import {
  applyStandardLanSyncPayload,
  isLanInterconnectForegroundActive,
  notifyLanSourceChanged,
  standardDeviceKind,
} from "../features/settings/lanBridge";
import { runBack, subscribeNativeBack, syncOhosBackIntercept, useHasBackConsumer } from "../shared/lib/back";
import { retainDarkSystemBarSurface } from "../shared/lib/systemTheme";
import { findPreviousStackLayer, useEdgeSwipeBack, wasRecentEdgeSwipeBack } from "../shared/ui/hooks/useEdgeSwipeBack";
import { useLongPress } from "../shared/ui/hooks/useLongPress";
import { exitApp } from "../shared/lib/appLifecycle";
import { exitDocumentFullscreen, getFullscreenElement } from "../shared/lib/fullscreen";
import { initMobileHaptics, triggerHaptic } from "../shared/lib/haptics";
import Home from "../features/feed/Home";
import { DuoSeatedDeckContext, HomeNavIdleContext, type HomeNavIdle } from "../features/feed/fsIdle";
import { Empty, ToastHost } from "../shared/ui/ui";
import ErrorBoundary from "../shared/ui/ErrorBoundary";
import { tracePlayback } from "../shared/diagnostics/playbackDiagnostics";
import { IGrid, IGridF, IHome, IHomeF, ISearch, ISearchF, IUser, IUserF } from "../shared/ui/icons";
import { useAndroidMd3Enabled } from "../shared/lib/dynamicColor";
import { isNativePipActive, subscribeNativePip } from "../features/playback/nativePip";
import { isVideoInWebPip, subscribeWebPip } from "../features/playback/webPip";
import AppUpdateDot from "../shared/ui/AppUpdateDot";
import { useAppUpdate, useAppUpdateDialog, useAppUpdatePromptVisible } from "../shared/model/appUpdater";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr, useLocale } from "../shared/i18n";
import DemoSourceBanner from "./DemoSourceBanner";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { useViewportLayout, useViewportRootSync, type DuoBarEdge } from "../shared/lib/viewportLayout";

// Desktop-only window chrome and launch language bar load lazily on desktop, never fetched on mobile cold start.
const loadDesktopChrome = () => import("./shell/DesktopChrome");
const DesktopTitleBar = lazy(() => loadDesktopChrome().then(module => ({ default: module.DesktopTitleBar })));
const DesktopRail = lazy(() => loadDesktopChrome().then(module => ({ default: module.DesktopRail })));
const DesktopMiniPipOverlay = lazy(() => import("./shell/DesktopMiniPipOverlay"));
const ResizeHandles = lazy(() => import("./shell/ResizeHandles"));
const QuickLanguageBar = lazy(() => import("../shared/ui/QuickLanguageBar"));
const LazyAppUpdatePrompt = lazy(() => import("../features/settings/AppUpdatePrompt"));

// Local chunks load on first visit; visited tabs stay mounted as before.
// Feed (+ hls.js) is separated from the initial shell so cold start mounts chrome and
// starts app_boot / autoLine / api_feed before compiling the 524 kB media engine.
const Feed = lazy(() => import("../features/feed/Feed"));
const loadSearch = () => import("../features/search/Search");
const LazySearch = lazy(loadSearch);
const RankPage = lazy(() => loadSearch().then(module => ({ default: module.RankPage })));
const loadCategory = () => import("../features/category/Category");
const LazyCategory = lazy(loadCategory);
const ChannelPage = lazy(() => loadCategory().then(module => ({ default: module.ChannelPage })));
const loadLibrary = () => import("../features/library/LibraryPage");
const LazyLibrary = lazy(loadLibrary);
const loadProfile = () => import("../features/account/Profile");
const LazyProfile = lazy(loadProfile);
const loadSettings = () => import("../features/settings/Settings");
const LazySettingsPage = lazy(loadSettings);

// Only warm code chunks on idle. Never mount pages, start IPC or cache a failed import.
let WarmSearch: typeof import("../features/search/Search").default | undefined;
let WarmCategory: typeof import("../features/category/Category").default | undefined;
let WarmLibrary: typeof import("../features/library/LibraryPage").default | undefined;
let WarmProfile: typeof import("../features/account/Profile").default | undefined;
let WarmSettingsPage: typeof import("../features/settings/Settings").default | undefined;

function useWarmRootTabs(active: boolean, availableTabs: readonly Tab[]) {
  const canSearch = availableTabs.includes("search");
  const canCategory = availableTabs.includes("category");
  const canProfile = availableTabs.includes("profile");
  useEffect(() => {
    if (!active) return;
    if ((!canSearch || WarmSearch) && (!canCategory || WarmCategory) && WarmLibrary && (!canProfile || WarmProfile)) return;
    let idle: number | undefined;
    const warm = () => {
      if (canSearch && !WarmSearch) void loadSearch().then(module => { WarmSearch = module.default; }).catch(() => {});
      if (canCategory && !WarmCategory) void loadCategory().then(module => { WarmCategory = module.default; }).catch(() => {});
      if (!WarmLibrary) void loadLibrary().then(module => { WarmLibrary = module.default; }).catch(() => {});
      if (canProfile && !WarmProfile) void loadProfile().then(module => { WarmProfile = module.default; }).catch(() => {});
    };
    const delay = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(warm, { timeout: 2200 });
      } else warm();
    }, 1200);
    return () => {
      window.clearTimeout(delay);
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
    };
  }, [active, canSearch, canCategory, canProfile]);
}

function useWarmSettings(active: boolean) {
  useEffect(() => {
    if (!isMobile || !active || WarmSettingsPage) return;
    let idle: number | undefined;
    const warm = () => {
      if (!WarmSettingsPage) void loadSettings().then(module => { WarmSettingsPage = module.default; }).catch(() => {});
    };
    const delay = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(warm, { timeout: 1200 });
      } else warm();
    }, 300);
    return () => {
      window.clearTimeout(delay);
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
    };
  }, [active]);
}

const SourceQuickSwitcher = lazy(() => import("../features/settings/SourceQuickSwitcher"));
const SourceManager = lazy(() => import("../features/settings/SourceManager"));
const LinePicker = lazy(() => import("../features/settings/LinePicker"));
const ProxySettingsOverlay = lazy(() => import("../features/settings/ProxySettings").then(module => ({ default: module.ProxySettingsOverlay })));
const SiteAccessQuickOverlay = lazy(() => import("../features/settings/SourceSiteAccessPanel").then(module => ({ default: module.SiteAccessQuickOverlay })));
const PostsPage = lazy(() => import("../features/posts/Posts").then(module => ({ default: module.PostsPage })));
const PostDetail = lazy(() => import("../features/posts/Posts").then(module => ({ default: module.PostDetail })));
const TopicsPage = lazy(() => import("../features/discover/Discover").then(module => ({ default: module.TopicsPage })));
const TopicPage = lazy(() => import("../features/discover/Discover").then(module => ({ default: module.TopicPage })));
const TagsPage = lazy(() => import("../features/discover/Discover").then(module => ({ default: module.TagsPage })));
const AuthorsPage = lazy(() => import("../features/authors/AuthorsPage").then(module => ({ default: module.AuthorsPage })));
const TagPage = lazy(() => import("../features/discover/Discover").then(module => ({ default: module.TagPage })));
const FollowingPage = lazy(() => import("../features/account/User").then(module => ({ default: module.FollowingPage })));
const UserPage = lazy(() => import("../features/account/User").then(module => ({ default: module.UserPage })));
const KeyboardShortcutsModal = lazy(() => import("../features/feed/KeyboardShortcutsModal"));
const LoginModal = lazy(() => import("../features/account/LoginModal"));
const LanInterconnect = lazy(() => import("../features/settings/LanInterconnect"));
const LanHandoffBanner = lazy(() => import("../features/settings/LanHandoffModal").then((module) => ({ default: module.LanHandoffBanner })));

function PageLoading() {
  return <div className="absolute inset-0 grid place-items-center bg-bg"><Loader label={tr("app.loadingPage")} /></div>;
}

function OverlayLoading({ label }: { label: string }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="fixed inset-0 z-[260] grid place-items-center bg-black/55"
    >
      <div className="rounded-(--r-lg) bg-s1 px-6 py-5 elev-2">
        <Loader label={label} />
      </div>
    </div>
  );
}

const SELECTABLE_TEXT = 'input, textarea, [contenteditable="true"], [contenteditable=""], .select-text, .article-body';
const isSelectableText = (target: EventTarget | null) => {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return Boolean(el?.closest(SELECTABLE_TEXT));
};

function useAvailableTabs(): readonly Tab[] {
  const library = useLibrarySource();
  const { capabilities, activeSource } = useSourceState();
  const canHome = capabilities.home;
  const canSearch = capabilities.search;
  const canCategory = capabilities.catalog.categories
    || capabilities.catalog.tags
    || capabilities.catalog.rankings
    || capabilities.catalog.authors
    || capabilities.posts
    || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  return useMemo<readonly Tab[]>(() => {
    if (library.id) return ["home", "category", "search", "profile"];
    const tabs: Tab[] = [];
    if (canHome) tabs.push("home");
    if (canSearch) tabs.push("search");
    if (canCategory) tabs.push("category");
    tabs.push("profile");
    return tabs;
  }, [canHome, canSearch, canCategory, library.id]);
}

type TabSwipeVisual = {
  phase: "idle" | "dragging" | "settling";
  visibleTabs: readonly Tab[];
  targetTab: Tab | null;
  targetIndex: number;
  fromPos: number;
  suppressAnimTab: Tab | null;
};

const IDLE_TAB_SWIPE: TabSwipeVisual = {
  phase: "idle",
  visibleTabs: [],
  targetTab: null,
  targetIndex: 0,
  fromPos: 0,
  suppressAnimTab: null,
};

type TabSwipeBridge = {
  visual: TabSwipeVisual;
  panesRef: { current: Partial<Record<Tab, HTMLDivElement | null>> };
  posRef: { current: number };
  startDrag: (startIndex: number, tabs: readonly Tab[]) => void;
  moveDrag: (pos: number, tabs: readonly Tab[]) => void;
  endDrag: (fromPos: number, targetIndex: number, tabs: readonly Tab[]) => void;
  finishSettle: () => void;
  clearSuppress: () => void;
};

const TAB_SWIPE_SETTLE_MS = 240;
const TAB_SWIPE_SETTLE_TRANSITION = `transform ${TAB_SWIPE_SETTLE_MS}ms cubic-bezier(.22, 1, .36, 1)`;
const TAB_TRANSITION_MS = 210;
const TAB_WARM_STANDBY_MS = 45_000;
const EMPTY_WARM_TABS: ReadonlySet<Tab> = new Set();
const DARK_SYSTEM_BAR_TAB_DEBOUNCE_MS = 260;

function clampTabDragPos(raw: number, maxIndex: number): number {
  if (maxIndex <= 0) return 0;
  return Math.max(0, Math.min(maxIndex, raw));
}

function sameTabList(a: readonly Tab[], b: readonly Tab[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

const TabBar = memo(function TabBar({ swipe, homeIdle, duoEdge = "bottom", navRail = false, onOpenSourceSwitcher }: {
  swipe: TabSwipeBridge;
  homeIdle?: HomeNavIdle | null;
  duoEdge?: DuoBarEdge;
  navRail?: boolean;
  onOpenSourceSwitcher?: () => void;
}) {
  const updateDescription = useId();
  const { tab, setTab } = useNavigation();
  const availableTabs = useAvailableTabs();
  const allItems = [
    { key: "home", label: tr("nav.home"), Icon: IHome, Active: IHomeF },
    { key: "search", label: tr("common.search"), Icon: ISearch, Active: ISearchF },
    { key: "category", label: tr("nav.categories"), Icon: IGrid, Active: IGridF },
    { key: "profile", label: tr("nav.profile"), Icon: IUser, Active: IUserF },
  ] as const;
  const duoVertical = duoEdge === "right" || duoEdge === "left";
  const serverSelected = !!useLibrarySource().id;
  const allAvailable = allItems.filter(item => availableTabs.includes(item.key))
    .sort((a, b) => availableTabs.indexOf(a.key) - availableTabs.indexOf(b.key));
  const searchItem = duoVertical ? allAvailable.find(item => item.key === "search") : undefined;
  const items = searchItem ? allAvailable.filter(item => item.key !== "search") : allAvailable;
  const tabKeys = items.map(item => item.key);
  const activeIndex = items.findIndex(item => item.key === tab);
  const index = Math.max(0, activeIndex);
  const glassRef = useRef<HTMLDivElement>(null);
  const dropRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLSpanElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    vx: number;
    startIndex: number;
    left: number;
    width: number;
    dragging: boolean;
    edgeBlocked: boolean;
    lastSlot: number;
    lastPos: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef(0);
  const dragRafRef = useRef(0);
  const pendingDragRef = useRef<{ pos: number; lightX: number; tabs: readonly Tab[] } | null>(null);
  const settleRafRef = useRef(0);
  const wasDraggingRef = useRef(false);
  const dropPosRef = useRef(index);
  const [dragState, setDragState] = useState<{ active: boolean; previewIndex: number }>({
    active: false,
    previewIndex: index,
  });

  const tabKeysRef = useRef(tabKeys);
  tabKeysRef.current = tabKeys;
  const swipeRef = useRef(swipe);
  swipeRef.current = swipe;

  const cancelBarDrag = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (dragRafRef.current) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
    }
    pendingDragRef.current = null;
    if (drag.dragging) {
      try {
        if (glassRef.current?.hasPointerCapture(drag.pointerId)) {
          glassRef.current.releasePointerCapture(drag.pointerId);
        }
      } catch { /* ignore */ }
      swipeRef.current.endDrag(drag.startIndex, drag.startIndex, tabKeysRef.current);
    }
    if (glowRef.current) glowRef.current.style.opacity = "0";
    setDragState({ active: false, previewIndex: index });
    homeIdle?.onActivity();
  }, [homeIdle, index]);

  useEffect(() => {
    const onBlur = () => cancelBarDrag();
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") cancelBarDrag();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [cancelBarDrag]);

  const homeLongPress = useLongPress({
    enabled: Boolean(onOpenSourceSwitcher),
    onLongPress: () => onOpenSourceSwitcher?.(),
    onLongPressStart: cancelBarDrag,
    allowContextMenu: false,
    allowKeyboardMenu: true,
  });

  const moveGlow = (x: number, visible: boolean) => {
    const glow = glowRef.current;
    if (!glow) return;
    glow.style.transform = `translate3d(${x}px, 0, 0)`;
    glow.style.opacity = visible ? "1" : "0";
  };

  useEffect(() => () => {
    window.clearTimeout(suppressTimerRef.current);
    if (dragRafRef.current) window.cancelAnimationFrame(dragRafRef.current);
    if (settleRafRef.current) window.cancelAnimationFrame(settleRafRef.current);
  }, []);

  const overVideo = !serverSelected && tab === "home";
  const md3 = useAndroidMd3Enabled();
  const shrinkEligible = activeIndex >= 0 && !md3 && !duoVertical && !navRail && !overVideo;
  const [shrunk, setShrunk] = useState(false);
  const effectiveShrunk = shrinkEligible && shrunk;
  const splitSearchTab = shrinkEligible && tab !== "search"
    ? allAvailable.find((item) => item.key === "search")
    : undefined;
  const shrunkRef = useRef(effectiveShrunk);
  shrunkRef.current = effectiveShrunk;

  useEffect(() => {
    setShrunk(false);
  }, [tab]);

  useEffect(() => {
    if (!shrinkEligible) setShrunk(false);
  }, [shrinkEligible]);

  useEffect(() => {
    if (!shrinkEligible) return;
    const lastTop = new WeakMap<HTMLElement, number>();
    let dir = 0;
    let acc = 0;
    let rafId = 0;
    let pendingTarget: HTMLElement | null = null;
    let cachedTarget: HTMLElement | null = null;
    let cachedPane: Element | null = null;

    const isHorizontalTarget = (el: HTMLElement) => {
      const cls = el.classList;
      return (
        cls.contains("scroll-x")
        || cls.contains("ios-shelf-rail")
        || cls.contains("ios-channel-tab-strip")
        || cls.contains("ios-category-links")
      );
    };

    const resolveActiveScroller = (target: HTMLElement) => {
      if (target === cachedTarget && cachedTarget.isConnected && cachedPane?.classList.contains("ios-tab-active")) {
        return true;
      }
      if (target.closest(".ios-overlay")) return false;
      const pane = target.closest("[data-tab-pane].ios-tab-active");
      if (!pane) return false;
      cachedTarget = target;
      cachedPane = pane;
      return true;
    };

    const processScroll = () => {
      rafId = 0;
      const target = pendingTarget;
      pendingTarget = null;
      if (!target || !target.isConnected || dragRef.current?.dragging) return;
      if (!resolveActiveScroller(target)) return;
      if (target.scrollHeight <= target.clientHeight + 80) return;
      const y = target.scrollTop;
      const prev = lastTop.get(target);
      lastTop.set(target, y);
      if (prev === undefined) return;
      const dy = y - prev;
      let nextShrunk: boolean | null = null;
      if (y <= 24) {
        dir = 0;
        acc = 0;
        if (shrunkRef.current) nextShrunk = false;
      } else if (dy > 0) {
        if (dir !== 1) { dir = 1; acc = 0; }
        acc += dy;
        if (y >= 72 && acc >= 28) {
          acc = 0;
          if (!shrunkRef.current) nextShrunk = true;
        }
      } else if (dy < 0) {
        if (dir !== -1) { dir = -1; acc = 0; }
        acc += -dy;
        if (acc >= 24) {
          acc = 0;
          if (shrunkRef.current) nextShrunk = false;
        }
      }
      if (nextShrunk !== null && !document.querySelector(".ios-overlay.is-open")) {
        setShrunk(nextShrunk);
      }
    };

    const onScroll = (event: Event) => {
      if (dragRef.current?.dragging) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || isHorizontalTarget(target)) return;
      pendingTarget = target;
      if (!rafId) rafId = window.requestAnimationFrame(processScroll);
    };

    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      pendingTarget = null;
      cachedTarget = null;
      cachedPane = null;
    };
  }, [shrinkEligible]);

  useLayoutEffect(() => {
    const drop = dropRef.current;
    const justEndedDrag = wasDraggingRef.current && !dragState.active;
    wasDraggingRef.current = dragState.active;
    if (dragState.active || !drop) return;
    const targetTransform = `translate3d(${index * 100}%, 0, 0)`;
    if (settleRafRef.current) {
      window.cancelAnimationFrame(settleRafRef.current);
      settleRafRef.current = 0;
    }
    if (justEndedDrag) {
      // Keep the dragged position on the frame .is-dragging is removed, then glide to target.
      drop.style.transform = `translate3d(${dropPosRef.current * 100}%, 0, 0)`;
      settleRafRef.current = window.requestAnimationFrame(() => {
        settleRafRef.current = 0;
        dropPosRef.current = index;
        if (dropRef.current) dropRef.current.style.transform = targetTransform;
      });
      return;
    }
    dropPosRef.current = index;
    drop.style.transform = targetTransform;
  }, [dragState.active, index, effectiveShrunk]);

  const flushDragFrame = () => {
    dragRafRef.current = 0;
    const pending = pendingDragRef.current;
    if (!pending) return;
    pendingDragRef.current = null;
    dropPosRef.current = pending.pos;
    if (dropRef.current) {
      dropRef.current.style.transform = `translate3d(${pending.pos * 100}%, 0, 0)`;
    }
    moveGlow(pending.lightX, true);
    swipe.moveDrag(pending.pos, pending.tabs);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (activeIndex < 0 || duoVertical || navRail || effectiveShrunk) return;
    suppressClickRef.current = false;
    window.clearTimeout(suppressTimerRef.current);
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    const rect = glassRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    moveGlow(Math.max(0, Math.min(rect.width, e.clientX - rect.left)), true);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastTime: performance.now(),
      vx: 0,
      startIndex: index,
      left: rect.left,
      width: rect.width,
      dragging: false,
      edgeBlocked: false,
      lastSlot: index,
      lastPos: index,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const now = performance.now();
    const dt = now - drag.lastTime;
    if (dt >= 4) {
      const instantVx = (e.clientX - drag.lastX) / dt;
      drag.vx = drag.vx * 0.45 + instantVx * 0.55;
      drag.lastX = e.clientX;
      drag.lastTime = now;
    }
    const maxIndex = Math.max(0, items.length - 1);
    if (!drag.dragging) {
      if (shrinkEligible && !shrunkRef.current && dy >= 24 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        dragRef.current = null;
        homeLongPress.cancel();
        if (glowRef.current) glowRef.current.style.opacity = "0";
        suppressClickRef.current = true;
        window.clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = window.setTimeout(() => { suppressClickRef.current = false; }, 120);
        triggerHaptic("tick");
        setShrunk(true);
        return;
      }
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.1) return;
      // Ignore outward drags at the first/last tab edge so dragging past Home left or Profile right
      // never shifts panes off-screen, enters swiping, or pauses Home playback; reversing inward still drags.
      if (maxIndex <= 0 || (drag.startIndex === 0 && dx < 0) || (drag.startIndex === maxIndex && dx > 0)) {
        drag.edgeBlocked = true;
        return;
      }
      homeLongPress.cancel();
      drag.edgeBlocked = false;
      drag.dragging = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      swipe.startDrag(drag.startIndex, tabKeys);
      setDragState({ active: true, previewIndex: drag.startIndex });
    }
    const slotWidth = drag.width / Math.max(1, items.length);
    const rawPos = drag.startIndex + dx / slotWidth;
    const pos = clampTabDragPos(rawPos, maxIndex);
    drag.lastPos = pos;
    const lightX = Math.max(0, Math.min(drag.width, e.clientX - drag.left));
    pendingDragRef.current = { pos, lightX, tabs: tabKeys };
    if (!dragRafRef.current) {
      dragRafRef.current = window.requestAnimationFrame(flushDragFrame);
    }
    const slot = Math.round(pos);
    if (slot !== drag.lastSlot) {
      drag.lastSlot = slot;
      setDragState({ active: true, previewIndex: slot });
      triggerHaptic("tick");
    }
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (dragRafRef.current) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
    }
    if (drag.dragging && pendingDragRef.current) {
      flushDragFrame();
    } else {
      pendingDragRef.current = null;
    }
    if (drag.dragging) {
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch { /* ignore */ }
      suppressClickRef.current = true;
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = window.setTimeout(() => { suppressClickRef.current = false; }, 80);
      const maxIndex = Math.max(0, items.length - 1);
      const slotWidth = drag.width / Math.max(1, items.length);
      const dx = e.clientX - drag.startX;
      const fromPos = clampTabDragPos(drag.lastPos, maxIndex);
      let target = drag.startIndex;
      if (!cancelled) {
        const clamped = clampTabDragPos(drag.startIndex + dx / slotWidth, maxIndex);
        const flickBias = Math.abs(drag.vx) >= 0.55 ? Math.sign(drag.vx) * 0.25 : 0;
        target = Math.round(clampTabDragPos(clamped + flickBias, maxIndex));
        if (target === drag.startIndex && (Math.abs(dx) >= 24 || Math.abs(drag.vx) >= 0.35)) {
          const dir = Math.abs(drag.vx) >= 0.35 ? Math.sign(drag.vx) : Math.sign(dx);
          target = Math.max(0, Math.min(maxIndex, drag.startIndex + dir));
        }
      }
      swipe.endDrag(fromPos, target, tabKeys);
      if (!cancelled && target !== drag.startIndex) setTab(items[target].key);
    } else if (drag.edgeBlocked) {
      suppressClickRef.current = true;
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = window.setTimeout(() => { suppressClickRef.current = false; }, 80);
    }
    if (glowRef.current) glowRef.current.style.opacity = "0";
    setDragState({ active: false, previewIndex: index });
  };

  const onClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (effectiveShrunk) {
      e.preventDefault();
      e.stopPropagation();
      triggerHaptic("tick");
      setShrunk(false);
      return;
    }
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  const previewIndex = dragState.active ? dragState.previewIndex : activeIndex;
  const iconSize = md3 ? 24 : 22;
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const idlePhase = homeIdle && (keyboardFocus || dragState.active ? "visible" : homeIdle.phase);
  const hidden = idlePhase === "hidden";

  const swipeMoving = swipe.visual.phase !== "idle";

  return <nav className="hg-tabbar ios-mobile-nav" aria-label={tr("app.mainNavigation")} data-over-video={overVideo}
      data-md3-rail={navRail ? "true" : undefined}
      data-shrunk={effectiveShrunk ? "true" : undefined}
      data-swiping={swipeMoving ? "true" : undefined}
      data-home-nav-idle={idlePhase || undefined} inert={hidden || undefined} aria-hidden={hidden || undefined}
      style={homeIdle ? { "--idle-controls-opacity": homeIdle.fadeOpacity } as CSSProperties : undefined}
      onPointerDownCapture={homeIdle?.onActivity}
      onFocusCapture={(event) => {
        try {
          if (event.target.matches(":focus-visible")) {
            setKeyboardFocus(true);
            if (shrunkRef.current) setShrunk(false);
          } else {
            setKeyboardFocus(false);
          }
        } catch { setKeyboardFocus(false); }
        homeIdle?.onActivity();
      }}
      onBlurCapture={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setKeyboardFocus(false);
        homeIdle?.onActivity();
      }}>
      <div ref={glassRef} className="hg-glass" data-dragging={dragState.active ? "true" : undefined}
        data-swiping={swipeMoving ? "true" : undefined}
        style={{ "--tab-count": Math.max(1, items.length) } as CSSProperties}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
        onClickCapture={onClickCapture}>
      <span ref={glowRef} className="ios-nav-glow" aria-hidden="true" />
      <div ref={dropRef} style={activeIndex < 0 ? { visibility: "hidden" } : undefined} className={`hg-drop${dragState.active ? " is-dragging" : ""}`} aria-hidden="true"><LiquidIndicator /></div>
      <div className="ios-mobile-nav-items">
        {items.map(({ key, label, Icon, Active }, i) => {
          const isHighlighted = previewIndex === i;
          const Glyph = isHighlighted ? Active : Icon;
          const isHome = key === "home";
          return <Button key={key} className="ios-mobile-nav-item"
            data-preview={dragState.active && isHighlighted ? "true" : undefined}
            data-md3-ripple-for={md3 ? "md3-nav-indicator" : undefined}
            aria-describedby={key === "profile" ? updateDescription : undefined}
            {...(isHome ? homeLongPress.bind : {})}
            onClick={(event) => {
              if (isHome && homeLongPress.consumeSuppressedClick(event)) return;
              if (key === "home" && tab === "home") {
                window.dispatchEvent(new Event("hg:home-refresh"));
                return;
              }
              /* Re-tapping the active Search tab returns to the search landing state;
                 the input clear button is hard to reach on tall screens. */
              if (key === "search" && tab === "search") {
                window.dispatchEvent(new Event("hg:search-reset"));
                return;
              }
              if (key === "profile" && tab === "profile") {
                window.dispatchEvent(new Event("hg:profile-reset"));
                return;
              }
              if (key === tab) return;
              swipe.clearSuppress();
              setTab(key);
            }}
            aria-current={tab === key ? "page" : undefined}>
            <i className="md3-nav-indicator relative inline-flex items-center justify-center not-italic"
              data-md3-ripple={md3 ? "1" : undefined}>
              {key === "profile" ? (
                <span className="relative inline-flex">
                  <Glyph size={iconSize} />
                  <AppUpdateDot descriptionId={updateDescription} />
                </span>
              ) : (
                <Glyph size={iconSize} />
              )}
            </i>
            <span className="md3-nav-label">{label}</span>
          </Button>;
        })}
      </div>
    </div>
    {shrinkEligible && <span className="ios-mobile-nav-spacer" aria-hidden="true" />}
    {splitSearchTab && (
      <Button
        className="ios-mobile-search-orb"
        aria-label={splitSearchTab.label}
        aria-hidden={!effectiveShrunk || undefined}
        tabIndex={effectiveShrunk ? 0 : -1}
        onClick={() => {
          triggerHaptic("tap");
          setShrunk(false);
          swipe.clearSuppress();
          setTab("search");
        }}
      >
        <ISearch size={20} />
      </Button>
    )}
    {searchItem && (
      <Button className="ios-duo-search-orb" aria-label={searchItem.label} aria-current={tab === "search" ? "page" : undefined}
        onClick={() => {
          if (tab === "search") {
            window.dispatchEvent(new Event("hg:search-reset"));
            return;
          }
          swipe.clearSuppress();
          setTab("search");
        }}>
        <ISearch size={20} />
      </Button>
    )}
  </nav>;
});

/* ============ 堆栈页面 ============ */
const StackPage = memo(function StackPage(props: Parameters<typeof StackPageContent>[0]) {
  useLocale();
  return (
    <ErrorBoundary
      name={`stack:${props.page.kind}`}
      edition="standard"
      resetKeys={[props.page.key]}
      onBack={props.onBack}
    >
      <Suspense fallback={<PageLoading />}><StackPageContent {...props} /></Suspense>
    </ErrorBoundary>
  );
});

function StackPageContent({ page, onBack, wide, top, bottomInset, overlayOpen }: {
  page: Page; onBack: () => void; wide: boolean; top: boolean; bottomInset: number; overlayOpen: boolean;
}) {
  const { capabilities, accountFeatures } = useSourceState();
  const tab = useNavigation().tab;
  const libraryMode = !!useLibrarySource().id || tab === "library";
  const unsupported = <Empty icon={<IGrid size={26} />} title={tr("app.currentSourceDoesNotSupportThis")} action={tr("common.back")} onAction={onBack} />;
  if (libraryMode && page.kind !== "settings") return null;
  if (page.kind === "feed") {
    return (
      <Feed videoIds={page.videoIds} startIndex={page.index} title={page.title} kind={page.feedKind || "video"}
        startEp={page.startEp} startTime={page.startTime}
        mode="context" active={top && !overlayOpen} bottomInset={bottomInset} onBack={onBack} />
    );
  }
  if (page.kind === "channel") return <ChannelPage cate={page.cate} name={page.name} onBack={onBack} wide={wide} />;
  if (page.kind === "ranks") return capabilities.catalog.rankings
    ? <RankPage active={top && !overlayOpen} onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "settings") {
    // An already downloaded chunk still suspends on the first React.lazy render.
    const SettingsPage = WarmSettingsPage ?? LazySettingsPage;
    return <SettingsPage onBack={onBack} wide={wide} initialSection={page.section} />;
  }
  if (page.kind === "posts") return capabilities.posts ? <PostsPage onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "post") return capabilities.posts ? <PostDetail id={page.id} onBack={onBack} active={top && !overlayOpen} /> : unsupported;
  if (page.kind === "topics") return capabilities.catalog.topics ? <TopicsPage onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "topic") return capabilities.catalog.topics ? <TopicPage slug={page.slug} name={page.name} onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "tags") return capabilities.catalog.tags ? <TagsPage onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "tag") return capabilities.catalog.tags ? <TagPage tag={page.tag} name={page.name} onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "authors") return capabilities.catalog.authors ? <AuthorsPage onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "following") return capabilities.account && accountFeatures.following ? <FollowingPage onBack={onBack} wide={wide} /> : unsupported;
  if (page.kind === "user") return capabilities.catalog.authors || (capabilities.account && accountFeatures.profile) ? <UserPage id={page.id} name={page.name} onBack={onBack} wide={wide} /> : unsupported;
  return null;
}

/** Hide covered pages from the compositor while keeping React state and scroll offsets intact. */
function LayerBox({
  hidden, inert, ariaHidden, className, enterClass, style, swipeBack, revealOnUncover = false, revealPreviousOnEnter = true, backgroundBucket = false, tabTransitioning = false, onExited, children,
}: {
  hidden: boolean;
  inert: boolean;
  ariaHidden: boolean;
  className: string;
  enterClass?: string;
  onExited?: () => void;
  style?: CSSProperties;
  swipeBack?: { enabled: boolean; onBack: () => void };
  revealOnUncover?: boolean;
  revealPreviousOnEnter?: boolean;
  backgroundBucket?: boolean;
  tabTransitioning?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEdgeSwipeBack(ref, !!swipeBack?.enabled && !hidden, swipeBack?.onBack);
  const scrollOffsetsRef = useRef<Map<HTMLElement, { top: number; left: number }>>(new Map());
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const [entered, setEntered] = useState(() => !enterClass || hidden ||
    (enterClass === "hg-settings-enter" && prefersReducedMotion()));
  const [revealState, setRevealState] = useState<{ hidden: boolean; backgroundBucket: boolean; active: boolean }>(() => ({
    hidden,
    backgroundBucket,
    active: false,
  }));
  let revealing = revealState.active;
  if (revealState.hidden !== hidden || revealState.backgroundBucket !== backgroundBucket) {
    const returnedFromBackgroundBucket = revealState.backgroundBucket && !backgroundBucket;
    const shouldReveal = !hidden && !returnedFromBackgroundBucket && revealOnUncover && !wasRecentEdgeSwipeBack() && !prefersReducedMotion();
    revealing = shouldReveal;
    setRevealState({ hidden, backgroundBucket, active: shouldReveal });
  }
  const [hasPip, setHasPip] = useState(false);

  useEffect(() => {
    if (hidden) setEntered(true);
  }, [hidden]);

  useEffect(() => {
    if (!revealing) return undefined;
    const timer = window.setTimeout(() => {
      setRevealState((curr) => (curr.active ? { ...curr, active: false } : curr));
    }, 240);
    return () => window.clearTimeout(timer);
  }, [revealing]);

  useEffect(() => {
    if (hidden || entered || !enterClass) return undefined;
    // Fallback for prefers-reduced-motion or interrupted animations where animationend never fires.
    const timer = window.setTimeout(() => setEntered(true), 480);
    return () => window.clearTimeout(timer);
  }, [hidden, entered, enterClass]);

  const entering = !hidden && !onExited && !entered && !!enterClass;
  useLayoutEffect(() => {
    if (!onExited) return;
    // A back press during push must not jump to the pop keyframe at full width.
    if (!entered) {
      onExited();
      return;
    }
    const timer = window.setTimeout(onExited, 300);
    return () => window.clearTimeout(timer);
  }, [entered, onExited]);

  useLayoutEffect(() => {
    if (!entering || !revealPreviousOnEnter) return undefined;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return undefined;
    const prev = findPreviousStackLayer(ref.current);
    if (!prev || !prev.classList.contains("ios-layer-hidden")) return undefined;
    prev.setAttribute("data-edge-reveal", "");
    return () => {
      prev.removeAttribute("data-edge-reveal");
    };
  }, [entering, revealPreviousOnEnter]);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const onScroll = (e: Event) => {
      if (hiddenRef.current) return;
      const target = e.target;
      if (target instanceof HTMLElement && root.contains(target)) {
        scrollOffsetsRef.current.set(target, { top: target.scrollTop, left: target.scrollLeft });
      }
    };
    let activeWkVideo: HTMLVideoElement | null = null;
    const syncPip = () => {
      const pip = document.pictureInPictureElement;
      const inStandard = !!pip && root.contains(pip);
      const inWebkit = !!activeWkVideo && isVideoInWebPip(activeWkVideo) && root.contains(activeWkVideo);
      setHasPip(inStandard || inWebkit);
    };
    const unsubWebPip = subscribeWebPip((video, active) => {
      if (active && video) activeWkVideo = video;
      else if (!active && activeWkVideo === video) activeWkVideo = null;
      syncPip();
    });
    root.addEventListener("scroll", onScroll, { capture: true, passive: true });
    root.addEventListener("enterpictureinpicture", syncPip, true);
    root.addEventListener("leavepictureinpicture", syncPip, true);
    syncPip();
    return () => {
      unsubWebPip();
      root.removeEventListener("scroll", onScroll, true);
      root.removeEventListener("enterpictureinpicture", syncPip, true);
      root.removeEventListener("leavepictureinpicture", syncPip, true);
    };
  }, []);

  useLayoutEffect(() => {
    if (hidden) return;
    const saved = scrollOffsetsRef.current;
    if (!saved.size) return;
    for (const [el, offset] of Array.from(saved.entries())) {
      if (!el.isConnected) {
        saved.delete(el);
        continue;
      }
      if (Math.abs(el.scrollTop - offset.top) > 1) el.scrollTop = offset.top;
      if (Math.abs(el.scrollLeft - offset.left) > 1) el.scrollLeft = offset.left;
    }
  }, [hidden]);

  const baseStyle: CSSProperties | undefined = entering
    ? { ...style, borderLeft: "1px solid var(--ios-edge)" }
    : style;
  const boxStyle: CSSProperties | undefined = hidden && hasPip
    ? { ...baseStyle, visibility: "hidden", pointerEvents: "none" }
    : baseStyle;
  const boxClass = hidden
    ? (hasPip ? `${className} pointer-events-none` : `${className} ios-layer-hidden`)
    : `${className}${entering ? ` ${enterClass}` : ""}${revealing && !entering ? " ios-layer-reveal" : ""}`;

  return (
    <PageCoveredContext.Provider value={hidden || !!onExited}>
      <div ref={ref} inert={inert} aria-hidden={ariaHidden}
        data-nav-inactive={backgroundBucket ? "" : undefined}
        data-tab-transitioning={tabTransitioning ? "true" : undefined}
        className={boxClass} style={boxStyle}
        onAnimationEnd={(e) => {
          if (e.target !== ref.current) return;
          if (onExited) { onExited(); return; }
          if (entering) setEntered(true);
          if (revealing) setRevealState((curr) => (curr.active ? { ...curr, active: false } : curr));
        }}>
        <PageEnteringContext.Provider value={entering && enterClass === "hg-settings-enter"}>
          {children}
        </PageEnteringContext.Provider>
      </div>
    </PageCoveredContext.Provider>
  );
}

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

// pop() stays synchronous for every back path. Only the outgoing visual layer
// survives, under the same React key, with input, accessibility and work disabled.
const MobilePageStack = memo(function MobilePageStack({ navStacks, activeBucket, pop, wide, overlayOpen, fs, profileScope }: {
  navStacks: Record<NavBucket, Page[]>;
  activeBucket: NavBucket;
  pop: () => void;
  wide: boolean;
  overlayOpen: boolean;
  fs: boolean;
  profileScope: string | null;
}) {
  const stack = navStacks[activeBucket];
  const root = stack[0];
  const settings = profileScope && root?.kind === "settings" && !root.section ? root : null;
  const [held, setHeld] = useState<{ page: Page; scope: string } | null>(null);
  const exiting = held && stack.length === 0 && held.scope === profileScope && !overlayOpen
    && !fs && !wasRecentEdgeSwipeBack() && !prefersReducedMotion() ? held.page : null;
  // Derive the retained key before reconciliation, never remount a popped page.
  if (settings && profileScope && stack.length === 1) {
    if (held?.page !== settings || held.scope !== profileScope) setHeld({ page: settings, scope: profileScope });
  } else if (held && !exiting) {
    setHeld(null);
  }
  const finish = useCallback(() => {
    setHeld(value => value?.page === exiting ? null : value);
  }, [exiting]);
  const pages: ReactNode[] = [];
  for (const bucket of NAV_BUCKETS) {
    if (bucket !== activeBucket) {
      for (const p of navStacks[bucket]) {
        pages.push(
          <LayerBox key={p.key} hidden inert ariaHidden backgroundBucket revealOnUncover={false} revealPreviousOnEnter={false}
            className="absolute inset-0 bg-bg isolate" style={{ zIndex: 20 }}>
            <StackPage page={p} onBack={pop} wide={wide} top={false} bottomInset={0} overlayOpen={overlayOpen} />
          </LayerBox>,
        );
      }
      continue;
    }
    const layers = exiting ? [exiting] : stack;
    layers.forEach((p, i) => {
      const top = i === layers.length - 1;
      const interactive = top && !exiting;
      const enterClass = p === settings ? "hg-settings-enter"
        : (platform === "android" || platform === "harmony") && p.kind === "feed" ? undefined : "a-page-in";
      pages.push(
        <LayerBox key={p.key} hidden={!top} inert={!interactive} ariaHidden={!interactive || overlayOpen}
          revealOnUncover={p.kind !== "feed"}
          className={`absolute inset-0 bg-bg isolate${exiting ? " hg-settings-exit" : ""}`}
          enterClass={enterClass}
          onExited={exiting ? finish : undefined}
          style={{ zIndex: exiting ? 60 : 30 + i }}
          swipeBack={p.kind === "feed" ? undefined : { enabled: interactive && !overlayOpen && !fs, onBack: pop }}>
          <StackPage page={p} onBack={pop} wide={wide} top={interactive} bottomInset={0} overlayOpen={overlayOpen} />
        </LayerBox>,
      );
    });
  }
  // Swallow repeat taps while the inert page is still covering Profile and its tab bar.
  if (exiting) pages.push(
    <div key="settings-pop-shield" aria-hidden="true" data-tab-swipe-ignore=""
      className="absolute inset-0 touch-none" style={{ zIndex: 59 }} />,
  );
  return pages;
});

const HomeTabPane = memo(function HomeTabPane({ sourceScope, active, bottomInset, onHome }: {
  sourceScope: string;
  active: boolean;
  bottomInset: number;
  /** Passed by MainTabs so React.memo re-renders on locale switches. */
  locale: string;
  onHome?: () => void;
}) {
  const resetKeys = useMemo(() => [sourceScope], [sourceScope]);
  return (
    <ErrorBoundary name="tab:home" edition="standard" resetKeys={resetKeys} onHome={onHome}>
      <Home key={sourceScope} active={active} bottomInset={bottomInset} />
    </ErrorBoundary>
  );
});

const SearchTabPane = memo(function SearchTabPane({ sourceScope, active, wide, onHome }: {
  sourceScope: string;
  active: boolean;
  wide: boolean;
  /** Passed by MainTabs so React.memo re-renders on locale switches. */
  locale: string;
  onHome?: () => void;
}) {
  const resetKeys = useMemo(() => [sourceScope], [sourceScope]);
  const [SearchPage] = useState(() => WarmSearch ?? LazySearch);
  return (
    <ErrorBoundary name="tab:search" edition="standard" resetKeys={resetKeys} onHome={onHome}>
      <Suspense fallback={<PageLoading />}><SearchPage key={sourceScope} active={active} wide={wide} /></Suspense>
    </ErrorBoundary>
  );
});

const CategoryTabPane = memo(function CategoryTabPane({ sourceScope, active, wide, onHome }: {
  sourceScope: string;
  active: boolean;
  wide: boolean;
  /** Passed by MainTabs so React.memo re-renders on locale switches. */
  locale: string;
  onHome?: () => void;
}) {
  const resetKeys = useMemo(() => [sourceScope], [sourceScope]);
  const [CategoryPage] = useState(() => WarmCategory ?? LazyCategory);
  return (
    <ErrorBoundary name="tab:category" edition="standard" resetKeys={resetKeys} onHome={onHome}>
      <Suspense fallback={<PageLoading />}><CategoryPage key={sourceScope} wide={wide} active={active} /></Suspense>
    </ErrorBoundary>
  );
});

const LibraryTabPane = memo(function LibraryTabPane({ active, onHome }: {
  active: boolean;
  /** Passed by MainTabs so React.memo re-renders on locale switches. */
  locale: string;
  onHome?: () => void;
}) {
  const [LibraryPage] = useState(() => WarmLibrary ?? LazyLibrary);
  return (
    <ErrorBoundary name="tab:library" edition="standard" onHome={onHome}>
      <Suspense fallback={<PageLoading />}><LibraryPage active={active} /></Suspense>
    </ErrorBoundary>
  );
});

const ProfileTabPane = memo(function ProfileTabPane({ sourceScope, active, wide, onHome }: {
  sourceScope: string;
  active: boolean;
  wide: boolean;
  /** Passed by MainTabs so React.memo re-renders on locale switches. */
  locale: string;
  onHome?: () => void;
}) {
  const resetKeys = useMemo(() => [sourceScope], [sourceScope]);
  const [ProfilePage] = useState(() => WarmProfile ?? LazyProfile);
  return (
    <ErrorBoundary name="tab:profile" edition="standard" resetKeys={resetKeys} onHome={onHome}>
      <Suspense fallback={<PageLoading />}><ProfilePage key={sourceScope} wide={wide} active={active} /></Suspense>
    </ErrorBoundary>
  );
});

/* ============ 应用主体 ============ */
const MainTabs = memo(function MainTabs({ wide, pageActive, covered, bottomInset, swipe }: {
  wide: boolean;
  pageActive: boolean;
  covered: boolean;
  bottomInset: number;
  swipe?: TabSwipeBridge;
}) {
  const locale = useLocale();
  const { tab, setTab } = useNavigation();
  const { activeSource } = useSourceState();
  const library = useLibrarySource();
  const sourceScope = library.id ? "library:" + library.revision : activeSource
    ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}`
    : "";
  const mainTabs = useAvailableTabs();
  // 管理页仅在显式进入时挂载，不占用主导航、滑动或数字快捷键的位置。
  const availableTabs = useMemo<readonly Tab[]>(() => tab === "library" ? [...mainTabs, "library"] : mainTabs, [mainTabs, tab]);
  const defaultTab = mainTabs[0] ?? "profile";
  const goDefaultTab = useCallback(() => setTab(defaultTab), [setTab, defaultTab]);
  const [visitedState, setVisitedState] = useState<{ scope: string; tabs: ReadonlySet<Tab> }>(() => ({
    scope: sourceScope,
    tabs: new Set(),
  }));
  let visited = visitedState.tabs;
  if (visitedState.scope !== sourceScope) {
    const nextTabs = new Set<Tab>();
    if (visited.has("library")) nextTabs.add("library");
    if (pageActive && availableTabs.includes(tab)) nextTabs.add(tab);
    visited = nextTabs;
    setVisitedState({ scope: sourceScope, tabs: nextTabs });
  }
  useEffect(() => {
    if (pageActive && availableTabs.includes(tab)) {
      setVisitedState((previous) => {
        if (previous.scope === sourceScope && previous.tabs.has(tab)) return previous;
        const nextTabs = previous.scope === sourceScope ? new Set(previous.tabs) : new Set<Tab>(previous.tabs.has("library") ? ["library"] : []);
        nextTabs.add(tab);
        return { scope: sourceScope, tabs: nextTabs };
      });
    }
  }, [sourceScope, tab, pageActive, availableTabs]);
  const swipeVisual = swipe?.visual ?? IDLE_TAB_SWIPE;
  const swiping = !covered && swipeVisual.phase !== "idle";
  const swipeRef = useRef(swipe);
  swipeRef.current = swipe;
  const availableTabsRef = useRef(availableTabs);
  availableTabsRef.current = availableTabs;
  const availableTabsKey = availableTabs.join(",");
  const localPaneElsRef = useRef<Partial<Record<Tab, HTMLDivElement | null>>>({});

  // Two-stage tab hiding: keep recently-left tabs layout/paint-warm off-screen via
  // pure composited transform for rapid back-and-forth switches, then hibernate to
  // content-visibility:hidden + inert after TAB_WARM_STANDBY_MS (or immediately on
  // stack cover, document.hidden, native PiP, or keyboard Tab navigation).
  // Managed via refs + useLayoutEffect to avoid render-time setState double-renders
  // and skip React re-renders when hibernating warm panes after 4s.
  const warmTabsRef = useRef<Set<Tab>>(new Set());
  const prevWarmTabRef = useRef<Tab>(tab);
  const prevWarmScopeRef = useRef(sourceScope);
  const [animState, setAnimState] = useState<{
    tab: Tab;
    scope: string;
    transition: {
      entering: Tab;
      exiting: Tab | null;
      dir: "forward" | "backward";
      seq: number;
    } | null;
  }>(() => ({ tab, scope: sourceScope, transition: null }));

  let tabTransition = animState.transition;
  if (animState.tab !== tab || animState.scope !== sourceScope) {
    let nextTransition: typeof tabTransition = null;
    if (
      !covered
      && pageActive
      && !swiping
      && animState.scope === sourceScope
      && swipeVisual.suppressAnimTab !== tab
      && !prefersReducedMotion()
    ) {
      const prevIdx = availableTabs.indexOf(animState.tab);
      const nextIdx = availableTabs.indexOf(tab);
      const dir: "forward" | "backward" = prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? "backward" : "forward";
      const exiting = animState.tab !== "home" && availableTabs.includes(animState.tab) ? animState.tab : null;
      nextTransition = {
        entering: tab,
        exiting,
        dir,
        seq: (animState.transition?.seq ?? 0) + 1,
      };
    }
    tabTransition = nextTransition;
    setAnimState({ tab, scope: sourceScope, transition: nextTransition });
  } else if ((covered || !pageActive || swiping) && animState.transition !== null) {
    tabTransition = null;
    setAnimState((curr) => (curr.transition ? { ...curr, transition: null } : curr));
  }
  const tabTransitionRef = useRef(tabTransition);
  tabTransitionRef.current = tabTransition;

  const activeTransitionSeq = tabTransition?.seq ?? 0;
  useEffect(() => {
    if (!activeTransitionSeq) return undefined;
    const timer = window.setTimeout(() => {
      setAnimState((curr) => (curr.transition?.seq === activeTransitionSeq ? { ...curr, transition: null } : curr));
    }, TAB_TRANSITION_MS + 30);
    return () => window.clearTimeout(timer);
  }, [activeTransitionSeq]);

  const handlePaneAnimationEnd = useCallback((key: Tab, e: ReactAnimationEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    const curr = tabTransitionRef.current;
    if (curr && curr.entering === key) {
      const seq = curr.seq;
      setAnimState((state) => (state.transition?.seq === seq ? { ...state, transition: null } : state));
    }
  }, []);

  let effectiveWarmTabs: ReadonlySet<Tab> = EMPTY_WARM_TABS;
  if (!covered && pageActive && prevWarmScopeRef.current === sourceScope) {
    if (prevWarmTabRef.current !== tab) {
      const prev = prevWarmTabRef.current;
      const nextTabs = new Set(warmTabsRef.current);
      nextTabs.delete(tab);
      if (visited.has(prev) && availableTabs.includes(prev) && !isNativePipActive()) {
        nextTabs.add(prev);
      }
      effectiveWarmTabs = nextTabs;
    } else {
      effectiveWarmTabs = warmTabsRef.current;
    }
  }

  const warmSnapshotRef = useRef<ReadonlySet<Tab>>(effectiveWarmTabs);
  warmSnapshotRef.current = effectiveWarmTabs;
  const swipingRef = useRef(swiping);
  swipingRef.current = swiping;
  const swipeVisibleTabsRef = useRef(swipeVisual.visibleTabs);
  swipeVisibleTabsRef.current = swipeVisual.visibleTabs;

  useLayoutEffect(() => {
    prevWarmTabRef.current = tab;
    prevWarmScopeRef.current = sourceScope;
    const nextWarm = new Set<Tab>(warmSnapshotRef.current);
    warmTabsRef.current = nextWarm;

    if (!nextWarm.size) return undefined;
    if (typeof document !== "undefined") {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement) {
        for (const key of nextWarm) {
          if (localPaneElsRef.current[key]?.contains(activeEl)) {
            activeEl.blur();
            break;
          }
        }
      }
    }

    const hibernate = () => {
      const current = warmTabsRef.current;
      if (!current.size) return;
      const toHide = Array.from(current);
      current.clear();
      const inSwipe = swipingRef.current ? swipeVisibleTabsRef.current : [];
      for (const key of toHide) {
        if (key === tab || inSwipe.includes(key) || key === tabTransitionRef.current?.exiting) continue;
        const el = localPaneElsRef.current[key];
        if (!el) continue;
        el.classList.remove("ios-tab-pane-warm", "ios-tab-pane-exiting", "ios-tab-active", "bg-black", "bg-bg", "overflow-hidden");
        el.classList.add("ios-tab-pane-hidden");
        el.inert = true;
      }
    };

    const timer = window.setTimeout(hibernate, TAB_WARM_STANDBY_MS);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") hibernate();
    };
    const onVisibility = () => {
      if (document.hidden) hibernate();
    };
    const unsubPip = subscribeNativePip(({ active }) => {
      if (active) hibernate();
    });
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubPip();
    };
  }, [tab, covered, pageActive, sourceScope]);

  const paneScrollOffsetsRef = useRef<Partial<Record<Tab, Map<HTMLElement, { top: number; left: number }>>>>({});
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;

  useEffect(() => {
    const cleanups: (() => void)[] = [];
    for (const key of ["search", "category", "library", "profile"] as const) {
      const pane = localPaneElsRef.current[key];
      if (!pane) continue;
      const onScroll = (e: Event) => {
        if (coveredRef.current || tabRef.current !== key) return;
        const target = e.target;
        if (!(target instanceof HTMLElement) || !pane.contains(target)) return;
        let map = paneScrollOffsetsRef.current[key];
        if (!map) {
          map = new Map();
          paneScrollOffsetsRef.current[key] = map;
        }
        map.set(target, { top: target.scrollTop, left: target.scrollLeft });
      };
      pane.addEventListener("scroll", onScroll, { capture: true, passive: true });
      cleanups.push(() => pane.removeEventListener("scroll", onScroll, true));
    }
    return () => { cleanups.forEach((fn) => fn()); };
  }, [sourceScope]);

  // Reconcile DOM inert directly after imperative hibernate() mutations so returning
  // to a hibernated tab cannot stay stuck inert when Fiber's memoizedProps.inert stayed false.
  useLayoutEffect(() => {
    const inSwipe = swiping ? swipeVisual.visibleTabs : [];
    const panes = localPaneElsRef.current;
    for (const key of ["home", "search", "category", "library", "profile"] as const) {
      const el = panes[key];
      if (!el) continue;
      const shouldBeInert = covered || (tab !== key && !warmTabsRef.current.has(key) && !inSwipe.includes(key));
      if (el.inert !== shouldBeInert) el.inert = shouldBeInert;
    }
    if (!covered && tab !== "home") {
      const saved = paneScrollOffsetsRef.current[tab];
      if (saved?.size) {
        for (const [el, offset] of Array.from(saved.entries())) {
          if (!el.isConnected) {
            saved.delete(el);
            continue;
          }
          if (Math.abs(el.scrollTop - offset.top) > 1) el.scrollTop = offset.top;
          if (Math.abs(el.scrollLeft - offset.left) > 1) el.scrollLeft = offset.left;
        }
      }
    }
  }, [tab, covered, pageActive, sourceScope, swiping, swipeVisual.visibleTabs]);

  const wasCoveredRef = useRef(covered);
  const [restoredTab, setRestoredTab] = useState<Tab | null>(null);
  useLayoutEffect(() => {
    const returnedFromCover = wasCoveredRef.current && !covered;
    wasCoveredRef.current = covered;
    if (returnedFromCover) setRestoredTab(tab);
    else if (covered) setRestoredTab(null);
  }, [covered, tab]);
  useEffect(() => {
    if (restoredTab && restoredTab !== tab) setRestoredTab(null);
  }, [tab, restoredTab]);

  useLayoutEffect(() => {
    const currentSwipe = swipeRef.current;
    if (!currentSwipe) return;
    const { phase, visibleTabs, targetIndex, fromPos, targetTab } = swipeVisual;
    const panes = currentSwipe.panesRef.current;
    const tabs = availableTabsRef.current;
    if (covered || phase === "idle") {
      for (const el of Object.values(panes)) {
        if (!el) continue;
        el.style.transition = "";
        el.style.transform = "";
      }
      return;
    }
    const maxIndex = Math.max(0, tabs.length - 1);
    const positionAll = (pos: number, transition: string) => {
      const clampedPos = clampTabDragPos(pos, maxIndex);
      for (const key of visibleTabs) {
        const el = panes[key];
        if (!el) continue;
        const idx = tabs.indexOf(key);
        if (idx < 0) continue;
        el.style.transition = transition;
        el.style.transform = `translate3d(${(idx - clampedPos) * 100}%, 0, 0)`;
      }
    };
    if (phase === "dragging") {
      positionAll(currentSwipe.posRef.current, "none");
      return;
    }
    positionAll(fromPos, "none");
    const targetEl = targetTab ? panes[targetTab] : null;
    const rafId = window.requestAnimationFrame(() => {
      positionAll(targetIndex, TAB_SWIPE_SETTLE_TRANSITION);
    });
    const onEnd = (e: TransitionEvent) => {
      if (e.target === targetEl && e.propertyName === "transform") swipeRef.current?.finishSettle();
    };
    targetEl?.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(() => swipeRef.current?.finishSettle(), TAB_SWIPE_SETTLE_MS + 60);
    return () => {
      window.cancelAnimationFrame(rafId);
      targetEl?.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [swipeVisual, covered, availableTabsKey]);

  const paneRefs = useMemo<Record<Tab, (node: HTMLDivElement | null) => void>>(() => ({
    home: (node) => { localPaneElsRef.current.home = node; if (swipeRef.current) swipeRef.current.panesRef.current.home = node; },
    search: (node) => { localPaneElsRef.current.search = node; if (swipeRef.current) swipeRef.current.panesRef.current.search = node; },
    category: (node) => { localPaneElsRef.current.category = node; if (swipeRef.current) swipeRef.current.panesRef.current.category = node; },
    library: (node) => { localPaneElsRef.current.library = node; if (swipeRef.current) swipeRef.current.panesRef.current.library = node; },
    profile: (node) => { localPaneElsRef.current.profile = node; if (swipeRef.current) swipeRef.current.panesRef.current.profile = node; },
  }), []);

  const inSwipeView = (key: Tab) => swiping && swipeVisual.visibleTabs.includes(key);
  const isExitingPane = (key: Tab) => !covered && !swiping && tabTransition?.exiting === key && tab !== key;
  const isWarmPane = (key: Tab) => !covered && tab !== key && !inSwipeView(key) && !isExitingPane(key) && effectiveWarmTabs.has(key);
  const mounted = (key: Tab) => (library.id ? key === "profile" : tab !== "library" || key === "library") && availableTabs.includes(key)
    && (visited.has(key) || (pageActive && tab === key) || inSwipeView(key) || isExitingPane(key));
  const paneClass = (key: Tab) => {
    const isActivePane = tab === key;
    const isSwipeVisible = inSwipeView(key);
    const exiting = isExitingPane(key);
    const warm = isWarmPane(key);
    if (!isActivePane && !isSwipeVisible && !exiting && !warm) return "absolute inset-0 ios-tab-pane-hidden";
    const bgClass = key === "home" ? "bg-black overflow-hidden" : "bg-bg overflow-hidden";
    const activeClass = key === "home" ? "" : "ios-tab-active";
    if (exiting) return `absolute inset-0 ${bgClass} ios-tab-pane-exiting pointer-events-none`.trim();
    if (warm) return `absolute inset-0 ${activeClass} ${bgClass} ios-tab-pane-warm`.trim();
    const suppressAnim = swipeVisual.suppressAnimTab === key || restoredTab === key || (wasCoveredRef.current && !covered);
    const swipeClass = swiping
      ? "ios-tab-pane-swiping"
      : suppressAnim
        ? "ios-tab-pane-settled"
        : "";
    const pointerClass = swiping || !isActivePane ? "pointer-events-none" : "";
    return `absolute inset-0 ${activeClass} ${bgClass} ${swipeClass} ${pointerClass}`.trim();
  };
  const paneEnterAttr = (key: Tab): "forward" | "backward" | "fade" | undefined => {
    if (swiping || covered || tabTransition?.entering !== key) return undefined;
    const suppressAnim = swipeVisual.suppressAnimTab === key || restoredTab === key || (wasCoveredRef.current && !covered);
    if (suppressAnim) return undefined;
    return key === "home" ? "fade" : tabTransition.dir;
  };
  const paneExitAttr = (key: Tab): "forward" | "backward" | undefined => {
    if (!isExitingPane(key) || !tabTransition) return undefined;
    return tabTransition.dir;
  };
  // First visits mount on demand; subsequent switches preserve queries, scroll and playback state.
  // DialogFrame's syncBackground() owns modal inertness so portals inside fullscreenElement never inherit ancestor inert.
  return (
    <LayerBox hidden={covered} inert={covered} ariaHidden={covered} revealOnUncover={tab !== "home"} tabTransitioning={Boolean(tabTransition)} className="absolute inset-0">
      {library.id && <div className={tab === "profile" ? "hidden" : "absolute inset-0 bg-bg"} inert={covered || tab === "profile"}>
        <LibraryTabPane key={library.revision} active={pageActive && tab !== "profile"} locale={locale} onHome={goDefaultTab} />
      </div>}
      <div ref={paneRefs.home} data-tab-pane="home" data-visited={visited.has("home") ? "true" : undefined} data-tab-enter={paneEnterAttr("home")} data-tab-exit={paneExitAttr("home")} onAnimationEnd={(e) => handlePaneAnimationEnd("home", e)} className={library.id ? "hidden" : paneClass("home")} inert={covered || (tab !== "home" && !isWarmPane("home"))} aria-hidden={!pageActive || tab !== "home"}>{mounted("home") && <HomeTabPane sourceScope={sourceScope} active={pageActive && tab === "home" && !swiping} bottomInset={bottomInset} locale={locale} onHome={defaultTab !== "home" ? goDefaultTab : undefined} />}</div>
      <div ref={paneRefs.search} data-tab-pane="search" data-visited={visited.has("search") ? "true" : undefined} data-tab-enter={paneEnterAttr("search")} data-tab-exit={paneExitAttr("search")} onAnimationEnd={(e) => handlePaneAnimationEnd("search", e)} className={library.id ? "hidden" : `${paneClass("search")} duo-page-safe-pad`} inert={covered || (tab !== "search" && !isWarmPane("search"))} aria-hidden={!pageActive || tab !== "search"}>{mounted("search") && <SearchTabPane sourceScope={sourceScope} active={pageActive && tab === "search" && !swiping} wide={wide} locale={locale} onHome={defaultTab !== "search" ? goDefaultTab : undefined} />}</div>
      <div ref={paneRefs.category} data-tab-pane="category" data-visited={visited.has("category") ? "true" : undefined} data-tab-enter={paneEnterAttr("category")} data-tab-exit={paneExitAttr("category")} onAnimationEnd={(e) => handlePaneAnimationEnd("category", e)} className={library.id ? "hidden" : `${paneClass("category")} duo-page-safe-pad`} inert={covered || (tab !== "category" && !isWarmPane("category"))} aria-hidden={!pageActive || tab !== "category"}>{mounted("category") && <CategoryTabPane sourceScope={sourceScope} active={pageActive && tab === "category" && !swiping} wide={wide} locale={locale} onHome={defaultTab !== "category" ? goDefaultTab : undefined} />}</div>
      <div ref={paneRefs.library} data-tab-pane="library" data-visited={visited.has("library") ? "true" : undefined} data-tab-enter={paneEnterAttr("library")} data-tab-exit={paneExitAttr("library")} onAnimationEnd={(e) => handlePaneAnimationEnd("library", e)} className={library.id ? "hidden" : `${paneClass("library")} duo-page-safe-pad`} inert={covered || (tab !== "library" && !isWarmPane("library"))} aria-hidden={!pageActive || tab !== "library"}>{mounted("library") && <LibraryTabPane key={library.revision} active={pageActive && tab === "library" && !swiping} locale={locale} onHome={defaultTab !== "library" ? goDefaultTab : undefined} />}</div>
      <div ref={paneRefs.profile} data-tab-pane="profile" data-visited={visited.has("profile") ? "true" : undefined} data-tab-enter={paneEnterAttr("profile")} data-tab-exit={paneExitAttr("profile")} onAnimationEnd={(e) => handlePaneAnimationEnd("profile", e)} className={`${paneClass("profile")} duo-page-safe-pad`} inert={covered || (tab !== "profile" && !isWarmPane("profile"))} aria-hidden={!pageActive || tab !== "profile"}>{mounted("profile") && <ProfileTabPane sourceScope={sourceScope} active={pageActive && tab === "profile" && !swiping} wide={wide} locale={locale} onHome={defaultTab !== "profile" ? goDefaultTab : undefined} />}</div>
    </LayerBox>
  );
});

const AppBody = memo(function AppBody({ sourceOverlayOpen, onOpenSourceSwitcher }: {
  sourceOverlayOpen: boolean;
  onOpenSourceSwitcher?: () => void;
}) {
  const { tab, setTab, stack, navStacks, activeBucket, pop } = useNavigation();
  const { fs, setFs, clean, locked } = usePlaybackChrome();
  const { loginOpen, setLoginOpen } = useLoginModal();
  const { activeSource, capabilities, sourceStateStatus } = useSourceState();
  const duo = useViewportLayout(isMobile);
  useViewportRootSync(duo, isMobile);
  const availableTabs = useAvailableTabs();
  const mainRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [homeNavIdle, setHomeNavIdle] = useState<HomeNavIdle | null>(null);
  const [homeSeatedMounted, setHomeSeatedMounted] = useState(false);
  const [shortLandscape, setShortLandscape] = useState(false);
  const tabSwipePanesRef = useRef<Partial<Record<Tab, HTMLDivElement | null>>>({});
  const tabSwipePosRef = useRef(0);
  const [tabSwipeVisual, setTabSwipeVisual] = useState<TabSwipeVisual>(IDLE_TAB_SWIPE);
  const tabSwipeVisualRef = useRef(tabSwipeVisual);
  tabSwipeVisualRef.current = tabSwipeVisual;

  const tabSwipeHandlers = useMemo(() => ({
    startDrag(startIndex: number, tabs: readonly Tab[]) {
      tabSwipePosRef.current = startIndex;
      const startTab = tabs[startIndex];
      if (!startTab) return;
      const initialTabs: Tab[] = [];
      if (startIndex > 0 && tabs[startIndex - 1]) initialTabs.push(tabs[startIndex - 1]);
      initialTabs.push(startTab);
      if (startIndex + 1 < tabs.length && tabs[startIndex + 1]) initialTabs.push(tabs[startIndex + 1]);
      const next: TabSwipeVisual = {
        phase: "dragging",
        visibleTabs: initialTabs,
        targetTab: null,
        targetIndex: startIndex,
        fromPos: startIndex,
        suppressAnimTab: null,
      };
      tabSwipeVisualRef.current = next;
      setTabSwipeVisual(next);
    },
    moveDrag(pos: number, tabs: readonly Tab[]) {
      const maxIndex = Math.max(0, tabs.length - 1);
      const clampedPos = clampTabDragPos(pos, maxIndex);
      tabSwipePosRef.current = clampedPos;
      const low = Math.max(0, Math.min(maxIndex, Math.floor(clampedPos)));
      const high = Math.max(0, Math.min(maxIndex, Math.ceil(clampedPos)));
      const needed: Tab[] = low === high ? [tabs[low]] : [tabs[low], tabs[high]];
      const prev = tabSwipeVisualRef.current;
      const visibleTabs = prev.phase === "dragging" && needed.every(k => prev.visibleTabs.includes(k))
        ? prev.visibleTabs
        : needed;
      if (prev.phase !== "dragging" || !sameTabList(prev.visibleTabs, visibleTabs)) {
        const next: TabSwipeVisual = {
          phase: "dragging",
          visibleTabs,
          targetTab: null,
          targetIndex: low,
          fromPos: clampedPos,
          suppressAnimTab: null,
        };
        tabSwipeVisualRef.current = next;
        setTabSwipeVisual(next);
      }
      for (const key of visibleTabs) {
        const el = tabSwipePanesRef.current[key];
        if (!el) continue;
        const idx = tabs.indexOf(key);
        if (idx < 0) continue;
        el.style.transform = `translate3d(${(idx - clampedPos) * 100}%, 0, 0)`;
      }
    },
    endDrag(fromPos: number, targetIndex: number, tabs: readonly Tab[]) {
      const targetTab = tabs[targetIndex] ?? null;
      const reducedMotion = typeof window !== "undefined"
        && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (!targetTab || reducedMotion || Math.abs(fromPos - targetIndex) < 0.002) {
        const next: TabSwipeVisual = { ...IDLE_TAB_SWIPE, suppressAnimTab: targetTab };
        tabSwipeVisualRef.current = next;
        setTabSwipeVisual(next);
        return;
      }
      const maxIndex = Math.max(0, tabs.length - 1);
      const low = Math.max(0, Math.min(maxIndex, Math.floor(fromPos)));
      const high = Math.max(0, Math.min(maxIndex, Math.ceil(fromPos)));
      const visibleSet = new Set<Tab>([tabs[low], tabs[high], targetTab]);
      const next: TabSwipeVisual = {
        phase: "settling",
        visibleTabs: [...visibleSet],
        targetTab,
        targetIndex,
        fromPos,
        suppressAnimTab: targetTab,
      };
      tabSwipePosRef.current = fromPos;
      tabSwipeVisualRef.current = next;
      setTabSwipeVisual(next);
    },
    finishSettle() {
      if (tabSwipeVisualRef.current.phase !== "settling") return;
      // Do not clear pane transforms before React hides outgoing panes; useLayoutEffect cleans up post-commit.
      const next: TabSwipeVisual = {
        ...IDLE_TAB_SWIPE,
        suppressAnimTab: tabSwipeVisualRef.current.targetTab,
      };
      tabSwipeVisualRef.current = next;
      setTabSwipeVisual(next);
    },
    clearSuppress() {
      if (tabSwipeVisualRef.current.suppressAnimTab !== null) {
        const next: TabSwipeVisual = { ...tabSwipeVisualRef.current, suppressAnimTab: null };
        tabSwipeVisualRef.current = next;
        setTabSwipeVisual(next);
      }
    },
  }), []);

  const tabSwipe = useMemo<TabSwipeBridge>(() => ({
    visual: tabSwipeVisual,
    panesRef: tabSwipePanesRef,
    posRef: tabSwipePosRef,
    ...tabSwipeHandlers,
  }), [tabSwipeVisual, tabSwipeHandlers]);

  useEffect(() => {
    if ((stack.length > 0 || fs || clean || locked) && tabSwipeVisualRef.current.phase !== "idle") {
      tabSwipeVisualRef.current = IDLE_TAB_SWIPE;
      setTabSwipeVisual(IDLE_TAB_SWIPE);
    }
  }, [stack.length, fs, clean, locked]);

  const splitModeRef = useRef(duo.splitMode);
  splitModeRef.current = duo.splitMode;
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const sync = () => {
      setWide(el.clientWidth >= 600);
      setShortLandscape(el.clientWidth > el.clientHeight && el.clientHeight <= 520 && splitModeRef.current === "none");
    };
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    sync();
    return () => ro.disconnect();
  }, [duo.splitMode]);

  /* 全局键盘 */
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) {
        if (e.key === "Escape" && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) t.blur();
        return;
      }
      if (loginOpen) { if (e.key === "Escape") setLoginOpen(false); return; }
      if (e.key === "Escape") { if (runBack()) return; if (sourceOverlayOpen) { closeQuickOverlay(); return; } if (fs) { setFs(false); return; } if (getFullscreenElement()) { void exitDocumentFullscreen().catch(() => {}); return; } if (stack.length) pop(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      if (sourceOverlayOpen || t?.closest?.('[role="dialog"], [role="menu"]')) return;
      if (e.key === "/" && availableTabs.includes("search")) { e.preventDefault(); setTab("search", "root"); return; }
      if (["1", "2", "3", "4", "5"].includes(e.key) && !e.repeat) {
        const next = availableTabs[Number(e.key) - 1];
        if (next) setTab(next);
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [stack.length, pop, setTab, loginOpen, setLoginOpen, sourceOverlayOpen, fs, setFs, availableTabs]);

  const pageActive = stack.length === 0 && !loginOpen && !sourceOverlayOpen;
  const duoSideNav = duo.active && duo.barEdge !== "bottom";
  const hideSeatedTabBar = (duo.pose === "inner-seated" || duo.splitMode === "seated") && tab === "home" && homeSeatedMounted;
  const md3 = useAndroidMd3Enabled();
  const androidNavRail = md3
    && (duo.sizeClass === "medium" || duo.sizeClass === "expanded")
    && duo.splitMode !== "seated"
    && duo.pose !== "inner-seated"
    && !duoSideNav;
  const showTabBar = !fs && !clean && !locked && stack.length === 0 && !hideSeatedTabBar;
  const bottomInset = fs || clean || locked || duoSideNav || hideSeatedTabBar || androidNavRail ? 0 : (shortLandscape ? 56 : 78);
  const profileScope = activeBucket === "profile" && activeSource
    ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}` : null;
  useWarmRootTabs(pageActive && sourceStateStatus !== "loading", availableTabs);
  useWarmSettings(!!profileScope && pageActive);
  const libraryMode = !!useLibrarySource().id || tab === "library";
  const showDemoBanner = !libraryMode && isDemoOfflineSource(activeSource) && !fs && !clean && !locked;
  const showMobileSourceStrip =
    !libraryMode && !capabilities.home && !capabilities.search && !fs && !clean && !locked && stack.length === 0
    && sourceStateStatus === "ready" && Boolean(activeSource);

  return (
    <div className={`absolute inset-0 flex bg-canvas plat-${platform}`}>
      <div ref={mainRef} className="relative flex-1 min-w-0 overflow-hidden win-main flex flex-col">
        {showDemoBanner && <DemoSourceBanner />}
        {showMobileSourceStrip && (
          <div
            className="shrink-0 flex items-center justify-end bg-bg pb-1"
            style={{
              paddingTop: showDemoBanner ? "8px" : "calc(var(--sat, 0px) + 8px)",
              paddingLeft: "calc(16px + var(--sal, 0px))",
              paddingRight: "calc(16px + var(--sar, 0px))",
            }}
          >
            <ActiveSourcePill onClick={onOpenSourceSwitcher} />
          </div>
        )}
        <div
          className="md3-rail-shell relative flex-1 min-h-0 overflow-hidden"
          data-md3-rail={androidNavRail && showTabBar ? "true" : undefined}
          style={showDemoBanner || showMobileSourceStrip ? ({ "--sat": "0px" } as CSSProperties) : undefined}
        >
          <HomeNavIdleContext.Provider value={setHomeNavIdle}>
            <DuoSeatedDeckContext.Provider value={setHomeSeatedMounted}>
              <MainTabs wide={wide} pageActive={pageActive} covered={stack.length > 0} bottomInset={bottomInset} swipe={tabSwipe} />
            </DuoSeatedDeckContext.Provider>
          </HomeNavIdleContext.Provider>

          <MobilePageStack navStacks={navStacks} activeBucket={activeBucket} pop={pop} wide={wide} profileScope={profileScope}
            overlayOpen={loginOpen || sourceOverlayOpen} fs={fs} />

          {showTabBar &&
            <TabBar swipe={tabSwipe} duoEdge={duo.active ? duo.barEdge : "bottom"} navRail={androidNavRail} homeIdle={pageActive && tab === "home" ? homeNavIdle : null} onOpenSourceSwitcher={onOpenSourceSwitcher} />}
        </div>
      </div>
    </div>
  );
});

const DesktopPortraitDockGuard = memo(function DesktopPortraitDockGuard() {
  const { tab, stack } = useNavigation();
  const { capabilities } = useSourceState();
  const topStackKind = stack[stack.length - 1]?.kind;
  const isPlaybackPage = (!useLibrarySource().id && stack.length === 0 && tab === "home" && capabilities.home) || topStackKind === "feed";

  useEffect(() => {
    if (!isDesktopPortraitDockSupported()) return;
    resetPortraitDockOnStartup();
  }, []);

  useEffect(() => {
    if (isPlaybackPage) return;
    clearDesktopVideoDimensions();
    const snap = getPortraitDockSnapshot();
    if (snap.active || snap.busy) {
      void exitPortraitDock();
    }
  }, [isPlaybackPage]);

  return null;
});

const DesktopMiniPipGuard = memo(function DesktopMiniPipGuard({ sourceOverlayOpen }: { sourceOverlayOpen: boolean }) {
  const { tab, stack } = useNavigation();
  const { capabilities } = useSourceState();
  const { loginOpen } = useLoginModal();
  const topStackKind = stack[stack.length - 1]?.kind;
  const isPlaybackPage = (!useLibrarySource().id && stack.length === 0 && tab === "home" && capabilities.home) || topStackKind === "feed" || topStackKind === "post";

  useEffect(() => {
    if (!isDesktopMiniPipSupported()) return;
    resetDesktopMiniPipOnStartup();
  }, []);

  useEffect(() => {
    if (isPlaybackPage && !loginOpen && !sourceOverlayOpen) return;
    const snap = getDesktopMiniPipSnapshot();
    if (snap.active || snap.busy) {
      void exitDesktopMiniPip();
    }
  }, [isPlaybackPage, loginOpen, sourceOverlayOpen]);

  return null;
});

/* ============ 桌面窗口壳（Windows / macOS / Linux）============ */
const DesktopShell = memo(function DesktopShell({ sourceOverlayOpen, updatePromptSuppressed, langBarSuppressed, onOpenSourceSwitcher }: {
  sourceOverlayOpen: boolean;
  updatePromptSuppressed: boolean;
  langBarSuppressed: boolean;
  onOpenSourceSwitcher?: () => void;
}) {
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 1100);
  const toggleCollapsed = useCallback(() => setCollapsed((c) => !c), []);
  useEffect(() => {
    const query = matchMedia("(max-width: 1099px)");
    const update = () => setCollapsed(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const { theater } = usePlaybackChrome();
  const portraitDock = usePortraitDock();
  const portraitDocked = portraitDock.active;
  const miniPip = useDesktopMiniPip();
  const miniPipActive = miniPip.active;
  return (
    <div
      className={`absolute inset-0 flex flex-col bg-canvas win-root plat-${platform}`}
      data-portrait-dock={portraitDocked ? "true" : undefined}
    >
      <DesktopPortraitDockGuard />
      <DesktopMiniPipGuard sourceOverlayOpen={sourceOverlayOpen} />
      <Suspense fallback={<div className="win-titlebar shrink-0 w-full" aria-hidden />}>
        <DesktopTitleBar collapsed={collapsed} onToggle={toggleCollapsed} />
      </Suspense>
      <div className="relative flex-1 min-h-0">
        <ShellInner collapsed={collapsed || theater} theater={theater} portraitDocked={portraitDocked} sourceOverlayOpen={sourceOverlayOpen} langBarSuppressed={langBarSuppressed} onOpenSourceSwitcher={onOpenSourceSwitcher} />
      </div>
      <AppUpdatePromptGate suppressed={updatePromptSuppressed || portraitDocked || miniPipActive} />
      {miniPipActive && (
        <Suspense fallback={null}>
          <DesktopMiniPipOverlay />
        </Suspense>
      )}
      {/* 边缘缩放热区只对无边框窗口（Windows / Linux）有效，macOS 走原生窗口边框 */}
      {(platform === "windows" || platform === "linux") && (
        <Suspense fallback={null}>
          <ResizeHandles />
        </Suspense>
      )}
    </div>
  );
});

const AppUpdatePromptGate = memo(function AppUpdatePromptGate({ suppressed }: { suppressed: boolean }) {
  const info = useAppUpdate();
  const visible = useAppUpdatePromptVisible();
  const dialogOpen = useAppUpdateDialog() !== null;
  if (suppressed || !visible || !info || dialogOpen) return null;
  return (
    <Suspense fallback={null}>
      <LazyAppUpdatePrompt suppressed={false} />
    </Suspense>
  );
});

const DesktopQuickLanguageBar = memo(function DesktopQuickLanguageBar({ baseSuppressed }: { baseSuppressed: boolean }) {
  const { tab, stack } = useNavigation();
  const suppressed = baseSuppressed || (tab === "home" && stack.length === 0);
  if (suppressed) return null;
  return (
    <Suspense fallback={null}>
      <QuickLanguageBar surface="launch" suppressed={false} />
    </Suspense>
  );
});

const ShellInner = memo(function ShellInner({ collapsed, theater, portraitDocked, sourceOverlayOpen, langBarSuppressed, onOpenSourceSwitcher }: {
  collapsed: boolean;
  theater: boolean;
  portraitDocked: boolean;
  sourceOverlayOpen: boolean;
  langBarSuppressed: boolean;
  onOpenSourceSwitcher?: () => void;
}) {
  const { stack, navStacks, activeBucket, railBucket, pop, openRootPage } = useNavigationStack();
  const { setTab } = useNavigationActions();
  const { fs, setFs, setTheater, clean, locked } = usePlaybackChrome();
  const { loginOpen, setLoginOpen } = useLoginModal();
  const { activeSource, capabilities } = useSourceState();
  const availableTabs = useAvailableTabs();
  const libraryMode = !!useLibrarySource().id || activeBucket === "library";
  const topStackKind = stack[stack.length - 1]?.kind;
  const mainRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);

  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWide(el.clientWidth >= 600));
    ro.observe(el);
    setWide(el.clientWidth >= 600);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) {
        if (e.key === "Escape" && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) t.blur();
        return;
      }
      if (loginOpen) { if (e.key === "Escape") setLoginOpen(false); return; }
      if (e.key === "Escape") {
        if (runBack()) return;
        if (sourceOverlayOpen) { closeQuickOverlay(); return; }
        if (fs) { setFs(false); return; }
        if (getFullscreenElement()) { void exitDocumentFullscreen().catch(() => {}); return; }
        if (isDesktopMiniPipActive()) { void exitDesktopMiniPip(); return; }
        if (stack.length) { pop(); return; }
        if (getPortraitDockSnapshot().active) { void exitPortraitDock(); return; }
        if (theater) { setTheater(false); return; }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      if (sourceOverlayOpen || t?.closest?.('[role="dialog"], [role="menu"]')) return;
      if (e.key === "/" && availableTabs.includes("search")) { e.preventDefault(); setTab("search", "root"); return; }
      if (["1", "2", "3", "4", "5"].includes(e.key) && !e.repeat) {
        if (stack.length > 0 && topStackKind === "feed") return;
        const targets: (() => void)[] = [];
        if (availableTabs.includes("home")) targets.push(() => setTab("home"));
        if (availableTabs.includes("category")) targets.push(() => setTab("category"));
        targets.push(() => setTab("profile"));
        if (!libraryMode && capabilities.catalog.rankings) {
          targets.push(() => { if (railBucket !== "ranks" || stack.length > 1) openRootPage({ kind: "ranks" }); });
        } else {
          targets.push(() => { if (railBucket !== "settings" || stack.length > 1) openRootPage({ kind: "settings" }); });
        }
        const action = targets[Number(e.key) - 1];
        if (action) {
          e.preventDefault();
          action();
        }
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [stack, railBucket, topStackKind, pop, setTab, openRootPage, loginOpen, setLoginOpen, sourceOverlayOpen, fs, setFs, theater, setTheater, availableTabs, capabilities.catalog.rankings, libraryMode]);

  const pageActive = stack.length === 0 && !loginOpen && !sourceOverlayOpen;
  useWarmRootTabs(pageActive, availableTabs);
  const showDemoBanner = !libraryMode && isDemoOfflineSource(activeSource) && !fs && !clean && !locked;
  const overlayOpen = loginOpen || sourceOverlayOpen;

  return (
    <div className={`absolute inset-0 flex bg-canvas plat-${platform}`}>
      {!theater && !portraitDocked && (
        <Suspense fallback={null}>
          <DesktopRail collapsed={collapsed} onOpenSourceSwitcher={onOpenSourceSwitcher} />
        </Suspense>
      )}
      <div ref={mainRef} className={`relative flex-1 min-w-0 overflow-hidden win-main flex flex-col ${theater && !portraitDocked ? "is-theater-main" : ""}`}>
        {showDemoBanner && <DemoSourceBanner />}
        <div className="relative flex-1 min-h-0 overflow-hidden">
          <MainTabs wide={wide} pageActive={pageActive} covered={stack.length > 0} bottomInset={14} />
          {NAV_BUCKETS.map((bucket) => {
            const bucketStack = navStacks[bucket];
            const isActiveBucket = bucket === activeBucket;
            const isRailBucket = bucket === "ranks" || bucket === "settings";
            return bucketStack.map((p, i) => {
              const top = isActiveBucket && i === bucketStack.length - 1;
              return (
                <LayerBox key={p.key} hidden={!top} inert={!top} ariaHidden={!top || overlayOpen}
                  backgroundBucket={!isActiveBucket}
                  revealOnUncover={isActiveBucket && p.kind !== "feed"}
                  revealPreviousOnEnter={isActiveBucket && !(isRailBucket && i === 0)}
                  className="absolute inset-0 bg-bg isolate" enterClass="win-page-in"
                  style={{ zIndex: isActiveBucket ? 30 + i : 20 }}>
                  <StackPage page={p} onBack={pop} wide={wide} top={top} bottomInset={14} overlayOpen={overlayOpen} />
                </LayerBox>
              );
            });
          })}
        </div>
        <DesktopQuickLanguageBar baseSuppressed={langBarSuppressed || theater || portraitDocked} />
      </div>
    </div>
  );
});

const supportsCssMax = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("top", "max(1px, 2px)");

/* ============ 移动端（无壳） ============ */
const MobileShell = memo(function MobileShell({ sourceOverlayOpen, updatePromptSuppressed, onOpenSourceSwitcher }: {
  sourceOverlayOpen: boolean;
  updatePromptSuppressed: boolean;
  onOpenSourceSwitcher?: () => void;
}) {
  const duo = useViewportLayout(isMobile);
  const duoSide = duo.active && duo.barEdge !== "bottom";
  const minTop = "12px";
  const minBottom = platform === "android" ? "24px" : duoSide ? "10px" : "16px";
  const sat = supportsCssMax ? `max(var(--native-sat, 0px), env(safe-area-inset-top, 0px), ${minTop})` : `var(--native-sat, ${minTop})`;
  const sab = supportsCssMax ? `max(var(--native-sab, 0px), env(safe-area-inset-bottom, 0px), ${minBottom})` : `var(--native-sab, ${minBottom})`;
  const sal = supportsCssMax ? "max(var(--native-sal, 0px), env(safe-area-inset-left, 0px))" : "var(--native-sal, 0px)";
  const sar = supportsCssMax ? "max(var(--native-sar, 0px), env(safe-area-inset-right, 0px))" : "var(--native-sar, 0px)";
  const safeStyle = { "--sat": sat, "--sab": sab, "--sal": sal, "--sar": sar };

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--sat", sat);
    root.style.setProperty("--sab", sab);
    root.style.setProperty("--sal", sal);
    root.style.setProperty("--sar", sar);
    return () => {
      root.style.removeProperty("--sat");
      root.style.removeProperty("--sab");
      root.style.removeProperty("--sal");
      root.style.removeProperty("--sar");
    };
  }, [sat, sab, sal, sar]);

  return (
    <div className={`absolute inset-0 flex flex-col bg-canvas plat-${platform}`}
      style={safeStyle as React.CSSProperties}>
      <div className="relative flex-1 min-h-0">
        <AppBody sourceOverlayOpen={sourceOverlayOpen} onOpenSourceSwitcher={onOpenSourceSwitcher} />
      </div>
      <AppUpdatePromptGate suppressed={updatePromptSuppressed} />
    </div>
  );
});

const LoginModalHost = memo(function LoginModalHost() {
  const { loginOpen } = useLoginModal();
  const [rendered, setRendered] = useState(loginOpen);
  useEffect(() => {
    if (loginOpen) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [loginOpen, rendered]);
  if (!loginOpen && !rendered) return null;
  return <Suspense fallback={null}><LoginModal /></Suspense>;
});

/** Zero-UI background LAN sync & handoff listener so root App() never subscribes to account/preferences/contentPrefs. */
const LanBackgroundSyncBridge = memo(function LanBackgroundSyncBridge({
  onIncomingHandoff,
}: {
  onIncomingHandoff: (ev: LanHandoffEvent) => void;
}) {
  const { sourceState, activeSource, refreshSourceState } = useSourceState();
  const { accountScope, accountSync, favs, postFavs, mergePeerLibraries, exportSourceLibraries } = useAccount();
  const { preferHevc, setPreferHevc } = usePreferences();
  const toast = useToast();
  const { preferences: contentPrefs } = useContentPreferences();
  const [lanBgEnabled, setLanBgEnabled] = useState<boolean>(() => readLanBgSync());
  const lanBgStartedRef = useRef(false);

  const lanCtxRef = useRef({
    sourceState,
    activeSource,
    accountScope,
    preferHevc,
    contentPrefs,
    mergePeerLibraries,
    exportSourceLibraries,
    setPreferHevc,
    refreshSourceState,
    toast,
    onIncomingHandoff,
  });
  lanCtxRef.current = {
    sourceState,
    activeSource,
    accountScope,
    preferHevc,
    contentPrefs,
    mergePeerLibraries,
    exportSourceLibraries,
    setPreferHevc,
    refreshSourceState,
    toast,
    onIncomingHandoff,
  };

  const pushGlobalLanSnapshot = useCallback(async () => {
    const ctx = lanCtxRef.current;
    let ids = ctx.sourceState && ctx.sourceState !== "unsupported"
      ? ctx.sourceState.sources.map((s) => s.id)
      : undefined;
    try {
      const st = await api.sourceState();
      ids = st.sources.map((s) => s.id);
    } catch { /* fallback to store */ }
    let lineBySource: Record<string, string> | undefined;
    if (ctx.activeSource?.id) {
      try {
        const line = await api.lineState();
        if (line.base) lineBySource = { [ctx.activeSource.id]: line.base };
      } catch { /* optional */ }
    }
    const payload: LanSyncPayload = {
      libraries: ctx.exportSourceLibraries(ids),
      contentPrefs: {
        blockedTags: ctx.contentPrefs.blockedTags,
        pinnedTags: ctx.contentPrefs.pinnedTags.map(tag => tag.name),
      },
      sourceOrg: exportSourceOrganizationMap(ids),
      playbackPrefs: {
        preferHevc: ctx.preferHevc,
        autoLine: autoLineEnabled(),
        ...(lineBySource ? { lineBySource } : {}),
      },
    };
    await api.lanUpdateLocalSnapshot(payload).catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    let configTouched = false;
    let rafId = 0;
    let delayTimer = 0;
    let idleId = 0;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const cancelScheduled = () => {
      if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
      if (delayTimer) { window.clearTimeout(delayTimer); delayTimer = 0; }
      if (idleId && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleId);
        idleId = 0;
      }
    };
    const syncConfig = () => {
      if (!alive || configTouched) return;
      void api.lanGetConfig().then((cfg) => {
        if (!alive || configTouched) return;
        if (cfg.allowBackground !== readLanBgSync()) writeLanBgSync(cfg.allowBackground);
        setLanBgEnabled((prev) => (prev === cfg.allowBackground ? prev : cfg.allowBackground));
      }).catch(() => {});
    };
    // Defer non-critical LAN config reconciliation until after first paint and idle;
    // localStorage (readLanBgSync) already provides the initial toggle state synchronously.
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      if (!alive || configTouched) return;
      delayTimer = window.setTimeout(() => {
        delayTimer = 0;
        if (!alive || configTouched) return;
        if (typeof win.requestIdleCallback === "function") {
          idleId = win.requestIdleCallback(() => {
            idleId = 0;
            syncConfig();
          }, { timeout: 2000 });
        } else {
          syncConfig();
        }
      }, 1200);
    });

    const onBgToggle = (ev: Event) => {
      const detail = (ev as CustomEvent<{ allowBackground?: boolean }>).detail;
      if (typeof detail?.allowBackground === "boolean") {
        configTouched = true;
        cancelScheduled();
        writeLanBgSync(detail.allowBackground);
        setLanBgEnabled(detail.allowBackground);
      }
    };
    window.addEventListener("hg:lan-bg-config-changed", onBgToggle);
    return () => {
      alive = false;
      cancelScheduled();
      window.removeEventListener("hg:lan-bg-config-changed", onBgToggle);
    };
  }, []);

  useEffect(() => {
    if (lanBgEnabled) {
      lanBgStartedRef.current = true;
      const ensureBgSession = () => {
        if (isLanInterconnectForegroundActive()) return;
        void pushGlobalLanSnapshot();
        void api.lanSessionStart({
          deviceName: null,
          deviceKind: standardDeviceKind(),
          edition: "standard",
          appVersion: APP_VERSION,
          discoverable: false,
          allowBackground: true,
        }).catch(() => {});
      };
      ensureBgSession();
      const onVisibility = () => {
        if (document.visibilityState === "visible") ensureBgSession();
      };
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("online", ensureBgSession);
      return () => {
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("online", ensureBgSession);
      };
    }
    if (lanBgStartedRef.current) {
      lanBgStartedRef.current = false;
      if (!isLanInterconnectForegroundActive()) {
        void api.lanSessionStop({ keepBackground: false }).catch(() => {});
      }
    }
    return undefined;
  }, [lanBgEnabled, pushGlobalLanSnapshot]);

  useEffect(() => () => {
    if (lanBgStartedRef.current) {
      lanBgStartedRef.current = false;
      void api.lanSessionStop({ keepBackground: false }).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!lanBgEnabled) return undefined;
    let timer = window.setTimeout(() => {
      void pushGlobalLanSnapshot();
    }, 500);
    const onOrgChanged = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void pushGlobalLanSnapshot();
      }, 500);
    };
    window.addEventListener("hg:source-org-changed", onOrgChanged);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("hg:source-org-changed", onOrgChanged);
    };
  }, [
    lanBgEnabled,
    activeSource?.id,
    favs.length,
    postFavs.length,
    accountSync.favoritesKnown,
    preferHevc,
    contentPrefs.blockedTags,
    contentPrefs.pinnedTags,
    pushGlobalLanSnapshot,
  ]);

  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const register = <T,>(eventName: string, handler: (payload: T) => void) => {
      void listen<T>(eventName, (event) => {
        if (disposed || event.payload === undefined) return;
        handler(event.payload);
      }).then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      }).catch(() => {});
    };

    register<LanHandoffEvent>(LAN_EVENTS.handoff, (ev) => {
      lanCtxRef.current.onIncomingHandoff(ev);
    });

    register<LanSourcesReceivedEvent>(LAN_EVENTS.sourcesReceived, (ev) => {
      if (isLanInterconnectForegroundActive()) return;
      const importedCount = Array.isArray(ev.imported) ? ev.imported.length : 0;
      if (importedCount > 0) {
        notifyLanSourceChanged();
        lanCtxRef.current.refreshSourceState();
        lanCtxRef.current.toast(tr("lan.sourcesImported", importedCount), "ok", "lan-sources");
      }
    });

    register<LanSyncReceivedEvent>(LAN_EVENTS.syncReceived, (ev) => {
      if (isLanInterconnectForegroundActive()) return;
      const ctx = lanCtxRef.current;
      const installedIds = ctx.sourceState && ctx.sourceState !== "unsupported"
        ? ctx.sourceState.sources.map((s) => s.id)
        : undefined;
      void applyStandardLanSyncPayload(ev.payload, {
        installedSourceIds: installedIds,
        activeSourceId: ctx.activeSource?.id ?? null,
        accountScope: ctx.accountScope,
        mergePeerLibraries: ctx.mergePeerLibraries,
        setPreferHevc: ctx.setPreferHevc,
      }).then((summary) => {
        if (!disposed && summary) ctx.toast(summary, "ok", "lan-sync");
      }).catch(() => {});
    });

    register<SourceCookiesUpdatedEvent>("hg:source-cookies-updated", (ev) => {
      window.dispatchEvent(new CustomEvent<SourceCookiesUpdatedEvent>("hg:source-cookies-updated", { detail: ev }));
      if (ev.fromLan && ev.cookieCount > 0) {
        if (!isLanInterconnectForegroundActive()) {
          const ctx = lanCtxRef.current;
          const matchedSource =
            ev.sourceId && ctx.sourceState && ctx.sourceState !== "unsupported"
              ? ctx.sourceState.sources.find((s) => s.id === ev.sourceId)
              : undefined;
          const label = ev.sourceName?.trim() || matchedSource?.name || ev.sourceId || "";
          ctx.toast(tr("lan.cookiesReceivedToast", label, ev.cookieCount), "ok", "lan-cookies");
        }
        if (ev.sourceId) {
          notifySiteAccessResolved(ev.sourceId);
        }
      }
    });

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        try { unlisten(); } catch { /* ignore */ }
      }
    };
  }, []);

  return null;
});

/** Zero-UI tab side-effect bridge so root App() never subscribes to `tab` changes. */
const TabEffectsBridge = memo(function TabEffectsBridge({
  availableTabs,
  defaultTab,
  tabRef,
  loginOpen,
  rootOverlayOpen,
  incomingHandoffActive,
  fs,
  canHome,
}: {
  availableTabs: readonly Tab[];
  defaultTab: Tab;
  tabRef: { current: Tab };
  loginOpen: boolean;
  rootOverlayOpen: boolean;
  incomingHandoffActive: boolean;
  fs: boolean;
  canHome: boolean;
}) {
  const { tab, railBucket, setTab, stack } = useNavigation();
  tabRef.current = tab;
  const library = useLibrarySource();
  const topStackKind = stack[stack.length - 1]?.kind;
  // 普通源各标签保留独立页面栈；媒体库只复用标签，不复用旧源详情。
  useLayoutEffect(() => {
    if ((library.id || tab === "library") && stack.some(page => page.kind !== "settings")) setTab(tab, "root");
  }, [library.id, stack, tab, setTab]);
  const hasBackConsumer = useHasBackConsumer();
  const canConsumeBack = hasBackConsumer || rootOverlayOpen || incomingHandoffActive || fs || loginOpen || stack.length > 0 || railBucket !== null || tab !== defaultTab;

  const immediateDarkBar = isMobile && (fs || topStackKind === "feed");
  const homeDarkBar = isMobile && tab === "home" && canHome && stack.length === 0;
  const desiredDarkBar = immediateDarkBar || homeDarkBar;
  const releaseDarkBarRef = useRef<(() => void) | null>(null);
  const darkBarTimerRef = useRef(0);
  const darkBarInitializedRef = useRef(false);
  useEffect(() => {
    window.clearTimeout(darkBarTimerRef.current);
    darkBarTimerRef.current = 0;
    const apply = () => {
      if (desiredDarkBar) {
        if (!releaseDarkBarRef.current) releaseDarkBarRef.current = retainDarkSystemBarSurface();
      } else if (releaseDarkBarRef.current) {
        releaseDarkBarRef.current();
        releaseDarkBarRef.current = null;
      }
    };
    const isInitial = !darkBarInitializedRef.current;
    darkBarInitializedRef.current = true;
    // Initial mount, fullscreen, and feed stack transitions sync immediately; rapid root-tab
    // toggles debounce so repeated Home <-> Category taps avoid synchronous JNI / decor thrash.
    if (isInitial || immediateDarkBar || stack.length > 0) {
      apply();
    } else if ((desiredDarkBar && !releaseDarkBarRef.current) || (!desiredDarkBar && releaseDarkBarRef.current)) {
      darkBarTimerRef.current = window.setTimeout(() => {
        darkBarTimerRef.current = 0;
        apply();
      }, DARK_SYSTEM_BAR_TAB_DEBOUNCE_MS);
    }
    return () => {
      window.clearTimeout(darkBarTimerRef.current);
      darkBarTimerRef.current = 0;
    };
  }, [desiredDarkBar, immediateDarkBar, stack.length]);
  useEffect(() => () => {
    window.clearTimeout(darkBarTimerRef.current);
    releaseDarkBarRef.current?.();
    releaseDarkBarRef.current = null;
  }, []);

  useEffect(() => {
    if (railBucket === null && tab !== "library" && !availableTabs.includes(tab)) setTab(defaultTab);
  }, [availableTabs, tab, railBucket, defaultTab, setTab]);
  useEffect(() => {
    tracePlayback("navigation.change", { tab, stack: stack.map(p => ({ page: p.kind, key: p.key })), login_open: loginOpen });
  }, [tab, stack, loginOpen]);
  useEffect(() => {
    syncOhosBackIntercept(platform, canConsumeBack);
  }, [canConsumeBack]);
  return null;
});

const AppToastHost = memo(function AppToastHost() {
  const { tab, stack } = useNavigation();
  const { fs, clean, locked } = usePlaybackChrome();
  const bottomOffset = isMobile && tab === "home" && stack.length === 0 && !fs && !clean && !locked ? 148 : 96;
  return <ToastHost bottomOffset={bottomOffset} />;
});

const DesktopShortcutsHost = memo(function DesktopShortcutsHost({
  open,
  onClose,
  canPlay,
  canSearch,
  canComments,
  canEpisodes,
}: {
  open: boolean;
  onClose: () => void;
  canPlay: boolean;
  canSearch: boolean;
  canComments: boolean;
  canEpisodes: boolean;
}) {
  const { tab, stack } = useNavigation();
  const topStack = stack[stack.length - 1];
  const topStackKind = topStack?.kind;
  return (
    <Suspense fallback={null}>
      <KeyboardShortcutsModal
        open={open}
        onClose={onClose}
        isDesktop
        mode={topStackKind === "feed" ? "context" : (tab === "home" && stack.length === 0) ? "home" : "global"}
        kind={topStack?.kind === "feed" ? (topStack.feedKind || "video") : "video"}
        hasVideoUrl
        canPlay={canPlay}
        canSearch={canSearch}
        canComments={canComments}
        canEpisodes={canEpisodes}
      />
    </Suspense>
  );
});

function useDelayedUnmount(open: boolean): boolean {
  const [rendered, setRendered] = useState(open);
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);
  return open || rendered;
}

/* ============ 入口 ============ */
const App = memo(function App() {
  useLocale();
  const { stack, push, pop } = useNavigationStack();
  const { setTab } = useNavigationActions();
  const { fs, setFs, clean, locked } = usePlaybackChrome();
  const { loginOpen, setLoginOpen } = useLoginModal();
  const { capabilities, sourceState, sourceStateStatus, activeSource, refreshSourceState } = useSourceState();
  const toast = useToast();
  const availableTabs = useAvailableTabs();
  const defaultTab = availableTabs[0] ?? "profile";
  const tabRef = useRef<Tab>(defaultTab);
  const currentTab = useNavigation().tab;
  const libraryMode = !!useLibrarySource().id || currentTab === "library";
  const sourceSwitchAvailable = sourceStateStatus === "ready";
  const quickOverlay = useQuickOverlay();
  const siteAccessOverlay = useSiteAccessOverlay();
  const [sourceSwitcherVisited, setSourceSwitcherVisited] = useState(false);
  const [sourceManagerOpen, setSourceManagerOpen] = useState(false);
  const sourceManagerMounted = useDelayedUnmount(sourceManagerOpen);
  const [linePickerVisited, setLinePickerVisited] = useState(false);
  const [proxySettingsVisited, setProxySettingsVisited] = useState(false);
  const [siteAccessVisited, setSiteAccessVisited] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsVisited, setShortcutsVisited] = useState(false);
  const [lanOpen, setLanOpen] = useState(false);
  const [lanInitialTarget, setLanInitialTarget] = useState<string | null>(null);
  const [incomingHandoff, setIncomingHandoff] = useState<LanHandoffEvent | null>(null);
  const [pendingHandoffNav, setPendingHandoffNav] = useState<LanHandoffEvent | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const sourceSwitcherOpen = sourceSwitchAvailable && quickOverlay === "source";
  const linePickerOpen = !libraryMode && capabilities.lines && quickOverlay === "line";
  const proxySettingsOpen = quickOverlay === "proxy";
  const siteAccessSourceId = siteAccessOverlay.sourceId ?? activeSource?.id ?? null;
  const siteAccessOpen = quickOverlay === "siteAccess" && Boolean(siteAccessSourceId);
  const siteAccessSourceName = useMemo(() => {
    if (!siteAccessSourceId) return undefined;
    if (sourceState && sourceState !== "unsupported") {
      const matched = sourceState.sources.find((s) => s.id === siteAccessSourceId);
      if (matched) return matched.name;
    }
    return activeSource?.id === siteAccessSourceId ? activeSource.name : undefined;
  }, [siteAccessSourceId, sourceState, activeSource]);
  const openSourceSwitcher = useCallback(() => {
    if (!sourceSwitchAvailable) return;
    requestOpenSourceSwitcher();
  }, [sourceSwitchAvailable]);
  const handleManageSources = useCallback(() => {
    closeQuickOverlay();
    setSourceManagerOpen(true);
  }, []);
  const handleCloseSourceManager = useCallback(() => setSourceManagerOpen(false), []);
  const handleCloseShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const handleCloseLan = useCallback(() => { setLanOpen(false); setLanInitialTarget(null); }, []);
  const handleDismissHandoff = useCallback(() => setIncomingHandoff(null), []);
  const handleGoReceiveSource = useCallback(() => {
    setIncomingHandoff(null);
    setLanInitialTarget(null);
    setLanOpen(true);
  }, []);
  const rootOverlayOpen = sourceSwitcherOpen || sourceManagerOpen || linePickerOpen || proxySettingsOpen || siteAccessOpen || shortcutsOpen || lanOpen;

  useEffect(() => {
    const root = document.documentElement;
    const syncPageHidden = () => {
      if (document.hidden) root.dataset.pageHidden = "true";
      else delete root.dataset.pageHidden;
    };
    syncPageHidden();
    document.addEventListener("visibilitychange", syncPageHidden);
    return () => {
      document.removeEventListener("visibilitychange", syncPageHidden);
      delete root.dataset.pageHidden;
    };
  }, []);

  useEffect(() => {
    if (sourceSwitcherOpen) setSourceSwitcherVisited(true);
    if (linePickerOpen) setLinePickerVisited(true);
    if (proxySettingsOpen) setProxySettingsVisited(true);
    if (siteAccessOpen) setSiteAccessVisited(true);
  }, [sourceSwitcherOpen, linePickerOpen, proxySettingsOpen, siteAccessOpen]);

  useEffect(() => {
    if (
      (quickOverlay === "line" && (libraryMode || !capabilities.lines))
      || (quickOverlay === "source" && !sourceSwitchAvailable)
      || (quickOverlay === "siteAccess" && !siteAccessSourceId)
    ) {
      closeQuickOverlay();
    }
  }, [quickOverlay, libraryMode, capabilities.lines, sourceSwitchAvailable, siteAccessSourceId]);

  useEffect(() => {
    if (quickOverlay !== null && sourceManagerOpen) setSourceManagerOpen(false);
    if (quickOverlay !== null && shortcutsOpen) setShortcutsOpen(false);
    if (quickOverlay !== null && lanOpen) { setLanOpen(false); setLanInitialTarget(null); }
  }, [quickOverlay, sourceManagerOpen, shortcutsOpen, lanOpen]);

  useEffect(() => {
    const onOpenLan = (ev: Event) => {
      const detail = (ev as CustomEvent<{ initialTarget?: string | null }>).detail;
      closeQuickOverlay();
      setSourceManagerOpen(false);
      setShortcutsOpen(false);
      setLanInitialTarget(detail?.initialTarget ?? null);
      setLanOpen(true);
    };
    window.addEventListener("hg:open-lan-interconnect", onOpenLan);
    return () => {
      window.removeEventListener("hg:open-lan-interconnect", onOpenLan);
    };
  }, []);

  const openHandoffPage = useCallback((ev: LanHandoffEvent) => {
    if (ev.payload.kind === "post") {
      push({ kind: "post", id: ev.payload.id });
    } else {
      push({
        kind: "feed",
        videoIds: [ev.payload.id],
        index: 0,
        title: ev.payload.title || tr("lan.handoffTitle"),
        startEp: typeof ev.payload.ep === "number" && ev.payload.ep > 0 ? ev.payload.ep : undefined,
        startTime: typeof ev.payload.positionSecs === "number" && ev.payload.positionSecs > 0
          ? ev.payload.positionSecs
          : undefined,
      });
    }
  }, [push]);

  useEffect(() => {
    if (!pendingHandoffNav) return undefined;
    if (activeSource?.id !== pendingHandoffNav.payload.sourceId) return undefined;
    const ev = pendingHandoffNav;
    // Defer one macrotask so AppProvider's activeSource change effect clears the old stack first.
    const timer = window.setTimeout(() => {
      openHandoffPage(ev);
      setPendingHandoffNav(null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pendingHandoffNav, activeSource?.id, openHandoffPage]);

  const handlePlayHandoff = useCallback(async (ev: LanHandoffEvent) => {
    if (handoffBusy) return;
    setHandoffBusy(true);
    try {
      if (ev.payload.sourceId && ev.payload.sourceId !== activeSource?.id) {
        setPendingHandoffNav(ev);
        await api.sourceActivate(ev.payload.sourceId);
        notifyLanSourceChanged();
        refreshSourceState();
      } else {
        openHandoffPage(ev);
      }
      setIncomingHandoff(null);
    } catch (err) {
      setPendingHandoffNav(null);
      toast(formatUserError(err, N_("common.failed")), "info");
    } finally {
      setHandoffBusy(false);
    }
  }, [handoffBusy, activeSource?.id, refreshSourceState, openHandoffPage, toast]);

  useEffect(() => {
    if (!sourceSwitchAvailable) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.repeat || e.altKey) return;
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      if (e.key.toLowerCase() !== "s") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (loginOpen || sourceManagerOpen) return;
      e.preventDefault();
      if (sourceSwitcherOpen) closeQuickOverlay();
      else requestOpenSourceSwitcher();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [sourceSwitchAvailable, sourceSwitcherOpen, loginOpen, sourceManagerOpen]);

  useEffect(() => {
    if (isMobile) return undefined;
    const onOpenShortcuts = () => {
      if (!shortcutsOpen && document.querySelector(".shortcuts-modal")) return;
      setShortcutsVisited(true);
      setShortcutsOpen(true);
    };
    const onQuestionKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.repeat || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      if (loginOpen || rootOverlayOpen || target?.closest?.('[role="dialog"], [role="menu"]')) return;
      for (const dialog of document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"]')) {
        if (dialog.closest('[inert], [hidden], [aria-hidden="true"]')) continue;
        if (dialog.getAttribute("aria-hidden") === "true") continue;
        return;
      }
      e.preventDefault();
      setShortcutsVisited(true);
      setShortcutsOpen(true);
    };
    window.addEventListener("hg:open-shortcuts", onOpenShortcuts);
    window.addEventListener("keydown", onQuestionKey);
    return () => {
      window.removeEventListener("hg:open-shortcuts", onOpenShortcuts);
      window.removeEventListener("keydown", onQuestionKey);
    };
  }, [shortcutsOpen, loginOpen, rootOverlayOpen]);

  useEffect(() => {
    if (isMobile) return undefined;
    const onAlwaysOnTopChanged = (e: Event) => {
      const detail = (e as CustomEvent<{
        source?: "button" | "shortcut";
        requested?: boolean | null;
        active?: boolean;
        failed?: boolean;
      }>).detail;
      if (!detail) return;
      if (detail.failed || (detail.requested === true && !detail.active)) {
        toast(tr("app.alwaysOnTopUnsupported"), "info", "always-on-top");
        return;
      }
      if (detail.source === "shortcut") {
        toast(detail.active ? tr("app.alwaysOnTopEnabled") : tr("app.alwaysOnTopDisabled"), "ok", "always-on-top");
      }
    };
    window.addEventListener("hg:always-on-top-changed", onAlwaysOnTopChanged);
    return () => window.removeEventListener("hg:always-on-top-changed", onAlwaysOnTopChanged);
  }, [toast]);

  const updateDialogOpen = useAppUpdateDialog() !== null;
  const topStack = stack[stack.length - 1];
  const topStackKind = topStack?.kind;
  const updatePromptSuppressed =
    fs || clean || locked || loginOpen || rootOverlayOpen || topStackKind === "settings";
  const langBarSuppressed =
    isMobile ||
    updatePromptSuppressed ||
    updateDialogOpen ||
    topStackKind === "feed" ||
    topStackKind === "post";

  /* iOS keeps player gestures free of selection handles while inputs and reading text
     retain native selection/copy. Pointer targeting also handles non-focusable articles. */
  useEffect(() => {
    if (platform !== "ios") return;
    let last: boolean | null = null;
    const setTI = (enabled: boolean) => {
      if (last === enabled) return;
      last = enabled;
      invoke("set_text_interaction", { enabled }).catch(() => { last = null; });
    };
    const onDown = (e: Event) => setTI(isSelectableText(e.target));
    const onFocusOut = (e: FocusEvent) => {
      // A touch on an article can blur an input with relatedTarget=null after pointerdown.
      // Keep that pointer decision; the next control interaction explicitly disables selection.
      if (e.relatedTarget) setTI(isSelectableText(e.relatedTarget));
    };
    document.addEventListener("touchstart", onDown, { capture: true, passive: true });
    document.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    document.addEventListener("focusin", onDown, true);
    document.addEventListener("focusout", onFocusOut, true);
    return () => {
      document.removeEventListener("touchstart", onDown, true);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("focusin", onDown, true);
      document.removeEventListener("focusout", onFocusOut, true);
    };
  }, [platform]);

  /* —— 安卓 / 鸿蒙硬件与系统边缘返回 ——
     层级：面板/弹层 → 全屏 → 登录框 → 页面栈 → 回首页 → 退出/退后台。
     不注册这个监听，Android 会直接 webView.goBack() 或退出，HarmonyOS 则被原生默认拦截吞掉。 */
  const backRef = useRef<() => void>(() => {});
  backRef.current = () => {
    if (runBack()) return;                                  // 最上层弹窗/播放器面板
    if (incomingHandoff && !handoffBusy) { setIncomingHandoff(null); return; }
    if (rootOverlayOpen) { closeQuickOverlay(); setSourceManagerOpen(false); setShortcutsOpen(false); setLanOpen(false); setLanInitialTarget(null); return; }
    if (fs) { setFs(false); return; }                        // 沉浸全屏
    if (getFullscreenElement()) { void exitDocumentFullscreen().catch(() => {}); return; }
    if (loginOpen) { setLoginOpen(false); return; }
    if (stack.length) { pop(); return; }
    if (tabRef.current !== defaultTab) { setTab(defaultTab); return; }
    if (platform === "android") exitApp().catch(() => {});
  };

  useEffect(() => subscribeNativeBack(platform, () => backRef.current()), [platform]);

  useEffect(() => {
    const prevent = (e: Event) => { if (!isSelectableText(e.target)) e.preventDefault(); };
    document.addEventListener("contextmenu", prevent);
    return () => document.removeEventListener("contextmenu", prevent);
  }, []);

  useEffect(() => initMobileHaptics(), []);

  useEffect(() => {
    if (libraryMode || !import.meta.env.DEV || sourceStateStatus !== "ready" || !activeSource?.capabilities.home) return;
    const t = window.setTimeout(() => {
      selfTest().then((r) => { invoke("debug_log", { msg: r }).catch(() => {}); }).catch(() => {});
    }, 2500);
    return () => window.clearTimeout(t);
  }, [libraryMode, sourceStateStatus, activeSource]);

  return (
    <>
      {isMobile
        ? <MobileShell sourceOverlayOpen={rootOverlayOpen} updatePromptSuppressed={updatePromptSuppressed} onOpenSourceSwitcher={sourceSwitchAvailable ? openSourceSwitcher : undefined} />
        : <DesktopShell sourceOverlayOpen={rootOverlayOpen} updatePromptSuppressed={updatePromptSuppressed} langBarSuppressed={langBarSuppressed} onOpenSourceSwitcher={sourceSwitchAvailable ? openSourceSwitcher : undefined} />}
      {capabilities.account && <LoginModalHost />}
      {sourceSwitchAvailable && (sourceSwitcherVisited || sourceSwitcherOpen) && (
        <Suspense fallback={sourceSwitcherOpen ? <OverlayLoading label={tr("common.switchSource")} /> : null}>
          <SourceQuickSwitcher
            open={sourceSwitcherOpen}
            onClose={closeQuickOverlay}
            onManage={handleManageSources}
          />
        </Suspense>
      )}
      {sourceSwitchAvailable && sourceManagerMounted && (
        <Suspense fallback={sourceManagerOpen ? <OverlayLoading label={tr("common.manageSources")} /> : null}>
          <SourceManager open={sourceManagerOpen} onClose={handleCloseSourceManager} />
        </Suspense>
      )}
      {!libraryMode && capabilities.lines && (linePickerVisited || linePickerOpen) && (
        <Suspense fallback={linePickerOpen ? <OverlayLoading label={tr("common.switchLine")} /> : null}>
          <LinePicker open={linePickerOpen} onClose={closeQuickOverlay} />
        </Suspense>
      )}
      {(proxySettingsVisited || proxySettingsOpen) && (
        <Suspense fallback={proxySettingsOpen ? <OverlayLoading label={tr("app.proxySettings")} /> : null}>
          <ProxySettingsOverlay open={proxySettingsOpen} onClose={closeQuickOverlay} />
        </Suspense>
      )}
      {(siteAccessVisited || siteAccessOpen) && siteAccessSourceId && (
        <Suspense fallback={siteAccessOpen ? <OverlayLoading label={tr("source.siteAccess")} /> : null}>
          <SiteAccessQuickOverlay
            open={siteAccessOpen}
            sourceId={siteAccessSourceId}
            sourceName={siteAccessSourceName}
            onClose={closeQuickOverlay}
            onCookiesSaved={() => notifySiteAccessResolved(siteAccessSourceId, siteAccessOverlay)}
          />
        </Suspense>
      )}
      {!isMobile && (shortcutsVisited || shortcutsOpen) && (
        <DesktopShortcutsHost
          open={shortcutsOpen}
          onClose={handleCloseShortcuts}
          canPlay={!libraryMode && Boolean(capabilities.playback.hls || capabilities.playback.mp4 || capabilities.playback.flv)}
          canSearch={availableTabs.includes("search")}
          canComments={!libraryMode && capabilities.detail.comments}
          canEpisodes={!libraryMode && capabilities.detail.episodes}
        />
      )}
      <TabEffectsBridge
        availableTabs={availableTabs}
        defaultTab={defaultTab}
        tabRef={tabRef}
        loginOpen={loginOpen}
        rootOverlayOpen={rootOverlayOpen}
        incomingHandoffActive={Boolean(incomingHandoff)}
        fs={fs}
        canHome={!libraryMode && capabilities.home}
      />
      <LanBackgroundSyncBridge onIncomingHandoff={setIncomingHandoff} />
      {lanOpen && (
        <Suspense fallback={null}>
          <LanInterconnect
            open={lanOpen}
            initialTarget={lanInitialTarget}
            onClose={handleCloseLan}
            onSourcesChanged={refreshSourceState}
          />
        </Suspense>
      )}
      {incomingHandoff && (
        <Suspense fallback={null}>
          <LanHandoffBanner
            handoff={incomingHandoff}
            busy={handoffBusy}
            onDismiss={handleDismissHandoff}
            onPlayNow={handlePlayHandoff}
            onGoReceiveSource={handleGoReceiveSource}
          />
        </Suspense>
      )}
      <AppToastHost />
    </>
  );
});

export default App;
