import { memo, useEffect, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";
import { cardIdentityKey } from "../../shared/api/cardKind";
import { cardEpisodeLabel } from "../../shared/lib/episodeDisplay";
import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { Img } from "../../shared/ui/ui";
import { IChevL, IChevR, IStarF } from "../../shared/ui/icons";
import { MAX_HERO_SLIDES, MIN_HERO_SLIDES, type CategoryHeroSlide } from "./categoryOverview";

const SWIPE_LOCK_PX = 8;
const SWIPE_COMMIT_PX = 36;
const CLICK_SUPPRESS_MS = 450;

export const CategoryHeroCarousel = memo(function CategoryHeroCarousel({
  slides,
  showChannelLabel = false,
  loading = false,
  onOpenSlide,
}: {
  slides: readonly CategoryHeroSlide[];
  showChannelLabel?: boolean;
  loading?: boolean;
  onOpenSlide: (slide: CategoryHeroSlide) => void;
}) {
  return <PosterCarousel slides={slides.map(slide => ({
    key: cardIdentityKey(slide.video), video: slide.video, channelLabel: slide.channelLabel,
    episode: cardEpisodeLabel(slide.video), open: () => onOpenSlide(slide),
  }))} showChannelLabel={showChannelLabel} loading={loading} />;
});

type PosterSlide = {
  key: string; channelLabel: string; episode?: string; open: () => void;
  artwork?: ReactNode;
  video: { title: string; cover?: string; cover_fallbacks?: string[]; tags?: string[]; score: number };
};

export const PosterCarousel = memo(function PosterCarousel({ slides, showChannelLabel, loading }: {
  slides: readonly PosterSlide[]; showChannelLabel?: boolean; loading?: boolean;
}) {
  const visibleSlides = slides.slice(0, MAX_HERO_SLIDES);
  const count = visibleSlides.length;
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const touchRef = useRef<{ x: number; y: number; lastX: number; lastY: number; axis: "x" | "y" | null } | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<number | undefined>(undefined);
  const stepRef = useRef<(delta: -1 | 1) => void>(() => {});
  const countRef = useRef(count);
  countRef.current = count;

  const clearClickSuppression = () => {
    if (suppressTimerRef.current !== undefined) {
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = undefined;
    }
    suppressClickRef.current = false;
  };

  const armClickSuppression = () => {
    clearClickSuppression();
    suppressClickRef.current = true;
    suppressTimerRef.current = window.setTimeout(() => {
      suppressTimerRef.current = undefined;
      suppressClickRef.current = false;
    }, CLICK_SUPPRESS_MS);
  };

  const hasStage = !(loading && count === 0) && count >= MIN_HERO_SLIDES;

  useEffect(() => {
    if (!hasStage) return;
    const stage = stageRef.current;
    if (!stage) return;

    const onTouchStart = (event: TouchEvent) => {
      if (countRef.current < 2 || event.touches.length !== 1) return;
      const touch = event.touches[0];
      clearClickSuppression();
      touchRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        lastX: touch.clientX,
        lastY: touch.clientY,
        axis: null,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const state = touchRef.current;
      if (!state) return;
      if (event.touches.length !== 1) {
        touchRef.current = null;
        return;
      }
      const touch = event.touches[0];
      state.lastX = touch.clientX;
      state.lastY = touch.clientY;
      const dx = touch.clientX - state.x;
      const dy = touch.clientY - state.y;
      if (!state.axis) {
        if (Math.abs(dx) < SWIPE_LOCK_PX && Math.abs(dy) < SWIPE_LOCK_PX) return;
        state.axis = Math.abs(dx) > Math.abs(dy) * 1.15 ? "x" : "y";
      }
      if (state.axis === "x" && event.cancelable) {
        event.preventDefault();
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      const state = touchRef.current;
      touchRef.current = null;
      if (!state || state.axis === "y") return;
      const touch = event.changedTouches[0];
      const dx = (touch ? touch.clientX : state.lastX) - state.x;
      const dy = (touch ? touch.clientY : state.lastY) - state.y;
      if (Math.abs(dx) < SWIPE_COMMIT_PX || Math.abs(dx) <= Math.abs(dy) * 1.3) return;
      armClickSuppression();
      stepRef.current(dx < 0 ? 1 : -1);
    };

    const onTouchCancel = () => {
      touchRef.current = null;
    };

    stage.addEventListener("touchstart", onTouchStart, { passive: true });
    stage.addEventListener("touchmove", onTouchMove, { passive: false });
    stage.addEventListener("touchend", onTouchEnd, { passive: true });
    stage.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      stage.removeEventListener("touchstart", onTouchStart);
      stage.removeEventListener("touchmove", onTouchMove);
      stage.removeEventListener("touchend", onTouchEnd);
      stage.removeEventListener("touchcancel", onTouchCancel);
      touchRef.current = null;
      clearClickSuppression();
    };
  }, [hasStage]);

  const foundIndex = activeKey
    ? visibleSlides.findIndex((slide) => slide.key === activeKey)
    : -1;
  const safeIndex = foundIndex >= 0 ? foundIndex : 0;
  const activeSlide = visibleSlides[safeIndex];
  const activeItem = activeSlide?.video;

  const selectIndex = (nextIndex: number) => {
    const target = visibleSlides[nextIndex];
    if (target) setActiveKey(target.key);
  };

  const step = (delta: -1 | 1) => {
    if (count < 2) return;
    selectIndex((safeIndex + delta + count) % count);
  };
  stepRef.current = step;

  if (loading && count === 0) {
    return (
      <div className="category-hero is-loading" aria-hidden="true">
        <div className="category-hero-stage">
          <div className="category-hero-skeleton shimmer" />
        </div>
        <div className="category-hero-skeleton-title shimmer" />
      </div>
    );
  }

  if (count < MIN_HERO_SLIDES || !activeSlide || !activeItem) return null;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (count < 2 || !event.isPrimary) return;
    clearClickSuppression();
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    const start = dragRef.current;
    if (!start || start.id !== event.pointerId) return;
    dragRef.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < SWIPE_COMMIT_PX || Math.abs(dx) <= Math.abs(dy) * 1.3) return;
    armClickSuppression();
    step(dx < 0 ? 1 : -1);
  };

  const onPointerCancel = () => {
    dragRef.current = null;
  };

  const handleCardClick = (i: number) => {
    if (suppressClickRef.current) {
      clearClickSuppression();
      return;
    }
    if (i === safeIndex) {
      visibleSlides[i].open();
    } else {
      selectIndex(i);
    }
  };

  const epLabel = activeSlide.episode;
  const channelLabel = showChannelLabel ? activeSlide.channelLabel.trim() : "";
  const normalizedChannel = channelLabel.toLowerCase();
  const displayTags = (activeItem.tags ?? [])
    .map((tag) => tag.trim())
    .filter((tag) => tag && (!normalizedChannel || tag.toLowerCase() !== normalizedChannel))
    .slice(0, 2);
  const hasSub = Boolean(channelLabel || epLabel || displayTags.length);

  return (
    <div className="category-hero a-rise" data-category-hero="" data-tab-swipe-ignore="">
      {(activeSlide.artwork || activeItem.cover) && (
        <div className="category-hero-ambient" aria-hidden="true">
          {activeSlide.artwork ?? <Img src={activeItem.cover ?? ""} fallbacks={activeItem.cover_fallbacks} eager alt="" />}
        </div>
      )}
      <div
        ref={stageRef}
        className="category-hero-stage"
        data-tab-swipe-ignore=""
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        {count > 1 && (
          <Button
            type="button"
            aria-label={tr("category.scrollLeft")}
            onClick={() => step(-1)}
            className="ios-icon-button category-hero-arrow is-prev"
          >
            <IChevL size={16} />
          </Button>
        )}
        {visibleSlides.map((slide, i) => {
          const item = slide.video;
          let diff = i - safeIndex;
          if (count >= 3) {
            if (diff > count / 2) diff -= count;
            if (diff < -count / 2) diff += count;
          }
          const pos = Math.max(-2, Math.min(2, diff));
          const isCenter = pos === 0;
          const isHidden = Math.abs(pos) > 1;
          const hasScore = typeof item.score === "number" && Number.isFinite(item.score) && item.score > 0;
          return (
            <Button
              key={cardIdentityKey(item)}
              type="button"
              data-card=""
              data-hero-pos={pos}
              aria-current={isCenter ? "true" : undefined}
              aria-hidden={isHidden ? "true" : undefined}
              aria-label={isHidden ? undefined : item.title}
              tabIndex={isHidden ? -1 : 0}
              onClick={() => handleCardClick(i)}
              className={`category-hero-card${isCenter ? " is-center" : ""}`}
            >
              {slide.artwork ?? <Img
                src={item.cover ?? ""}
                fallbacks={item.cover_fallbacks}
                alt=""
                eager={Math.abs(pos) <= 1}
                fetchPriority={isCenter ? "high" : "auto"}
                adaptive
              />}
              {hasScore && (
                <span className="category-hero-score" aria-hidden="true">
                  <IStarF size={11} />
                  {item.score.toFixed(1)}
                </span>
              )}
            </Button>
          );
        })}
        {count > 1 && (
          <Button
            type="button"
            aria-label={tr("category.scrollRight")}
            onClick={() => step(1)}
            className="ios-icon-button category-hero-arrow is-next"
          >
            <IChevR size={16} />
          </Button>
        )}
      </div>

      <div className="category-hero-caption">
        <Button
          type="button"
          onClick={() => activeSlide.open()}
          className="category-hero-title"
        >
          <span className="truncate">{activeItem.title}</span>
        </Button>
        {hasSub && (
          <div className="category-hero-sub">
            {channelLabel && <span className="category-hero-channel">{channelLabel}</span>}
            {epLabel && <span className="shrink-0">{epLabel}</span>}
            {epLabel && displayTags.length > 0 ? <span aria-hidden="true">·</span> : null}
            {displayTags.length > 0 ? <span className="truncate">{displayTags.join(" · ")}</span> : null}
          </div>
        )}
        {count > 1 && (
          <div className="category-hero-dots" role="group" aria-label={tr("category.discover")}>
            {visibleSlides.map((slide, i) => (
              <button
                key={slide.key}
                type="button"
                aria-label={slide.video.title}
                aria-current={i === safeIndex ? "true" : undefined}
                onClick={() => selectIndex(i)}
                className={`category-hero-dot${i === safeIndex ? " is-active" : ""}`}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
});
