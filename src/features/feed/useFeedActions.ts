import { useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import type { Detail, Episode, Post, User } from "../../shared/api/types";
import { detailEpisodeCount } from "../../shared/model/favoriteProgress";
import { upsertFavoriteSnapshotEntry } from "../../shared/model/favoriteDetailCache";
import { ACTION_TOAST_SLOT, useSourceState, type Toast } from "../../shared/model/store";
import type { VideoHandle } from "../playback";
import { tr } from "../../shared/i18n";

export type FeedMeta = {
  title: string;
  cover: string;
  cover_fallbacks?: string[];
  desc: string;
  author: string;
  authorId: number;
  tags: string[];
  score: number;
  like: number;
  comment: number;
  collect: number;
  episodes: Episode[];
};

type ActionContext = {
  accountScope: string;
  lineEpoch: number;
  id: number;
  ep: number;
  kind: "video" | "post";
};

type Args = {
  videoRef: RefObject<VideoHandle | null>;
  mounted: MutableRefObject<boolean>;
  actionContext: MutableRefObject<ActionContext>;
  accountScope: string;
  lineEpoch: number;
  curId: number;
  curEp: number;
  kind: "video" | "post";
  meta: FeedMeta;
  detail?: Detail;
  posts: Record<number, Post>;
  user: User | null;
  follows: number[];
  isLiked: (id: number, ep: number, kind?: "video" | "post") => boolean;
  isFav: (id: number, kind?: "video" | "post") => boolean;
  setLiked: (kind: "video" | "post", id: number, ep: number, on: boolean) => Promise<void>;
  setCollected: (kind: "video" | "post", id: number, on: boolean, knownEpisodes?: number) => Promise<void>;
  setFollowing: (uid: number, on: boolean) => Promise<void>;
  toggleFollowLocal: (uid: number) => boolean;
  actionPending: (key: string) => boolean;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
};

export function useFeedActions({
  videoRef, mounted, actionContext, accountScope, lineEpoch, curId, curEp, kind, meta, detail, posts,
  user, follows, isLiked, isFav, setLiked, setCollected, setFollowing, toggleFollowLocal, actionPending, toast,
}: Args) {
  const { activeSource } = useSourceState();
  const [heartBurst, setHeartBurst] = useState(0);
  const pendingActions = useRef(new Set<string>());

  const liked = isLiked(curId, curEp, kind);
  const collected = isFav(curId, kind);
  const likeActionKey = `like:${kind}:${curId}:${curEp}`;
  const collectActionKey = `collect:${kind}:${curId}`;
  const followActionKey = `follow:${meta.authorId > 0 ? meta.authorId : 0}`;
  const likePending = actionPending(likeActionKey);
  const collectPending = actionPending(collectActionKey);
  const followPending = actionPending(followActionKey);

  const actionIsCurrent = () => mounted.current && actionContext.current.accountScope === accountScope && actionContext.current.lineEpoch === lineEpoch
    && actionContext.current.id === curId && actionContext.current.ep === curEp && actionContext.current.kind === kind;

  const onLike = async () => {
    const pendingKey = `${accountScope}:${likeActionKey}`;
    if (!curId || likePending || pendingActions.current.has(pendingKey)) return;
    pendingActions.current.add(pendingKey);
    const on = !liked;
    try {
      await setLiked(kind, curId, curEp, on);
      if (!actionIsCurrent()) return;
      if (on) setHeartBurst((n) => n + 1);
      toast(on ? tr("feed.addedToLikes") : tr("feed.removedFromLikes"), on ? "heart" : "info", ACTION_TOAST_SLOT);
    } catch (error) {
      if (actionIsCurrent()) toast(error instanceof Error ? error.message : tr("feed.likeFailedPleaseRetry"), "info", ACTION_TOAST_SLOT);
    } finally { pendingActions.current.delete(pendingKey); }
  };

  const onFav = async () => {
    const pendingKey = `${accountScope}:${collectActionKey}`;
    if (!curId || collectPending || pendingActions.current.has(pendingKey)) return;
    pendingActions.current.add(pendingKey);
    const on = !collected;
    const knownEpisodes = kind === "video" ? (detail ? detailEpisodeCount(detail) : meta.episodes.length) : undefined;
    try {
      await setCollected(kind, curId, on, knownEpisodes);
      if (on && actionIsCurrent()) {
        const scope = { sourceId: activeSource?.id, userId: user?.id ?? null };
        if (kind === "video") {
          const snapshotVideo: Detail | null = detail ?? (meta.title.trim() ? {
            id: curId,
            title: meta.title,
            cover: meta.cover,
            cover_fallbacks: meta.cover_fallbacks,
            tags: meta.tags,
            score: meta.score,
            episode_count: knownEpisodes ?? meta.episodes.length,
            total_episodes: knownEpisodes ?? meta.episodes.length,
            episodes: meta.episodes,
            is_finished: false,
            is_original: 0,
            counts: { like: meta.like, comment: meta.comment, collect: meta.collect, hot: 0 },
            author: { id: meta.authorId, name: meta.author },
            description: meta.desc,
          } : null);
          if (snapshotVideo) upsertFavoriteSnapshotEntry(scope, { video: snapshotVideo });
        } else if (posts[curId]) {
          upsertFavoriteSnapshotEntry(scope, { post: posts[curId] });
        }
      }
      if (actionIsCurrent()) toast(on ? tr("feed.savedToFavorites") : tr("common.removedFromFavorites"), on ? "star" : "info", ACTION_TOAST_SLOT);
    } catch (error) {
      if (actionIsCurrent()) toast(error instanceof Error ? error.message : tr("feed.failedToUpdateFavoritePleaseRetry"), "info", ACTION_TOAST_SLOT);
    } finally { pendingActions.current.delete(pendingKey); }
  };

  const onFollow = async () => {
    const uid = meta.authorId > 0 ? meta.authorId : undefined;
    const pendingKey = `${accountScope}:${followActionKey}`;
    if (!uid || followPending || pendingActions.current.has(pendingKey)) return;
    if (!user) {
      const on = toggleFollowLocal(uid);
      if (actionIsCurrent()) toast(on ? tr("common.followed", meta.author) : tr("account.unfollowed"), on ? "ok" : "info", ACTION_TOAST_SLOT);
      return;
    }
    pendingActions.current.add(pendingKey);
    const on = !follows.includes(uid);
    try {
      await setFollowing(uid, on);
      if (actionIsCurrent()) toast(on ? tr("common.followed", meta.author) : tr("account.unfollowed"), on ? "ok" : "info", ACTION_TOAST_SLOT);
    } catch (error) {
      if (actionIsCurrent()) toast(error instanceof Error ? error.message : tr("authors.followFailedPleaseRetry"), "info", ACTION_TOAST_SLOT);
    } finally { pendingActions.current.delete(pendingKey); }
  };



  const likeCount = useMemo(() => {
    const base = meta.like;
    const loadedLiked = kind === "video" && detail?.interaction?.liked
      && (detail.interaction.liked_ep === undefined || detail.interaction.liked_ep === curEp);
    return Math.max(0, base + Number(liked) - Number(!!loadedLiked));
  }, [meta.like, liked, kind, detail?.interaction, curEp]);

  const collectCount = useMemo(() => {
    const loadedCollected = kind === "video" && detail?.interaction?.collected;
    return Math.max(0, meta.collect + Number(collected) - Number(!!loadedCollected));
  }, [meta.collect, collected, kind, detail?.interaction]);

  return {
    liked,
    collected,
    likePending,
    collectPending,
    followPending,
    heartBurst,
    likeCount,
    collectCount,
    onLike,
    onFav,
    onFollow,
  };
}
