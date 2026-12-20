import { invoke } from "@tauri-apps/api/core";
import { tr } from "../shared/i18n";
import { isValidHistoryItem, MAX_LAN_HISTORY_ITEMS, mergeHistoryEntry, type LanSourceLibraryBucketInput } from "../shared/lan/merge";
import type { LanSourceLibraryBucket } from "../shared/lan/types";
import { contentKey, metadataOnly, needsLibraryMetadata, type PendingMigrationIdentity, type TvContent, type TvLibraryEntry, type TvProgress } from "./model";

const DATABASE = "hghubx-tv-library-v1";
const MIGRATION_KEY = "legacy-library-v1";
const LEGACY_SOURCE_CLAIM_KEY = "legacy-source-claim-v1";
const SOURCE_KEY_PREFIX = "src:";
// Read-only legacy keys: importing storage.ts/accountData.ts would run or bundle
// ordinary-edition migration/account behavior in the TV entry point.
const GUEST_KEYS = ["hghubx_app_v1", "hghub_app_v1"];
const ACCOUNT_KEY = "hghubx_accounts_v1";
export type LibraryChangeReason = "progress" | "content" | "favorite" | "hydrate";
export type LibraryChange =
  | { kind: "reload" }
  | { kind: "upsert"; sourceId: string | null; entry: TvLibraryEntry; reason: LibraryChangeReason };

const listeners = new Set<(change: LibraryChange) => void>();
const claimedSources = new Set<string>();
const claimingSources = new Map<string, Promise<void>>();
let dbEpoch = 0;
let opening: Promise<IDBDatabase> | undefined;
let activeSourceId: string | null = null;

export function setLibrarySource(sourceId: string | null): void {
  const next = sourceId?.trim() || null;
  if (activeSourceId === next) return;
  activeSourceId = next;
}

function resolveSourceId(override?: string | null): string | null {
  if (override !== undefined) return override?.trim() || null;
  return activeSourceId;
}

function storageKey(sourceId: string | null, itemKey: string): string {
  return sourceId ? `${SOURCE_KEY_PREFIX}${sourceId}::${itemKey}` : itemKey;
}

function extractItemKey(rawKey: string, sourceId: string | null): string | null {
  if (!sourceId) return rawKey.startsWith(SOURCE_KEY_PREFIX) ? null : rawKey;
  const prefix = `${SOURCE_KEY_PREFIX}${sourceId}::`;
  return rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : null;
}

function parseStorageKey(rawKey: string): { sourceId: string | null; itemKey: string } | null {
  if (!rawKey) return null;
  if (!rawKey.startsWith(SOURCE_KEY_PREFIX)) {
    return { sourceId: null, itemKey: rawKey };
  }
  const sep = rawKey.indexOf("::", SOURCE_KEY_PREFIX.length);
  if (sep <= SOURCE_KEY_PREFIX.length) return null;
  const sourceId = rawKey.slice(SOURCE_KEY_PREFIX.length, sep).trim();
  const itemKey = rawKey.slice(sep + 2);
  return sourceId && itemKey ? { sourceId, itemKey } : null;
}

