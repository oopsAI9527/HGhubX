import { memo, useCallback, useRef } from "react";
import { fmt, isMobile } from "../../shared/api/api";
import { cardIdentityKey } from "../../shared/api/cardKind";
import type { VideoCard } from "../../shared/api/types";
import { IClose, IStarF } from "../../shared/ui/icons";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Avatar, Img } from "../../shared/ui/ui";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { ContentTags } from "../../shared/ui/ContentTags";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { RowCard } from "../../shared/ui/cards";
import { useSourceState } from "../../shared/model/store";
import "../../styles/video-details.css";
import { tr } from "../../shared/i18n";

type VideoMeta = {
  title: string; cover: string; cover_fallbacks?: readonly string[]; score: number; like: number; collect: number; comment: number;
  author: string; authorId: number; tags: readonly string[]; desc: string;
};

const RelatedVideosShelf = memo(function RelatedVideosShelf({ visible, onRelated }: {
  visible: VideoCard[];
  onRelated: (video: VideoCard, visible: VideoCard[]) => void;
}) {
  const latestRef = useRef({ visible, onRelated });
  latestRef.current = { visible, onRelated };
  const handleOpenVideo = useCallback((video: VideoCard) => {
    latestRef.current.onRelated(video, latestRef.current.visible);
  }, []);
  return (
    <HorizontalShelf label={tr("feed.relatedVideos")} bleed={false} itemCount={visible.length}>
      {visible.map(video => <RowCard key={cardIdentityKey(video)} v={video} onOpenVideo={handleOpenVideo} />)}
    </HorizontalShelf>
  );
});

/** One details body for the mobile sheet and desktop dock. */
export default function VideoDetailsPanel({ meta, videoId, episodeCount, related, following, followPending,
  onFollow, onTag, onBlockTag, onAuthor, onRelated, onClose }: {
  meta: VideoMeta; videoId: number; episodeCount: number; related: VideoCard[];
  following: boolean; followPending: boolean; onFollow: () => void; onTag: (tag: string) => void;
  onBlockTag?: (tag: string) => void;
  onAuthor: () => void; onRelated: (video: VideoCard, visible: VideoCard[]) => void; onClose?: () => void;
}) {
  const { capabilities, accountFeatures } = useSourceState();
  return <div className="video-details-panel" data-video-details>
    {onClose && <div className="video-details-heading">
      <h2>{tr("feed.videoDetails")}</h2>
      <Button className="ios-icon-button" aria-label={tr("feed.closeVideoDetails")} onClick={onClose}><IClose size={18} /></Button>
    </div>}
    <div className="video-details-scroll scroll-y">
      <div className={`video-details-hero${meta.cover ? " has-backdrop" : ""}`}>
        {meta.cover && (
          <div className="video-details-backdrop" aria-hidden="true">
            <Img src={meta.cover} fallbacks={meta.cover_fallbacks} eager alt="" />
          </div>
        )}
        <div className="video-details-overview">
          <Surface className="video-details-cover"><Img src={meta.cover} fallbacks={meta.cover_fallbacks} eager loadingIndicator alt={meta.title} adaptive /></Surface>
          <div className="video-details-copy">
            <h3 className="select-text">{meta.title}</h3>
            {(!!meta.score || episodeCount > 0) && (
              <div className="video-details-badges">
                {!!meta.score && (
                  <span className="video-details-score-pill">
                    <IStarF size={12} />{tr("feed.pts", meta.score.toFixed(1))}
                  </span>
                )}
                {episodeCount > 0 && <span className="video-details-ep-pill">{tr("feed.epsTotalWithValue", episodeCount)}</span>}
              </div>
            )}
            <div className="video-details-metrics"><span>{tr("feed.like", fmt(meta.like))}</span><span>{tr("feed.favorite", fmt(meta.collect))}</span><span>{tr("feed.comments", fmt(meta.comment))}</span></div>
          </div>
        </div>
      </div>

      <section className="video-details-section" aria-label={tr("feed.tagNavigation")}>
        <div className="video-details-section-heading">
          <h3>{tr("common.tags")}</h3>
          {meta.tags.length > 0 && <span>{onBlockTag ? (isMobile ? tr("feed.tapToBrowseHoldToBlock") : tr("content.desktopTagHint")) : tr("feed.tapToBrowseSimilarTitles")}</span>}
        </div>
        <ContentTags tags={meta.tags} onOpen={onTag} onBlock={onBlockTag} />
      </section>

      {(meta.author || (capabilities.catalog.authors && meta.authorId > 0)) && (
        <Surface className="video-details-author">
          {capabilities.catalog.authors && meta.authorId > 0 ? (
            <Button onClick={onAuthor} className="video-details-author-link" title={meta.author}>
              <Avatar size={36} name={meta.author} hue={220} />
              <span className="flex-1 min-w-0"><span className="block text-[14px] font-semibold truncate">{meta.author}</span><span className="text-[12px] text-mut">{tr("feed.creatorProfile")}</span></span>
            </Button>
          ) : (
            <div className="video-details-author-link" title={meta.author}>
              <Avatar size={36} name={meta.author} hue={220} />
              <span className="flex-1 min-w-0"><span className="block text-[14px] font-semibold leading-snug line-clamp-2 break-words">{meta.author}</span></span>
            </div>
          )}
          {capabilities.catalog.authors && meta.authorId > 0 && (!capabilities.account || accountFeatures.following) && <Button onClick={onFollow} disabled={followPending} aria-busy={followPending} aria-pressed={following}
            className={`video-details-follow ${following ? "bg-s3 text-mut" : "bg-primary text-on-primary"}`}>
            {followPending ? tr("account.processing") : following ? tr("account.following2") : tr("account.plusFollow")}
          </Button>}
        </Surface>
      )}

      <section className="video-details-section">
        <h3 className="video-details-section-heading">{tr("feed.overview")}</h3>
        <p className="video-details-description select-text">{meta.desc || tr("feed.noDescription")}</p>
      </section>

      {capabilities.detail.related && related.length > 0 && <section className="video-details-section">
        <h3 className="video-details-section-heading">{tr("feed.relatedVideos")}</h3>
        <FilteredContent items={related.slice(0, 12)} scopeKey={videoId}>{visible => (
          <RelatedVideosShelf visible={visible} onRelated={onRelated} />
        )}</FilteredContent>
      </section>}
    </div>
  </div>;
}
