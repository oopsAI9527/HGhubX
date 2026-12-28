import { tr } from "../i18n";
import { STORAGE_KEYS } from "../storage/storage";
import type { InstalledSourceSummary } from "../api/api";

export const SOURCE_ALIAS_LIMIT = 40;
export const SOURCE_NOTE_LIMIT = 240;
export const SOURCE_GROUP_NAME_LIMIT = 32;

export type SourceGroup = { id: string; name: string };
export type SourceOrganizationEntry = {
  pinned: boolean;
  archived: boolean;
  alias: string;
  note: string;
  groupId: string | null;
  /** Full ordered membership for multi-group entries; groupId mirrors its first item. */
  groupIds?: readonly string[];
};
export type SourceCheckStatus = "passed" | "unreachable" | "failed";
export type SourceOrganization = {
  groups: readonly SourceGroup[];
  entries: ReadonlyMap<string, SourceOrganizationEntry>;
};
export type SourceOrganizationUpdate = (current: SourceOrganization) => SourceOrganization;

export const EMPTY_ORGANIZATION: SourceOrganization = { groups: [], entries: new Map() };
const EMPTY_ENTRY: SourceOrganizationEntry = { pinned: false, archived: false, alias: "", note: "", groupId: null };
export const organizationEntry = (state: SourceOrganization, sourceId: string) => state.entries.get(sourceId) ?? EMPTY_ENTRY;
export const normalizeSourceAlias = (raw: string) => raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, SOURCE_ALIAS_LIMIT);
export const sourceDisplayName = (source: { id: string; name: string }, state: SourceOrganization) =>
  organizationEntry(state, source.id).alias || source.name;
export const isSourceCheckFailed = (entry?: { result: SourceCheckStatus }) => !!entry && entry.result !== "passed";

export class SourceOrganizationInputError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function groupIdsOf(entry: SourceOrganizationEntry): readonly string[] {
  return entry.groupIds ?? (entry.groupId === null ? [] : [entry.groupId]);
}

function validMembership(
  entry: { groupId?: unknown; groupIds?: unknown },
  known: ReadonlySet<string>,
): entry is Pick<SourceOrganizationEntry, "groupId" | "groupIds"> {
  const { groupId, groupIds } = entry;
  if (groupId !== null && (typeof groupId !== "string" || !known.has(groupId))) return false;
  if (groupIds === undefined) return true;
  return Array.isArray(groupIds) && groupIds.length <= known.size
    && (groupIds[0] ?? null) === groupId
    && groupIds.every(id => typeof id === "string" && known.has(id))
    && new Set(groupIds).size === groupIds.length;
}

function withGroups(entry: SourceOrganizationEntry, ids: readonly string[]): SourceOrganizationEntry {
  const next = { ...entry, groupId: ids[0] ?? null };
  if (ids.length > 1) next.groupIds = ids;
  else delete next.groupIds;
  return next;
}

function putEntry(entries: Map<string, SourceOrganizationEntry>, id: string, entry: SourceOrganizationEntry) {
  if (entry.pinned || entry.archived || entry.alias || entry.note || entry.groupId !== null) entries.set(id, entry);
  else entries.delete(id);
}

function checkedGroupIds(groups: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const group of groups) {
    if (!isRecord(group) || typeof group.id !== "string" || !/^group-[0-9a-f]{16}$/.test(group.id)
      || ids.has(group.id) || typeof group.name !== "string" || !group.name.trim() || group.name.length > SOURCE_GROUP_NAME_LIMIT) {
      throw new Error("invalid source group");
    }
    ids.add(group.id);
  }
  return ids;
}

