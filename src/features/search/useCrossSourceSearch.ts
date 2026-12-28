import { useCallback, useRef, useState } from "react";
import { api, type InstalledSourceSummary } from "../../shared/api/api";
import { resolveCardKind } from "../../shared/api/cardKind";
import type { Post, VideoCard } from "../../shared/api/types";
import { groupIdsOf, organizationEntry, sourceDisplayName, type SourceOrganization } from "../../shared/model/sourceOrganization";

export type CrossSearchScope = "current" | "frequent" | "pinned" | string;

export type CrossSearchTarget = {
  id: string;
  name: string;
  active: boolean;
};

export type CrossSearchVideoItem = {
  key: string;
  sourceId: string;
  sourceName: string;
  active: boolean;
  video: VideoCard;
};

export type CrossSearchPostItem = {
  key: string;
  sourceId: string;
  sourceName: string;
  active: boolean;
  post: Post;
};

export type CrossSearchSourceStatus = {
  sourceId: string;
  sourceName: string;
  status: "loading" | "done" | "error";
  count: number;
  error: string;
};

type CrossSearchState = {
  keyword: string;
  kind: "video" | "post";
  videos: CrossSearchVideoItem[];
  posts: CrossSearchPostItem[];
  statuses: CrossSearchSourceStatus[];
  loading: boolean;
};

const EMPTY_CROSS_STATE: CrossSearchState = {
  keyword: "",
  kind: "video",
  videos: [],
  posts: [],
  statuses: [],
  loading: false,
};

const MAX_CROSS_SEARCH_SOURCES = 6;
const CROSS_SEARCH_CONCURRENCY = 3;

export function makeCrossSearchKey(sourceId: string, id: number, kind: "video" | "post" = "video"): string {
  return `${sourceId}\u0000${kind}\u0000${id}`;
}

export function resolveCrossSearchTargets(
  scope: CrossSearchScope,
  sources: readonly InstalledSourceSummary[],
  activeSourceId: string | null | undefined,
  organization: SourceOrganization,
  recentIds: readonly string[],
  kind: "video" | "post" = "video",
  max = MAX_CROSS_SEARCH_SOURCES,
): CrossSearchTarget[] {
  if (scope === "current") return [];
  const eligible = sources.filter((src) => {
    if (!src.capabilities.search) return false;
    if (kind === "post" && !src.capabilities.posts) return false;
    if (organizationEntry(organization, src.id).archived && src.id !== activeSourceId) return false;
    return true;
  });
  const byId = new Map(eligible.map((src) => [src.id, src]));
  const picked: CrossSearchTarget[] = [];
  const seen = new Set<string>();
  const add = (src: InstalledSourceSummary | undefined) => {
    if (!src || seen.has(src.id) || picked.length >= max) return;
    seen.add(src.id);
    picked.push({
      id: src.id,
      name: sourceDisplayName(src, organization),
      active: src.id === activeSourceId,
    });
  };

  if (scope === "pinned") {
    for (const src of eligible) {
      if (organizationEntry(organization, src.id).pinned) add(src);
    }
    return picked;
  }
  if (scope.startsWith("group-")) {
    for (const src of eligible) {
      if (groupIdsOf(organizationEntry(organization, src.id)).includes(scope)) add(src);
    }
    return picked;
  }
  // "frequent": active first, then pinned, then MRU recent, then remaining non-archived.
  if (activeSourceId) add(byId.get(activeSourceId));
  for (const src of eligible) {
    if (organizationEntry(organization, src.id).pinned) add(src);
  }
  for (const id of recentIds) {
    add(byId.get(id));
  }
  for (const src of eligible) add(src);
  return picked;
}

