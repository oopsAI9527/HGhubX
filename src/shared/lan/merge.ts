import type { TvSyncHistoryItem } from "../api/api";
import { STORAGE_KEYS } from "../storage/storage";
import type { LanSourceLibraryBucket, LanSourceOrgEntry } from "./types";

export const MAX_LAN_HISTORY_ITEMS = 5000;
export const HISTORY_ZERO_GUARD_WINDOW_MS = 300_000;
export const MAX_BLOCKED_TAGS = 200;
export const MAX_PINNED_TAGS = 24;
export const MAX_TAG_LENGTH = 64;
const SOURCE_ALIAS_LIMIT = 40;
const SOURCE_NOTE_LIMIT = 240;
const SOURCE_GROUP_NAME_LIMIT = 32;

const isValidId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function isValidHistoryItem(value: unknown): value is TvSyncHistoryItem {
  const row = value as TvSyncHistoryItem | null | undefined;
  return (
    !!row &&
    typeof row === "object" &&
    isValidId(row.id) &&
    typeof row.ep === "number" &&
    Number.isSafeInteger(row.ep) &&
    row.ep >= 1 &&
    typeof row.t === "number" &&
    Number.isFinite(row.t) &&
    row.t >= 0 &&
    typeof row.dur === "number" &&
    Number.isFinite(row.dur) &&
    row.dur >= 0 &&
    typeof row.at === "number" &&
    Number.isFinite(row.at) &&
    row.at >= 0
  );
}