async function claimLegacyUnscopedRows(db: IDBDatabase, sourceId: string): Promise<void> {
  if (claimedSources.has(sourceId)) return;
  const inflight = claimingSources.get(sourceId);
  if (inflight) {
    await inflight;
    return;
  }
  const epoch = dbEpoch;
  const task = (async () => {
    const transaction = db.transaction(["library", "meta"], "readwrite");
    const completed = done(transaction);
    const meta = transaction.objectStore("meta");
    const store = transaction.objectStore("library");
    let failure: unknown;
    const check = meta.get(LEGACY_SOURCE_CLAIM_KEY);
    check.onsuccess = () => {
      if (check.result?.claimed === true) return;
      const allReq = store.getAll();
      allReq.onsuccess = () => {
        try {
          const rows = (allReq.result as TvLibraryEntry[]) || [];
          const byKey = new Map(rows.map(row => [row.key, row]));
          for (const row of rows) {
            if (row.key.startsWith(SOURCE_KEY_PREFIX)) continue;
            const targetKey = storageKey(sourceId, row.key);
            const existing = byKey.get(targetKey);
            const progress = existing?.progress && (!row.progress || existing.progress.updatedAt >= row.progress.updatedAt)
              ? existing.progress
              : row.progress;
            store.put({
              key: targetKey,
              content: existing?.content ?? row.content,
              favorite: row.favorite || existing?.favorite === true,
              ...(progress ? { progress: { ...progress, key: row.key } } : {}),
            });
            store.delete(row.key);
          }
          meta.put({ claimed: true, sourceId, claimedAt: Date.now() }, LEGACY_SOURCE_CLAIM_KEY);
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
    };
    try { await completed; } catch (error) { throw failure ?? error; }
    if (epoch === dbEpoch) claimedSources.add(sourceId);
  })();
  claimingSources.set(sourceId, task);
  try {
    await task;
  } finally {
    if (claimingSources.get(sourceId) === task) claimingSources.delete(sourceId);
  }
}

export function subscribeLibrary(listener: (change: LibraryChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function changed(event: LibraryChange = { kind: "reload" }) {
  listeners.forEach(listener => listener(event));
}

function database(): Promise<IDBDatabase> {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("library", { keyPath: "key" });
        db.createObjectStore("meta");
      };
      request.onerror = () => reject(request.error ?? new Error(tr("tv.failedToOpenTvLibraryStorage")));
      request.onblocked = () => reject(new Error(tr("tv.tvLibraryStorageIsLockedBy")));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          opening = undefined;
          dbEpoch++;
          claimedSources.clear();
          claimingSources.clear();
        };
        resolve(db);
      };
    }).catch(error => { opening = undefined; throw error; });
  }
  return opening;
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error(tr("tv.failedToSaveTvLibraryChanges")));
    transaction.onerror = () => { /* Abort reports the final transaction outcome. */ };
  });
}
const validId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
type LegacyData = { favs?: unknown; postFavs?: unknown; history?: unknown };

function readLegacy(key: string): unknown {
  const raw = localStorage.getItem(key); // Storage-denied is a migration failure, not empty data.
  if (raw === null) return undefined;
  try { return JSON.parse(raw); }
  catch { throw new Error(tr("tv.failedToReadLegacyLibraryOriginal")); }
}
function legacyObject(raw: unknown): LegacyData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(tr("tv.invalidLegacyLibraryFormatOriginalData"));
  return raw as LegacyData;
}
function legacyContent(kind: "video" | "post", id: number): TvContent {
  return { kind, id, title: "", cover: "", tags: [], hot: 0, metadataState: "missing" };
}

