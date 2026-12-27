import { memo, useCallback, useEffect, useRef, type ReactNode, type ButtonHTMLAttributes } from "react";
import { fmt } from "../api/api";
import { cardIdentityKey, isPostCard } from "../api/cardKind";
import type { VideoCard } from "../api/types";
import { ICheck, IHeartF, IPlayF, IStarF } from "./icons";
import { Img } from "./ui";
import type { CoverRole } from "./coverFit";
import { Button } from "./ios/controls";
import { FilteredContent } from "./FilteredContent";
import { VirtualMediaGrid } from "./VirtualMediaGrid";
import { tr, useLocale } from "../i18n";
import { cardEpisodeLabel } from "../lib/episodeDisplay";

export { VirtualMediaGrid, MEDIA_GRID_VIRTUALIZE_THRESHOLD } from "./VirtualMediaGrid";

const NEW_BADGE_WINDOW_SECONDS = 72 * 3600;
const NEW_BADGE_CLOCK_SKEW_SECONDS = 600;

export type CornerBadge = { label: string; tone: "original" | "hot" | "new" | "update" };

const cornerBadgeCache = new Map<string, readonly CornerBadge[]>();

function isNewRelease(newAt?: number): boolean {
  if (!newAt || !Number.isFinite(newAt) || newAt <= 0) return false;
  if (newAt === 1) return true;
  const age = Math.floor(Date.now() / 1000) - newAt;
  return age >= -NEW_BADGE_CLOCK_SKEW_SECONDS && age < NEW_BADGE_WINDOW_SECONDS;
}

function videoCornerBadges(v: VideoCard, locale: string): readonly CornerBadge[] | undefined {
  const mask =
    (Number(v.is_original) === 1 ? 1 : 0) |
    (v.is_hot === true || Number(v.is_hot) === 1 ? 2 : 0) |
    (isNewRelease(v.new_at) ? 4 : 0);
  if (mask === 0) return undefined;
  const key = `${locale}:${mask}`;
  let cached = cornerBadgeCache.get(key);
  if (!cached) {
    if (cornerBadgeCache.size >= 64) cornerBadgeCache.clear();
    const badges: CornerBadge[] = [];
    if (mask & 1) badges.push({ label: tr("shared.original"), tone: "original" });
    if (mask & 2) badges.push({ label: tr("shared.hot"), tone: "hot" });
    if (mask & 4) badges.push({ label: tr("shared.new"), tone: "new" });
    cached = badges;
    cornerBadgeCache.set(key, cached);
  }
  return cached;
}

function ScoreBadge({ score }: { score: number }) {
  return Number.isFinite(score) && score > 0 ? <span className="ios-score-badge" aria-label={tr("shared.ratingWithValue", score.toFixed(1))}>
    <IStarF size={11} />{score.toFixed(1)}
  </span> : null;
}

