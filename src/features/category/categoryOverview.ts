import type { CatalogShortcut } from "../../shared/api/api";
import { cardIdentityKey } from "../../shared/api/cardKind";
import type { SourceCategory, VideoCard } from "../../shared/api/types";

/** Merge runtime categories directly into the top shortcut strip when total distinct categories stay compact. */
export const INLINE_CATEGORY_LIMIT = 8;
export const MAX_HERO_SLIDES = 7;
export const MIN_HERO_SLIDES = 3;
export const MIN_SHELF_REMAINING = 4;

export type CategoryLinkEntry = {
  id: string;
  label: string;
  icon?: string;
  fromRuntime?: boolean;
};

export type CategoryOverviewChannel = {
  id: string;
  label: string;
  kind: "video" | "post" | "feed";
  iconName?: string;
};

export type CategoryOverviewPreview = {
  loading: boolean;
  error?: string;
  videos?: VideoCard[];
};

export type CategoryHeroSlide = {
  video: VideoCard;
  channelId: string;
  channelLabel: string;
  channelVideos: VideoCard[];
};

export type MergedCategoryEntries = {
  inlineCategories: CategoryLinkEntry[];
  overflowCategories: SourceCategory[];
};

export type CrossChannelHeroResult = {
  slides: CategoryHeroSlide[];
  multiChannel: boolean;
  pickedKeysByChannel: ReadonlyMap<string, ReadonlySet<string>>;
};

const EMPTY_PICKED_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map();