export function readSourceOrganization(): SourceOrganization {
  const raw = localStorage.getItem(STORAGE_KEYS.sourceOrganization);
  if (raw === null) return EMPTY_ORGANIZATION;
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.groups) || !isRecord(value.entries)) throw new Error("invalid source organization");
  const ids = checkedGroupIds(value.groups);
  const groups = value.groups.map(({ id, name }: SourceGroup) => ({ id, name }));
  const entries = new Map<string, SourceOrganizationEntry>();
  for (const [id, entry] of Object.entries(value.entries)) {
    const validAlias = entry !== null && isRecord(entry)
      && (entry.alias === undefined || (typeof entry.alias === "string" && entry.alias.length <= SOURCE_ALIAS_LIMIT));
    const validArchived = entry !== null && isRecord(entry)
      && (entry.archived === undefined || typeof entry.archived === "boolean");
    if (!id || !isRecord(entry) || !validAlias || !validArchived || typeof entry.pinned !== "boolean" || typeof entry.note !== "string"
      || entry.note.length > SOURCE_NOTE_LIMIT) {
      throw new Error("invalid source organization entry");
    }
    const alias = typeof entry.alias === "string" ? normalizeSourceAlias(entry.alias) : "";
    const membership = { groupId: entry.groupId, groupIds: entry.groupIds };
    if (!validMembership(membership, ids)) throw new Error("invalid source organization entry");
    const { groupId, groupIds } = membership;
    entries.set(id, {
      pinned: entry.pinned, archived: entry.archived === true, alias, note: entry.note, groupId,
      ...(groupIds && groupIds.length > 1 ? { groupIds } : {}),
    });
  }
  return { groups, entries };
}

export function updateSourceOrganization(update: SourceOrganizationUpdate): SourceOrganization {
  // Re-read current storage so independent edits preserve other sources and groups.
  const current = readSourceOrganization();
  const next = update(current);
  if (next === current) return current;
  const known = checkedGroupIds(next.groups);
  const serializedEntries = Object.fromEntries(Array.from(next.entries, ([id, entry]) => {
    if (!id || typeof entry.pinned !== "boolean" || typeof entry.archived !== "boolean"
      || typeof entry.alias !== "string" || entry.alias.length > SOURCE_ALIAS_LIMIT
      || typeof entry.note !== "string" || entry.note.length > SOURCE_NOTE_LIMIT) {
      throw new Error("invalid source organization entry");
    }
    if (!validMembership(entry, known)) {
      throw new SourceOrganizationInputError(tr("settings.theSelectedGroupNoLongerExists"));
    }
    return [id, {
      pinned: entry.pinned,
      ...(entry.archived ? { archived: true } : {}),
      ...(entry.alias ? { alias: entry.alias } : {}),
      note: entry.note,
      groupId: entry.groupId,
      ...(entry.groupIds && entry.groupIds.length > 1 ? { groupIds: entry.groupIds } : {}),
    }];
  }));
  localStorage.setItem(STORAGE_KEYS.sourceOrganization, JSON.stringify({
    version: 1, groups: next.groups, entries: serializedEntries,
  }));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("hg:source-org-changed"));
  }
  return next;
}

export function assignSourcesToGroup(
  state: SourceOrganization,
  ids: readonly string[],
  groupId: string,
): SourceOrganization {
  if (!ids.length || !state.groups.some(group => group.id === groupId)) return state;
  return assignSourceGroups(state, ids, [groupId], "add");
}

export function assignSourceGroups(
  state: SourceOrganization,
  ids: readonly string[],
  groupIds: readonly string[],
  mode: "add" | "remove" | "replace",
): SourceOrganization {
  if (!ids.length || (!groupIds.length && mode !== "replace")) return state;
  const known = new Set(state.groups.map(group => group.id));
  const selected = new Set(groupIds);
  for (const id of selected) {
    if (!known.has(id)) throw new SourceOrganizationInputError(tr("settings.theSelectedGroupNoLongerExists"));
  }
  let entries: Map<string, SourceOrganizationEntry> | undefined;
  for (const id of new Set(ids)) {
    if (!id) continue;
    const entry = organizationEntry(state, id);
    const current = groupIdsOf(entry);
    const next = mode === "add" ? [...new Set([...current, ...selected])]
      : mode === "remove" ? current.filter(group => !selected.has(group))
      : [...selected];
    if (next.length === current.length && next.every((group, i) => current[i] === group)) continue;
    entries ??= new Map(state.entries);
    putEntry(entries, id, withGroups(entry, next));
  }
  return entries ? { ...state, entries } : state;
}

export function updateOrganizationEntry(state: SourceOrganization, id: string, update: Partial<SourceOrganizationEntry>): SourceOrganization {
  const current = organizationEntry(state, id);
  // Legacy callers edit just the primary slot. Only an explicit list replaces all memberships.
  const previous = groupIdsOf(current);
  const groups = update.groupIds ?? (update.groupId === undefined ? previous
    : update.groupId === null ? previous.slice(1) : [update.groupId, ...previous.slice(1)]);
  const unique = [...new Set(groups)];
  const known = new Set(state.groups.map(group => group.id));
  if (unique.some(group => !known.has(group))) {
    throw new SourceOrganizationInputError(tr("settings.theSelectedGroupNoLongerExists"));
  }
  const entry = withGroups({ ...current, ...update }, unique);
  if (update.alias !== undefined) entry.alias = normalizeSourceAlias(update.alias);
  if (update.note !== undefined) entry.note = update.note.trim().slice(0, SOURCE_NOTE_LIMIT);
  const entries = new Map(state.entries);
  putEntry(entries, id, entry);
  return { ...state, entries };
}