function dedupeValidIds(list: readonly number[] | undefined | null): number[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of list) {
    if (!isValidId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Merge two history entries for the same `(sourceId, videoId)`.
 *
 * Rules:
 * - Account `t=0` guard: if both refer to the same episode within a 5-minute window
 *   (`Math.abs(incoming.at - local.at) < 300_000`) and one side has `t === 0` while the
 *   other has `t > 0`, preserve the non-zero `(t, dur)` while advancing `at = max`.
 * - Otherwise higher `at` wins; equal `at` breaks ties by higher `ep`, then larger `t`, then larger `dur`.
 */
export function mergeHistoryEntry(
  local: TvSyncHistoryItem,
  incoming: TvSyncHistoryItem,
): TvSyncHistoryItem {
  if (
    incoming.ep === local.ep &&
    Math.abs(incoming.at - local.at) < HISTORY_ZERO_GUARD_WINDOW_MS
  ) {
    if (incoming.t === 0 && local.t > 0) {
      return {
        id: local.id,
        ep: local.ep,
        t: local.t,
        dur: local.dur,
        at: Math.max(local.at, incoming.at),
      };
    }
    if (local.t === 0 && incoming.t > 0) {
      return {
        id: local.id,
        ep: local.ep,
        t: incoming.t,
        dur: incoming.dur,
        at: Math.max(local.at, incoming.at),
      };
    }
  }

  if (incoming.at > local.at) return { ...incoming };
  if (incoming.at < local.at) return { ...local };
  if (incoming.ep > local.ep) return { ...incoming };
  if (incoming.ep < local.ep) return { ...local };
  if (incoming.t > local.t) return { ...incoming };
  if (incoming.t < local.t) return { ...local };
  if (incoming.dur > local.dur) return { ...incoming };
  return { ...local };
}

function historyRowEqual(a: TvSyncHistoryItem, b: TvSyncHistoryItem): boolean {
  return a.id === b.id && a.ep === b.ep && a.t === b.t && a.dur === b.dur && a.at === b.at;
}

export type LanSourceLibraryBucketInput = {
  favoritesKnown?: boolean;
  favs?: readonly number[];
  postFavs?: readonly number[];
  history?: readonly TvSyncHistoryItem[];
};

export type MergedSourceLibraryBucket = {
  bucket: LanSourceLibraryBucket;
  addedFavs: number[];
  addedPostFavs: number[];
  updatedHistory: TvSyncHistoryItem[];
  changed: boolean;
};

/**
 * Safely merge an incoming peer library bucket into a local bucket for the same `sourceId`.
 *
 * Invariants:
 * - Favorites are strictly monotonic (`local ∪ incoming`) ONLY when `incoming.favoritesKnown !== false`.
 * - Local `favoritesKnown` is NEVER flipped to `true` from peer data (Invariant 1).
 * - History merges per `id` using `mergeHistoryEntry`, sorted by `at` desc and capped at 5000.
 */
export function mergeSourceLibraryBucket(
  local: LanSourceLibraryBucket,
  incoming?: LanSourceLibraryBucketInput | null,
): MergedSourceLibraryBucket {
  const localFavs = dedupeValidIds(local.favs);
  const localPostFavs = dedupeValidIds(local.postFavs);

  const localHistMap = new Map<number, TvSyncHistoryItem>();
  for (const row of local.history ?? []) {
    if (!isValidHistoryItem(row)) continue;
    const prev = localHistMap.get(row.id);
    localHistMap.set(row.id, prev ? mergeHistoryEntry(prev, row) : { ...row });
  }

  const favSet = new Set(localFavs);
  const postFavSet = new Set(localPostFavs);
  const addedFavs: number[] = [];
  const addedPostFavs: number[] = [];

  if (incoming && incoming.favoritesKnown !== false) {
    for (const id of incoming.favs ?? []) {
      if (isValidId(id) && !favSet.has(id)) {
        favSet.add(id);
        addedFavs.push(id);
      }
    }
    for (const id of incoming.postFavs ?? []) {
      if (isValidId(id) && !postFavSet.has(id)) {
        postFavSet.add(id);
        addedPostFavs.push(id);
      }
    }
  }

  const mergedHistMap = new Map(localHistMap);
  const updatedHistory: TvSyncHistoryItem[] = [];
  const touchedIds = new Set<number>();

  if (incoming && Array.isArray(incoming.history)) {
    for (const raw of incoming.history) {
      if (!isValidHistoryItem(raw)) continue;
      const current = mergedHistMap.get(raw.id);
      const next = current ? mergeHistoryEntry(current, raw) : { ...raw };
      if (!current || !historyRowEqual(current, next)) {
        mergedHistMap.set(raw.id, next);
        touchedIds.add(raw.id);
      }
    }
  }

  const sortedHistory = [...mergedHistMap.values()]
    .sort((a, b) => b.at - a.at || a.id - b.id)
    .slice(0, MAX_LAN_HISTORY_ITEMS);

  const keptIds = new Set(sortedHistory.map((row) => row.id));
  for (const id of touchedIds) {
    if (!keptIds.has(id)) continue;
    const before = localHistMap.get(id);
    const after = mergedHistMap.get(id)!;
    if (!before || !historyRowEqual(before, after)) {
      updatedHistory.push(after);
    }
  }

  const bucket: LanSourceLibraryBucket = {
    favoritesKnown: local.favoritesKnown,
    favs: [...localFavs, ...addedFavs],
    postFavs: [...localPostFavs, ...addedPostFavs],
    history: sortedHistory,
  };

  return {
    bucket,
    addedFavs,
    addedPostFavs,
    updatedHistory,
    changed: addedFavs.length > 0 || addedPostFavs.length > 0 || updatedHistory.length > 0,
  };
}

/**
 * Merge multiple source-scoped buckets while keeping each `sourceId` strictly isolated.
 * When `installedSourceIds` is provided, incoming buckets for uninstalled sources are ignored.
 */
export function mergeSourceLibraryBucketsMap(
  local: Readonly<Record<string, LanSourceLibraryBucket>>,
  incoming?: Readonly<Record<string, LanSourceLibraryBucketInput>> | null,
  installedSourceIds?: Iterable<string>,
): {
  buckets: Record<string, LanSourceLibraryBucket>;
  perSource: Record<string, MergedSourceLibraryBucket>;
  changed: boolean;
} {
  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const buckets: Record<string, LanSourceLibraryBucket> = {};
  for (const [sid, bucket] of Object.entries(local)) {
    if (!sid.trim()) continue;
    buckets[sid] = {
      favoritesKnown: bucket.favoritesKnown,
      favs: dedupeValidIds(bucket.favs),
      postFavs: dedupeValidIds(bucket.postFavs),
      history: (bucket.history ?? []).filter(isValidHistoryItem).slice(0, MAX_LAN_HISTORY_ITEMS),
    };
  }

  const perSource: Record<string, MergedSourceLibraryBucket> = {};
  let changed = false;

  if (incoming && typeof incoming === "object") {
    for (const [rawId, incBucket] of Object.entries(incoming)) {
      const sid = rawId.trim();
      if (!sid || (allowed && !allowed.has(sid))) continue;
      const base: LanSourceLibraryBucket = buckets[sid] ?? {
        favoritesKnown: true,
        favs: [],
        postFavs: [],
        history: [],
      };
      const merged = mergeSourceLibraryBucket(base, incBucket);
      buckets[sid] = merged.bucket;
      perSource[sid] = merged;
      if (merged.changed) changed = true;
    }
  }

  return { buckets, perSource, changed };
}

const cleanDisplayTag = (value: unknown): string =>
  typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";

const normalizeTagKey = (value: string): string => cleanDisplayTag(value).toLowerCase();

function unionTagList(
  local: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
  max: number,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (list: readonly string[] | undefined) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const display = cleanDisplayTag(raw);
      const key = normalizeTagKey(display);
      if (!display || !key || display.length > MAX_TAG_LENGTH || seen.has(key)) continue;
      seen.add(key);
      out.push(display);
      if (out.length >= max) return;
    }
  };
  push(local);
  if (out.length < max) push(incoming);
  return out;
}