export function useCrossSourceSearch() {
  const [state, setState] = useState<CrossSearchState>(EMPTY_CROSS_STATE);
  const seqRef = useRef(0);
  const targetsRef = useRef<CrossSearchTarget[]>([]);
  const queryRef = useRef<{ keyword: string; kind: "video" | "post" }>({ keyword: "", kind: "video" });

  const clear = useCallback(() => {
    seqRef.current += 1;
    targetsRef.current = [];
    setState(EMPTY_CROSS_STATE);
  }, []);

  const fetchOne = useCallback(async (
    seq: number,
    target: CrossSearchTarget,
    keyword: string,
    kind: "video" | "post",
  ) => {
    try {
      const res = kind === "post"
        ? await api.sourceSearch<Post>(target.id, keyword, 1, 20, "post")
        : await api.sourceSearch<VideoCard>(target.id, keyword, 1, 20, "video");
      if (seqRef.current !== seq) return;
      const rawItems = Array.isArray(res?.items) ? res.items : [];
      const seen = new Set<string>();
      setState((prev) => {
        if (seqRef.current !== seq) return prev;
        const statuses = prev.statuses.map((row) =>
          row.sourceId === target.id
            ? { ...row, status: "done" as const, count: rawItems.length, error: "" }
            : row,
        );
        if (kind === "post") {
          const filtered = prev.posts.filter((item) => item.sourceId !== target.id);
          const added: CrossSearchPostItem[] = [];
          for (const item of rawItems as Post[]) {
            const dedupKey = `post:${item?.id}`;
            if (!item || !Number.isSafeInteger(item.id) || seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            added.push({
              key: makeCrossSearchKey(target.id, item.id, "post"),
              sourceId: target.id,
              sourceName: target.name,
              active: target.active,
              post: item,
            });
          }
          return {
            ...prev,
            posts: [...filtered, ...added],
            statuses,
            loading: statuses.some((row) => row.status === "loading"),
          };
        }
        const filtered = prev.videos.filter((item) => item.sourceId !== target.id);
        const added: CrossSearchVideoItem[] = [];
        for (const item of rawItems as VideoCard[]) {
          const itemKind = resolveCardKind(item);
          const dedupKey = `${itemKind}:${item?.id}`;
          if (!item || !Number.isSafeInteger(item.id) || seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          added.push({
            key: makeCrossSearchKey(target.id, item.id, itemKind),
            sourceId: target.id,
            sourceName: target.name,
            active: target.active,
            video: item,
          });
        }
        return {
          ...prev,
          videos: [...filtered, ...added],
          statuses,
          loading: statuses.some((row) => row.status === "loading"),
        };
      });
    } catch (error) {
      if (seqRef.current !== seq) return;
      const message = error instanceof Error ? error.message : String(error || "");
      setState((prev) => {
        if (seqRef.current !== seq) return prev;
        const statuses = prev.statuses.map((row) =>
          row.sourceId === target.id
            ? { ...row, status: "error" as const, count: 0, error: message }
            : row,
        );
        return {
          ...prev,
          statuses,
          loading: statuses.some((row) => row.status === "loading"),
        };
      });
    }
  }, []);

  const search = useCallback((keyword: string, kind: "video" | "post", targets: readonly CrossSearchTarget[]) => {
    const trimmed = keyword.trim();
    const seq = ++seqRef.current;
    if (!trimmed || !targets.length) {
      targetsRef.current = [];
      setState(EMPTY_CROSS_STATE);
      return;
    }
    targetsRef.current = [...targets];
    queryRef.current = { keyword: trimmed, kind };
    setState({
      keyword: trimmed,
      kind,
      videos: [],
      posts: [],
      statuses: targets.map((t) => ({
        sourceId: t.id,
        sourceName: t.name,
        status: "loading",
        count: 0,
        error: "",
      })),
      loading: true,
    });
    const queue = [...targets];
    const workerCount = Math.min(CROSS_SEARCH_CONCURRENCY, queue.length);
    for (let i = 0; i < workerCount; i++) {
      void (async () => {
        while (seqRef.current === seq && queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          await fetchOne(seq, next, trimmed, kind);
        }
      })();
    }
  }, [fetchOne]);

  const retrySource = useCallback((sourceId: string) => {
    const target = targetsRef.current.find((t) => t.id === sourceId);
    const { keyword, kind } = queryRef.current;
    if (!target || !keyword) return;
    const seq = seqRef.current;
    setState((prev) => {
      if (seqRef.current !== seq) return prev;
      const statuses = prev.statuses.map((row) =>
        row.sourceId === sourceId ? { ...row, status: "loading" as const, error: "" } : row,
      );
      return { ...prev, statuses, loading: true };
    });
    void fetchOne(seq, target, keyword, kind);
  }, [fetchOne]);

  return { state, search, retrySource, clear };
}
