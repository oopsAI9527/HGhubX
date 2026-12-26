import { MediaCard, VirtualMediaGrid } from "../../shared/ui/cards";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, cover, fmt, isMobile } from "../../shared/api/api";
import type { Post, PostCategory } from "../../shared/api/types";
import { ACTION_TOAST_SLOT, useAccount, useAccountScope, useNavigationActions, usePlaybackAudio, usePreferences, useSourceState, useToast } from "../../shared/model/store";
import { upsertFavoriteSnapshotEntry } from "../../shared/model/favoriteDetailCache";
import { copyText } from "../../shared/lib/clipboard";
import { Empty, Img, PosterGridSkeleton, Sheet } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { Player, preloadHls } from "../playback";
import { IBack, IClose, IComment, IFireF, IFlame, IHeart, IHeartF, IPlayF, ISearch, IStar, IStarF } from "../../shared/ui/icons";
import { handleArticleClick, parseInternalVideoId, sanitizeHtml } from "../../shared/lib/html";
import { InplaceSearch, useInplaceSearchShortcut } from "../search/InplaceSearch";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { TagBlockMenu } from "../../shared/ui/TagBlockMenu";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { usePaginatedList } from "../../shared/lib/usePaginatedList";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { CommentsPanel } from "../feed/Panels";
import { formatPostTime, postCommentCount, postHot } from "./postData";
import { tr } from "../../shared/i18n";
import { isDemoOfflineSource } from "../../shared/lib/demoSource";
import { LanHandoffIcon } from "../settings/lan/lanIcons";
import { buildPostsCacheScope, fetchCachedPostCategoryPage1 } from "./postsCache";

const LanHandoffModal = lazy(() => import("../settings/LanHandoffModal"));
const getPostItemKey = (post: Post) => post.id;

/* ================= 帖子列表 ================= */
function showPostCategory(category: PostCategory) {
  if (!category?.route || typeof category.name !== "string" || !category.name.trim() || category.route === "all") return false;
  const name = category.name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  return name !== "全部" && name !== "ai原创" && name !== "ai原創";
}