function normalizeCategoryKey(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Deduplicate manifest shortcuts against runtime `api.categories()` by normalized id or label.
 * When the combined distinct count fits within `INLINE_CATEGORY_LIMIT`, fold the extra runtime
 * categories into the single top shortcut strip and omit the redundant "all categories" block;
 * otherwise keep shortcuts inline and show only non-duplicate overflow categories below.
 */
export function mergeCategoryEntries(
  declaredShortcuts: readonly CatalogShortcut[],
  runtimeCategories: readonly SourceCategory[] | null,
  channels: readonly CategoryOverviewChannel[],
): MergedCategoryEntries {
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  const baseShortcuts: CategoryLinkEntry[] = [];

  for (const sc of declaredShortcuts) {
    const id = sc.id.trim();
    const label = sc.label.trim();
    const normId = normalizeCategoryKey(id);
    const normLabel = normalizeCategoryKey(label);
    if (!normId || !normLabel || seenIds.has(normId) || seenLabels.has(normLabel)) continue;
    seenIds.add(normId);
    seenLabels.add(normLabel);
    baseShortcuts.push({ id, label, icon: sc.icon });
  }

  const channelIconById = new Map<string, string>();
  const channelIconByLabel = new Map<string, string>();
  for (const ch of channels) {
    if (!ch.iconName) continue;
    const normId = normalizeCategoryKey(ch.id);
    const normLabel = normalizeCategoryKey(ch.label);
    if (normId && !channelIconById.has(normId)) channelIconById.set(normId, ch.iconName);
    if (normLabel && !channelIconByLabel.has(normLabel)) channelIconByLabel.set(normLabel, ch.iconName);
  }

  const extraRuntime: SourceCategory[] = [];
  for (const item of runtimeCategories ?? []) {
    const id = item.id.trim();
    const name = item.name.trim();
    const normId = normalizeCategoryKey(id);
    const normLabel = normalizeCategoryKey(name);
    if (!normId || !normLabel || seenIds.has(normId) || seenLabels.has(normLabel)) continue;
    seenIds.add(normId);
    seenLabels.add(normLabel);
    extraRuntime.push({ id, name });
  }

  if (baseShortcuts.length + extraRuntime.length <= INLINE_CATEGORY_LIMIT) {
    const folded: CategoryLinkEntry[] = extraRuntime.map((item) => {
      const normId = normalizeCategoryKey(item.id);
      const normLabel = normalizeCategoryKey(item.name);
      return {
        id: item.id,
        label: item.name,
        icon: channelIconById.get(normId) ?? channelIconByLabel.get(normLabel),
        fromRuntime: true,
      };
    });
    return {
      inlineCategories: [...baseShortcuts, ...folded],
      overflowCategories: [],
    };
  }

  return {
    inlineCategories: baseShortcuts,
    overflowCategories: extraRuntime,
  };
}

/**
 * Build a cross-channel round-robin hero spotlight from already-loaded video/feed channel previews,
 * plus per-channel exclusion sets for shelves that still keep at least `MIN_SHELF_REMAINING` cards.
 */
export function buildCrossChannelHero({
  channels,
  getPreview,
  isChannelQueued,
  paused,
  isBlocked,
}: {
  channels: readonly CategoryOverviewChannel[];
  getPreview: (channelId: string) => CategoryOverviewPreview | undefined;
  isChannelQueued?: (channelId: string) => boolean;
  paused: boolean;
  isBlocked: (video: VideoCard) => boolean;
}): CrossChannelHeroResult {
  const videoChannels = channels.filter((ch) => ch.kind === "video" || ch.kind === "feed");
  if (!videoChannels.length) {
    return { slides: [], multiChannel: false, pickedKeysByChannel: EMPTY_PICKED_MAP };
  }

  const pools: {
    channelId: string;
    channelLabel: string;
    allowedVideos: VideoCard[];
  }[] = [];

  for (const ch of videoChannels) {
    const raw = getPreview(ch.id)?.videos;
    if (!raw?.length) continue;
    const allowedVideos = raw.filter((v) => !isBlocked(v));
    if (!allowedVideos.length) continue;
    pools.push({
      channelId: ch.id,
      channelLabel: ch.label,
      allowedVideos,
    });
  }

  if (!pools.length) {
    return { slides: [], multiChannel: false, pickedKeysByChannel: EMPTY_PICKED_MAP };
  }

  const loadedIds = new Set(pools.map((p) => p.channelId));
  const pendingChannelCount = paused
    ? 0
    : videoChannels.slice(0, MAX_HERO_SLIDES).filter((ch) => {
        if (loadedIds.has(ch.id)) return false;
        const preview = getPreview(ch.id);
        if (preview?.loading === true) return true;
        return preview === undefined && Boolean(isChannelQueued?.(ch.id));
      }).length;

  const activeChannelCount = Math.min(MAX_HERO_SLIDES, Math.max(1, pools.length + pendingChannelCount));
  const perChannelCap = Math.max(1, Math.ceil(MAX_HERO_SLIDES / activeChannelCount));

  const slides: CategoryHeroSlide[] = [];
  const seenHeroKeys = new Set<string>();
  const pickedByChannel = new Map<string, Set<string>>();

  const pickRoundRobin = (maxPerChannel: number) => {
    const cursor = pools.map(() => 0);
    const takenCount = pools.map((pool) => pickedByChannel.get(pool.channelId)?.size ?? 0);
    let progressed = true;
    while (slides.length < MAX_HERO_SLIDES && progressed) {
      progressed = false;
      for (let i = 0; i < pools.length && slides.length < MAX_HERO_SLIDES; i += 1) {
        const pool = pools[i];
        if (takenCount[i] >= maxPerChannel) continue;
        while (cursor[i] < pool.allowedVideos.length) {
          const video = pool.allowedVideos[cursor[i]];
          cursor[i] += 1;
          const key = cardIdentityKey(video);
          if (seenHeroKeys.has(key)) continue;
          seenHeroKeys.add(key);
          takenCount[i] += 1;
          let channelSet = pickedByChannel.get(pool.channelId);
          if (!channelSet) {
            channelSet = new Set<string>();
            pickedByChannel.set(pool.channelId, channelSet);
          }
          channelSet.add(key);
          slides.push({
            video,
            channelId: pool.channelId,
            channelLabel: pool.channelLabel,
            channelVideos: pool.allowedVideos,
          });
          progressed = true;
          break;
        }
      }
    }
  };

  pickRoundRobin(perChannelCap);

  // If no other channels are pending and capped selection yielded < 3 slides (e.g., sparse channels),
  // top up from remaining loaded videos without per-channel cap before deciding whether to hide.
  if (slides.length < MIN_HERO_SLIDES && pendingChannelCount === 0 && perChannelCap < MAX_HERO_SLIDES) {
    pickRoundRobin(MAX_HERO_SLIDES);
  }

  if (slides.length < MIN_HERO_SLIDES) {
    return { slides: [], multiChannel: false, pickedKeysByChannel: EMPTY_PICKED_MAP };
  }

  const distinctChannels = new Set(slides.map((s) => s.channelId));
  const multiChannel = distinctChannels.size >= 2;

  const pickedKeysByChannel = new Map<string, ReadonlySet<string>>();
  for (const pool of pools) {
    const overlapKeys = new Set<string>();
    for (const v of pool.allowedVideos) {
      const key = cardIdentityKey(v);
      if (seenHeroKeys.has(key)) overlapKeys.add(key);
    }
    if (overlapKeys.size > 0 && pool.allowedVideos.length - overlapKeys.size >= MIN_SHELF_REMAINING) {
      pickedKeysByChannel.set(pool.channelId, overlapKeys);
      continue;
    }
    const directPicked = pickedByChannel.get(pool.channelId);
    if (directPicked?.size && pool.allowedVideos.length - directPicked.size >= MIN_SHELF_REMAINING) {
      pickedKeysByChannel.set(pool.channelId, directPicked);
    }
  }

  return { slides, multiChannel, pickedKeysByChannel };
}