export const MediaCard = memo(function MediaCard({ title, artwork, cover, coverFallbacks, coverSourceId, sourceTag, subtitle, badge, badgeTone = "default", cornerBadges, episode, progress, progressLabel, watchRatio, score, priority = false, fetchPriority, itemId, itemKey, onOpen, onOpenId, onOpenKey, blockedReason, onLongPress, onLongPressId, onLongPressKey, selectionMode = false, selected = false, coverRole = "video" }: {
  artwork?: ReactNode; title: string; cover: string; coverFallbacks?: readonly string[]; coverSourceId?: string | null; sourceTag?: string; subtitle?: string; badge?: string; badgeTone?: "default" | "update"; cornerBadges?: readonly CornerBadge[]; episode?: string; progress?: string; progressLabel?: string; watchRatio?: number; score?: number; priority?: boolean; fetchPriority?: "high" | "low" | "auto"; itemId?: number; itemKey?: string; onOpen?: () => void; onOpenId?: (id: number) => void; onOpenKey?: (key: string) => void; blockedReason?: string | null;
  onLongPress?: () => void; onLongPressId?: (id: number) => void; onLongPressKey?: (key: string) => void; selectionMode?: boolean; selected?: boolean; coverRole?: CoverRole;
}) {
  useLocale();
  const pressTimer = useRef<number | undefined>(undefined);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const clearPress = () => {
    window.clearTimeout(pressTimer.current);
    pressTimer.current = undefined;
    pressStart.current = null;
  };
  useEffect(() => clearPress, []);
  const open = () => {
    if (suppressClick.current) { suppressClick.current = false; return; }
    if (onOpenKey && itemKey !== undefined) onOpenKey(itemKey);
    else if (onOpenId && itemId !== undefined) onOpenId(itemId);
    else onOpen?.();
  };
  const hasLongPress = Boolean(onLongPress || (onLongPressKey && itemKey !== undefined) || (onLongPressId && itemId !== undefined));
  const triggerLongPress = () => {
    suppressClick.current = true;
    clearPress();
    if (onLongPressKey && itemKey !== undefined) onLongPressKey(itemKey);
    else if (onLongPressId && itemId !== undefined) onLongPressId(itemId);
    else onLongPress?.();
  };
  const releaseSuppressClick = () => { window.setTimeout(() => { suppressClick.current = false; }, 0); };
  const pressProps: ButtonHTMLAttributes<HTMLButtonElement> = hasLongPress ? {
    onPointerDown: event => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      suppressClick.current = false;
      clearPress();
      pressStart.current = { x: event.clientX, y: event.clientY };
      pressTimer.current = window.setTimeout(triggerLongPress, 550);
    },
    onPointerMove: event => {
      const start = pressStart.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) clearPress();
    },
    onPointerUp: () => { clearPress(); if (suppressClick.current) releaseSuppressClick(); },
    onPointerCancel: () => { clearPress(); suppressClick.current = false; },
    onContextMenu: event => {
      event.preventDefault();
      if (!suppressClick.current) { triggerLongPress(); releaseSuppressClick(); }
    },
    onDragStart: event => event.preventDefault(),
  } : {};
  const selection = selectionMode ? <span className="ios-poster-select" aria-hidden="true">{selected && <ICheck size={16} strokeWidth={2.4} />}</span> : null;
  const className = `ios-poster${hasLongPress ? " has-long-press" : ""}${selected ? " is-selected" : ""}`;
  const ariaLabel = selectionMode ? `${selected ? tr("shared.deselect") : tr("shared.select")}${title}` : title;
  if (blockedReason) return <Button onClick={open} className={className} aria-label={selectionMode ? ariaLabel : tr("shared.contentMatchedABlockedTagView")}
    aria-pressed={selectionMode ? selected : undefined} {...pressProps}>
    <span className="ios-poster-art flex flex-col items-center justify-center gap-3 px-3 text-center text-mut">
      <span className="text-[14px] font-semibold">{tr("shared.blockedByTagFilter")}</span>
      <span className="text-[12px] break-words">{blockedReason}</span>
      <span className="text-[13px] text-primary">{tr("shared.viewNotice")}</span>
      {selection}
    </span>
    <span className="ios-poster-title">{tr("shared.blockedContent")}</span>
    {sourceTag ? (
      <span className="ios-poster-meta">
        <span className="ios-poster-source" title={sourceTag}>{sourceTag}</span>
        {progress && <span className="ios-poster-subtitle">{progress}</span>}
      </span>
    ) : progress && <span className="ios-poster-subtitle">{progress}</span>}
  </Button>;
  const hasScore = !selectionMode && typeof score === "number" && Number.isFinite(score) && score > 0;
  const hasCornerBadges = Boolean(cornerBadges && cornerBadges.length > 0);
  const hasBottomMeta = Boolean(episode || progress);
  const hasWatchBar = typeof watchRatio === "number" && Number.isFinite(watchRatio) && watchRatio > 0;
  const watchPercent = hasWatchBar ? Math.round(Math.min(1, Math.max(0.05, watchRatio)) * 100) : 0;
  return <Button onClick={open} className={className} aria-label={ariaLabel} aria-pressed={selectionMode ? selected : undefined} {...pressProps}>
    <span className={`ios-poster-art${badge || hasCornerBadges ? " has-poster-badge" : ""}${hasScore ? " has-score-badge" : ""}${selectionMode ? " has-selection-badge" : ""}${hasWatchBar ? " has-watchbar" : ""}`}>
      {artwork ?? <Img src={cover} fallbacks={coverFallbacks} sourceId={coverSourceId} alt="" eager={priority} fetchPriority={fetchPriority} adaptive coverRole={coverRole} />}
      {hasCornerBadges ? (
        <span className="ios-poster-badges">
          {cornerBadges!.map((item) => (
            <span key={item.tone} className={`ios-poster-flag is-${item.tone}`}>{item.label}</span>
          ))}
        </span>
      ) : badge && <span className={`ios-poster-badge${badgeTone === "update" ? " is-update" : ""}`}>{badge}</span>}
      {hasScore && <ScoreBadge score={score} />}
      {hasBottomMeta && (
        episode && progress ? (
          <span className="ios-poster-progress has-split">
            <span className="ios-poster-ep">{episode}</span>
            <span className="ios-poster-views" aria-label={progressLabel || progress}><IPlayF size={11} />{progress}</span>
          </span>
        ) : episode ? (
          <span className="ios-poster-progress"><span className="ios-poster-ep">{episode}</span></span>
        ) : (
          <span className="ios-poster-progress" aria-label={progressLabel || undefined}><IPlayF size={11} />{progress}</span>
        )
      )}
      {hasWatchBar && (
        <span className="ios-poster-watchbar" aria-hidden="true">
          <span style={{ width: `${watchPercent}%` }} />
        </span>
      )}
      <span className="ios-poster-play" aria-hidden="true"><IPlayF size={18} /></span>
      {selection}
    </span>
    <span className="ios-poster-title">{title}</span>
    {sourceTag ? (
      <span className="ios-poster-meta">
        <span className="ios-poster-source" title={sourceTag}>{sourceTag}</span>
        {subtitle && <span className="ios-poster-subtitle">{subtitle}</span>}
      </span>
    ) : subtitle && <span className="ios-poster-subtitle">{subtitle}</span>}
  </Button>;
});