export function PostsPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push } = useNavigationActions();
  const { accountScope } = useAccountScope();
  const { lineEpoch, capabilities, activeSource } = useSourceState();
  const sourceRev = activeSource ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}` : "";
  const postsCacheScope = buildPostsCacheScope(sourceRev, accountScope, lineEpoch);
  const handleOpenPost = useCallback((id: number) => push({ kind: "post", id }), [push]);
  const renderPostCard = useCallback((p: Post) => (
    <MediaCard itemId={p.id} title={p.title} cover={p.cover} coverFallbacks={p.cover_fallbacks} coverRole="post" subtitle={tr("common.views", fmt(p.hot))} onOpenId={handleOpenPost} />
  ), [handleOpenPost]);
  const { preferences, blockReason } = useContentPreferences();
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [searching, setSearching] = useState(false);
  const [categories, setCategories] = useState<PostCategory[]>([]);
  const [selectedRoute, setSelectedRoute] = useState("");
  const [categoriesLoading, setCategoriesLoading] = useState(true);
  const [categoriesErr, setCategoriesErr] = useState("");
  const [categoriesReload, setCategoriesReload] = useState(0);
  const forcePostPageRef = useRef(false);
  useEffect(() => {
    let alive = true;
    setSelectedRoute("");
    setCategoriesLoading(true);
    setCategoriesErr("");
    api.postCategories()
      .then((res) => {
        if (!alive) return;
        const next = Array.isArray(res?.items) ? res.items.filter(showPostCategory) : [];
        setCategories(next);
        /* Only real feed tabs are exposed; default to the first source category. */
        setSelectedRoute(next[0]?.route ?? "");
        setCategoriesErr("");
        setCategoriesLoading(false);
      })
      .catch((error) => {
        if (!alive) return;
        setCategories([]);
        setSelectedRoute("");
        const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
        setCategoriesErr(msg.trim() || tr("common.failedToLoadPleaseRetry"));
        setCategoriesLoading(false);
      });
    return () => { alive = false; };
  }, [sourceRev, lineEpoch, categoriesReload]);
  const categoriesReady = categories.length > 0 && selectedRoute !== "";
  const { items, page, pages, loading, err, autoLoadPaused, loadMore, scroller: scrollRef, sentinel } = usePaginatedList<Post>({
    enabled: categoriesReady,
    filtering,
    isVisible: (item) => !blockReason(item.tags),
    resetKey: `${postsCacheScope}:${selectedRoute}`,
    rootMargin: "240px",
    getId: (item) => item.id,
    request: (next) => {
      if (!selectedRoute) {
        return Promise.resolve({ items: [] as Post[], pagination: { page: next, pages: 1, size: 20, total: 0 } });
      }
      if (next === 1) {
        const force = forcePostPageRef.current;
        forcePostPageRef.current = false;
        return fetchCachedPostCategoryPage1(postsCacheScope, selectedRoute, force);
      }
      return api.postCategory(selectedRoute, next, 20, "latest");
    },
  });
  const forceReloadPosts = useCallback(() => {
    forcePostPageRef.current = true;
    void loadMore(true);
  }, [loadMore]);
  const activeTabIndex = Math.max(0, categories.findIndex((c) => c.route === selectedRoute));
  const tabRailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = tabRailRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    active?.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
  }, [selectedRoute]);
  const tabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollRef,
    tabIndex: activeTabIndex,
    tabCount: categories.length,
    onTabChange: (nextIndex) => {
      const target = categories[nextIndex];
      if (target) setSelectedRoute(target.route);
    },
  });

  const renderPostsGrid = useCallback((visible: Post[]) => (
    <VirtualMediaGrid
      items={visible}
      wide={wide}
      scopeKey={`posts:${selectedRoute}`}
      getKey={getPostItemKey}
      renderItem={renderPostCard}
    />
  ), [wide, selectedRoute, renderPostCard]);

  useInplaceSearchShortcut(capabilities.search && !searching, () => setSearching(true), scrollRef);

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="ios-subpage-bar">
          <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
          <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><IFlame size={18} strokeWidth={1.9} /></span>
          <div className="flex-1 min-w-0">
            <h1 className="text-[17px] font-bold text-on leading-tight">{tr("category.posts")}</h1>
          </div>
          {capabilities.search && (
            <Button onClick={() => setSearching(true)} aria-label={tr("posts.searchPosts")} className="ios-nav-btn"><ISearch size={18} /></Button>
          )}
        </div>
        {categories.length > 1 && (
          <div ref={tabRailRef} className="ios-subpage-inner ios-channel-tabs pb-3 scroll-x flex flex-nowrap items-center gap-1.5">
            {categories.map((cat) => (
              <Button key={cat.route} aria-pressed={selectedRoute === cat.route}
                onClick={() => setSelectedRoute(cat.route)}
                className="ios-filter-pill shrink-0 whitespace-nowrap">
                {cat.name}
              </Button>
            ))}
          </div>
        )}
      </div>
      <div ref={scrollRef} data-posts-scroll aria-busy={loading} style={{ touchAction: "pan-y" }} className="flex-1 scroll-y pt-3.5 pb-8"
        onPointerDown={tabSwipe.onPointerDown}
        onPointerUp={tabSwipe.onPointerUp}
        onPointerCancel={tabSwipe.onPointerCancel}
        onClickCapture={tabSwipe.onClickCapture}>
        {categoriesLoading ? (
          <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
        ) : categoriesErr ? (
          <Empty icon={<IFireF size={26} />} title={tr("posts.failedToLoadPostCategories")} sub={categoriesErr} action={tr("common.retry")} onAction={() => setCategoriesReload(n => n + 1)}>
            <ErrorRecoveryActions variant="surface" error={categoriesErr} onRetry={() => setCategoriesReload(n => n + 1)} className="mt-3" />
          </Empty>
        ) : !categoriesReady ? (
          <Empty icon={<IFireF size={26} />} title={tr("posts.noPostCategoriesYet")} action={tr("common.refresh")} onAction={() => setCategoriesReload(n => n + 1)} />
        ) : items.length ? (
          <FilteredContent items={items} scopeKey="posts">{renderPostsGrid}</FilteredContent>
        ) : loading ? (
          <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
        ) : err ? (
          <Empty icon={<IFireF size={26} />} title={tr("posts.failedToLoadPosts")} sub={err} action={tr("common.retry")} onAction={forceReloadPosts}>
            <ErrorRecoveryActions variant="surface" error={err} onRetry={forceReloadPosts} className="mt-3" />
          </Empty>
        ) : (
          <Empty icon={<IFireF size={26} />} title={tr("posts.noPostsAvailable")} action={tr("common.refresh")} onAction={forceReloadPosts} />
        )}
        <div ref={sentinel} className="h-10" aria-hidden="true" />
        {err && items.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-3 py-2 text-[13px] text-danger" role="alert">
            <span>{tr("discover.failedToLoadMore", err)}</span>
            <Button disabled={loading} onClick={() => loadMore()} className="text-primary pressable">{tr("common.retry")}</Button>
          </div>
        )}
        {!loading && !err && items.length > 0 && page < pages && autoLoadPaused && <Button variant="secondary" onClick={() => loadMore()} className="w-full mt-3 text-[13px]">{tr("common.loadMore")}</Button>}
        {loading && items.length > 0 && <div className="flex justify-center py-2"><Loader className="w-6 h-6" /></div>}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" active={!searching} />
      {searching && capabilities.search && <InplaceSearch kind="post" postLabel={tr("category.posts")} wide={wide} onClose={() => setSearching(false)} onOpenPost={(p) => push({ kind: "post", id: p.id })} />}
    </div>
  );
}

const isHtml = (s: string) => /<(p|div|br|img|h[1-6]|ul|ol|li|blockquote|span|strong|em)\b/i.test(s);

/* ================= 帖子详情（网页式浏览） ================= */
export function PostDetail({ id, onBack, active = true }: { id: number; onBack: () => void; active?: boolean }) {
  const toast = useToast();
  const { push } = useNavigationActions();
  const { muted, setMuted, volume } = usePlaybackAudio();
  const { strictSecurity, ambientGlow, balanceVolume, enhanceMode, enhanceStrength, backgroundPlay, autoPip, playbackRate, setPlaybackRate } = usePreferences();
  const { lineEpoch, activeSource, capabilities } = useSourceState();
  const sourceOrganization = useSourceOrganization();
  const { accountScope, user, isLiked, isFav, setLiked, setCollected, actionPending } = useAccount();
  const preferDirect = Boolean(capabilities.playback.mp4 && !capabilities.playback.hls && !capabilities.playback.flv);
  const preferFlv = Boolean(capabilities.playback.flv && !capabilities.playback.hls && !capabilities.playback.mp4);
  const pictureEnhancement = useMemo(
    () => ({ enabled: enhanceMode === "detail", strength: enhanceStrength }),
    [enhanceMode, enhanceStrength],
  );
  useEffect(() => {
    if (active && !preferDirect && !preferFlv) preloadHls();
  }, [active, preferDirect, preferFlv]);
  const { preferences, blockReason } = useContentPreferences();
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [post, setPost] = useState<(Post & { content?: string; video_url?: string }) | null>(null);
  const [loadedId, setLoadedId] = useState<number | null>(null);
  const autoBackKey = useRef("");
  const [tagMenu, setTagMenu] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [loadedComments, setLoadedComments] = useState<{ id: number; total: number } | null>(null);
  useEffect(() => { if (!active) { setTagMenu(false); setCommentsOpen(false); setHandoffOpen(false); } }, [active]);
  const currentPost = loadedId === id ? post : null;
  const blocked = filtering && currentPost ? blockReason(currentPost.tags) : null;
  const allowed = !filtering || (!!currentPost && !blocked);
  useEffect(() => {
    if (!active || !filtering || !currentPost || !blocked) {
      if (!blocked) autoBackKey.current = "";
      return;
    }
    const key = String(id);
    if (autoBackKey.current === key) return;
    autoBackKey.current = key;
    toast(tr("posts.contentMatchedABlockedTagReturned"), "info");
    onBack();
  }, [active, filtering, currentPost, blocked, id, onBack, toast]);
  useEffect(() => { if (!allowed) { setTagMenu(false); setCommentsOpen(false); setHandoffOpen(false); } }, [allowed]);
  const [err, setErr] = useState<string | null>(null);
  const [play, setPlay] = useState(false);
  /* 帖子详情里的 video_url 为空时，视频地址由 playback 接口下发；
     不解析就整页只有图文。segs 是分段地址，多数帖只有 1 段。 */
  const [segs, setSegs] = useState<string[]>([]);
  const [seg, setSeg] = useState(0);
  const [resolving, setResolving] = useState(false);
  const [reload, setReload] = useState(0);
  const [mediaRetry, setMediaRetry] = useState(0);
  const [mediaError, setMediaError] = useState("");
  const mediaInteraction = useRef("");
  const mediaAttemptKey = JSON.stringify([accountScope, lineEpoch, id, reload, mediaRetry]);
  const retryMedia = (interactive = false) => {
    if (interactive && active && allowed) {
      mediaInteraction.current = JSON.stringify([accountScope, lineEpoch, id, reload, mediaRetry + 1]);
    }
    setMediaRetry(n => n + 1);
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef(0);
  const resetReadProgress = () => {
    if (scrollRafRef.current) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = 0;
    }
    if (progressFillRef.current) progressFillRef.current.style.transform = "scaleX(0)";
    if (progressBarRef.current) progressBarRef.current.setAttribute("aria-valuenow", "0");
  };
  useEffect(() => () => {
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
  }, []);
  const commentsSectionRef = useRef<HTMLElement>(null);
  const modalCommentsOpen = isMobile && commentsOpen;
  useEffect(() => {
    if (isMobile || !commentsOpen) return;
    const frame = requestAnimationFrame(() => {
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      commentsSectionRef.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [commentsOpen]);
  /* 线路/代理事件只换 lineEpoch，不换帖子：已显示内容必须保留，后台刷新（issue #165）。
     清空重置只属于「换帖子/换账号/手动重试」，否则自动选线一切线整页就闪回加载态。 */
  const shownKeyRef = useRef("");
  /* effect 里读最新值，避免把 loadedId/segs 加进依赖造成重复请求。 */
  const latestView = useRef({ loadedId: null as number | null, segs: [] as string[] });
  latestView.current = { loadedId, segs };
  const content = post?.content || "";
  const src = segs[seg] || "";
  // React 会在 HTML 属性对象身份变化时重写 innerHTML；滚动不能让配图重新加载。
  const articleHtml = useMemo(() => ({ __html: sanitizeHtml(content) }), [content, strictSecurity]);
  const openSafeLink = (url: string) => {
    const videoId = parseInternalVideoId(url, activeSource?.origins ?? [], activeSource?.links?.videoIdPathPattern);
    if (videoId !== null) {
      push({ kind: "feed", videoIds: [videoId], index: 0, title: post?.title || tr("feed.articleDetails") });
      return;
    }
    api.openUrl(url).catch(() => {
      copyText(url).then(() => toast(tr("common.linkCopied"), "ok")).catch(() => toast(tr("common.copyFailed"), "info"));
    });
  };

  useEffect(() => {
    let alive = true;
    const key = `${accountScope}:${id}`;
    /* 手动重试也要清空：reload 计数进 key，而不是只看「大于 0」。 */
    const reset = shownKeyRef.current !== `${key}:${reload}`;
    shownKeyRef.current = `${key}:${reload}`;
    if (reset) {
      resetReadProgress();
      scrollRef.current?.scrollTo(0, 0);
      setPost(null);
      setLoadedId(null);
      setTagMenu(false);
      setCommentsOpen(false);
      setErr(null);
      setPlay(false);
      setSegs([]);
      setSeg(0);
    }
    api.post(id)
      .then((p) => {
        if (!alive) return;
        setPost(p);
        setLoadedId(id);
        setErr(null);
        /* 旧接口返回直链时提供回退，不覆盖已经解析出的分段。 */
        if (p.video_url) { setSegs(previous => previous.length ? previous : [p.video_url!]); setPlay(true); }
      })
      .catch((e) => {
        if (!alive) return;
        /* 后台刷新失败不打断正在阅读的内容；首次加载失败才显示整页错误。 */
        if (latestView.current.loadedId !== id) setErr((e as Error).message || tr("common.loadFailed"));
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, reload, lineEpoch, accountScope]);

  useEffect(() => {
    if (!allowed) { setResolving(false); return; }
    let alive = true;
    /* 已有可播地址时静默刷新：遮罩与错误条只在没有画面时出现。 */
    const silent = latestView.current.segs.length > 0;
    setResolving(!silent); setMediaError("");
    const interactive = active && !document.hidden && mediaInteraction.current === mediaAttemptKey;
    mediaInteraction.current = "";
    (interactive ? api.postPlayback(id, true) : api.postPlayback(id))
      .then((r) => {
        if (!alive) return;
        const list = (r?.videos || []).map((v) => v?.url || "").filter(Boolean);
        if (list.length) { setSegs(list); setPlay(true); }
      })
      .catch(e => { if (alive && !silent) setMediaError(e instanceof Error ? e.message : tr("posts.failedToResolveVideo")); })
      .finally(() => { if (alive) setResolving(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaAttemptKey, allowed]);

  // Keep blocked content out of the surface while the host navigates back.
  if (currentPost && blocked) return <div className="absolute inset-0 flex items-center justify-center bg-bg" aria-label={tr("posts.goingBack")}>
    <Loader className="w-8 h-8 spinner" />
  </div>;

  const gutterClass = `post-detail-gutter${isMobile ? " is-mobile" : ""}`;

  return (
    <div className="ios-page is-post-detail-page absolute inset-0 bg-bg flex flex-col">
      <div className="ios-subpage-header shrink-0" style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0 }}>
        <div className="ios-subpage-bar">
          <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
          <span aria-hidden="true" className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><IFlame size={18} strokeWidth={1.9} /></span>
          <div className="flex-1 min-w-0">
            <h1 className="text-[17px] font-bold text-on leading-tight truncate">{tr("feed.articleDetails")}</h1>
          </div>
          <Button disabled={!currentPost} onClick={() => { if (active && allowed) setTagMenu(true); }} className={`-mr-2 px-2.5 ${isMobile ? "min-h-11" : "min-h-9"} inline-flex items-center justify-end text-[13px] font-medium text-mut hover:text-on shrink-0`}>{tr("posts.notInterested")}</Button>
        </div>
      </div>

      <div ref={progressBarRef} role="progressbar" aria-label={tr("posts.readingProgress")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} className="h-[2px] shrink-0 bg-transparent overflow-hidden"><div ref={progressFillRef} className="h-full w-full bg-primary" style={{ transformOrigin: "left center", transform: "scaleX(0)" }} /></div>
      <div ref={scrollRef} data-post-scroll className={`post-detail-scroll flex-1 scroll-y ${isMobile ? "is-mobile" : ""}`} onScroll={() => {
        if (scrollRafRef.current) return;
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = 0;
          const el = scrollRef.current;
          if (!el) return;
          const range = el.scrollHeight - el.clientHeight;
          const frac = range > 0 ? Math.max(0, Math.min(1, el.scrollTop / range)) : 1;
          if (progressFillRef.current) progressFillRef.current.style.transform = `scaleX(${frac})`;
          if (progressBarRef.current) progressBarRef.current.setAttribute("aria-valuenow", String(Math.round(frac * 100)));
        });
      }}>
        {err ? (
          <Empty icon={<IFireF size={26} />} title={tr("common.loadFailed")} sub={err} action={tr("common.retry")} onAction={() => setReload(n => n + 1)}>
            <ErrorRecoveryActions variant="surface" error={err} onRetry={() => setReload(n => n + 1)}
              recoveryKey={JSON.stringify([id, reload])} className="mt-3" />
          </Empty>
        ) : !currentPost ? (
          <div className="flex justify-center py-12"><Loader className="w-8 h-8 spinner" /></div>
        ) : (
          <>
            <div data-post-media className={`post-detail-media relative w-full bg-black mx-auto ${isMobile ? "is-mobile" : "is-desktop"}`}>
              {play && src ? (
                <Player src={src} preferDirect={preferDirect} preferFlv={preferFlv} scopeKey={id} poster={cover(currentPost.cover)} autoPlay active={active && !tagMenu && !modalCommentsOpen} backgroundPlay={backgroundPlay} autoPip={autoPip} controls muted={muted} volume={isMobile ? 1 : volume} rate={playbackRate} onRateChange={setPlaybackRate}
                  ambientGlow={ambientGlow} pictureEnhancement={pictureEnhancement} balanceVolume={balanceVolume}
                  mediaMeta={{
                    title: currentPost.title,
                    artist: currentPost.author?.name || "",
                    album: activeSource ? sourceDisplayName(activeSource, sourceOrganization) : "",
                    posterUrl: cover(currentPost.cover),
                    canPrev: seg > 0,
                    canNext: seg < segs.length - 1,
                    onPrev: seg > 0 ? () => setSeg((s) => Math.max(0, s - 1)) : undefined,
                    onNext: seg < segs.length - 1 ? () => setSeg((s) => Math.min(segs.length - 1, s + 1)) : undefined,
                  }}
                  onToggleMute={() => setMuted((m) => !m)} diagnosticContext={{ video_id: id, active: active && !tagMenu && !modalCommentsOpen }} className="w-full h-full"
                  onEnded={() => {
                    /* 多段帖子视频：播完自动接下一段；末段保留播放器以便回拖或重看 */
                    if (seg < segs.length - 1) setSeg(seg + 1);
                  }} />
              ) : src ? (
                <Button aria-label={tr("posts.playVideo")} onClick={() => setPlay(true)} className="absolute inset-0">
                  <Img src={currentPost.cover} fallbacks={currentPost.cover_fallbacks} eager />
                    <span className="absolute inset-0 flex items-center justify-center">
                      <span className="w-14 h-14 rounded-full bg-black/50 backdrop-blur-sm flex items-center justify-center elev-2">
                        <IPlayF size={24} className="text-white ml-0.5" />
                      </span>
                    </span>
                </Button>
              ) : (
                <div className="absolute inset-0"><Img src={currentPost.cover} fallbacks={currentPost.cover_fallbacks} eager /></div>
              )}
              {resolving && !src && <div className="absolute inset-0 flex items-center justify-center gap-3 pointer-events-none bg-black/40 text-white"><Loader label={tr("posts.resolvingVideo")} /><span>{tr("posts.resolvingVideoPending")}</span></div>}
            </div>
            {mediaError && !src && (
              <div role="alert" className={`${gutterClass} flex flex-col items-center gap-2 py-3 text-[13px] text-danger`}>
                <div className="flex flex-wrap items-center justify-center gap-3">
                  <span>{mediaError}</span>
                  <Button disabled={resolving} onClick={() => retryMedia(true)} className="text-primary">{tr("posts.reResolve")}</Button>
                </div>
                <ErrorRecoveryActions variant="surface" compact disabled={resolving} error={mediaError}
                  onRetry={() => retryMedia()} onSiteAccessResolved={() => retryMedia()} recoveryKey={mediaAttemptKey} />
              </div>
            )}
              {segs.length > 1 && (
                <div role="group" aria-label={tr("posts.videoParts")} className={`${gutterClass} flex items-center gap-2 py-3 overflow-x-auto`}>
                  {segs.map((_, i) => (
                    <Button aria-label={tr("posts.part", i + 1)} aria-pressed={i === seg} key={i} onClick={() => { setSeg(i); setPlay(true); }}
                      className="shrink-0 min-h-11 px-3 rounded-full text-[13px] font-semibold pressable"
                      style={i === seg
                        ? { background: "var(--p-primary)", color: "var(--p-on-primary)" }
                        : { background: "var(--p-s3)", color: "var(--p-on)" }}>
                      {i + 1}
                    </Button>
                  ))}
                </div>
              )}
            <div className={`${gutterClass} post-detail-body ${isMobile ? "is-mobile" : ""} select-text`}>
              <h1 className={`post-detail-title ${isMobile ? "is-mobile" : ""} font-bold text-on leading-snug`}>{currentPost.title}</h1>
              <div className="flex items-center gap-2 mt-2 text-[12px] text-mut">
                {(() => {
                  const postTime = formatPostTime(currentPost);
                  return postTime ? <span>{postTime}</span> : null;
                })()}
                <span className="flex items-center gap-1"><IFireF size={10} />{fmt(postHot(currentPost))}</span>
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                {(currentPost.tags || []).slice(0, 8).map((t) => (
                  <Button key={t} onClick={() => push({ kind: "tag", tag: t, name: t })}
                    className="ios-post-tag inline-flex items-center justify-center rounded-(--r-ctl) bg-s3 text-on/90 hover:bg-s4 pressable">
                    #{t}
                  </Button>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                {(() => {
                  const liked = isLiked(id, 1, "post");
                  const fav = isFav(id, "post");
                  const likeBusy = actionPending(`like:post:${id}:1`);
                  const favBusy = actionPending(`collect:post:${id}`);
                  const likeCount = Math.max(0, (currentPost.counts?.like ?? 0) + Number(liked));
                  const favCount = Math.max(0, (currentPost.counts?.collect ?? 0) + Number(fav));
                  return <>
                    <Button aria-pressed={liked} disabled={likeBusy} onClick={() => {
                      void setLiked("post", id, 1, !liked)
                        .then(() => toast(!liked ? tr("feed.addedToLikes") : tr("feed.removedFromLikes"), !liked ? "heart" : "info", ACTION_TOAST_SLOT))
                        .catch(e => toast(e instanceof Error ? e.message : tr("account.actionFailed"), "info", ACTION_TOAST_SLOT));
                    }} className="ios-filter-pill ios-post-action pressable">
                      {liked ? <IHeartF size={15} className="text-neon" /> : <IHeart size={15} />}
                      <span>{likeCount > 0 ? fmt(likeCount) : tr("posts.like")}</span>
                    </Button>
                    <Button aria-pressed={fav} disabled={favBusy} onClick={() => {
                      const nextOn = !fav;
                      void setCollected("post", id, nextOn)
                        .then(() => {
                          if (nextOn) {
                            upsertFavoriteSnapshotEntry(
                              { sourceId: activeSource?.id, userId: user?.id ?? null },
                              { post: currentPost },
                            );
                          }
                          toast(nextOn ? tr("feed.savedToFavorites") : tr("common.removedFromFavorites"), nextOn ? "star" : "info", ACTION_TOAST_SLOT);
                        })
                        .catch(e => toast(e instanceof Error ? e.message : tr("account.actionFailed"), "info", ACTION_TOAST_SLOT));
                    }} className="ios-filter-pill ios-post-action pressable">
                      {fav ? <IStarF size={15} className="text-amber" /> : <IStar size={15} />}
                      <span>{favCount > 0 ? fmt(favCount) : tr("common.favorites")}</span>
                    </Button>
                    {capabilities.detail.comments && (() => {
                      const commentTotal = loadedComments?.id === id ? loadedComments.total : postCommentCount(currentPost);
                      return (
                        <Button
                          aria-pressed={!isMobile ? commentsOpen : undefined}
                          aria-expanded={!isMobile ? commentsOpen : undefined}
                          onClick={() => setCommentsOpen((open) => (isMobile ? true : !open))}
                          className="ios-filter-pill ios-post-action pressable"
                        >
                          <IComment size={15} />
                          <span>{commentTotal > 0 ? fmt(commentTotal) : tr("common.comments")}</span>
                        </Button>
                      );
                    })()}
                    {activeSource && !isDemoOfflineSource(activeSource) && (
                      <Button
                        type="button"
                        onClick={() => setHandoffOpen(true)}
                        className="ios-filter-pill ios-post-action pressable"
                      >
                        <LanHandoffIcon size={15} />
                        <span>{tr("lan.handoffTitle")}</span>
                      </Button>
                    )}
                  </>;
                })()}
              </div>
              {currentPost.content && (
                (isHtml(currentPost.content) || (!strictSecurity && /<[a-z][\s\S]*>/i.test(currentPost.content)))
                  ? <div className="article-body mt-3.5" onClick={(e) => handleArticleClick(e, openSafeLink)} dangerouslySetInnerHTML={articleHtml} />
                  : <Surface className="mt-3.5 rounded-(--r-md) bg-s2 p-3.5 text-[14px] leading-relaxed text-on/80 whitespace-pre-wrap">{currentPost.content}</Surface>
              )}
              {!isMobile && capabilities.detail.comments && commentsOpen && (
                <section
                  ref={commentsSectionRef}
                  data-post-comments-inline=""
                  aria-label={tr("common.comments")}
                  className="mt-8 pt-6 border-t border-[var(--ios-edge)]"
                >
                  <div className="flex items-center gap-2 mb-3">
                    <h2 className="text-[16px] font-bold text-on flex items-center gap-2">
                      <IComment size={16} className="text-primary" />
                      <span>{tr("common.comments")}</span>
                    </h2>
                    <span className="text-[12px] text-mut tabular-nums">
                      {fmt(loadedComments?.id === id ? loadedComments.total : postCommentCount(currentPost))}
                    </span>
                    <Button
                      onClick={() => setCommentsOpen(false)}
                      aria-label={tr("common.close")}
                      className="ml-auto ios-icon-button"
                    >
                      <IClose size={15} />
                    </Button>
                  </div>
                  <Surface
                    className="rounded-(--r-md) bg-s1 overflow-hidden flex flex-col"
                    style={{
                      height: loadedComments?.id === id && loadedComments.total === 0
                        ? 220
                        : "min(540px, 60vh)",
                    }}
                  >
                    <CommentsPanel
                      videoId={id}
                      ep={1}
                      total={loadedComments?.id === id ? loadedComments.total : postCommentCount(currentPost)}
                      kind="post"
                      bare
                      onTotalChange={(count) => setLoadedComments({ id, total: count })}
                      onClose={() => setCommentsOpen(false)}
                    />
                  </Surface>
                </section>
              )}
            </div>
          </>
        )}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" active={active && !modalCommentsOpen && !tagMenu} />
      {isMobile && (
        <Sheet open={commentsOpen && active} z="feed-panel-overlay" onClose={() => setCommentsOpen(false)}>
          <div className="feed-comments-sheet">
            <CommentsPanel videoId={id} ep={1} total={loadedComments?.id === id ? loadedComments.total : postCommentCount(currentPost)} kind="post"
              onTotalChange={(count) => setLoadedComments({ id, total: count })} onClose={() => setCommentsOpen(false)} />
          </div>
        </Sheet>
      )}
      <TagBlockMenu open={tagMenu && active} tags={currentPost?.tags || []} onClose={() => setTagMenu(false)} onSettings={() => push({ kind: "settings", section: "content" })} />
      {handoffOpen && activeSource && !isDemoOfflineSource(activeSource) && currentPost && (
        <Suspense fallback={null}>
          <LanHandoffModal
            open={handoffOpen && active}
            onClose={() => setHandoffOpen(false)}
            payload={{
              sourceId: activeSource.id,
              kind: "post",
              id,
              title: currentPost.title || null,
              ep: null,
              positionSecs: null,
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