/**
 * Case-insensitive blocked-tag union preserving local order first (`blockedTags <= 200`).
 * Pinned tags are source-scoped objects now and merge in `mergeContentPreferences`;
 * NEVER overwrites local `paused` or `hideUntagged` booleans.
 */
export function mergeContentTagLists<
  T extends { blockedTags: readonly string[] },
>(
  local: T,
  incoming?: {
    blockedTags?: readonly string[];
    paused?: boolean;
    hideUntagged?: boolean;
  } | null,
): T {
  return {
    ...local,
    blockedTags: unionTagList(local.blockedTags, incoming?.blockedTags, MAX_BLOCKED_TAGS),
  };
}

function normalizeOrgAlias(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, SOURCE_ALIAS_LIMIT);
  return trimmed || null;
}

function normalizeOrgGroup(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\s+/g, " ").slice(0, SOURCE_GROUP_NAME_LIMIT);
  return trimmed || null;
}

function normalizeOrgNote(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, SOURCE_NOTE_LIMIT);
  return trimmed || null;
}

function normalizeOrgEntry(entry: LanSourceOrgEntry | null | undefined): LanSourceOrgEntry | null {
  if (!entry || typeof entry !== "object") return null;
  const alias = normalizeOrgAlias(entry.alias);
  const group = normalizeOrgGroup(entry.group);
  const note = normalizeOrgNote(entry.note);
  const pinned = entry.pinned === true;
  if (!alias && !group && !note && !pinned) return null;
  return {
    ...(alias ? { alias } : {}),
    ...(group ? { group } : {}),
    ...(note ? { note } : {}),
    ...(pinned ? { pinned: true } : {}),
  };
}

/**
 * Non-destructive merge of source organization metadata (`alias` / `group` / `note` / `pinned`) per `sourceId`.
 * Local non-empty `alias`/`group`/`note` wins; incoming fills missing fields; `pinned` uses logical OR.
 * When `installedSourceIds` is provided, incoming entries for uninstalled sources are ignored.
 */
