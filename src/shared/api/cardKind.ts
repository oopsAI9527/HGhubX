import type { InstalledSourceSummary, SourceCapabilities } from "./api";
import type { VideoCard } from "./types";

export type CardContentKind = "video" | "post";

export function resolveCardKind(item?: { kind?: string } | null): CardContentKind {
  return item?.kind === "post" ? "post" : "video";
}

export function isPostCard(item?: { kind?: string } | null): boolean {
  return resolveCardKind(item) === "post";
}

export function cardIdentityKey(item: Pick<VideoCard, "id" | "kind">): string {
  return `${resolveCardKind(item)}:${item.id}`;
}

export function isPostsOnlyCapabilities(caps?: SourceCapabilities | null): boolean {
  return Boolean(
    caps?.posts
    && !caps.home
    && !caps.detail.episodes
    && !caps.playback.hls
    && !caps.playback.mp4
    && !caps.playback.flv,
  );
}

export function shouldDefaultSearchToPosts(
  caps?: SourceCapabilities | null,
  activeSource?: Pick<InstalledSourceSummary, "catalog"> | null,
): boolean {
  if (!caps?.posts) return false;
  if (isPostsOnlyCapabilities(caps)) return true;
  if (caps.home || caps.catalog.rankings || caps.catalog.topics || caps.catalog.authors) return false;
  const channels = activeSource?.catalog?.channels;
  const hasVideoChannel = Array.isArray(channels) && channels.some((ch) => ch.kind !== "post");
  if (caps.catalog.categories && (!channels?.length || hasVideoChannel)) return false;
  return true;
}
