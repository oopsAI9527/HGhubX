import { memo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cardIdentityKey } from "../../shared/api/cardKind";
import { cardEpisodeLabel } from "../../shared/lib/episodeDisplay";
import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { Img } from "../../shared/ui/ui";
import { IChevL, IChevR, IStarF } from "../../shared/ui/icons";
import { MAX_HERO_SLIDES, MIN_HERO_SLIDES, type CategoryHeroSlide } from "./categoryOverview";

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
  const visibleSlides = slides.slice(0, MAX_HERO_SLIDES);
  const count = visibleSlides.length;
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  const foundIndex = activeKey
    ? visibleSlides.findIndex((slide) => cardIdentityKey(slide.video) === activeKey)
    : -1;
  const safeIndex = foundIndex >= 0 ? foundIndex : 0;
  const activeSlide = visibleSlides[safeIndex];
  const activeItem = activeSlide?.video;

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

  const selectIndex = (nextIndex: number) => {
    const target = visibleSlides[nextIndex];
    if (target) setActiveKey(cardIdentityKey(target.video));
  };

  const step = (delta: -1 | 1) => {
    if (count < 2) return;
    selectIndex((safeIndex + delta + count) % count);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (count < 2 || !event.isPrimary) return;
    suppressClickRef.current = false;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start || start.id !== event.pointerId) return;
    dragRef.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 36 || Math.abs(dx) <= Math.abs(dy) * 1.3) return;
    suppressClickRef.current = true;
    step(dx < 0 ? 1 : -1);
  };

  const onPointerCancel = () => {
    dragRef.current = null;
  };

  const handleCardClick = (i: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (i === safeIndex) {
      onOpenSlide(visibleSlides[i]);
    } else {
      selectIndex(i);
    }
  };

  const epLabel = cardEpisodeLabel(activeItem);
  const channelLabel = showChannelLabel ? activeSlide.channelLabel.trim() : "";
  const normalizedChannel = channelLabel.toLowerCase();
  const displayTags = (activeItem.tags ?? [])
    .map((tag) => tag.trim())
    .filter((tag) => tag && (!normalizedChannel || tag.toLowerCase() !== normalizedChannel))
    .slice(0, 2);
  const hasSub = Boolean(channelLabel || epLabel || displayTags.length);

  return (
    <div className="category-hero a-rise" data-category-hero="">
      {activeItem.cover && (
        <div className="category-hero-ambient" aria-hidden="true">
          <Img src={activeItem.cover} fallbacks={activeItem.cover_fallbacks} eager alt="" />
        </div>
      )}
      <div
        className="category-hero-stage"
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
              <Img
                src={item.cover}
                fallbacks={item.cover_fallbacks}
                alt=""
                eager={Math.abs(pos) <= 1}
                fetchPriority={isCenter ? "high" : "auto"}
                adaptive
              />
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
          onClick={() => onOpenSlide(activeSlide)}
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
                key={cardIdentityKey(slide.video)}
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