export function mergeSourceOrganization(
  local: Readonly<Record<string, LanSourceOrgEntry>>,
  incoming?: Readonly<Record<string, LanSourceOrgEntry>> | null,
  installedSourceIds?: Iterable<string>,
): Record<string, LanSourceOrgEntry> {
  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const result: Record<string, LanSourceOrgEntry> = {};

  for (const [rawId, entry] of Object.entries(local)) {
    const sid = rawId.trim();
    if (!sid) continue;
    const norm = normalizeOrgEntry(entry);
    if (norm) result[sid] = norm;
  }

  if (!incoming || typeof incoming !== "object") return result;

  for (const [rawId, rawIncoming] of Object.entries(incoming)) {
    const sid = rawId.trim();
    if (!sid || (allowed && !allowed.has(sid))) continue;
    const inc = normalizeOrgEntry(rawIncoming);
    if (!inc) continue;
    const cur = result[sid];
    if (!cur) {
      result[sid] = inc;
      continue;
    }
    const alias = cur.alias || inc.alias || undefined;
    const group = cur.group || inc.group || undefined;
    const note = cur.note || inc.note || undefined;
    const pinned = cur.pinned === true || inc.pinned === true;
    const merged: LanSourceOrgEntry = {
      ...(alias ? { alias } : {}),
      ...(group ? { group } : {}),
      ...(note ? { note } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
    if (merged.alias || merged.group || merged.note || merged.pinned) {
      result[sid] = merged;
    }
  }

  return result;
}

type StoredSourceOrgGroup = { id: string; name: string };
type StoredSourceOrgEntry = { pinned: boolean; archived?: boolean; alias?: string; note: string; groupId: string | null };
type StoredSourceOrg = {
  version: 1;
  groups: StoredSourceOrgGroup[];
  entries: Record<string, StoredSourceOrgEntry>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

const groupKey = (name: string) => name.normalize("NFKC").toLowerCase();

function makeGroupId(existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    let hex = "";
    if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
      const words = new Uint32Array(2);
      globalThis.crypto.getRandomValues(words);
      hex = Array.from(words, (w) => w.toString(16).padStart(8, "0")).join("");
    } else {
      hex = `${Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0")}${Date.now().toString(16).slice(-8).padStart(8, "0")}`;
    }
    const id = `group-${hex}`;
    if (!existingIds.has(id)) return id;
  }
  return `group-${Date.now().toString(16).padStart(16, "0").slice(-16)}`;
}

function readStoredSourceOrganization(): StoredSourceOrg | null {
  if (typeof localStorage === "undefined") return null;
  let raw: string | null;
  try {
    raw = localStorage.getItem(STORAGE_KEYS.sourceOrganization);
  } catch {
    return null;
  }
  if (raw === null) return { version: 1, groups: [], entries: {} };
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.groups) || !isRecord(value.entries)) {
      return null;
    }
    const groups: StoredSourceOrgGroup[] = [];
    const ids = new Set<string>();
    for (const g of value.groups as unknown[]) {
      if (
        !isRecord(g) ||
        typeof g.id !== "string" ||
        !/^group-[0-9a-f]{16}$/.test(g.id) ||
        ids.has(g.id) ||
        typeof g.name !== "string" ||
        !g.name.trim() ||
        g.name.length > SOURCE_GROUP_NAME_LIMIT
      ) {
        return null;
      }
      ids.add(g.id);
      groups.push({ id: g.id, name: g.name });
    }
    const entries: Record<string, StoredSourceOrgEntry> = {};
    for (const [id, entry] of Object.entries(value.entries)) {
      const validAlias =
        isRecord(entry) &&
        (entry.alias === undefined || (typeof entry.alias === "string" && entry.alias.length <= SOURCE_ALIAS_LIMIT));
      const validArchived =
        isRecord(entry) &&
        (entry.archived === undefined || typeof entry.archived === "boolean");
      if (
        !id ||
        !isRecord(entry) ||
        !validAlias ||
        !validArchived ||
        typeof entry.pinned !== "boolean" ||
        typeof entry.note !== "string" ||
        entry.note.length > SOURCE_NOTE_LIMIT ||
        !(entry.groupId === null || (typeof entry.groupId === "string" && ids.has(entry.groupId)))
      ) {
        return null;
      }
      const alias = normalizeOrgAlias(entry.alias);
      entries[id] = {
        pinned: entry.pinned,
        ...(entry.archived ? { archived: true } : {}),
        ...(alias ? { alias } : {}),
        note: entry.note,
        groupId: entry.groupId,
      };
    }
    return { version: 1, groups, entries };
  } catch {
    return null;
  }
}

