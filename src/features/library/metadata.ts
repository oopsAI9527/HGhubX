import { useSyncExternalStore } from "react";
import type { Credit, MetadataQuery, MetadataReply, Supplement } from "../../shared/api/libraryMetadata";
import { artworkGeneration, subscribeArtwork } from "./imageCache";
import type { LibraryItem } from "./useLibrary";

export type Profile = Partial<LibraryItem> & { originalTitle?: string; rating?: string; people?: Credit[]; tmdbId?: number; seriesYear?: number };
export type Sources = { nfo?: Supplement; tmdb?: Supplement; imported?: boolean };
const entries = new Map<string, Sources>();
const listeners = new Set<() => void>();
let version = 0;
function notify() {
  version++;
  listeners.forEach(fn => fn());
}
let size = 0;
const weight = (entry: Sources) => (entry.tmdb?.poster?.length ?? 0) + 1;

// 条目标识由宿主按连接随机签发；刷新和切换与海报共用代次，晚到结果不得重新填入。
subscribeArtwork(() => { entries.clear(); size = 0; notify(); });
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function useCatalogSources() {
  useSyncExternalStore(subscribe, () => version);
  return (item: LibraryItem) => combine(item, undefined, entries.get(item.id));
}

export function useSources(id: string) {
  return useSyncExternalStore(subscribe, () => entries.get(id));
}

export function writeSources(id: string, epoch: number, value: Sources) {
  if (epoch !== artworkGeneration()) return;
  const remove = (key: string) => {
    const old = entries.get(key);
    if (old) size -= weight(old);
    entries.delete(key);
  };
  remove(id);
  if (value.nfo || value.tmdb) {
    entries.set(id, value);
    size += weight(value);
    while (entries.size > 64 || size > 12 * 1024 * 1024) remove(entries.keys().next().value!);
  }
  notify();
}

export function normalize(data: MetadataReply["data"]): Supplement | undefined {
  if (!data) return;
  return Object.fromEntries(Object.entries(data).filter(([, value]) =>
    value != null && (!Array.isArray(value) || value.length > 0)));
}

export function combine(item: LibraryItem, server?: Profile | null, sources?: Sources) {
  const { poster: fallback, ...extra } = { ...sources?.tmdb, ...sources?.nfo };
  // WebDAV 的文件名与推断年份只在缺资料时使用；其他服务器以目录与详情为准。
  const info = item.kind === "webdav" ? { ...item, ...extra } : { ...extra, ...item, ...server };
  if (!info.kind || info.kind === "unknown") info.kind = item.kind ?? extra.kind;
  if (!info.people?.length) info.people = extra.people;
  if (!info.genres?.length) info.genres = extra.genres;
  return { ...info, fallback };
}

export function lookupQuery(item: LibraryItem, info: Profile): MetadataQuery {
  const kind = info.kind === "episode" || info.episode != null ? "episode"
    : info.kind === "season" ? "season"
    : info.kind === "series" || info.kind === "show" ? "series" : "movie";
  const child = kind === "episode" || kind === "season";
  let title = child ? info.series : info.title;
  if (!child && item.kind === "webdav" && title === item.title) {
    title = title.replace(/\.[^.]+$/, "");
    if (info.year) title = title.split(String(info.year))[0].replace(/[([\s._-]+$/, "");
    title = title.replace(/[._]+/g, " ").trim();
  }
  return { kind, title, year: child ? info.seriesYear : info.year, tmdbId: info.tmdbId,
    season: info.season, episode: info.episode };
}

export function validQuery(q: MetadataQuery) {
  if ((q.kind === "episode" || q.kind === "season") && q.season == null) return false;
  if (q.kind === "episode" && !q.episode) return false;
  return q.tmdbId != null ? q.tmdbId > 0 && q.tmdbId <= 4294967295
    : !!q.title?.trim() && !!q.year && q.year >= 1888 && q.year <= 2099;
}
