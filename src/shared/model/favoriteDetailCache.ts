import type { Detail, Episode, Post } from "../api/types";
import { readStorage, STORAGE_KEYS } from "../storage/storage";

/* 「我的收藏」详情快照：按 (sourceId, accountKey) 分桶持久化卡片/筛选/续播所需的紧凑字段，
 * 冷启动先渲染快照再后台重验。播放直链、简介、作者与账号互动态永不落盘。 */

export type FavoriteSnapshotScope = {
  sourceId: string | null | undefined;
  userId?: number | null;
};

export const FAVORITE_SNAPSHOTS_CLEARED_EVENT = "hg:favorite-snapshots-cleared";
export const DETAIL_LOADED_EVENT = "hg:detail-loaded";

export type DetailLoadedPayload = {
  accountScope: string;
  lineEpoch: number;
  detail: Detail;
};

/** 通知同一作用域内的「我的」页同步最新详情（如 Feed 新拉取的带时效签名封面），不直接写盘。 */
export function publishLoadedDetail(accountScope: string, lineEpoch: number, detail: Detail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<DetailLoadedPayload>(DETAIL_LOADED_EVENT, {
    detail: { accountScope, lineEpoch, detail },
  }));
}

type Snapshot = { videos: Record<number, Detail>; posts: Record<number, Post> };
type Store = { version: 2; buckets: Record<string, Snapshot> };

const MAX_ENTRIES_PER_KIND = 600;
const MAX_BUCKETS = 64;
const MAX_COVER_FALLBACKS = 4;
const MAX_TAGS = 32;
const WRITE_DEBOUNCE_MS = 1000;

let memory: Store | null = null;
let lastWrite = 0;
let flushTimer: number | undefined;
let listenersBound = false;
const serializedBucketJson = new Map<string, string>();

export function favoriteSnapshotAccountKey(user?: { id: number } | null): string {
  return user && Number.isSafeInteger(user.id) && user.id > 0 ? `user:${user.id}` : "guest";
}

function resolveBucketKey(scope: FavoriteSnapshotScope): string | null {
  const sourceId = typeof scope.sourceId === "string" ? scope.sourceId.trim() : "";
  if (!sourceId) return null;
  const accountKey = scope.userId && Number.isSafeInteger(scope.userId) && scope.userId > 0
    ? `user:${scope.userId}`
    : "guest";
  return `${encodeURIComponent(sourceId)}:${accountKey}`;
}

function isValidBucketKey(key: string): boolean {
  const idx = key.indexOf(":");
  if (idx <= 0) return false;
  const accountKey = key.slice(idx + 1);
  if (accountKey === "guest") return true;
  if (!accountKey.startsWith("user:")) return false;
  const id = Number(accountKey.slice(5));
  return Number.isSafeInteger(id) && id > 0 && accountKey === `user:${id}`;
}

function cancelFlushTimer(): boolean {
  if (flushTimer === undefined) return false;
  if (typeof window !== "undefined") window.clearTimeout(flushTimer);
  flushTimer = undefined;
  return true;
}

function load(): Store {
  if (memory) return memory;
  memory = { version: 2, buckets: {} };
  try {
    const raw = readStorage(STORAGE_KEYS.favoriteDetails);
    if (!raw) return memory;
    const parsed = JSON.parse(raw) as Partial<Store> | null;
    if (!parsed || parsed.version !== 2 || !parsed.buckets || typeof parsed.buckets !== "object") return memory;
    for (const [bucketKey, bucket] of Object.entries(parsed.buckets)) {
      if (!isValidBucketKey(bucketKey) || !bucket || typeof bucket !== "object") continue;
      const videos = sanitizeEntries((bucket as Partial<Snapshot>).videos, sanitizeVideo);
      const posts = sanitizeEntries((bucket as Partial<Snapshot>).posts, sanitizePost);
      if (Object.keys(videos).length || Object.keys(posts).length) memory.buckets[bucketKey] = { videos, posts };
    }
  } catch { /* 损坏快照按无缓存处理，下次成功写入时覆盖 */ }
  return memory;
}

function sanitizeEntries<T extends { id: number }>(raw: unknown, sanitize: (value: Record<string, unknown>) => T | null): Record<number, T> {
  const out: Record<number, T> = {};
  if (!raw || typeof raw !== "object") return out;
  let count = 0;
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const item = sanitize(value as Record<string, unknown>);
    if (!item) continue;
    if (out[item.id] === undefined) {
      if (count >= MAX_ENTRIES_PER_KIND) break;
      count += 1;
    }
    out[item.id] = item;
  }
  return out;
}

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stamp(value: unknown): string | number | undefined {
  if (typeof value === "string") return text(value, 64);
  return finite(value);
}

