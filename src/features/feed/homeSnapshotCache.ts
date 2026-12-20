import type { VideoCard } from "../../shared/api/types";

export type HomeSnapshot = {
  items: VideoCard[];
  done: boolean;
  lastFirstPage: number;
  feedDeck: number[];
  feedVisited: number[];
  savedAt: number;
};

const MAX_HOME_SNAPSHOTS = 4;
const HOME_SNAPSHOT_TTL_MS = 5 * 60_000;
const cache = new Map<string, HomeSnapshot>();
let listenerBound = false;

function bindClearListener(): void {
  if (listenerBound || typeof window === "undefined") return;
  listenerBound = true;
  window.addEventListener("hg:home-cache-clear", () => cache.clear());
}

export function readHomeSnapshot(key: string): HomeSnapshot | null {
  bindClearListener();
  if (!key) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.savedAt > HOME_SNAPSHOT_TTL_MS) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function writeHomeSnapshot(key: string, snap: HomeSnapshot): void {
  bindClearListener();
  if (!key || !snap.items.length) return;
  cache.delete(key);
  cache.set(key, snap);
  while (cache.size > MAX_HOME_SNAPSHOTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function deleteHomeSnapshot(key: string): void {
  if (!key) return;
  cache.delete(key);
}

export function clearHomeSnapshots(): void {
  cache.clear();
}