/**
 * Read `hghubx_source_organization_v1` as a wire-friendly `Record<sourceId, LanSourceOrgEntry>`.
 * Returns `{}` on missing/unavailable/corrupt storage without modifying stored data.
 */
export function exportSourceOrganizationMap(
  installedSourceIds?: Iterable<string>,
): Record<string, LanSourceOrgEntry> {
  const stored = readStoredSourceOrganization();
  if (!stored) return {};
  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const groupNameById = new Map(stored.groups.map((g) => [g.id, g.name]));
  const out: Record<string, LanSourceOrgEntry> = {};
  for (const [sid, entry] of Object.entries(stored.entries)) {
    if (allowed && !allowed.has(sid)) continue;
    const group = entry.groupId ? groupNameById.get(entry.groupId) ?? null : null;
    const norm = normalizeOrgEntry({
      alias: entry.alias ?? null,
      group,
      note: entry.note,
      pinned: entry.pinned,
    });
    if (norm) out[sid] = norm;
  }
  return out;
}

/**
 * Non-destructively merge incoming source organization metadata into `hghubx_source_organization_v1`.
 * Preserves existing groups/entries and never overwrites corrupt storage (Invariant 5).
 */
export function applyIncomingSourceOrganization(
  incoming?: Readonly<Record<string, LanSourceOrgEntry>> | null,
  installedSourceIds?: Iterable<string>,
): boolean {
  if (!incoming || typeof incoming !== "object" || !Object.keys(incoming).length) return false;
  const stored = readStoredSourceOrganization();
  if (!stored) return false;

  const groupNameById = new Map(stored.groups.map((g) => [g.id, g.name]));
  const localMap: Record<string, LanSourceOrgEntry> = {};
  for (const [sid, entry] of Object.entries(stored.entries)) {
    const group = entry.groupId ? groupNameById.get(entry.groupId) ?? null : null;
    const norm = normalizeOrgEntry({
      alias: entry.alias ?? null,
      group,
      note: entry.note,
      pinned: entry.pinned,
    });
    if (norm) localMap[sid] = norm;
  }

  const mergedMap = mergeSourceOrganization(localMap, incoming, installedSourceIds);
  const nextGroups = [...stored.groups];
  const groupIdByKey = new Map(nextGroups.map((g) => [groupKey(g.name), g.id]));
  const usedIds = new Set(nextGroups.map((g) => g.id));
  const nextEntries: Record<string, StoredSourceOrgEntry> = {};

  for (const [sid, entry] of Object.entries(mergedMap)) {
    let groupId: string | null = null;
    if (entry.group) {
      const key = groupKey(entry.group);
      const existingId = groupIdByKey.get(key);
      if (existingId) {
        groupId = existingId;
      } else {
        const newId = makeGroupId(usedIds);
        usedIds.add(newId);
        groupIdByKey.set(key, newId);
        nextGroups.push({ id: newId, name: entry.group });
        groupId = newId;
      }
    }
    const alias = normalizeOrgAlias(entry.alias);
    const note = entry.note ?? "";
    const pinned = entry.pinned === true;
    const archived = stored.entries[sid]?.archived === true;
    if (pinned || archived || alias || note || groupId !== null) {
      nextEntries[sid] = {
        pinned,
        ...(archived ? { archived: true } : {}),
        ...(alias ? { alias } : {}),
        note,
        groupId,
      };
    }
  }
  for (const [sid, existing] of Object.entries(stored.entries)) {
    if (!(sid in nextEntries) && existing.archived) {
      nextEntries[sid] = { pinned: false, archived: true, note: "", groupId: null };
    }
  }

  const prevJson = JSON.stringify(stored);
  const nextObj: StoredSourceOrg = { version: 1, groups: nextGroups, entries: nextEntries };
  const nextJson = JSON.stringify(nextObj);
  if (prevJson === nextJson) return false;

  try {
    localStorage.setItem(STORAGE_KEYS.sourceOrganization, nextJson);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("hg:source-org-changed"));
    }
    return true;
  } catch {
    return false;
  }
}