function strings(value: unknown, max: number, itemMax: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === "string" && item.length > 0)
    .slice(0, max).map(item => item.slice(0, itemMax));
  return out.length ? out : undefined;
}

function episodeList(value: unknown): Episode[] {
  if (!Array.isArray(value)) return [];
  const out: Episode[] = [];
  for (const item of value) {
    const ep = typeof item === "number"
      ? finite(item)
      : item && typeof item === "object"
        ? finite((item as Record<string, unknown>).ep_num)
        : undefined;
    if (ep === undefined || ep <= 0) continue;
    out.push({ ep_num: ep, title: "", duration: 0, status: 0 });
    if (out.length >= 2000) break;
  }
  return out;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function sanitizeVideo(raw: Record<string, unknown>): Detail | null {
  const id = positiveId(raw.id);
  const title = text(raw.title, 512);
  if (id === null || !title) return null;
  const episodes = Array.isArray(raw.ep_nums) ? episodeList(raw.ep_nums) : episodeList(raw.episodes);
  return compact({
    id, title,
    cover: text(raw.cover, 2048) ?? "",
    cover_fallbacks: strings(raw.cover_fallbacks, MAX_COVER_FALLBACKS, 2048),
    tags: strings(raw.tags, MAX_TAGS, 64) ?? [],
    score: finite(raw.score) ?? 0,
    episode_count: finite(raw.episode_count) ?? 0,
    total_episodes: finite(raw.total_episodes) ?? 0,
    episodes,
    is_finished: raw.is_finished === true,
    is_original: finite(raw.is_original) ?? 0,
    created_at: text(raw.created_at, 64),
    updated_at: text(raw.updated_at, 64),
    last_ep_at: finite(raw.last_ep_at),
  }) as Detail;
}

function serializeVideo(detail: Detail): Record<string, unknown> {
  const { episodes, ...rest } = detail;
  const ep_nums = Array.isArray(episodes)
    ? episodes
      .map(ep => finite(ep?.ep_num))
      .filter((ep): ep is number => ep !== undefined && ep > 0)
      .slice(0, 2000)
    : [];
  return compact({ ...rest, ep_nums });
}

function sanitizePost(raw: Record<string, unknown>): Post | null {
  const id = positiveId(raw.id);
  const title = text(raw.title, 512);
  if (id === null || !title) return null;
  return compact({
    id, title,
    cover: text(raw.cover, 2048) ?? "",
    cover_fallbacks: strings(raw.cover_fallbacks, MAX_COVER_FALLBACKS, 2048),
    tags: strings(raw.tags, MAX_TAGS, 64) ?? [],
    hot: finite(raw.hot) ?? 0,
    created_at: stamp(raw.created_at),
    updated_at: stamp(raw.updated_at),
    publish_time: stamp(raw.publish_time),
    published_at: stamp(raw.published_at),
    time: stamp(raw.time),
  }) as Post;
}

function pruneAndCapKind<T>(entries: Record<number, T>, keepIds: Iterable<number>): Record<number, T> {
  const out: Record<number, T> = {};
  let count = 0;
  for (const rawId of keepIds) {
    const id = positiveId(rawId);
    if (id === null || out[id] !== undefined || !entries[id]) continue;
    out[id] = entries[id];
    count += 1;
    if (count >= MAX_ENTRIES_PER_KIND) break;
  }
  return out;
}

/** 按收藏优先、近期观看在后的顺序去重并裁剪至上限，防止快照随取消收藏无限增长。 */
function pruneAndCapBucket(bucket: Snapshot, keep: { videoIds: Iterable<number>; postIds: Iterable<number> }): Snapshot {
  return {
    videos: pruneAndCapKind(bucket.videos, keep.videoIds),
    posts: pruneAndCapKind(bucket.posts, keep.postIds),
  };
}

function serializeBucket(bucket: Snapshot): string {
  const videos: Record<number, Record<string, unknown>> = {};
  for (const [id, detail] of Object.entries(bucket.videos)) {
    videos[Number(id)] = serializeVideo(detail);
  }
  return JSON.stringify({ videos, posts: bucket.posts });
}

function writeStoreNow(store: Store): void {
  lastWrite = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    if (typeof localStorage === "undefined") return;
    const keys = Object.keys(store.buckets);
    if (keys.length === 0) {
      serializedBucketJson.clear();
      localStorage.removeItem(STORAGE_KEYS.favoriteDetails);
      return;
    }
    const parts: string[] = [];
    for (const key of keys) {
      let bucketJson = serializedBucketJson.get(key);
      if (bucketJson === undefined) {
        bucketJson = serializeBucket(store.buckets[key]);
        serializedBucketJson.set(key, bucketJson);
      }
      parts.push(`${JSON.stringify(key)}:${bucketJson}`);
    }
    localStorage.setItem(STORAGE_KEYS.favoriteDetails, `{"version":2,"buckets":{${parts.join(",")}}}`);
  } catch { /* 配额不足时保留旧快照，列表仍用内存态 */ }
}

