import { fmtTime } from "../api/api";
import type { Detail } from "../api/types";
import type { WatchProgress } from "./store";
import { tr } from "../i18n";

export function detailEpisodeCount(detail: Pick<Detail, "episode_count" | "episodes"> | null | undefined): number {
  if (!detail) return 0;
  const fromList = Array.isArray(detail.episodes)
    ? detail.episodes.reduce((max, ep) => Math.max(max, Number(ep.ep_num) || 0), detail.episodes.length)
    : 0;
  return Math.max(0, Number(detail.episode_count) || 0, fromList);
}

export function isEpisodeFinished(progress: WatchProgress | undefined): boolean {
  return !!progress && progress.dur > 0 && progress.t >= Math.max(1, progress.dur - 3);
}

export function resolveResumeTarget(
  detail: Detail | undefined,
  progress: WatchProgress | undefined,
): { startEp?: number; startTime?: number } {
  if (!progress) return {};
  if (isEpisodeFinished(progress)) {
    const latest = detailEpisodeCount(detail);
    const nextFromList = detail?.episodes
      ?.map(ep => Number(ep.ep_num) || 0)
      .filter(ep => ep > progress.ep)
      .sort((a, b) => a - b)[0];
    const nextEp = nextFromList ?? (latest > progress.ep ? progress.ep + 1 : undefined);
    if (nextEp && nextEp > progress.ep) {
      return { startEp: nextEp, startTime: 0 };
    }
    return { startEp: progress.ep, startTime: 0 };
  }
  return {
    startEp: progress.ep,
    startTime: progress.t >= 1 ? progress.t : undefined,
  };
}

export function formatWatchProgress(
  progress: WatchProgress | undefined,
  latestCount: number,
  isFinished: boolean,
): string | undefined {
  if (!progress) return undefined;
  if (isEpisodeFinished(progress)) {
    if (isFinished && latestCount > 0 && progress.ep >= latestCount) {
      return tr("shared.finishedAllEps", latestCount);
    }
    return tr("shared.finishedEp", progress.ep);
  }
  return progress.t >= 1 ? tr("common.epWithValue", progress.ep, fmtTime(progress.t)) : tr("common.ep", progress.ep);
}

/** Normalized 0..1 watch progress ratio for subtle poster progress bars. */
export function watchProgressRatio(
  progress: WatchProgress | undefined,
  latestCount: number,
  isFinished: boolean,
): number | undefined {
  if (!progress) return undefined;
  if (isEpisodeFinished(progress)) {
    if (latestCount > 1 && (!isFinished || progress.ep < latestCount)) {
      return Math.min(1, Math.max(0.05, progress.ep / latestCount));
    }
    return 1;
  }
  if (progress.dur > 0 && progress.t >= 1) {
    return Math.min(1, Math.max(0.05, progress.t / progress.dur));
  }
  if (latestCount > 1 && progress.ep > 1) {
    return Math.min(0.96, Math.max(0.05, (progress.ep - 1) / latestCount));
  }
  return undefined;
}

/** Episodes still unwatched from the recorded position, regardless of finish state. */
export function unwatchedEpisodeCount(
  detail: Detail,
  progress: WatchProgress | undefined,
): number {
  const latest = detailEpisodeCount(detail);
  if (latest <= 0) return 0;
  return Math.max(0, latest - (progress?.ep ?? 0));
}

export function unwatchedNewEpisodes(
  detail: Detail,
  progress: WatchProgress | undefined,
  knownCount: number | undefined,
): number {
  const latest = detailEpisodeCount(detail);
  if (latest <= 0) return 0;
  const watchedEp = progress?.ep ?? 0;
  if (watchedEp >= latest) return 0;
  if (knownCount !== undefined && knownCount > 0) {
    return Math.max(0, latest - Math.max(knownCount, watchedEp));
  }
  if (progress && !detail.is_finished && (isEpisodeFinished(progress) || progress.t === 0)) {
    return Math.max(0, latest - watchedEp);
  }
  return 0;
}

export type FavoriteWatchFilter = "all" | "watching" | "watched";
export type FavoriteSeriesFilter = "all" | "ongoing" | "finished";
export type FavoriteWatchState = "watching" | "watched";

export function favoriteWatchState(
  detail: Detail,
  progress: WatchProgress | undefined,
): FavoriteWatchState | null {
  const latest = detailEpisodeCount(detail);
  if (latest <= 0) return null;
  return unwatchedEpisodeCount(detail, progress) > 0 ? "watching" : "watched";
}

/**
 * Keep the server/local favorite order (order items were added) for both
 * unfiltered and filtered lists. Detail filters need every detail loaded:
 * unknown entries are omitted rather than guessed. Watch state and release
 * state are independent filters; they intersect rather than replace each other.
 */
export function filterFavoriteVideoIds(
  ids: number[],
  videoCache: Record<number, Detail>,
  watchFilter: FavoriteWatchFilter,
  seriesFilter: FavoriteSeriesFilter,
  watchState?: (id: number, detail: Detail) => FavoriteWatchState | null,
): number[] {
  if (watchFilter === "all" && seriesFilter === "all") return ids;
  return ids.filter(id => {
    const detail = videoCache[id];
    if (!detail) return false;
    const seriesMatches = seriesFilter === "all"
      || (seriesFilter === "finished" ? detail.is_finished : !detail.is_finished);
    if (!seriesMatches) return false;
    if (watchFilter === "all") return true;
    return watchState?.(id, detail) === watchFilter;
  });
}