const groupKey = (name: string) => name.normalize("NFKC").toLowerCase();

export function saveSourceGroup(state: SourceOrganization, id: string | null, rawName: string): SourceOrganization {
  const name = rawName.trim().replace(/\s+/g, " ").slice(0, SOURCE_GROUP_NAME_LIMIT);
  if (!name || state.groups.some(g => g.id !== id && groupKey(g.name) === groupKey(name))) {
    throw new SourceOrganizationInputError(tr("settings.enterAUniqueGroupName"));
  }
  if (id !== null) {
    if (!state.groups.some(g => g.id === id)) throw new SourceOrganizationInputError(tr("settings.theSelectedGroupNoLongerExists"));
    return { ...state, groups: state.groups.map(g => g.id === id ? { id, name } : g) };
  }
  const idSuffix = Array.from(crypto.getRandomValues(new Uint32Array(2)), word => word.toString(16).padStart(8, "0")).join("");
  return { ...state, groups: [...state.groups, { id: `group-${idSuffix}`, name }] };
}

export function deleteSourceGroup(state: SourceOrganization, id: string): SourceOrganization {
  if (!state.groups.some(group => group.id === id)) return state;
  const next = assignSourceGroups(state, [...state.entries.keys()], [id], "remove");
  return { ...next, groups: state.groups.filter(group => group.id !== id) };
}

/** Stable partition: pinned sources first, preserving repository order (active first, then name) within each group. */
export function sortSourcesWithPinned<T extends { id: string }>(
  sources: readonly T[],
  state: SourceOrganization,
): T[] {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const source of sources) {
    if (organizationEntry(state, source.id).pinned) pinned.push(source);
    else rest.push(source);
  }
  return [...pinned, ...rest];
}

export function filterOrganizedSources(
  sources: readonly InstalledSourceSummary[],
  state: SourceOrganization,
  filter: string,
  query: string,
  checkResultFor?: (source: InstalledSourceSummary) => { result: SourceCheckStatus } | undefined,
) {
  const kw = query.trim().toLowerCase();
  const groups = new Map(state.groups.map(g => [g.id, g.name]));
  const matches = sources.filter(source => {
    const entry = organizationEntry(state, source.id);
    const memberships = groupIdsOf(entry);
    if (filter === "check-failed") {
      if (!isSourceCheckFailed(checkResultFor?.(source))) return false;
    } else if (filter === "check-passed") {
      if (checkResultFor?.(source)?.result !== "passed") return false;
    } else if (filter === "pinned" ? !entry.pinned
      : filter === "archived" ? !entry.archived
      : filter === "ungrouped" ? memberships.length > 0
        : filter !== "all" && !memberships.includes(filter)) return false;
    return !kw || [source.name, entry.alias, source.id, entry.note, ...source.origins]
      .some(value => value.toLowerCase().includes(kw))
      || memberships.some(id => groups.get(id)?.toLowerCase().includes(kw));
  });
  return sortSourcesWithPinned(matches, state);
}

/** Returns non-archived quick-switch candidates ordered by pinned first, then MRU recent IDs. */
export function quickSwitchCandidates<T extends { id: string; active?: boolean }>(
  sources: readonly T[],
  state: SourceOrganization,
  recentIds: readonly string[],
  max = 6,
): T[] {
  const byId = new Map(sources.map((src) => [src.id, src]));
  const picked: T[] = [];
  const seen = new Set<string>();
  const add = (src: T | undefined) => {
    if (!src || seen.has(src.id) || picked.length >= max) return;
    if (organizationEntry(state, src.id).archived && !src.active) return;
    seen.add(src.id);
    picked.push(src);
  };
  for (const src of sources) {
    if (organizationEntry(state, src.id).pinned) add(src);
  }
  for (const id of recentIds) {
    add(byId.get(id));
  }
  const active = sources.find((src) => src.active);
  if (active && !seen.has(active.id)) {
    if (picked.length >= max) picked.pop();
    picked.unshift(active);
  }
  return picked;
}