function flushPendingWrite(): void {
  if (flushTimer === undefined) return;
  cancelFlushTimer();
  if (memory) writeStoreNow(memory);
}

/** 立即落盘挂起的尾批快照写入（如批量重验结束时）；无挂起写入时为空操作。 */
export function flushFavoriteSnapshot(): void {
  flushPendingWrite();
}

function ensureFlushListeners(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;
  window.addEventListener("pagehide", flushPendingWrite);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushPendingWrite();
    });
  }
}

export function readFavoriteSnapshot(scope: FavoriteSnapshotScope): Snapshot {
  const bucketKey = resolveBucketKey(scope);
  if (!bucketKey) return { videos: {}, posts: {} };
  return load().buckets[bucketKey] ?? { videos: {}, posts: {} };
}

/** 合并一批已验证详情并按当前列表裁剪后写回；写入失败保留上次快照，本次内存态不受影响。 */
export function saveFavoriteSnapshot(
  scope: FavoriteSnapshotScope,
  patch: { videos?: Record<number, Detail>; posts?: Record<number, Post> },
  keep: { videoIds: Iterable<number>; postIds: Iterable<number> },
  options?: { defer?: boolean },
): void {
  const bucketKey = resolveBucketKey(scope);
  if (!bucketKey) return;
  const store = load();
  const hadBucket = Object.prototype.hasOwnProperty.call(store.buckets, bucketKey);
  const previous = hadBucket ? store.buckets[bucketKey] : { videos: {}, posts: {} };
  let prevBucketJson = hadBucket ? serializedBucketJson.get(bucketKey) : undefined;
  if (hadBucket && prevBucketJson === undefined) {
    prevBucketJson = serializeBucket(previous);
    serializedBucketJson.set(bucketKey, prevBucketJson);
  }
  const merged: Snapshot = {
    videos: { ...previous.videos },
    posts: { ...previous.posts },
  };
  for (const [id, detail] of Object.entries(patch.videos ?? {})) {
    const item = sanitizeVideo(detail as unknown as Record<string, unknown>);
    if (item) merged.videos[Number(id)] = item;
  }
  for (const [id, post] of Object.entries(patch.posts ?? {})) {
    const item = sanitizePost(post as unknown as Record<string, unknown>);
    if (item) merged.posts[Number(id)] = item;
  }
  const pruned = pruneAndCapBucket(merged, keep);
  const hasEntries = Object.keys(pruned.videos).length > 0 || Object.keys(pruned.posts).length > 0;
  const nextBucketJson = hasEntries ? serializeBucket(pruned) : undefined;
  if (hadBucket === hasEntries && nextBucketJson === prevBucketJson && flushTimer === undefined) {
    return;
  }
  delete store.buckets[bucketKey];
  serializedBucketJson.delete(bucketKey);
  if (hasEntries && nextBucketJson !== undefined) {
    // 新写入的分桶挪到末尾，超出上限时先淘汰最久未写的分桶。
    store.buckets[bucketKey] = pruned;
    serializedBucketJson.set(bucketKey, nextBucketJson);
    const keys = Object.keys(store.buckets);
    for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_BUCKETS))) {
      delete store.buckets[stale];
      serializedBucketJson.delete(stale);
    }
  }
  // 批量重验每 6 条合并一次；落盘最多每 1000ms 一次，尾批用定时器、结束刷盘或隐藏事件补写。
  ensureFlushListeners();
  cancelFlushTimer();
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (!options?.defer && (lastWrite === 0 || now - lastWrite >= WRITE_DEBOUNCE_MS)) {
    writeStoreNow(store);
  } else if (typeof window !== "undefined") {
    flushTimer = window.setTimeout(() => {
      flushTimer = undefined;
      writeStoreNow(store);
    }, WRITE_DEBOUNCE_MS);
  } else {
    writeStoreNow(store);
  }
}

