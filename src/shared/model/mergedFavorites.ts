import type { Detail, Post } from "../api/types";
import { tr } from "../i18n";
import { favoriteOrderKey } from "../storage/storage";
import type { WatchProgress } from "./store";

export type MergedSourceBucket = {
  sourceId: string;
  sourceName: string;
  displayName: string;
  active: boolean;
  isAccountBucket: boolean;
  isCloudAccount: boolean;
  favoritesSupported: boolean;
  postsSupported: boolean;
  userId: number | null;
  favs: readonly number[];
  postFavs: readonly number[];
  historyById: ReadonlyMap<number, WatchProgress>;
  favEpCounts: Readonly<Record<number, number>>;
  videoCache: Readonly<Record<number, Detail>>;
  postCache: Readonly<Record<number, Post>>;
};

export type BoundFavoriteEntry = {
  key: string;
  sourceId: string;
  sourceName: string;
  active: boolean;
  kind: "video" | "post";
  id: number;
  addedAt: number;
  bucketOrder: number;
  sourceRank: number;
};

export function makeFavoriteKey(sourceId: string, id: number): string {
  return `${sourceId}\u0000${id}`;
}

export function parseFavoriteKey(key: string): { sourceId: string; id: number } | null {
  const idx = key.lastIndexOf("\u0000");
  if (idx <= 0) return null;
  const sourceId = key.slice(0, idx);
  const id = Number(key.slice(idx + 1));
  if (!sourceId || !Number.isSafeInteger(id) || id <= 0) return null;
  return { sourceId, id };
}

export function buildMergedFavoriteEntries(
  buckets: readonly MergedSourceBucket[],
  kind: "video" | "post",
  sourceFilter: string,
  orderMap: Readonly<Record<string, number>>,
): BoundFavoriteEntry[] {
  const entries: BoundFavoriteEntry[] = [];
  buckets.forEach((bucket, bucketOrder) => {
    if (sourceFilter !== "all" && bucket.sourceId !== sourceFilter) return;
    const list = kind === "video" ? bucket.favs : bucket.postFavs;
    list.forEach((id, sourceRank) => {
      const addedAt = orderMap[favoriteOrderKey(bucket.sourceId, kind, id)] ?? 0;
      entries.push({
        key: makeFavoriteKey(bucket.sourceId, id),
        sourceId: bucket.sourceId,
        sourceName: bucket.displayName,
        active: bucket.active,
        kind,
        id,
        addedAt: Number.isFinite(addedAt) && addedAt > 0 ? addedAt : 0,
        bucketOrder,
        sourceRank,
      });
    });
  });

  if (sourceFilter !== "all") return entries;

  entries.sort((a, b) => {
    const aHasTime = a.addedAt > 0;
    const bHasTime = b.addedAt > 0;
    if (aHasTime && bHasTime && a.addedAt !== b.addedAt) return b.addedAt - a.addedAt;
    if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;
    if (a.bucketOrder !== b.bucketOrder) return a.bucketOrder - b.bucketOrder;
    return a.sourceRank - b.sourceRank;
  });
  return entries;
}

export function makeFallbackVideoDetail(entry: { id: number }): Detail {
  return {
    id: entry.id,
    title: tr("account.untitledFavoriteItem", entry.id),
    cover: "",
    tags: [],
    score: 0,
    episode_count: 0,
    total_episodes: 0,
    episodes: [],
    is_finished: false,
    is_original: 0,
    counts: { collect: 0, comment: 0, hot: 0, like: 0 },
    author: { id: 0, name: "" },
    description: "",
  };
}

export function makeFallbackPost(entry: { id: number }): Post {
  return {
    id: entry.id,
    title: tr("account.untitledFavoritePost", entry.id),
    cover: "",
    tags: [],
    hot: 0,
  };
}