function collectLegacy(identity?: PendingMigrationIdentity | null): TvLibraryEntry[] {
  const sources: LegacyData[] = [];
  for (const key of GUEST_KEYS) {
    const guest = readLegacy(key);
    if (guest !== undefined) { sources.push(legacyObject(guest)); break; }
  }
  if (identity) {
    if (!validId(identity.user_id) || typeof identity.origin !== "string" || !identity.origin) throw new Error(tr("tv.invalidMigrationIdentity"));
    const saved = readLegacy(ACCOUNT_KEY) as { version?: unknown; accounts?: unknown } | undefined;
    if (saved !== undefined) {
      if (!saved || saved.version !== 1 || !saved.accounts || typeof saved.accounts !== "object" || Array.isArray(saved.accounts)) {
        throw new Error(tr("tv.invalidLegacyAccountLibraryFormat"));
      }
      // Never iterate across accounts or infer an identity from the selected line.
      const selected = (saved.accounts as Record<string, unknown>)[JSON.stringify([identity.origin, identity.user_id])];
      if (selected !== undefined) sources.push(legacyObject(selected));
    }
  }
  const entries = new Map<string, TvLibraryEntry>();
  const entry = (kind: "video" | "post", id: number) => {
    const content = legacyContent(kind, id), key = contentKey(content);
    let row = entries.get(key);
    if (!row) { row = { key, content, favorite: false }; entries.set(key, row); }
    return row;
  };
  for (const source of sources) {
    for (const [field, kind] of [["favs", "video"], ["postFavs", "post"]] as const) {
      const ids = source[field];
      if (ids !== undefined && !Array.isArray(ids)) throw new Error(tr("tv.invalidLegacyFavoritesFormatOriginal"));
      for (const id of (ids as unknown[] | undefined) ?? []) if (validId(id)) entry(kind, id).favorite = true;
    }
    if (source.history !== undefined && !Array.isArray(source.history)) throw new Error(tr("tv.invalidLegacyHistoryFormatOriginalData"));
    for (const [position, value] of ((source.history as unknown[] | undefined) ?? []).entries()) {
      const raw = typeof value === "number" ? { id: value, ep: 1, t: 0, dur: 0, at: 0 } : value as Record<string, unknown> | null;
      if (!raw || !validId(raw.id)) continue;
      const ep = Number(raw.ep) || 1, seconds = Number(raw.t) || 0, duration = Number(raw.dur) || 0;
      const updatedAt = Number(raw.at) || 0;
      if (!Number.isSafeInteger(ep) || ep < 1 || !Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(duration) || duration < 0 || !Number.isFinite(updatedAt) || updatedAt < 0) continue;
      const row = entry("video", raw.id);
      const progress: TvProgress = { key: row.key, content: row.content, part: String(ep), seconds, duration,
        // Very old id-only history has no timestamp. Preserve its list order
        // without inventing a recent timestamp that defeats a real account row.
        updatedAt: updatedAt || Math.max(0, 1 - position / 1_000_000) };
      if (!row.progress || row.progress.updatedAt < progress.updatedAt) row.progress = progress;
    }
  }
  return [...entries.values()];
}

/** Atomic library+marker commit. Failure or interruption keeps import retryable. */
export async function initializeLibrary(identity?: PendingMigrationIdentity | null): Promise<void> {
  const db = await database();
  const transaction = db.transaction(["library", "meta"], "readwrite");
  const completed = done(transaction);
  let failure: unknown;
  const meta = transaction.objectStore("meta"), library = transaction.objectStore("library");
  const check = meta.get(MIGRATION_KEY);
  check.onsuccess = () => {
    if (check.result?.complete === true) return;
    try {
      const imported = collectLegacy(identity);
      for (const row of imported) {
        const read = library.get(row.key);
        read.onsuccess = () => {
          try {
            const old = read.result as TvLibraryEntry | undefined;
            const progress = old?.progress && (!row.progress || old.progress.updatedAt >= row.progress.updatedAt) ? old.progress : row.progress;
            library.put({ ...row, content: old?.content ?? row.content, favorite: row.favorite || old?.favorite === true,
              ...(progress ? { progress } : {}) });
          } catch (error) { failure = error; transaction.abort(); }
        };
      }
      meta.put({ complete: true, completedAt: Date.now() }, MIGRATION_KEY);
    } catch (error) { failure = error; transaction.abort(); }
  };
  try { await completed; } catch (error) { throw failure ?? error; }
  dbEpoch++;
  claimedSources.clear();
  claimingSources.clear();
  changed();
  // An interrupted acknowledgement retries this IPC, never the completed import.
  try {
    await invoke("tv_migration_complete", { identity: identity ?? null });
  } catch (error) {
    // 跨包迁移后端未移植：命令缺失时本地片库照常可用，移植后此路径自动生效。
    // Tauri 2.12.5 对未注册命令固定 reject "Command tv_migration_complete not found"
    // （tauri src/webview/mod.rs）；仅豁免这一种错误，其余 IPC 失败照常抛出保持可重试。
    if (String(error) !== "Command tv_migration_complete not found") throw error;
  }
}