export function clearUserFavoriteSnapshots(
  userId: number | null | undefined,
  sourceId?: string | null,
): void {
  if (!userId || !Number.isSafeInteger(userId) || userId <= 0) return;
  const hadPending = cancelFlushTimer();
  const store = load();
  const trimmedSourceId = typeof sourceId === "string" ? sourceId.trim() : "";
  let changed = false;
  if (trimmedSourceId) {
    const exactKey = `${encodeURIComponent(trimmedSourceId)}:user:${userId}`;
    if (Object.prototype.hasOwnProperty.call(store.buckets, exactKey)) {
      delete store.buckets[exactKey];
      serializedBucketJson.delete(exactKey);
      changed = true;
    }
  } else {
    const suffix = `:user:${userId}`;
    for (const key of Object.keys(store.buckets)) {
      if (key.endsWith(suffix)) {
        delete store.buckets[key];
        serializedBucketJson.delete(key);
        changed = true;
      }
    }
  }
  if (!changed && !hadPending) return;
  writeStoreNow(store);
}

export function clearFavoriteSnapshots(): void {
  cancelFlushTimer();
  memory = { version: 2, buckets: {} };
  serializedBucketJson.clear();
  lastWrite = 0;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEYS.favoriteDetails);
  } catch { /* ignore */ }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(FAVORITE_SNAPSHOTS_CLEARED_EVENT));
  }
}

/** 增量写入单条收藏详情快照，不裁剪同桶其他条目（供收藏当下即时保存与非当前源回填使用）。 */
export function upsertFavoriteSnapshotEntry(
  scope: FavoriteSnapshotScope,
  entry: { video?: Detail; post?: Post },
): void {
  const bucketKey = resolveBucketKey(scope);
  if (!bucketKey) return;
  const store = load();
  const hadBucket = Object.prototype.hasOwnProperty.call(store.buckets, bucketKey);
  const previous = hadBucket ? store.buckets[bucketKey] : { videos: {}, posts: {} };
  const videos: Record<number, Detail> = { ...previous.videos };
  const posts: Record<number, Post> = { ...previous.posts };
  let changed = false;

  if (entry.video) {
    const item = sanitizeVideo(entry.video as unknown as Record<string, unknown>);
    if (item) {
      delete videos[item.id];
      videos[item.id] = item;
      const keys = Object.keys(videos);
      if (keys.length > MAX_ENTRIES_PER_KIND) {
        for (const dropKey of keys.slice(0, keys.length - MAX_ENTRIES_PER_KIND)) {
          delete videos[Number(dropKey)];
        }
      }
      changed = true;
    }
  }
  if (entry.post) {
    const item = sanitizePost(entry.post as unknown as Record<string, unknown>);
    if (item) {
      delete posts[item.id];
      posts[item.id] = item;
      const keys = Object.keys(posts);
      if (keys.length > MAX_ENTRIES_PER_KIND) {
        for (const dropKey of keys.slice(0, keys.length - MAX_ENTRIES_PER_KIND)) {
          delete posts[Number(dropKey)];
        }
      }
      changed = true;
    }
  }
  if (!changed) return;

  const nextBucket: Snapshot = { videos, posts };
  const nextBucketJson = serializeBucket(nextBucket);
  const prevBucketJson = hadBucket ? serializedBucketJson.get(bucketKey) : undefined;
  if (hadBucket && nextBucketJson === prevBucketJson && flushTimer === undefined) return;

  delete store.buckets[bucketKey];
  serializedBucketJson.delete(bucketKey);
  store.buckets[bucketKey] = nextBucket;
  serializedBucketJson.set(bucketKey, nextBucketJson);
  const keys = Object.keys(store.buckets);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_BUCKETS))) {
    delete store.buckets[stale];
    serializedBucketJson.delete(stale);
  }
  ensureFlushListeners();
  cancelFlushTimer();
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (lastWrite === 0 || now - lastWrite >= WRITE_DEBOUNCE_MS) {
    writeStoreNow(store);
  } else if (typeof window !== "undefined") {
    flushTimer = window.setTimeout(() => {
      flushTimer = undefined;
      writeStoreNow(store);
    }, WRITE_DEBOUNCE_MS);
  } else {
    writeStoreNow(store);
  }
}
