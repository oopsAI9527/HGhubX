import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type UIEvent } from "react";
import { api, catalogSortDefaultKey, fmt, isMobile, type CatalogPreview, type CatalogSort } from "../../shared/api/api";
import { cardIdentityKey } from "../../shared/api/cardKind";
import { isSiteAccessError, isSiteVerificationRequired } from "../../shared/api/errorFormat";
import type { Post, SourceCategory, VideoCard } from "../../shared/api/types";
import { buildCardOpenPage } from "../../shared/model/cardOpen";
import { useAccountScope, useNavigationActions, useSourceState } from "../../shared/model/store";
import { MediaCard, Masonry, RowCard } from "../../shared/ui/cards";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { AUTO_LOAD_EMPTY_PAGE_LIMIT, useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { CollectionLink, CollectionLinks } from "../../shared/ui/CollectionLink";
import { InplaceSearch, useInplaceSearchShortcut } from "../search/InplaceSearch";
import { Empty, PosterGridSkeleton, ShelfSkeleton } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { CategoryHeroCarousel } from "./CategoryHeroCarousel";
import { buildCrossChannelHero, mergeCategoryEntries, MIN_HERO_SLIDES, type CategoryHeroSlide } from "./categoryOverview";
import { IAward, IBack, IChevR, IClock, IFilm, IFlame, ILayers, ISearch, ISpark, IStar, ITag, ITrophy, IUser } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { VideoSortMenu } from "../../shared/ui/VideoSortMenu";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { resolveCatalogSortTab, sortVideosByMetric, type CatalogSortTab, type VideoSortDirection, type VideoSortMetric } from "../../shared/model/videoSort";
import {
  ensureChannelCacheScope,
  fetchChannelFirstPage,
  getFreshChannelSnapshot,
  writeChannelSnapshot,
} from "./channelCache";
import { createPreviewVerificationGate, DIRECTORY } from "./previewVerificationGate";

export const CHANNELS: readonly { cate: string; name: string; Icon: typeof IFilm }[] = [];

function resolveCatalogIcon(icon?: string, fallback: typeof IFilm = IFilm): typeof IFilm {
  switch (icon?.trim().toLowerCase()) {
    case "clock": return IClock;
    case "star": return IStar;
    case "spark": return ISpark;
    case "award": return IAward;
    case "flame": return IFlame;
    case "film": return IFilm;
    case "layers": return ILayers;
    case "trophy": return ITrophy;
    default: return fallback;
  }
}

/** Horizontal shelf with edge-to-edge mobile bleed and hover chevrons + fade masks on desktop. */
function ShelfRow({ label, active = true, itemCount, children }: {
  label: string; active?: boolean; itemCount: number; children: ReactNode;
}) {
  return (
    <HorizontalShelf label={label} active={active} itemCount={itemCount}>
      {children}
    </HorizontalShelf>
  );
}

/** Section heading with a dedicated "all" hit target; the row itself must stay inert for vertical scrolling. */
function ChannelHeading({ label, allLabel = tr("common.all"), onOpenAll }: {
  icon?: ReactNode; label: string; allLabel?: string; onOpenAll: () => void;
}) {
  return <div className="ios-channel-heading">
    <span className="flex-1 min-w-0">
      <span role="heading" aria-level={2} className="ios-channel-heading-title">{label}</span>
    </span>
    <Button onClick={onOpenAll} aria-label={`${allLabel} · ${label}`}
      className="ios-channel-heading-more pressable">
      <span className="truncate">{allLabel}</span><IChevR size={14} className="shrink-0" />
    </Button>
  </div>;
}

type ResolvedChannel = {
  id: string;
  label: string;
  kind: "video" | "post" | "feed";
  sorts?: readonly CatalogSort[];
  preview?: CatalogPreview;
  iconName?: string;
  Icon: typeof IFilm;
};

const EMPTY_VIDEOS: VideoCard[] = [];

const DEFAULT_PREVIEW_LIMIT = 8;
const MAX_PREVIEW_LIMIT = 20;
const MAX_RUNTIME_CATEGORIES = 200;

/** Drop malformed, reserved, or duplicate runtime categories; the overview keeps manifest channels. */
function sanitizeRuntimeCategories(items: unknown): SourceCategory[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: SourceCategory[] = [];
  for (const item of items) {
    if (out.length >= MAX_RUNTIME_CATEGORIES) break;
    const id = (item as { id?: unknown } | null)?.id;
    const name = (item as { name?: unknown } | null)?.name;
    if (typeof id !== "string" || typeof name !== "string") continue;
    const trimmedId = id.trim();
    const trimmedName = name.trim();
    if (!trimmedId || trimmedId === "__feed__" || !trimmedName || seen.has(trimmedId)) continue;
    seen.add(trimmedId);
    out.push({ id: trimmedId, name: trimmedName });
  }
  return out;
}

const configuredLimit = (channel?: ResolvedChannel) => {
  const limit = channel?.preview?.limit;
  return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_PREVIEW_LIMIT ? limit : undefined;
};

type PreviewEntry = { loading: boolean; error?: string; videos?: VideoCard[]; posts?: Post[] };
type PreviewSnapshot = { scope: string; byChannel: ReadonlyMap<string, PreviewEntry> };

const ChannelVideoRowShelf = memo(function ChannelVideoRowShelf({ label, active, visible, channelIndex, title, push }: {
  label: string;
  active: boolean;
  visible: VideoCard[];
  channelIndex: number;
  title: string;
  push: ReturnType<typeof useNavigationActions>["push"];
}) {
  const latestRef = useRef({ visible, title, push });
  latestRef.current = { visible, title, push };
  const handleOpenVideo = useCallback((v: VideoCard) => {
    const { visible: list, title: feedTitle, push: navPush } = latestRef.current;
    navPush(buildCardOpenPage(v, list, feedTitle));
  }, []);
  return (
    <ShelfRow label={label} active={active} itemCount={visible.length}>
      {visible.map((v, idx) => (
        <RowCard key={cardIdentityKey(v)} v={v} fetchPriority={channelIndex >= 2 || idx >= 4 ? "low" : undefined} onOpenVideo={handleOpenVideo} />
      ))}
    </ShelfRow>
  );
});

const ChannelPostRowShelf = memo(function ChannelPostRowShelf({ label, active, visible, channelIndex, onOpenPost }: {
  label: string;
  active: boolean;
  visible: Post[];
  channelIndex: number;
  onOpenPost: (id: number) => void;
}) {
  return (
    <ShelfRow label={label} active={active} itemCount={visible.length}>
      {visible.map((post, idx) => (
        <div key={post.id} className="ios-row-card">
          <MediaCard itemId={post.id} title={post.title} cover={post.cover} coverFallbacks={post.cover_fallbacks} coverRole="post"
            fetchPriority={channelIndex >= 2 || idx >= 4 ? "low" : undefined}
            subtitle={tr("common.views", fmt(post.hot))} onOpenId={onOpenPost} />
        </div>
      ))}
    </ShelfRow>
  );
});

const CategoryChannelSection = memo(function CategoryChannelSection({
  channel,
  channelIndex,
  preview,
  excludeKeys,
  deferred,
  paused,
  previewScope,
  wide,
  active,
  canRankings,
  onLoadPreview,
  onOpenPost,
  push,
  setShelfNode,
  isDefaultPosts = false,
}: {
  channel: ResolvedChannel;
  channelIndex: number;
  preview?: PreviewEntry;
  excludeKeys?: ReadonlySet<string>;
  deferred: boolean;
  paused: boolean;
  previewScope: string;
  wide: boolean;
  active: boolean;
  canRankings: boolean;
  onLoadPreview: (key: string, ch?: ResolvedChannel) => Promise<void>;
  onOpenPost: (id: number) => void;
  push: ReturnType<typeof useNavigationActions>["push"];
  setShelfNode: (key: string, node: HTMLElement | null) => void;
  isDefaultPosts?: boolean;
}) {
  const ChannelIcon = channel.Icon;
  const setSectionRef = useCallback((el: HTMLElement | null) => {
    setShelfNode(channel.id, el);
  }, [setShelfNode, channel.id]);
  const handleRetry = useCallback(() => {
    void onLoadPreview(channel.id, isDefaultPosts ? undefined : channel);
  }, [onLoadPreview, channel, isDefaultPosts]);
  const handleOpenAll = useCallback(() => {
    if (channel.kind === "post") {
      push({ kind: "posts" });
      return;
    }
    if (channel.preview?.moreKind === "ranks" && canRankings) {
      push({ kind: "ranks" });
      return;
    }
    push({
      kind: "channel",
      cate: channel.preview?.moreCate?.trim() || channel.id,
      name: channel.preview?.moreName?.trim() || channel.label,
    });
  }, [channel, canRankings, push]);
  const postShelfLabel = isDefaultPosts ? tr("category.postsPreview") : tr("category.contentPreview", channel.label);
  const videoShelfLabel = tr("category.videoPreview", channel.label);
  const renderPostShelf = useCallback((visible: Post[]) => (
    <ChannelPostRowShelf label={postShelfLabel} active={active} visible={visible} channelIndex={channelIndex} onOpenPost={onOpenPost} />
  ), [postShelfLabel, active, channelIndex, onOpenPost]);
  const renderVideoShelf = useCallback((visible: VideoCard[]) => (
    <ChannelVideoRowShelf label={videoShelfLabel} active={active} visible={visible} channelIndex={channelIndex} title={channel.label} push={push} />
  ), [videoShelfLabel, active, channelIndex, channel.label, push]);
  const rawVideos = preview?.videos ?? EMPTY_VIDEOS;
  const videoList = useMemo(() => {
    if (!excludeKeys?.size || !rawVideos.length) return rawVideos;
    const filtered = rawVideos.filter((v) => !excludeKeys.has(cardIdentityKey(v)));
    return filtered.length > 0 ? filtered : rawVideos;
  }, [rawVideos, excludeKeys]);

  const loadingPreview = preview?.loading !== false;
  const verification = !paused && isSiteAccessError(preview?.error) && (
    <ErrorRecoveryActions siteAccessOnly compact error={preview?.error}
      onRetry={handleRetry} recoveryKey={JSON.stringify([previewScope, channel.id])}
      className="mb-2 justify-start" />
  );
  const sectionClass = isDefaultPosts ? "mb-5 a-rise" : "mb-6 a-rise";
  const sectionStyle = isDefaultPosts ? undefined : { animationDelay: `${Math.min(channelIndex * 50, 300)}ms` };

  if (channel.kind === "post") {
    const list = preview?.posts || [];
    return (
      <section ref={setSectionRef} data-channel-shelf={channel.id} aria-label={channel.label} className={sectionClass} style={sectionStyle}>
        <ChannelHeading icon={<ChannelIcon size={18} strokeWidth={1.9} />} label={channel.label} onOpenAll={handleOpenAll} />
        {verification}
        {!list.length && deferred ? null : !list.length && loadingPreview ? (
          <ShelfSkeleton count={wide ? 7 : 4} />
        ) : !list.length ? (
          <PreviewStatus name={channel.label} error={preview?.error} onRetry={paused ? undefined : handleRetry} />
        ) : (
          <FilteredContent items={list} scopeKey={isDefaultPosts ? "posts" : `posts:${channel.id}`}>{renderPostShelf}</FilteredContent>
        )}
      </section>
    );
  }
  const list = videoList;
  return (
    <section ref={setSectionRef} data-channel-shelf={channel.id} aria-label={channel.label} className={sectionClass} style={sectionStyle}>
      <ChannelHeading icon={<ChannelIcon size={18} strokeWidth={1.9} />} label={channel.label}
        allLabel={channel.preview?.moreLabel?.trim() || undefined}
        onOpenAll={handleOpenAll} />
      {verification}
      {!list.length && deferred ? null : !list.length && loadingPreview ? (
        <ShelfSkeleton count={wide ? 7 : 4} />
      ) : !list.length ? (
        <PreviewStatus name={channel.label} error={preview?.error} onRetry={paused ? undefined : handleRetry} />
      ) : (
        <FilteredContent items={list} scopeKey={channel.id}>{renderVideoShelf}</FilteredContent>
      )}
    </section>
  );
});

/* ================= 分类总览 ================= */
export default function Category({ wide, active }: { wide: boolean; active: boolean }) {
  const { push } = useNavigationActions();
  const handleOpenPost = useCallback((id: number) => push({ kind: "post", id }), [push]);
  const { lineEpoch, activeSource, capabilities } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const [previews, setPreviews] = useState<PreviewSnapshot>(() => ({ scope: "", byChannel: new Map() }));
  const mounted = useRef(false);
  const lastLoadedScope = useRef("");
  const pending = useRef(new Set<string>());
  const queuedPreviewsRef = useRef(new Set<string>());
  const automaticPreviewScopesRef = useRef(new Set<string>());
  const activeRef = useRef(active);
  activeRef.current = active;
  const loadedKeysRef = useRef(new Set<string>());
  const shelfNodesRef = useRef(new Map<string, HTMLElement>());
  const shelfChannelMapRef = useRef(new Map<string, ResolvedChannel | undefined>());
  const observerRef = useRef<IntersectionObserver | null>(null);

  const declaredShortcuts = useMemo(
    () => (capabilities.catalog.categories ? (activeSource?.catalog?.shortcuts ?? []) : []),
    [activeSource?.catalog?.shortcuts, capabilities.catalog.categories],
  );
  const declaredChannels = activeSource?.catalog?.channels;
  const channels = useMemo<ResolvedChannel[]>(() => {
    const activeDeclared = declaredChannels?.filter((ch) =>
      ch.kind === "post" ? capabilities.posts : capabilities.catalog.categories,
    );
    if (activeDeclared?.length) {
      return activeDeclared.map((ch, idx) => {
        const fallbackIconName = ch.kind === "post" ? "flame" : idx === 0 ? "film" : idx === 1 ? "spark" : "award";
        const iconName = ch.icon?.trim() || fallbackIconName;
        return {
          id: ch.id,
          label: ch.label,
          kind: ch.kind === "post" ? "post" : "video",
          sorts: ch.sorts,
          preview: ch.preview,
          iconName,
          Icon: resolveCatalogIcon(iconName, ch.kind === "post" ? IFlame : idx === 0 ? IFilm : idx === 1 ? ISpark : IAward),
        };
      });
    }
    const list: ResolvedChannel[] = [];
    if (capabilities.home) {
      list.push({ id: "__feed__", label: tr("category.discover"), kind: "feed", iconName: "film", Icon: IFilm });
    }
    return list;
  }, [declaredChannels, capabilities.posts, capabilities.catalog.categories, capabilities.home]);
  const showDefaultPosts = capabilities.posts && !channels.some((c) => c.kind === "post");
  const serializePreviews = activeSource?.networkMode === "browser";
  const accountRevision = accountGeneration();
  const channelSignature = useMemo(() => channels.map(ch => [
    ch.id, ch.kind, ch.preview?.cate?.trim(), configuredLimit(ch), catalogSortDefaultKey(ch.sorts),
  ]), [channels]);
  const previewScope = JSON.stringify([
    activeSource?.id, activeSource?.version, activeSource?.installedAt,
    accountScope, accountRevision, lineEpoch, channelSignature, showDefaultPosts,
  ]);
  const scopeRef = useRef(previewScope);
  scopeRef.current = previewScope;
  const gate = useMemo(createPreviewVerificationGate, [previewScope, serializePreviews]);
  const block = useSyncExternalStore(gate.subscribe, gate.first, gate.first);
  const paused = block !== null;
  const previewFor = (key: string) => previews.scope === previewScope ? previews.byChannel.get(key) : undefined;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadPreview = useCallback(async (key: string, ch?: ResolvedChannel): Promise<void> => {
    const inFlightKey = JSON.stringify([previewScope, key]);
    const waiting = gate.first();
    if (!activeRef.current || scopeRef.current !== previewScope || accountGeneration() !== accountRevision
      || pending.current.has(inFlightKey) || (waiting && waiting.target !== key)) return;
    const publish = (entry: PreviewEntry) => {
      if (!mounted.current || scopeRef.current !== previewScope || accountGeneration() !== accountRevision) return;
      setPreviews(previous => {
        if (scopeRef.current !== previewScope || accountGeneration() !== accountRevision) return previous;
        const byChannel = previous.scope === previewScope ? new Map(previous.byChannel) : new Map<string, PreviewEntry>();
        byChannel.set(key, { ...byChannel.get(key), ...entry });
        return { scope: previewScope, byChannel };
      });
    };
    loadedKeysRef.current.add(key);
    queuedPreviewsRef.current.delete(key);
    const node = shelfNodesRef.current.get(key);
    if (node) observerRef.current?.unobserve(node);
    pending.current.add(inFlightKey);
    gate.retrying(key);
    publish({ loading: true, error: undefined });
    try {
      const cap = configuredLimit(ch);
      const size = cap ?? DEFAULT_PREVIEW_LIMIT;
      const sort = catalogSortDefaultKey(ch?.sorts) || undefined;
      if (key === "__posts__") {
        const result = await api.posts(1, DEFAULT_PREVIEW_LIMIT, "latest");
        publish({ loading: false, posts: result?.items || [] });
      } else if (ch?.kind === "post") {
        const result = await api.postCategory(ch.id, 1, size, sort);
        const items = result?.items || [];
        publish({ loading: false, posts: cap === undefined ? items : items.slice(0, cap) });
      } else if (ch?.kind === "feed" || key === "__feed__") {
        const result = await api.feed(1, DEFAULT_PREVIEW_LIMIT);
        publish({ loading: false, videos: result?.items || [] });
      } else {
        const result = await api.category(ch?.preview?.cate?.trim() || key, 1, size, sort);
        const items = result?.items || [];
        publish({ loading: false, videos: cap === undefined ? items : items.slice(0, cap) });
      }
      gate.succeeded(key);
    } catch (error) {
      const message = (error as Error).message || tr("common.loadFailed");
      if (serializePreviews) gate.failed(key, isSiteVerificationRequired(error), message);
      publish({ loading: false, error: message });
    } finally {
      pending.current.delete(inFlightKey);
    }
  }, [previewScope, accountGeneration, accountRevision, gate, serializePreviews]);

  const drainPreviews = useCallback(function drain() {
    if (!mounted.current || !activeRef.current || scopeRef.current !== previewScope
      || accountGeneration() !== accountRevision) return;
    const running = automaticPreviewScopesRef.current;
    if (gate.first() || (serializePreviews && running.has(previewScope))) return;

    const queue = queuedPreviewsRef.current;
    for (const key of queue) {
      queue.delete(key);
      if (loadedKeysRef.current.has(key)) continue;
      if (serializePreviews) {
        running.add(previewScope);
        void loadPreview(key, shelfChannelMapRef.current.get(key)).finally(() => {
          running.delete(previewScope);
          drain();
        });
        break;
      }
      void loadPreview(key, shelfChannelMapRef.current.get(key));
    }
  }, [previewScope, accountGeneration, accountRevision, serializePreviews, loadPreview, gate]);

  const setShelfNode = useCallback((key: string, node: HTMLElement | null) => {
    const prev = shelfNodesRef.current.get(key);
    if (prev && prev !== node) observerRef.current?.unobserve(prev);
    if (node) {
      shelfNodesRef.current.set(key, node);
      if (observerRef.current && !loadedKeysRef.current.has(key)) {
        observerRef.current.observe(node);
      }
    } else {
      shelfNodesRef.current.delete(key);
    }
  }, []);

  useEffect(() => {
    if (!active || paused) return;
    const queue = queuedPreviewsRef.current;
    if (lastLoadedScope.current !== previewScope) {
      lastLoadedScope.current = previewScope;
      loadedKeysRef.current.clear();
    }
    const channelMap = new Map<string, ResolvedChannel | undefined>();
    channels.forEach((c) => { channelMap.set(c.id, c); });
    if (showDefaultPosts) channelMap.set("__posts__", undefined);
    shelfChannelMapRef.current = channelMap;

    const remaining = [...channelMap.keys()].filter((key) => !loadedKeysRef.current.has(key));
    if (!remaining.length) return;
    const root = scrollRef.current;
    if (typeof IntersectionObserver === "undefined" || !root) {
      remaining.forEach((key) => queue.add(key));
      drainPreviews();
      return () => queue.clear();
    }

    let watching = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!watching || !activeRef.current || scopeRef.current !== previewScope) return;
        for (const entry of entries) {
          const key = entry.target.getAttribute("data-channel-shelf");
          if (!key || loadedKeysRef.current.has(key)) continue;
          if (entry.isIntersecting) queue.add(key);
          else queue.delete(key);
        }
        drainPreviews();
      },
      { root, rootMargin: "420px 0px", threshold: 0 },
    );
    observerRef.current = observer;
    for (const key of remaining) {
      const node = shelfNodesRef.current.get(key);
      if (node) observer.observe(node);
      else queue.add(key);
    }
    drainPreviews();
    return () => {
      watching = false;
      queue.clear();
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
    };
  }, [active, paused, previewScope, channels, showDefaultPosts, drainPreviews]);

  const runtimeCategoriesScope = JSON.stringify([
    activeSource?.id, activeSource?.version, activeSource?.installedAt, accountScope, accountGeneration(), lineEpoch,
  ]);
  const runtimeCategoriesScopeRef = useRef(runtimeCategoriesScope);
  runtimeCategoriesScopeRef.current = runtimeCategoriesScope;
  const [runtimeCategoriesState, setRuntimeCategoriesState] = useState<{ scope: string; items: SourceCategory[] } | null>(null);
  const runtimeCategoriesLoadedScope = useRef("");
  const runtimeCategoriesPendingScope = useRef("");
  const runtimeCategories =
    capabilities.catalog.categories && runtimeCategoriesState?.scope === runtimeCategoriesScope
      ? runtimeCategoriesState.items
      : null;
  const [runtimeSiteAccess, setRuntimeSiteAccess] = useState<{ scope: string; error: string } | null>(null);
  const categoriesVerification = runtimeSiteAccess?.scope === runtimeCategoriesScope ? runtimeSiteAccess.error : null;
  const loadRuntimeCategories = useCallback(() => {
    const waiting = gate.first();
    if (!activeRef.current || !capabilities.catalog.categories || (waiting && waiting.target !== DIRECTORY)) return;
    const scope = runtimeCategoriesScope;
    if (runtimeCategoriesLoadedScope.current === scope || runtimeCategoriesPendingScope.current === scope) return;
    runtimeCategoriesPendingScope.current = scope;
    gate.retrying(DIRECTORY);
    setRuntimeSiteAccess(null);
    void api.categories().then((result) => {
      if (!mounted.current || runtimeCategoriesScopeRef.current !== scope) return;
      gate.succeeded(DIRECTORY);
      runtimeCategoriesLoadedScope.current = scope;
      setRuntimeCategoriesState({
        scope,
        items: result?.supported === false ? [] : sanitizeRuntimeCategories(result?.items),
      });
    }).catch((error) => {
      if (!mounted.current || runtimeCategoriesScopeRef.current !== scope) return;
      const message = (error as Error).message || tr("common.loadFailed");
      if (serializePreviews) gate.failed(DIRECTORY, isSiteVerificationRequired(error), message);
      if (isSiteAccessError(error)) setRuntimeSiteAccess({ scope, error: message });
      // Other failures may retry when the overview is reactivated; manifest channels remain visible.
    }).finally(() => {
      if (runtimeCategoriesPendingScope.current === scope) {
        runtimeCategoriesPendingScope.current = "";
      }
    });
  }, [runtimeCategoriesScope, capabilities.catalog.categories, serializePreviews, gate]);
  useEffect(() => {
    if (active && !paused && !categoriesVerification) loadRuntimeCategories();
  }, [active, paused, categoriesVerification, loadRuntimeCategories]);

  const retryBlocked = () => {
    if (!block || block.busy || gate.first() !== block || !activeRef.current) return;
    if (block.target === DIRECTORY) loadRuntimeCategories();
    else void loadPreview(block.target, channels.find(channel => channel.id === block.target));
  };

  const { revision: filterRevision, blockReason } = useContentPreferences();
  const isDeferred = (key: string, preview?: PreviewEntry) => paused && (!preview || preview.loading || gate.has(key));
  const defaultPostPreview = previewFor("__posts__");
  const mergedEntries = useMemo(
    () => mergeCategoryEntries(declaredShortcuts, runtimeCategories, channels),
    [declaredShortcuts, runtimeCategories, channels],
  );
  const hero = useMemo(() => {
    const byChannel = previews.scope === previewScope ? previews.byChannel : undefined;
    return buildCrossChannelHero({
      channels,
      getPreview: (id) => byChannel?.get(id),
      isChannelQueued: (id) => queuedPreviewsRef.current.has(id),
      paused,
      isBlocked: (video) => Boolean(blockReason(video.tags)),
    });
  }, [channels, previews, previewScope, paused, filterRevision, blockReason]);
  const handleOpenHeroSlide = useCallback((slide: CategoryHeroSlide) => {
    push(buildCardOpenPage(slide.video, slide.channelVideos, slide.channelLabel || tr("category.discover")));
  }, [push]);
  const postsChannelLabel = tr("category.posts");
  const defaultPostsChannel = useMemo<ResolvedChannel>(
    () => ({ id: "__posts__", label: postsChannelLabel, kind: "post", iconName: "flame", Icon: IFlame }),
    [postsChannelLabel],
  );
  const totalChannels = channels.length + (showDefaultPosts ? 1 : 0);
  const shortcutCount = mergedEntries.inlineCategories.length
    + (capabilities.catalog.topics ? 1 : 0)
    + (capabilities.catalog.tags ? 1 : 0)
    + (capabilities.catalog.authors ? 1 : 0);
  const hasShortcuts = shortcutCount > 0;
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const handleCategoryScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 4;
    if (scrolledRef.current !== next) {
      scrolledRef.current = next;
      setScrolled(next);
    }
  }, []);

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className={`ios-page-heading ios-category-header shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
        <div className="ios-category-heading-row">
          <div className="ios-category-heading-title">
            <h1 className="ios-page-title text-on shrink-0">{tr("nav.categories")}</h1>
            <span className="text-[12.5px] font-medium text-mut whitespace-nowrap">{tr("category.channels", totalChannels)}</span>
          </div>
          {isMobile && <ActiveSourcePill className="ios-category-source-pill" />}
        </div>
      </div>

      {block && (
        <div className="shrink-0 px-4 pb-2 space-y-2">
          <p role="status" className="text-[13px] text-mut">
            {block.verification ? tr("category.previewsPausedForVerification") : block.message}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {block.verification && <ErrorRecoveryActions siteAccessOnly compact needsSiteAccess disabled={block.busy}
              onRetry={retryBlocked} recoveryKey={JSON.stringify([previewScope, block.target === DIRECTORY ? null : block.target])} />}
            <Button disabled={block.busy} onClick={retryBlocked} className="text-primary pressable">{tr("common.retry")}</Button>
          </div>
        </div>
      )}

      <div ref={scrollRef} className={`flex-1 scroll-y ${isMobile ? "pb-24" : "pb-8"} pt-1`} onScroll={handleCategoryScroll}>
        {hero.slides.length >= MIN_HERO_SLIDES && (
          <CategoryHeroCarousel
            slides={hero.slides}
            showChannelLabel={hero.multiChannel}
            onOpenSlide={handleOpenHeroSlide}
          />
        )}

        {hasShortcuts && (
          <CollectionLinks className="ios-category-links mb-5" data-count={shortcutCount}>
            {mergedEntries.inlineCategories.map((entry, idx) => {
              const fallbackIcon = entry.fromRuntime ? IFilm : idx === 0 ? IClock : IStar;
              const EntryIcon = resolveCatalogIcon(entry.icon, fallbackIcon);
              return (
                <CollectionLink key={entry.id} icon={<EntryIcon size={15} />} title={entry.label}
                  onClick={() => push({ kind: "channel", cate: entry.id, name: entry.label })} />
              );
            })}
            {capabilities.catalog.topics && (
              <CollectionLink icon={<ILayers size={15} />} title={tr("common.collections")}
                onClick={() => push({ kind: "topics" })} />
            )}
            {capabilities.catalog.tags && (
              <CollectionLink icon={<ITag size={15} />} title={tr("common.tags")}
                onClick={() => push({ kind: "tags" })} />
            )}
            {capabilities.catalog.authors && (
              <CollectionLink icon={<IUser size={15} />} title={tr("authors.authors")}
                onClick={() => push({ kind: "authors" })} />
            )}
          </CollectionLinks>
        )}

        {!paused && categoriesVerification && (
          <ErrorRecoveryActions siteAccessOnly compact error={categoriesVerification}
            onRetry={loadRuntimeCategories} recoveryKey={runtimeCategoriesScope} className="mb-3 justify-start" />
        )}
        {mergedEntries.overflowCategories.length > 0 && (
          <section aria-label={tr("category.allCategories")} className="mb-6 a-rise">
            <div className="ios-channel-heading">
              <span className="flex-1 min-w-0">
                <span role="heading" aria-level={2} className="ios-channel-heading-title">{tr("category.allCategories")}</span>
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {mergedEntries.overflowCategories.map((item) => (
                <Button key={item.id} onClick={() => push({ kind: "channel", cate: item.id, name: item.name })}
                  className="ios-filter-pill shrink-0 max-w-full">
                  <span className="truncate">{item.name}</span>
                </Button>
              ))}
            </div>
          </section>
        )}

        {channels.map((c, ci) => {
          const preview = previewFor(c.id);
          return (
            <CategoryChannelSection
              key={c.id}
              channel={c}
              channelIndex={ci}
              preview={preview}
              excludeKeys={hero.pickedKeysByChannel.get(c.id)}
              deferred={isDeferred(c.id, preview)}
              paused={paused}
              previewScope={previewScope}
              wide={wide}
              active={active}
              canRankings={capabilities.catalog.rankings}
              onLoadPreview={loadPreview}
              onOpenPost={handleOpenPost}
              push={push}
              setShelfNode={setShelfNode}
            />
          );
        })}

        {showDefaultPosts && (
          <CategoryChannelSection
            channel={defaultPostsChannel}
            channelIndex={channels.length}
            preview={defaultPostPreview}
            deferred={isDeferred("__posts__", defaultPostPreview)}
            paused={paused}
            previewScope={previewScope}
            wide={wide}
            active={active}
            canRankings={capabilities.catalog.rankings}
            onLoadPreview={loadPreview}
            onOpenPost={handleOpenPost}
            push={push}
            setShelfNode={setShelfNode}
            isDefaultPosts
          />
        )}

        <div className="text-center text-[12px] text-dim pt-1">{tr("category.allChannelsShown")}</div>
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="tab" active={active} />
    </div>
  );
}

function PreviewStatus({ name, error, onRetry }: { name: string; error?: string; onRetry?: () => void }) {
  return <div role="status" className="min-h-[120px] flex flex-col justify-center items-start gap-2 text-[12px] text-dim px-1">
    <span>{error || tr("category.noContent")}</span>
    {onRetry && <Button aria-label={tr("category.retry", name)} onClick={onRetry} className="text-primary pressable">{error ? tr("common.retry") : tr("common.refresh")}</Button>}
  </div>;
}

/* ================= 频道详情页 ================= */
const METRIC_PAGE_SIZE = 100;
const METRIC_MAX_PAGES = 30;

export function ChannelPage({ cate, name, onBack, wide, sorts }: {
  cate: string; name: string; onBack: () => void; wide: boolean; sorts?: readonly CatalogSort[];
}) {
  const { push } = useNavigationActions();
  const { lineEpoch, activeSource, capabilities } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const channelScope = JSON.stringify([
    activeSource?.id ?? "", activeSource?.version ?? "", activeSource?.installedAt ?? 0, accountScope, accountGeneration(), lineEpoch,
  ]);
  const { preferences, blockReason } = useContentPreferences();
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const blockReasonRef = useRef(blockReason);
  blockReasonRef.current = blockReason;
  const filteringRef = useRef(filtering);
  filteringRef.current = filtering;
  const channelMeta = useMemo(
    () =>
      activeSource?.catalog?.channels?.find((c) => c.id === cate) ??
      activeSource?.catalog?.shortcuts?.find((c) => c.id === cate),
    [activeSource, cate],
  );
  const channelSorts = useMemo<CatalogSortTab[]>(
    () => (sorts?.length ? [...sorts] : channelMeta?.sorts?.length ? [...channelMeta.sorts] : [])
      .map((sort) => resolveCatalogSortTab(sort, tr)).filter((tab) => tab.key),
    [sorts, channelMeta],
  );
  const isFeedChannel = cate === "__feed__";
  const hasServerSorts = !isFeedChannel && channelSorts.length > 0;
  const tabStripRef = useRef<HTMLDivElement>(null);
  const tabFadeRafRef = useRef<number | null>(null);
  const [tabFade, setTabFade] = useState({ left: false, right: false });
  const channelSortsKey = useMemo(
    () => channelSorts.map((tab) => `${tab.key}:${tab.name}`).join("\u0000"),
    [channelSorts],
  );
  const defaultSort = channelSorts.find((tab) => tab.isDefault)?.key ?? channelSorts[0]?.key ?? "";
  const listSorts = useMemo<CatalogSortTab[]>(
    () => (activeSource?.catalog?.sorts ?? []).map((sort) => resolveCatalogSortTab(sort, tr)).filter((tab) => tab.key),
    [activeSource?.catalog?.sorts],
  );
  const hasListSorts = !isFeedChannel && listSorts.length > 0;
  const defaultOrderSort = hasListSorts ? catalogSortDefaultKey(activeSource?.catalog?.sorts) : "";
  const [orderSort, setOrderSort] = useState(defaultOrderSort);
  const [searching, setSearching] = useState(false);
  const [serverSort, setServerSort] = useState(defaultSort);
  const [metricSort, setMetricSort] = useState<VideoSortMetric>("default");
  const [metricDirection, setMetricDirection] = useState<VideoSortDirection>("desc");
  const [metricVisible, setMetricVisible] = useState(20);
  const metricLoaded = useRef(false);
  const [pageItems, setPageItems] = useState<VideoCard[][]>([]);
  const pageItemsRef = useRef<VideoCard[][]>([]);
  pageItemsRef.current = pageItems;
  const items = useMemo(() => pageItems.flat(), [pageItems]);
  const sortedItems = useMemo(() => sortVideosByMetric(items, metricSort, metricDirection), [items, metricSort, metricDirection]);
  const visibleItems = metricSort === "default" ? sortedItems : sortedItems.slice(0, metricVisible);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [emptyStreak, setEmptyStreak] = useState(0);
  const filterKey = (sort: string, order: string, metric: VideoSortMetric = "default") =>
    `${cate}:${hasServerSorts ? sort : "default"}:${hasListSorts ? order : "default"}:${metric}`;
  const [displayedFilter, setDisplayedFilter] = useState(() => filterKey(defaultSort, defaultOrderSort));
  const [err, setErr] = useState<string | null>(null);
  const busy = useRef(false);
  const requestSeq = useRef(0);
  const failedReset = useRef(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const scrollContainer = useRef<HTMLDivElement>(null);

  const fetchChannelPage = (targetPage: number, size: number, sortValue: string, orderValue: string, jsonOnly = false) =>
    isFeedChannel
      ? api.feed(targetPage, size)
      : api.category(
          cate,
          targetPage,
          size,
          hasServerSorts && sortValue ? sortValue : undefined,
          jsonOnly,
          hasListSorts && orderValue ? orderValue : undefined,
        );

  const loadMetricPages = async (metric: VideoSortMetric, sortOverride: string = serverSort, orderOverride: string = orderSort) => {
    if (metric === "default") return;
    const seq = ++requestSeq.current;
    busy.current = true;
    setLoading(true);
    setRefreshing(true);
    setErr(null);
    setMetricVisible(20);
    let all: VideoCard[] = [];
    let totalPages = 1;
    let requestedPages = 1;
    try {
      const first = await fetchChannelPage(1, METRIC_PAGE_SIZE, sortOverride, orderOverride, true);
      if (seq !== requestSeq.current) return;
      totalPages = Math.max(1, first?.pagination?.pages || 1);
      requestedPages = Math.min(totalPages, METRIC_MAX_PAGES);
      all = first?.items || [];
      for (let start = 2; start <= requestedPages; start += 4) {
        const batch: Promise<Awaited<ReturnType<typeof fetchChannelPage>>>[] = [];
        for (let p = start; p < Math.min(start + 4, requestedPages + 1); p += 1) {
          batch.push(fetchChannelPage(p, METRIC_PAGE_SIZE, sortOverride, orderOverride, true));
        }
        const results = await Promise.all(batch);
        if (seq !== requestSeq.current) return;
        for (const result of results) all.push(...(result?.items || []));
      }
      if (seq !== requestSeq.current) return;
      const seen = new Set<string>();
      const unique = all.filter((item) => {
        const key = cardIdentityKey(item);
        return !seen.has(key) && !!seen.add(key);
      });
      setPageItems([unique]);
      setPage(requestedPages);
      setPages(totalPages);
      setDisplayedFilter(filterKey(sortOverride, orderOverride, metric));
      metricLoaded.current = true;
      setEmptyStreak(0);
    } catch (e) {
      if (seq !== requestSeq.current) return;
      if (all.length) {
        const seen = new Set<string>();
        setPageItems([all.filter((item) => {
          const key = cardIdentityKey(item);
          return !seen.has(key) && !!seen.add(key);
        })]);
        setPage(requestedPages);
        setPages(totalPages);
        setDisplayedFilter(filterKey(sortOverride, orderOverride, metric));
      }
      setErr((e as Error).message || tr("common.loadFailed"));
    } finally {
      if (seq === requestSeq.current) {
        busy.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  const loadMore = async (reset = false, sortOverride: string = serverSort, orderOverride: string = orderSort, force = false) => {
    const boardKey = filterKey(sortOverride, orderOverride);
    if (reset && !force) {
      ensureChannelCacheScope(channelScope);
      const cached = getFreshChannelSnapshot(channelScope, boardKey);
      if (cached) {
        requestSeq.current++;
        busy.current = false;
        pageItemsRef.current = cached.pageItems;
        setPageItems(cached.pageItems);
        setPage(cached.page);
        setPages(cached.pages);
        setDisplayedFilter(boardKey);
        setEmptyStreak(0);
        setErr(null);
        setLoading(false);
        setRefreshing(false);
        return;
      }
    }
    const seq = reset ? ++requestSeq.current : requestSeq.current;
    if (!reset && (busy.current || page >= pages)) return;
    busy.current = true;
    setLoading(true);
    setErr(null);
    if (reset) { setRefreshing(true); setEmptyStreak(0); }
    try {
      const next = reset ? 1 : page + 1;
      const res = reset
        ? await fetchChannelFirstPage(
            channelScope,
            boardKey,
            force,
            () => fetchChannelPage(1, 20, sortOverride, orderOverride),
          )
        : await fetchChannelPage(next, 20, sortOverride, orderOverride);
      if (seq !== requestSeq.current) return;
      const incoming = res?.items || [];
      const base = reset ? [] : pageItemsRef.current;
      const seen = new Set(base.flat().map((x) => cardIdentityKey(x)));
      const nextPageItems = [...base, incoming.filter((x) => !seen.has(cardIdentityKey(x)))];
      const nextPages = res?.pagination?.pages || next;
      pageItemsRef.current = nextPageItems;
      setPageItems(nextPageItems);
      writeChannelSnapshot(channelScope, boardKey, {
        pageItems: nextPageItems,
        page: next,
        pages: nextPages,
      });
      if (filteringRef.current && incoming.length > 0) {
        const visibleCount = incoming.filter((x) => !blockReasonRef.current(x.tags)).length;
        setEmptyStreak((prev) => (visibleCount > 0 ? 0 : (reset ? 1 : prev + 1)));
      } else {
        setEmptyStreak(0);
      }
      setDisplayedFilter(boardKey);
      setPage(next);
      setPages(nextPages);
      setErr(null);
    } catch (e) {
      if (seq === requestSeq.current) {
        failedReset.current = reset;
        setErr((e as Error).message || tr("common.loadFailed"));
      }
    } finally {
      if (seq === requestSeq.current) {
        busy.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  const changeMetricSort = (value: VideoSortMetric, direction: VideoSortDirection = "desc") => {
    if (value === metricSort && direction === metricDirection) return;
    if (scrollContainer.current) scrollContainer.current.scrollTop = 0;
    setErr(null);
    setMetricVisible(20);
    if (value === "default") {
      metricLoaded.current = false;
      setMetricSort("default");
      setMetricDirection("desc");
      void loadMore(true, serverSort, orderSort);
      return;
    }
    const metricChanged = value !== metricSort;
    setMetricSort(value);
    setMetricDirection(direction);
    if (!metricChanged) return;
    if (metricLoaded.current) {
      setDisplayedFilter(filterKey(serverSort, orderSort, value));
      return;
    }
    void loadMetricPages(value);
  };

  const changeServerSort = (value: string) => {
    if (value === serverSort) return;
    if (scrollContainer.current) scrollContainer.current.scrollTop = 0;
    setServerSort(value);
    setErr(null);
    if (metricSort !== "default") {
      metricLoaded.current = false;
      void loadMetricPages(metricSort, value, orderSort);
    } else {
      void loadMore(true, value, orderSort);
    }
  };

  const changeOrderSort = (value: string) => {
    if (value === orderSort) return;
    if (scrollContainer.current) scrollContainer.current.scrollTop = 0;
    setOrderSort(value);
    setErr(null);
    if (metricSort !== "default") {
      setMetricSort("default");
      setMetricDirection("desc");
      metricLoaded.current = false;
    }
    void loadMore(true, serverSort, value);
  };

  const channelTabIndex = channelSorts.findIndex((tab) => tab.key === serverSort);
  const channelTabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollContainer,
    tabIndex: hasServerSorts ? Math.max(0, channelTabIndex) : 0,
    tabCount: hasServerSorts ? channelSorts.length : 1,
    onTabChange: (index) => {
      if (!hasServerSorts) return;
      const next = channelSorts[index];
      if (next) changeServerSort(next.key);
    },
  });

  useEffect(() => {
    const cached = getFreshChannelSnapshot(channelScope, filterKey(defaultSort, defaultOrderSort));
    if (!cached) {
      pageItemsRef.current = [];
      setPageItems([]); setPage(0); setPages(1);
    }
    setServerSort(defaultSort); setOrderSort(defaultOrderSort); setSearching(false);
    setMetricSort("default"); setMetricDirection("desc"); setMetricVisible(20); metricLoaded.current = false;
    void loadMore(true, defaultSort, defaultOrderSort);
    return () => { requestSeq.current++; busy.current = false; };
    /* eslint-disable-next-line */
  }, [cate, defaultSort, defaultOrderSort, channelScope]);

  const syncTabFade = useCallback(() => {
    const el = tabStripRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setTabFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const scheduleTabFadeSync = useCallback(() => {
    if (tabFadeRafRef.current !== null) return;
    tabFadeRafRef.current = window.requestAnimationFrame(() => {
      tabFadeRafRef.current = null;
      syncTabFade();
    });
  }, [syncTabFade]);

  useEffect(() => () => {
    if (tabFadeRafRef.current !== null) {
      window.cancelAnimationFrame(tabFadeRafRef.current);
      tabFadeRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    const el = tabStripRef.current;
    if (!el) return;
    syncTabFade();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", scheduleTabFadeSync);
      return () => window.removeEventListener("resize", scheduleTabFadeSync);
    }
    const observer = new ResizeObserver(scheduleTabFadeSync);
    observer.observe(el);
    Array.from(el.children).forEach((child) => observer.observe(child));
    return () => observer.disconnect();
  }, [channelSortsKey, syncTabFade, scheduleTabFadeSync]);

  useEffect(() => {
    if (isMobile) return undefined;
    const el = tabStripRef.current;
    if (!el) return undefined;
    let wheelAttached = false;
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : 0;
      if (!delta) return;
      event.preventDefault();
      el.scrollLeft += delta;
      scheduleTabFadeSync();
    };
    const attachWheel = () => {
      if (wheelAttached || el.scrollWidth <= el.clientWidth + 1) return;
      wheelAttached = true;
      el.addEventListener("wheel", onWheel, { passive: false });
    };
    const detachWheel = () => {
      if (!wheelAttached) return;
      wheelAttached = false;
      el.removeEventListener("wheel", onWheel);
    };
    el.addEventListener("mouseenter", attachWheel, { passive: true });
    el.addEventListener("mouseleave", detachWheel, { passive: true });
    return () => {
      detachWheel();
      el.removeEventListener("mouseenter", attachWheel);
      el.removeEventListener("mouseleave", detachWheel);
    };
  }, [channelSortsKey, scheduleTabFadeSync]);

  // Keep the selected pill inside the strip; centre it when the user changes
  // tabs, without scrolling the outer page.
  useEffect(() => {
    const el = tabStripRef.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!active) return;
    const strip = el.getBoundingClientRect();
    const pill = active.getBoundingClientRect();
    const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    const delta = pill.left - strip.left - (el.clientWidth - pill.width) / 2;
    const nextLeft = Math.min(maxLeft, Math.max(0, el.scrollLeft + delta));
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ left: nextLeft, behavior: reduced ? "auto" : "smooth" });
    } else {
      el.scrollLeft = nextLeft;
    }
    scheduleTabFadeSync();
  }, [serverSort, channelSortsKey, scheduleTabFadeSync]);

  const stepTabStrip = (dir: -1 | 1) => {
    const el = tabStripRef.current;
    if (!el) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const amount = dir * Math.max(160, Math.round(el.clientWidth * 0.65));
    if (typeof el.scrollBy === "function") {
      el.scrollBy({ left: amount, behavior: reduced ? "auto" : "smooth" });
    } else {
      el.scrollLeft += amount;
    }
  };
  const filterPending = displayedFilter !== filterKey(serverSort, orderSort, metricSort);
  const replacing = refreshing || filterPending;
  const retryChannel = () => void (metricSort === "default"
    ? loadMore(isSiteAccessError(err) ? failedReset.current : !visibleItems.length || replacing, serverSort, orderSort, true)
    : loadMetricPages(metricSort));
  const recoveryKey = JSON.stringify([cate, serverSort, orderSort, metricSort, metricDirection, page]);
  useEffect(() => { setEmptyStreak(0); }, [filtering, preferences.blockedTags, preferences.hideUntagged]);
  const autoLoadPaused = filtering && emptyStreak >= AUTO_LOAD_EMPTY_PAGE_LIMIT;
  useAutoLoadMore({
    scrollRef: scrollContainer,
    sentinelRef: sentinel,
    enabled: !loading && !err && !replacing
      && (metricSort === "default" ? page < pages && !autoLoadPaused : metricVisible < sortedItems.length),
    watchKey: `${page}:${pages}:${items.length}:${metricSort}:${metricDirection}:${metricVisible}`,
    onLoadMore: () => {
      if (metricSort !== "default") {
        setMetricVisible(count => Math.min(count + 20, sortedItems.length));
      } else {
        void loadMore();
      }
    },
    rootMargin: "300px",
  });

  useInplaceSearchShortcut(capabilities.search && (hasServerSorts || isFeedChannel) && !searching, () => setSearching(true), scrollContainer);
  const ChannelGlyph = resolveCatalogIcon(channelMeta?.icon, IFilm);
  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="ios-subpage-bar">
          <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
          <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><ChannelGlyph size={18} strokeWidth={1.9} /></span>
          <div className="flex-1 min-w-0">
            <h1 className="text-[17px] font-bold text-on leading-tight truncate">{name}</h1>
            <div role="status" className="text-[12px] text-mut leading-tight mt-0.5 tabular-nums">{replacing ? (!(hasServerSorts || hasListSorts) ? (loading ? tr("common.loading") : tr("common.loadFailed")) : (loading && metricSort !== "default" ? tr("category.loadingAllResultsToSort") : (loading ? tr("category.updatingFilteredResults") : tr("category.failedToUpdateFilter")))) : loading && !sortedItems.length ? tr("common.loading") : err && !sortedItems.length ? tr("common.loadFailed") : tr("account.loadedTitles", sortedItems.length, "")}</div>
          </div>
          {!hasServerSorts && (hasListSorts ? (
            <VideoSortMenu serverOptions={listSorts} serverValue={orderSort} onServerChange={changeOrderSort}
              value={metricSort} direction={metricDirection} onChange={changeMetricSort} />
          ) : !isFeedChannel && (
            <VideoSortMenu value={metricSort} direction={metricDirection} onChange={changeMetricSort} />
          ))}
          {capabilities.search && (hasServerSorts || isFeedChannel) && (
            <Button onClick={() => setSearching(true)} aria-label={tr("common.search")} className="ios-nav-btn"><ISearch size={18} /></Button>
          )}
        </div>
        {hasServerSorts && (
          <div className="ios-subpage-inner ios-channel-tabs pb-3 flex items-center gap-1.5">
            <div className="ios-channel-tab-strip-wrap relative flex-1 min-w-0 flex items-center">
              <div
                ref={tabStripRef}
                onScroll={scheduleTabFadeSync}
                data-fade-left={tabFade.left ? "true" : undefined}
                data-fade-right={tabFade.right ? "true" : undefined}
                className="ios-channel-tab-strip flex-1 min-w-0"
              >
                {channelSorts.map((tab) => (
                  <Button aria-pressed={serverSort === tab.key} key={tab.key} onClick={() => changeServerSort(tab.key)}
                    className="ios-filter-pill shrink-0">{tab.name}</Button>
                ))}
              </div>
              {!isMobile && (
                <>
                  <Button
                    type="button"
                    aria-label={tr("category.scrollLeft")}
                    aria-hidden={!tabFade.left || undefined}
                    tabIndex={tabFade.left ? 0 : -1}
                    onClick={() => stepTabStrip(-1)}
                    className={`ios-icon-button ios-channel-tab-arrow is-prev${tabFade.left ? " is-visible" : ""}`}
                  >
                    <IBack size={14} />
                  </Button>
                  <Button
                    type="button"
                    aria-label={tr("category.scrollRight")}
                    aria-hidden={!tabFade.right || undefined}
                    tabIndex={tabFade.right ? 0 : -1}
                    onClick={() => stepTabStrip(1)}
                    className={`ios-icon-button ios-channel-tab-arrow is-next${tabFade.right ? " is-visible" : ""}`}
                  >
                    <IChevR size={14} />
                  </Button>
                </>
              )}
            </div>
            {hasListSorts ? (
              <VideoSortMenu className="flex-none" serverOptions={listSorts} serverValue={orderSort} onServerChange={changeOrderSort}
                value={metricSort} direction={metricDirection} onChange={changeMetricSort} />
            ) : (
              <VideoSortMenu className="flex-none" value={metricSort} direction={metricDirection} onChange={changeMetricSort} />
            )}
          </div>
        )}
      </div>
      <div ref={scrollContainer} {...channelTabSwipe} style={{ touchAction: "pan-y" }}
        className="flex-1 scroll-y pt-3.5 pb-8" aria-busy={loading}>
        {sortedItems.length > 0 && replacing && <p role="status" className="mb-3 text-[12px] text-mut">{loading ? tr("category.updatingKeepingPreviousResults") : tr("category.showingPreviousResultsRetryToUpdate")}</p>}
        {visibleItems.length > 0 && err && (
          <div role="status" className="mb-3 flex flex-wrap items-center gap-2 text-[12px] text-mut">
            <span>{err}</span>
            <Button className="px-3 text-primary" onClick={retryChannel}>{tr("common.retry")}</Button>
            <ErrorRecoveryActions siteAccessOnly compact error={err} disabled={loading}
              onRetry={retryChannel} recoveryKey={recoveryKey} className="justify-start" />
          </div>
        )}
        {visibleItems.length ? (
          <div inert={replacing || undefined} className={replacing ? "opacity-60" : undefined}>
            <Masonry videos={visibleItems} scopeKey={`${filterKey(serverSort, orderSort, metricSort)}:${metricDirection}`} wide={wide} onOpen={(v, visible) => { if (!replacing) push(buildCardOpenPage(v, visible, name)); }} />
          </div>
        ) : err ? (
          <Empty icon={<ChannelGlyph size={26} />} title={tr("common.loadFailed")} sub={err} action={tr("common.retry")} onAction={() => void (metricSort === "default" ? loadMore(true, serverSort, orderSort, true) : loadMetricPages(metricSort))}>
            <ErrorRecoveryActions variant="surface" error={err} disabled={loading} onRetry={retryChannel}
              recoveryKey={recoveryKey} className="mt-3" />
          </Empty>
        ) : loading ? (
          <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
        ) : <Empty icon={<ChannelGlyph size={26} />} title={!hasServerSorts ? tr("category.noContent") : tr("category.noContentMatchesThisFilter")} sub={!hasServerSorts ? undefined : tr("category.tryADifferentFilter")} action={tr("common.refresh")} onAction={() => void (metricSort === "default" ? loadMore(true, serverSort, orderSort, true) : loadMetricPages(metricSort))} />}
        <div ref={sentinel} className="h-10" aria-hidden="true" />
        {loading && visibleItems.length > 0 && <div className="flex justify-center py-3"><Loader className="w-6 h-6" /></div>}
        {!loading && !err && !replacing && metricSort === "default" && page < pages && autoLoadPaused && (
          <div className="flex justify-center"><Button variant="secondary" onClick={() => { setEmptyStreak(0); void loadMore(); }} className="my-3 text-[13px]">{tr("common.loadMore")}</Button></div>
        )}
        {!loading && !replacing && !err && (metricSort === "default" ? page >= pages : metricVisible >= sortedItems.length) && visibleItems.length > 0 && (
          <div className="text-center text-[12px] text-dim py-3">{tr("category.youveReachedTheEnd")}</div>
        )}
      </div>
      <ScrollEdgeButtons target={scrollContainer} inset="page" active={!searching} />
      {searching && capabilities.search && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list, kw) => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: kw ? tr("common.searchWithValue", kw) : tr("common.searchWithValue", name) })} />}
    </div>
  );
}