export const WaterfallCard = memo(function WaterfallCard({ v, onOpen, onOpenVideo, priority = false }: {
  v: VideoCard; onOpen?: () => void; onOpenVideo?: (v: VideoCard) => void; priority?: boolean;
}) {
  const locale = useLocale();
  const handleOpen = useCallback(() => {
    if (onOpenVideo) onOpenVideo(v);
    else onOpen?.();
  }, [onOpenVideo, onOpen, v]);
  if (isPostCard(v)) {
    return <MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} coverRole="post" onOpen={handleOpen} priority={priority}
      badge={tr("common.posts")}
      subtitle={v.tags?.slice(0, 2).join(" · ") || tr("common.views", fmt(v.hot))} />;
  }
  return <MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} onOpen={handleOpen} priority={priority} score={v.score}
    cornerBadges={videoCornerBadges(v, locale)}
    episode={cardEpisodeLabel(v)}
    subtitle={v.tags?.slice(0, 2).join(" · ") || v.author?.name || ""}
    progress={fmt(v.hot)}
    progressLabel={tr("shared.plays", fmt(v.hot))} />;
});

const getVideoCardKey = (v: VideoCard) => cardIdentityKey(v);

const MasonryGrid = memo(function MasonryGrid({ visible, onOpen, wide, scopeKey }: {
  visible: VideoCard[]; onOpen: (v: VideoCard, visible: VideoCard[]) => void; wide: boolean; scopeKey?: string | number;
}) {
  const latestRef = useRef({ visible, onOpen });
  latestRef.current = { visible, onOpen };
  const handleOpenVideo = useCallback((v: VideoCard) => {
    latestRef.current.onOpen(v, latestRef.current.visible);
  }, []);
  const renderCard = useCallback((v: VideoCard, index: number) => (
    <WaterfallCard v={v} priority={index < 2} onOpenVideo={handleOpenVideo} />
  ), [handleOpenVideo]);
  return (
    <VirtualMediaGrid
      items={visible}
      wide={wide}
      scopeKey={scopeKey}
      dataUi="media-grid"
      getKey={getVideoCardKey}
      renderItem={renderCard}
    />
  );
});