export async function listLibrary(sourceIdOverride?: string | null): Promise<TvLibraryEntry[]> {
  const sid = resolveSourceId(sourceIdOverride);
  const db = await database();
  if (sid) await claimLegacyUnscopedRows(db, sid);
  const transaction = db.transaction("library", "readonly");
  const completed = done(transaction);
  const request = transaction.objectStore("library").getAll();
  await completed;
  const normalized: TvLibraryEntry[] = [];
  for (const row of request.result as TvLibraryEntry[]) {
    const itemKey = extractItemKey(row.key, sid);
    if (!itemKey || (!row.favorite && !row.progress)) continue;
    normalized.push({
      ...row,
      key: itemKey,
      ...(row.progress ? { progress: { ...row.progress, key: itemKey } } : {}),
    });
  }
  return normalized
    .sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0) || a.key.localeCompare(b.key));
}

async function update(
  content: TvContent,
  mutate: (current: TvLibraryEntry) => TvLibraryEntry,
  reason: LibraryChangeReason,
  sourceIdOverride?: string | null,
): Promise<void> {
  const sid = resolveSourceId(sourceIdOverride);
  const clean = metadataOnly(content), itemKey = contentKey(clean), key = storageKey(sid, itemKey);
  const db = await database();
  if (sid) await claimLegacyUnscopedRows(db, sid);
  const transaction = db.transaction("library", "readwrite");
  const completed = done(transaction), store = transaction.objectStore("library");
  let failure: unknown;
  let committed: TvLibraryEntry | undefined;
  const request = store.get(key);
  request.onsuccess = () => {
    try {
      const previous = request.result as TvLibraryEntry | undefined;
      const current: TvLibraryEntry = {
        ...(previous ?? { key: itemKey, favorite: false }),
        key: itemKey,
        content: clean,
      };
      const next = mutate(current);
      const normalizedProgress = next.progress ? { ...next.progress, key: itemKey } : undefined;
      committed = {
        ...next,
        key: itemKey,
        ...(normalizedProgress ? { progress: normalizedProgress } : {}),
      };
      store.put({
        ...committed,
        key,
      });
    } catch (error) { failure = error; transaction.abort(); }
  };
  try { await completed; } catch (error) { throw failure ?? error; }
  if (committed) changed({ kind: "upsert", sourceId: sid, entry: committed, reason });
}

export const saveContent = (content: TvContent): Promise<void> => update(
  content,
  current => ({ ...current, ...(current.progress ? { progress: { ...current.progress, content: metadataOnly(content) } } : {}) }),
  "content",
);

/** Refresh only the metadata of a still-existing unresolved library record.
 * Read inside this transaction: a late response must not recreate cleared
 * history/favorites, overwrite newer details, or rewind a playback position.
 */
export async function hydrateLibraryContent(content: TvContent, isCurrent: () => boolean): Promise<boolean> {
  const sid = activeSourceId;
  if (!isCurrent()) return false;
  const clean = metadataOnly({ ...content, metadataState: "ready" }), itemKey = contentKey(clean), key = storageKey(sid, itemKey);
  const db = await database();
  if (!isCurrent() || activeSourceId !== sid) return false;
  const transaction = db.transaction("library", "readwrite"), completed = done(transaction);
  const store = transaction.objectStore("library"), request = store.get(key);
  let committed: TvLibraryEntry | undefined;
  request.onsuccess = () => {
    const existing = request.result as TvLibraryEntry | undefined;
    if (!isCurrent() || activeSourceId !== sid || !existing || (!existing.favorite && !existing.progress) || !needsLibraryMetadata(existing.content)) return;
    const normalizedProgress = existing.progress ? { ...existing.progress, key: itemKey, content: clean } : undefined;
    committed = {
      ...existing,
      key: itemKey,
      content: clean,
      ...(normalizedProgress ? { progress: normalizedProgress } : {}),
    };
    store.put({ ...committed, key });
  };
  await completed;
  if (committed) changed({ kind: "upsert", sourceId: sid, entry: committed, reason: "hydrate" });
  return Boolean(committed);
}
export type TvCrossSourceLibraryEntry = TvLibraryEntry & { sourceId: string | null };

/**
 * List favorites across all installed sources from IndexedDB without modifying active-source `listLibrary()`.
 */
export async function listAllSourceFavorites(
  installedSourceIds?: Iterable<string>,
): Promise<TvCrossSourceLibraryEntry[]> {
  const db = await database();
  if (activeSourceId) await claimLegacyUnscopedRows(db, activeSourceId);
  const transaction = db.transaction("library", "readonly");
  const completed = done(transaction);
  const request = transaction.objectStore("library").getAll();
  await completed;

  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const rows: TvCrossSourceLibraryEntry[] = [];
  for (const raw of (request.result as TvLibraryEntry[]) || []) {
    if (!raw || !raw.favorite) continue;
    const parsed = parseStorageKey(raw.key);
    if (!parsed) continue;
    const sid = parsed.sourceId ?? activeSourceId;
    if (allowed && (!sid || !allowed.has(sid))) continue;
    rows.push({
      ...raw,
      sourceId: sid,
      key: parsed.itemKey,
      ...(raw.progress ? { progress: { ...raw.progress, key: parsed.itemKey } } : {}),
    });
  }
  return rows.sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0) || a.key.localeCompare(b.key));
}

export async function hydrateLibraryContentForSource(
  sourceId: string | null,
  content: TvContent,
  isCurrent: () => boolean,
): Promise<boolean> {
  const sid = resolveSourceId(sourceId);
  if (!isCurrent()) return false;
  const clean = metadataOnly({ ...content, metadataState: "ready" }), itemKey = contentKey(clean), key = storageKey(sid, itemKey);
  const db = await database();
  if (!isCurrent()) return false;
  const transaction = db.transaction("library", "readwrite"), completed = done(transaction);
  const store = transaction.objectStore("library"), request = store.get(key);
  let committed: TvLibraryEntry | undefined;
  request.onsuccess = () => {
    const existing = request.result as TvLibraryEntry | undefined;
    if (!isCurrent() || !existing || (!existing.favorite && !existing.progress) || !needsLibraryMetadata(existing.content)) return;
    const normalizedProgress = existing.progress ? { ...existing.progress, key: itemKey, content: clean } : undefined;
    committed = {
      ...existing,
      key: itemKey,
      content: clean,
      ...(normalizedProgress ? { progress: normalizedProgress } : {}),
    };
    store.put({ ...committed, key });
  };
  await completed;
  if (committed) changed({ kind: "upsert", sourceId: sid, entry: committed, reason: "hydrate" });
  return Boolean(committed);
}

export const setFavorite = (content: TvContent, favorite: boolean): Promise<void> => update(
  content,
  current => ({ ...current, favorite }),
  "favorite",
);

export function saveProgress(content: TvContent, progress: TvProgress): Promise<void> {
  const key = contentKey(content);
  if (progress.key !== key || contentKey(progress.content) !== key || typeof progress.part !== "string" || !progress.part
    || !Number.isFinite(progress.seconds) || progress.seconds < 0 || !Number.isFinite(progress.duration) || progress.duration < 0
    || !Number.isFinite(progress.updatedAt) || progress.updatedAt < 0) return Promise.reject(new Error(tr("tv.invalidPlaybackProgressEntry")));
  const clean: TvProgress = { key, content: metadataOnly(content), part: progress.part, seconds: progress.seconds, duration: progress.duration, updatedAt: progress.updatedAt };
  return update(
    content,
    current => current.progress && current.progress.updatedAt > clean.updatedAt ? current : { ...current, progress: clean },
    "progress",
  );
}