export function Masonry({ videos, onOpen, wide = false, scopeKey }: {
  videos: VideoCard[]; onOpen: (v: VideoCard, visible: VideoCard[]) => void; wide?: boolean; gap?: string; scopeKey?: string | number;
}) {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const stableOnOpen = useCallback((v: VideoCard, visible: VideoCard[]) => {
    onOpenRef.current(v, visible);
  }, []);
  const renderGrid = useCallback((visible: VideoCard[]) => (
    <MasonryGrid visible={visible} onOpen={stableOnOpen} wide={wide} scopeKey={scopeKey} />
  ), [stableOnOpen, wide, scopeKey]);
  return <FilteredContent items={videos} scopeKey={scopeKey}>{renderGrid}</FilteredContent>;
}

export const RowCard = memo(function RowCard({ v, onOpen, onOpenVideo, priority = false, fetchPriority }: {
  v: VideoCard; onOpen?: () => void; onOpenVideo?: (v: VideoCard) => void; priority?: boolean; fetchPriority?: "high" | "low" | "auto";
}) {
  const locale = useLocale();
  const handleOpen = useCallback(() => {
    if (onOpenVideo) onOpenVideo(v);
    else onOpen?.();
  }, [onOpenVideo, onOpen, v]);
  if (isPostCard(v)) {
    return <div className="ios-row-card"><MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} coverRole="post" priority={priority} fetchPriority={fetchPriority} onOpen={handleOpen}
      badge={tr("common.posts")}
      subtitle={v.tags?.slice(0, 2).join(" · ") || tr("common.views", fmt(v.hot))} />
    </div>;
  }
  const views = fmt(v.hot);
  return <div className="ios-row-card"><MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} score={v.score} priority={priority} fetchPriority={fetchPriority} onOpen={handleOpen}
    cornerBadges={videoCornerBadges(v, locale)}
    episode={cardEpisodeLabel(v)}
    progress={views}
    progressLabel={tr("shared.plays", views)}
    subtitle={v.tags?.slice(0, 2).join(" · ") || v.author?.name || ""} />
  </div>;
});

export type RankRowItem = {
  rank: number; video_id: number; title: string; cover: string; cover_fallbacks?: readonly string[];
  tags: string[]; score: number; metric_value: number; metric_label: string;
};

export const RankRow = memo(function RankRow({ item, onOpen, onOpenRank, metricMax, priority = false }: {
  item: RankRowItem;
  onOpen?: () => void; onOpenRank?: (item: RankRowItem) => void; metricMax: number; priority?: boolean;
}) {
  useLocale();
  const handleOpen = useCallback(() => {
    if (onOpenRank) onOpenRank(item);
    else onOpen?.();
  }, [onOpenRank, onOpen, item]);
  return <Button className="ios-rank-row" onClick={handleOpen}>
    <span className={`ios-rank-number ${item.rank < 4 ? "is-top" : ""}`}>{String(item.rank).padStart(2, "0")}</span>
    <span className="ios-rank-cover"><Img src={item.cover} fallbacks={item.cover_fallbacks} eager={priority} adaptive />{typeof item.score === "number" && <ScoreBadge score={item.score} />}</span>
    <span className="ios-rank-copy"><strong>{item.title}</strong><span>{item.tags?.slice(0, 2).join(" · ")}</span>
      <span className="ios-rank-meter" aria-hidden="true"><span style={{ width: `${Math.max(6, item.metric_value / Math.max(1, metricMax) * 100)}%` }} /></span>
    </span>
    <span className="ios-rank-metric"><IHeartF size={13} />{fmt(item.metric_value)}</span>
  </Button>;
});