export async function clearHistory(sourceIdOverride?: string | null): Promise<void> {
  const sid = resolveSourceId(sourceIdOverride);
  const db = await database();
  if (sid) await claimLegacyUnscopedRows(db, sid);
  const transaction = db.transaction("library", "readwrite");
  const completed = done(transaction), cursor = transaction.objectStore("library").openCursor();
  cursor.onsuccess = () => {
    const item = cursor.result;
    if (!item) return;
    const row = item.value as TvLibraryEntry;
    if (extractItemKey(row.key, sid) !== null) {
      if (row.favorite) item.update({ key: row.key, content: row.content, favorite: true });
      else item.delete();
    }
    item.continue();
  };
  await completed;
  changed();
}

function mergeTvProgressWithIncoming(
  oldProgress: TvProgress | undefined,
  incomingProgress: TvProgress | undefined,
  itemKey: string,
  content: TvContent,
): { progress: TvProgress | undefined; updated: boolean } {
  const cleanMeta = metadataOnly(content);
  if (!incomingProgress) {
    return {
      progress: oldProgress ? { ...oldProgress, key: itemKey, content: cleanMeta } : undefined,
      updated: false,
    };
  }
  if (!oldProgress) {
    return {
      progress: { ...incomingProgress, key: itemKey, content: cleanMeta },
      updated: true,
    };
  }
  const oldEp = Math.max(1, Number(oldProgress.part) || 1);
  const incEp = Math.max(1, Number(incomingProgress.part) || 1);
  const merged = mergeHistoryEntry(
    { id: content.id, ep: oldEp, t: oldProgress.seconds, dur: oldProgress.duration, at: oldProgress.updatedAt },
    { id: content.id, ep: incEp, t: incomingProgress.seconds, dur: incomingProgress.duration, at: incomingProgress.updatedAt },
  );
  const updated =
    merged.ep !== oldEp ||
    merged.t !== oldProgress.seconds ||
    merged.dur !== oldProgress.duration ||
    merged.at !== oldProgress.updatedAt;
  return {
    progress: {
      key: itemKey,
      content: cleanMeta,
      part: String(merged.ep),
      seconds: merged.t,
      duration: merged.dur,
      updatedAt: merged.at,
    },
    updated,
  };
}

function collectBucketRows(
  sid: string | null,
  input: {
    favoritesKnown?: boolean;
    favs?: readonly number[];
    postFavs?: readonly number[];
    history?: readonly { id: number; ep: number; t: number; dur: number; at: number }[];
  },
  target: Map<string, { itemKey: string; content: TvContent; favorite: boolean; progress?: TvProgress }>,
): { favs: number; postFavs: number; history: number } {
  const ensure = (kind: "video" | "post", id: number) => {
    const content = legacyContent(kind, id);
    const itemKey = contentKey(content);
    const key = storageKey(sid, itemKey);
    let row = target.get(key);
    if (!row) {
      row = { itemKey, content, favorite: false };
      target.set(key, row);
    }
    return { key, itemKey, row };
  };

  let favs = 0;
  let postFavs = 0;
  if (input.favoritesKnown !== false) {
    const seenFavs = new Set<number>();
    for (const id of input.favs ?? []) {
      if (!validId(id) || seenFavs.has(id)) continue;
      seenFavs.add(id);
      ensure("video", id).row.favorite = true;
      favs++;
    }
    const seenPostFavs = new Set<number>();
    for (const id of input.postFavs ?? []) {
      if (!validId(id) || seenPostFavs.has(id)) continue;
      seenPostFavs.add(id);
      ensure("post", id).row.favorite = true;
      postFavs++;
    }
  }

  let history = 0;
  for (const h of input.history ?? []) {
    if (!isValidHistoryItem(h)) continue;
    const { itemKey, row } = ensure("video", h.id);
    const incomingProgress: TvProgress = {
      key: itemKey,
      content: metadataOnly(row.content),
      part: String(h.ep),
      seconds: h.t,
      duration: h.dur,
      updatedAt: h.at,
    };
    const merged = mergeTvProgressWithIncoming(row.progress, incomingProgress, itemKey, row.content);
    if (merged.updated || !row.progress) {
      row.progress = merged.progress;
    }
    history++;
  }
  return { favs, postFavs, history };
}

export async function mergeSyncedLibrary(input: {
  favoritesKnown?: boolean;
  favs?: readonly number[];
  postFavs?: readonly number[];
  history?: readonly { id: number; ep: number; t: number; dur: number; at: number }[];
}, sourceIdOverride?: string | null): Promise<{ favs: number; postFavs: number; history: number }> {
  const sid = resolveSourceId(sourceIdOverride);
  const rows = new Map<string, { itemKey: string; content: TvContent; favorite: boolean; progress?: TvProgress }>();
  const counts = collectBucketRows(sid, input, rows);
  if (!rows.size) return { favs: 0, postFavs: 0, history: 0 };

  const db = await database();
  if (sid) await claimLegacyUnscopedRows(db, sid);
  const transaction = db.transaction("library", "readwrite");
  const completed = done(transaction);
  const store = transaction.objectStore("library");
  let failure: unknown;
  for (const [key, incoming] of rows) {
    const read = store.get(key);
    read.onsuccess = () => {
      try {
        const old = read.result as TvLibraryEntry | undefined;
        const content = old?.content ?? incoming.content;
        const favorite = incoming.favorite || old?.favorite === true;
        const { progress } = mergeTvProgressWithIncoming(old?.progress, incoming.progress, incoming.itemKey, content);
        store.put({ key, content, favorite, ...(progress ? { progress } : {}) });
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
  }
  try {
    await completed;
  } catch (error) {
    throw failure ?? error;
  }
  changed();
  return counts;
}

/**
 * Export all stored source-scoped TV library buckets from IndexedDB.
 * When `installedSourceIds` is provided, restricts export to those installed sources.
 */
export async function exportAllSourceSnapshots(
  installedSourceIds?: Iterable<string>,
): Promise<Record<string, LanSourceLibraryBucket>> {
  const db = await database();
  if (activeSourceId) await claimLegacyUnscopedRows(db, activeSourceId);
  const transaction = db.transaction("library", "readonly");
  const completed = done(transaction);
  const request = transaction.objectStore("library").getAll();
  await completed;

  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const builders = new Map<
    string,
    { favs: Set<number>; postFavs: Set<number>; history: Map<number, { id: number; ep: number; t: number; dur: number; at: number }> }
  >();

  for (const row of (request.result as TvLibraryEntry[]) || []) {
    if (!row || (!row.favorite && !row.progress)) continue;
    const parsed = parseStorageKey(row.key);
    if (!parsed) continue;
    const sid = parsed.sourceId ?? activeSourceId;
    if (!sid || (allowed && !allowed.has(sid))) continue;
    let builder = builders.get(sid);
    if (!builder) {
      builder = { favs: new Set(), postFavs: new Set(), history: new Map() };
      builders.set(sid, builder);
    }
    if (row.favorite && validId(row.content?.id)) {
      if (row.content.kind === "video") builder.favs.add(row.content.id);
      else if (row.content.kind === "post") builder.postFavs.add(row.content.id);
    }
    if (row.progress && row.content?.kind === "video" && validId(row.content.id)) {
      const candidate = {
        id: row.content.id,
        ep: Math.max(1, Number(row.progress.part) || 1),
        t: Number.isFinite(row.progress.seconds) && row.progress.seconds >= 0 ? row.progress.seconds : 0,
        dur: Number.isFinite(row.progress.duration) && row.progress.duration >= 0 ? row.progress.duration : 0,
        at: Number.isFinite(row.progress.updatedAt) && row.progress.updatedAt >= 0 ? row.progress.updatedAt : 0,
      };
      const prev = builder.history.get(candidate.id);
      builder.history.set(candidate.id, prev ? mergeHistoryEntry(prev, candidate) : candidate);
    }
  }

  const out: Record<string, LanSourceLibraryBucket> = {};
  for (const [sid, builder] of builders) {
    const history = [...builder.history.values()]
      .sort((a, b) => b.at - a.at || a.id - b.id)
      .slice(0, MAX_LAN_HISTORY_ITEMS);
    if (!builder.favs.size && !builder.postFavs.size && !history.length) continue;
    out[sid] = {
      favoritesKnown: true,
      favs: [...builder.favs],
      postFavs: [...builder.postFavs],
      history,
    };
  }
  return out;
}

/**
 * Merge multiple source-scoped LAN library buckets into IndexedDB while preserving
 * existing `TvLibraryEntry` metadata (resolved title/cover/tags) and enforcing
 * monotonic favorites + `favoritesKnown` + `t=0` resume-position guard.
 */
export async function mergeSourceLibraryBuckets(
  buckets: Readonly<Record<string, LanSourceLibraryBucketInput>> | null | undefined,
  installedSourceIds?: Iterable<string>,
): Promise<{ favs: number; postFavs: number; history: number; sourcesMerged: number }> {
  if (!buckets || typeof buckets !== "object") {
    return { favs: 0, postFavs: 0, history: 0, sourcesMerged: 0 };
  }
  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const rows = new Map<string, { sourceId: string; itemKey: string; content: TvContent; favorite: boolean; progress?: TvProgress }>();

  for (const [rawId, bucket] of Object.entries(buckets)) {
    const sid = rawId.trim();
    if (!sid || !bucket || (allowed && !allowed.has(sid))) continue;
    const perSourceRows = new Map<string, { itemKey: string; content: TvContent; favorite: boolean; progress?: TvProgress }>();
    collectBucketRows(sid, bucket, perSourceRows);
    for (const [key, row] of perSourceRows) {
      rows.set(key, { sourceId: sid, ...row });
    }
  }

  if (!rows.size) return { favs: 0, postFavs: 0, history: 0, sourcesMerged: 0 };

  const db = await database();
  if (activeSourceId) await claimLegacyUnscopedRows(db, activeSourceId);
  const transaction = db.transaction("library", "readwrite");
  const completed = done(transaction);
  const store = transaction.objectStore("library");
  let failure: unknown;
  let addedFavs = 0;
  let addedPostFavs = 0;
  let updatedHistory = 0;
  const touchedSources = new Set<string>();

  for (const [key, incoming] of rows) {
    const read = store.get(key);
    read.onsuccess = () => {
      try {
        const old = read.result as TvLibraryEntry | undefined;
        const content = old?.content ?? incoming.content;
        const favAdded = incoming.favorite && old?.favorite !== true;
        const favorite = incoming.favorite || old?.favorite === true;
        const { progress, updated: progressUpdated } = mergeTvProgressWithIncoming(
          old?.progress,
          incoming.progress,
          incoming.itemKey,
          content,
        );
        if (!old || favAdded || progressUpdated) {
          store.put({ key, content, favorite, ...(progress ? { progress } : {}) });
          if (favAdded) {
            if (content.kind === "video") addedFavs++;
            else addedPostFavs++;
          }
          if (progressUpdated) updatedHistory++;
          if (favAdded || progressUpdated) touchedSources.add(incoming.sourceId);
        }
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
  }
  try {
    await completed;
  } catch (error) {
    throw failure ?? error;
  }
  if (addedFavs > 0 || addedPostFavs > 0 || updatedHistory > 0) {
    changed();
  }
  return {
    favs: addedFavs,
    postFavs: addedPostFavs,
    history: updatedHistory,
    sourcesMerged: touchedSources.size,
  };
}
