import { clearLibraryArtwork } from "./imageCache";
import { labelLibrary, selectedLibrary, selectLibrary } from "../../shared/model/librarySource";
import { drainProgress, playbackInfo, type PlaybackInfo } from "./progress";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { STORAGE_KEYS } from "../../shared/storage/storage";
import { LOCAL } from "../../shared/api/api";
import { formatNamedError, N_, tr, useLocale } from "../../shared/i18n";

export const services = [
  { value: "emby", label: N_("library.emby") },
  { value: "jellyfin", label: N_("library.jellyfin") },
  { value: "plex", label: N_("library.plex") },
  { value: "webdav", label: N_("library.webdav") },
] as const;

type Kind = typeof services[number]["value"];
const blank = (kind: Kind) => ({ kind, url: "", token: "", userId: "", username: "", password: "" });
export type LibraryField = Exclude<keyof ReturnType<typeof blank>, "kind">;
export const labels = {
  url: N_("library.url"),
  userId: N_("library.userId"),
  token: N_("library.token"),
  username: N_("library.username"),
  password: N_("library.password"),
};

export type LibraryItem = {
  id: string;
  title: string;
  folder: boolean;
  poster?: boolean;
  kind?: string;
  series?: string;
  duration?: number;
  resume?: number;
  year?: number;
  score?: number;
  genres?: string[];
  overview?: string;
  episode?: number;
  season?: number;
};
type Page = { items: LibraryItem[]; more: boolean };
type Directory = Page & {
  parent: string | null; title: string; selected: number;
  status: "initial" | "ready" | "failed";
};
const directory = (item?: LibraryItem): Directory => ({
  parent: item?.id ?? null, title: item?.title ?? "", items: [], more: false, selected: 0, status: "initial",
});

const MAX_SERVERS = 8;
function readLast() {
  try { return localStorage.getItem(STORAGE_KEYS.lastLibrary); } catch { return null; }
}
type Saved = { id: string; name: string; kind: Kind };
type Recent = LibraryItem & { remote?: boolean; resume: number; duration?: number; at: number };
type Server = { savedId?: string; name?: string; id: string; kind: Kind; path: Directory[]; fromAggregate: boolean };
type Selection = { id: string; index: number };

function aggregateRoot(servers: Server[], names: string[], selection: Selection | null) {
  // 只投影各库已加载的根目录。聚合行号既不是库内行号，也不能充当分页偏移。
  const rows = servers.flatMap((server, i) =>
    server.path[0].items.map((item, index) => ({ server, index, item, name: names[i] })));
  const counts = new Map<string, number>();
  for (const { item } of rows) counts.set(item.title, (counts.get(item.title) ?? 0) + 1);
  const items = rows.map(({ item, name }) => (counts.get(item.title) ?? 0) > 1
    ? { ...item, title: formatNamedError(item.title || tr("library.untitled"), name) }
    : item);
  const selected = selection
    ? rows.findIndex(row => row.server.id === selection.id && row.index === selection.index)
    : 0;
  const root: Directory = { ...directory(), items, selected: Math.max(0, selected), status: "ready" };
  return { root, rows };
}

// 只保留列表契约中的展示字段，旧宿主可以不返回可选元数据。
function listItem(item: LibraryItem): LibraryItem {
  const { id, title, folder, year, overview, episode, season } = item;
  const hasAddress = /:\/\/|^\s*\/\//;
  const result: LibraryItem = { id, title: hasAddress.test(title) ? "" : title, folder };
  if (item.poster) result.poster = true;
  if (typeof item.kind === "string") result.kind = item.kind;
  if (typeof item.series === "string" && !hasAddress.test(item.series)) result.series = item.series;
  if (Number.isFinite(item.duration)) result.duration = item.duration;
  if (Number.isFinite(item.resume)) result.resume = item.resume;
  if (Number.isFinite(item.score)) result.score = item.score;
  if (Array.isArray(item.genres)) result.genres = item.genres.filter(g => typeof g === "string" && !hasAddress.test(g));
  if (Number.isFinite(year)) result.year = year;
  if (typeof overview === "string" && !hasAddress.test(overview)) result.overview = overview;
  if (Number.isFinite(episode)) result.episode = episode;
  if (Number.isFinite(season)) result.season = season;
  return result;
}

// 原生播放器仍由 mediaTransport 按平台将本地路由交给对应的回环服务。
export const librarySrc = (item: LibraryItem) => `${LOCAL}/seg?library=${encodeURIComponent(item.id)}`;

function validAddress(raw: string) {
  // 这里只拦截明显无效的输入。DNS 固定、实际地址与每跳重定向由宿主强制校验。
  if (!/^https:\/\/[^/]/i.test(raw) || /[\\?#\s]/.test(raw)) return false;
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/\.+$/, "");
    if (url.protocol !== "https:" || url.username || url.password || !host) return false;
    if (host.startsWith("[")) return /^\[[23][\da-f]{3}:/.test(host);
    if (!host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host) || host === "home.arpa") return false;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
    const [a, b, c] = host.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99)
      || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  } catch { return false; }
}

function release(session: string) {
  void drainProgress(session).then(() => invoke("library_disconnect", { session })).catch(() => {});
}

export function useLibrary(onClose: () => void, enabled = true, onSelect?: (id: string, name: string) => void, profile = false) {
  const [saved, setSaved] = useState<Saved[]>([]);
  const [editing, setEditing] = useState("");
  const [serverName, setServerName] = useState("");
  const [saveEnabled, setSaveEnabled] = useState(true);
  const [savedBusy, setSavedBusy] = useState(true);
  const [savedError, setSavedError] = useState(false);
  const [recent, setRecent] = useState<Recent[]>([]);
  const [serverRecent, setServerRecent] = useState<Recent[]>([]);
  const [resumeFailed, setResumeFailed] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyVersion, setHistoryVersion] = useState(0);
  const initialized = useRef(false);
  const restored = useRef(false);
  const [tokenLogin, setTokenLogin] = useState(false);
  const [draft, setDraft] = useState(() => blank("emby"));
  const [servers, setServers] = useState<Server[]>([]);
  const [activeId, setActiveId] = useState("");
  const [adding, setAdding] = useState(() => selectedLibrary().adding);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [playing, setPlaying] = useState<(LibraryItem & { info: PlaybackInfo }) | null>(null);
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<"library.invalidUrl" | "library.connectFailed" | null>(null);
  // 临时连接序号与持久化标识分离，凭据不进入前端存储。
  const serial = useRef(0);
  const sessions = useRef(new Map<string, string>());
  const pending = useRef<{ id: string } | null>(null);
  const locale = useLocale();
  const connections = useMemo(() => servers.map(({ id, kind, name, savedId }) => ({
    id, savedId, name: name || `${tr(services.find(service => service.value === kind)!.label)} ${id}`,
  })), [servers, locale]);
  const active = servers.find(server => server.id === activeId);
  useEffect(() => {
    if (active?.savedId) {
      try { localStorage.setItem(STORAGE_KEYS.lastLibrary, active.savedId); } catch { /* optional */ }
    }
  }, [active?.savedId]);
  const form = adding || !servers.length;
  const aggregate = useMemo(() => !form && !activeId
    ? aggregateRoot(servers, connections.map(connection => connection.name), selection)
    : undefined, [form, activeId, servers, connections, selection]);
  const current = form ? undefined : active ? active.path[active.path.length - 1] : aggregate?.root;
  const error = form ? formError : current?.status === "failed" && !busy ? N_("library.listFailed") : null;
  const canSwitchAuth = draft.kind === "emby" || draft.kind === "jellyfin";
  const fields: LibraryField[] = draft.kind === "webdav" || (canSwitchAuth && !tokenLogin) ? ["url", "username", "password"]
    : draft.kind === "plex" ? ["url", "token"] : ["url", "userId", "token"];

  // 请求对象本身就是代次；即使切出后又切回同一库，也不接收上次的结果。
  function begin(id: string, opening = false) {
    const request = { id };
    setOpening(opening);
    pending.current = request;
    setBusy(true);
    return request;
  }

  function invalidate() {
    pending.current = null;
    setBusy(false);
    setOpening(false);
  }

  function clearForm(kind: Kind) {
    setEditing("");
    setServerName("");
    setSaveEnabled(kind !== "webdav");
    setTokenLogin(false);
    setDraft(blank(kind));
    setFormError(null);
  }

  function releaseAll() {
    pending.current = null;
    sessions.current.forEach(release);
    sessions.current.clear();
  }

  function leave() {
    releaseAll();
    initialized.current = false;
    restored.current = false;
    setBusy(false);
    setOpening(false);
    setPlaying(null);
    setServers([]);
    setActiveId("");
    setSelection(null);
    setAdding(false);
    clearForm("emby");
  }

  useLayoutEffect(() => {
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      initialized.current = false;
      releaseAll();
    };
  }, []);

  function save(server: Server) {
    setServers(prev => prev.map(entry => entry.id === server.id ? server : entry));
  }

  async function read(server: Server) {
    const session = sessions.current.get(server.id);
    if (!session || pending.current) return;
    const stack = server.path;
    const folder = stack[stack.length - 1];
    const offset = folder.items.length;
    const request = begin(server.id);
    function update(next: Directory) {
      save({ ...server, path: [...stack.slice(0, -1), next] });
    }
    try {
      const page = await invoke<Page>("library_list", { session, parent: folder.parent, offset });
      if (request !== pending.current) return;
      if (!Array.isArray(page?.items) || typeof page.more !== "boolean" || (page.more && !page.items.length)
        || !page.items.every(item => typeof item?.id === "string" && item.id.length > 0
          && typeof item.title === "string" && typeof item.folder === "boolean")) {
        update({ ...folder, status: "failed" });
        return;
      }
      tracePlayback("library.list", { count: page.items.length, more: page.more });
      update({ ...folder, items: folder.items.concat(page.items.map(listItem)), more: page.more, status: "ready" });
    } catch {
      if (request === pending.current) {
        tracePlayback("library.list_failed");
        update({ ...folder, status: "failed" });
      }
    } finally {
      if (request === pending.current) invalidate();
    }
  }

  function switchServer(id: string) {
    const target = servers.find(server => server.id === id);
    if (id && (!target || !sessions.current.has(id))) return;
    if (!form && id === activeId && !playing) return;
    invalidate();
    setPlaying(null);
    setAdding(false);
    setActiveId(id);
    clearForm(target?.kind ?? draft.kind);
    // 首屏被切换打断时，回到原目录重新读；已加载的页和失败重试位置保留。
    if (target && target.path[target.path.length - 1].status === "initial") void read(target);
  }

  function addServer() {
    if (pending.current || sessions.current.size >= MAX_SERVERS) return;
    invalidate();
    setPlaying(null);
    clearForm("emby");
    setAdding(true);
  }

  function cancelAdd() {
    if (adding) switchServer(activeId);
    else clearForm("emby");
  }

  function disconnect(id: string) {
    const handle = sessions.current.get(id);
    if (!handle) return;
    sessions.current.delete(id);
    release(handle);
    setServers(prev => prev.filter(server => server.id !== id));
    if (pending.current?.id === id) invalidate();
    if (selection?.id === id) {
      setSelection(null);
      if (!activeId) setPlaying(null);
    }
    if (activeId !== id) return;
    const next = sessions.current.size === 1 ? servers.find(server => sessions.current.has(server.id)) : undefined;
    if (adding) setActiveId(next?.id ?? "");
    else switchServer(next?.id ?? "");
  }

  function reset(kind: Kind) {
    // 兼容旧入口的单库断开；添加表单切换服务类型只清理本次输入。
    if (!form && activeId) disconnect(activeId);
    else if (form) invalidate();
    clearForm(kind);
  }

  function change(field: LibraryField, value: string) {
    if (!form || pending.current) return;
    setFormError(null);
    setDraft(prev => ({ ...prev, [field]: value }));
  }

  function attach(handle: string, kind: Kind, name: string, savedId?: string) {
    const old = savedId && servers.find(server => server.savedId === savedId);
    const id = old ? old.id : String(++serial.current);
    const previous = sessions.current.get(id);
    if (previous) release(previous);
    const server: Server = { id, kind, name, savedId, path: [directory()], fromAggregate: false };
    sessions.current.set(id, handle);
    setServers(prev => [...prev.filter(entry => entry.id !== id), server]);
    setActiveId(id);
    setAdding(false);
    clearForm(kind);
    invalidate();
    void read(server);
  }

  async function connectSaved(id: string, entries = saved) {
    const record = entries.find(entry => entry.id === id);
    if (!record || pending.current) return;
    const live = servers.find(entry => entry.savedId === id);
    if (live) { switchServer(live.id); return; }
    if (sessions.current.size >= MAX_SERVERS) return;
    const request = begin("");
    setFormError(null);
    try {
      const handle = await invoke<string>("library_saved_connect", { id });
      if (request !== pending.current) { release(handle); return; }
      attach(handle, record.kind, record.name, id);
    } catch {
      if (request === pending.current) setFormError(N_("library.connectFailed"));
    } finally { if (request === pending.current) invalidate(); }
  }

  useEffect(() => {
    if (!enabled || initialized.current || restored.current) return;
    initialized.current = true;
    let disposed = false;
    setSavedBusy(true);
    void invoke<Saved[]>("library_saved_list").then(entries => {
      if (disposed) return;
      setSaved(entries);
      setSavedError(false);
      const choice = selectedLibrary();
      const last = choice.id || (!onSelect && !choice.adding ? readLast() : null);
      const first = entries.find(entry => entry.id === last) ?? (!choice.id && !onSelect && !choice.adding ? entries[0] : undefined);
      if (first) labelLibrary(first.id, first.name);
      else if (choice.id) setFormError(N_("library.connectFailed"));
      if (!restored.current && first && !sessions.current.size && !pending.current) void connectSaved(first.id, entries);
      restored.current = true;
    }).catch(() => { if (!disposed) setSavedError(true); })
      .finally(() => { if (!disposed) setSavedBusy(false); });
    return () => { disposed = true; initialized.current = false; };
  }, [enabled]);

  useEffect(() => {
    if (!active?.savedId || playing || !enabled || adding || current?.parent) {
      setRecent([]);
      setHistoryFailed(false);
      return;
    }
    const session = sessions.current.get(active.id);
    if (!session) return;
    let disposed = false;
    setRecent([]);
    setHistoryFailed(false);
    void drainProgress(session).then(() => invoke<Recent[]>("library_recent", { session }))
      .then(items => { if (!disposed) setRecent(items); })
      .catch(() => { if (!disposed) setHistoryFailed(true); });
    return () => { disposed = true; };
  }, [active?.id, active?.savedId, playing, enabled, adding, current?.parent, historyVersion]);

  const session = sessions.current.get(activeId);
  const supportsFavorites = active?.kind === "emby" || active?.kind === "jellyfin";
  const remote = supportsFavorites || active?.kind === "plex";
  const [latest, setLatest] = useState<LibraryItem[]>([]);
  const [latestStatus, setLatestStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [refresh, setRefresh] = useState(0);
  useLayoutEffect(() => {
    setServerRecent([]);
    setResumeFailed(false);
    if (!remote || !session || !enabled || playing || adding || current?.parent) return;
    let live = true;
    void drainProgress(session).then(() => live ? invoke<Page>("library_resume", { session }) : undefined).then(page => {
      if (!page || !live || sessions.current.get(activeId) !== session) return;
      setServerRecent(page.items.filter(row => !row.folder).map(row => ({ ...listItem(row), resume: row.resume ?? 0, at: 0, remote: true })));
    }).catch(() => { if (live) setResumeFailed(true); });
    return () => { live = false; };
  }, [session, activeId, enabled, remote, playing, adding, current?.parent, refresh]);
  const combinedRecent = useMemo(() => {
    const ids = new Set(serverRecent.map(item => item.id));
    return [...serverRecent, ...recent.filter(item => !ids.has(item.id))];
  }, [recent, serverRecent]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<LibraryItem[]>([]);
  const [searchStatus, setSearchStatus] = useState<"loading" | "ready" | "failed" | "more">("ready");
  useEffect(() => {
    setLatest([]);
    if (!session || !remote) { setLatestStatus("ready"); return; }
    let live = true;
    setLatestStatus("loading");
    void invoke<Page>("library_latest", { session }).then(page => {
      if (!live || sessions.current.get(activeId) !== session) return;
      setLatest(page.items.map(listItem));
      setLatestStatus("ready");
    }).catch(() => { if (live) setLatestStatus("failed"); });
    return () => { live = false; };
  }, [activeId, session, remote, refresh]);

  useEffect(() => {
    setResults([]);
    if (!session || !remote || !query.trim()) { setSearchStatus("ready"); return; }
    let live = true;
    setSearchStatus("loading");
    const timer = window.setTimeout(() => {
      void invoke<Page>("library_search", { session, query: query.trim() }).then(page => {
        if (!live || sessions.current.get(activeId) !== session) return;
        setResults(page.items.map(listItem));
        setSearchStatus(page.more ? "more" : "ready");
      }).catch(() => { if (live) setSearchStatus("failed"); });
    }, 380);
    return () => { live = false; window.clearTimeout(timer); };
  }, [activeId, session, remote, query, refresh]);

  const [favorites, setFavorites] = useState<Page | null>();
  const [favoritesVersion, setFavoritesVersion] = useState(0);
  useEffect(() => {
    setFavorites(undefined);
    if (!session || !supportsFavorites || !profile || !enabled) return;
    let live = true;
    void invoke<Page>("library_favorites", { session }).then(page => {
      if (live && sessions.current.get(activeId) === session) setFavorites({ ...page, items: page.items.map(listItem) });
    }).catch(() => { if (live) setFavorites(null); });
    return () => { live = false; };
  }, [session, activeId, supportsFavorites, profile, enabled, favoritesVersion]);

  useEffect(() => {
    const changed = () => setFavoritesVersion(v => v + 1);
    window.addEventListener("hg:library-favorites", changed);
    return () => window.removeEventListener("hg:library-favorites", changed);
  }, []);

  function goRoot() {
    if (!active) return;
    if (opening || active.path.length > 1) invalidate();
    setPlaying(null);
    if (active.path.length > 1) save({ ...active, path: [active.path[0]], fromAggregate: false });
  }

  const previews = useRef(new Map<string, Promise<LibraryItem[]>>());
  useLayoutEffect(() => {
    previews.current.clear();
    return () => { clearLibraryArtwork(); };
  }, [session]);
  function refreshLibrary() {
    if (pending.current) return;
    previews.current.clear();
    clearLibraryArtwork();
    setRefresh(v => v + 1);
    setHistoryVersion(v => v + 1);
    setFavoritesVersion(v => v + 1);
    if (active && active.path.length === 1) void read({ ...active, path: [directory()] });
  }
  function preview(folder: LibraryItem) {
    if (!session || !active || !active.path[0].items.includes(folder) || !folder.folder) return Promise.reject();
    const cache = previews.current;
    const cached = cache.get(folder.id);
    if (cached) return cached;
    const request = invoke<Page>("library_list", { session, parent: folder.id, offset: 0 })
      .then(page => {
        if (sessions.current.get(active.id) !== session) throw new Error();
        return page.items.slice(0, 12).map(listItem);
      });
    cache.set(folder.id, request);
    void request.catch(() => { if (cache.get(folder.id) === request) cache.delete(folder.id); });
    return request;
  }

  async function openPreview(folder: LibraryItem, item: LibraryItem) {
    if (!active || pending.current) return;
    const rows = await previews.current.get(folder.id)?.catch(() => undefined);
    if (!rows?.includes(item) || pending.current || sessions.current.get(active.id) !== session) return;
    openPublished(active, item);
  }

  function openLatest(item: LibraryItem) {
    if (!active || pending.current || (!latest.includes(item) && !results.includes(item) && !favorites?.items.includes(item))) return;
    openPublished(active, item);
  }

  function openPublished(active: Server, item: LibraryItem) {
    if (!item.folder) { void playFile(active, item); return; }
    const next = { ...active, path: [active.path[0], directory(item)], fromAggregate: false };
    save(next);
    void read(next);
  }

  function editSaved(id: string) {
    const record = saved.find(entry => entry.id === id);
    if (!record || pending.current) return;
    clearForm(record.kind);
    setServerName(record.name);
    setEditing(id);
    setSaveEnabled(true);
    setAdding(true);
  }

  async function removeSaved(id: string) {
    if (pending.current || savedBusy) return;
    setSavedBusy(true);
    try {
      await invoke("library_saved_remove", { id });
      const live = servers.find(entry => entry.savedId === id);
      if (live) disconnect(live.id);
      setSaved(prev => prev.filter(entry => entry.id !== id));
      if (editing === id) clearForm("emby");
      if (selectedLibrary().id === id) selectLibrary("");
      setSavedError(false);
    } catch { setSavedError(true); }
    finally { setSavedBusy(false); }
  }

  async function connect() {
    if (!form || pending.current || savedBusy || sessions.current.size >= MAX_SERVERS) return;
    const url = draft.url.trim();
    if (!validAddress(url)) { setFormError(N_("library.invalidUrl")); return; }
    const request = begin("");
    setFormError(null);
    const name = serverName.trim() || tr(services.find(service => service.value === draft.kind)!.label);
    try {
      const config = { ...draft, url, userId: draft.userId.trim(), token: draft.token.trim() };
      const handle = await invoke<string>("library_connect", { config });
      if (request !== pending.current) { release(handle); return; }
      let savedId: string | undefined;
      if (saveEnabled) {
        try {
          savedId = await invoke<string>("library_save", { session: handle, name, id: editing || null });
          if (request !== pending.current) { release(handle); return; }
          const record = { id: savedId, name, kind: draft.kind };
          setSaved(prev => [record, ...prev.filter(entry => entry.id !== record.id)]);
          setSavedError(false);
        } catch {
          release(handle);
          if (request === pending.current) setSavedError(true);
          return;
        }
      }
      if (savedId && onSelect) {
        release(handle);
        onSelect(savedId, name);
        return;
      }
      if (!onSelect) selectLibrary(savedId ?? "", name);
      attach(handle, draft.kind, name, savedId);
    } catch {
      if (request === pending.current) setFormError(N_("library.connectFailed"));
    } finally { if (request === pending.current) invalidate(); }
  }

  async function playFile(server: Server, item: LibraryItem) {
    const session = sessions.current.get(server.id);
    if (!session || pending.current) return;
    const request = begin(server.id, true);
    const info = await playbackInfo(item.id, session, !!server.savedId);
    if (request !== pending.current) return;
    invalidate();
    tracePlayback("library.open", { sync: info.sync });
    setPlaying({ ...item, info });
  }

  async function open(index: number) {
    const item = current?.items[index];
    const row = aggregate?.rows[index];
    const server = active ?? row?.server;
    if (!current || !item || !server || !sessions.current.has(server.id) || pending.current) return;
    if (row) setSelection({ id: server.id, index: row.index });
    if (item.folder) {
      // 从聚合页进入时以所属库的根为父目录，不沿用该库上次停留的子目录。
      const path = row ? [server.path[0]] : server.path.slice();
      path[path.length - 1] = { ...path[path.length - 1], selected: row?.index ?? index };
      path.push(directory(row?.item ?? item));
      const next = { ...server, path, fromAggregate: !!row || server.fromAggregate };
      save(next);
      setActiveId(server.id);
      void read(next);
      return;
    }
    if (active) save({ ...active, path: [...active.path.slice(0, -1), { ...current, selected: index }] });
    await playFile(server, item);
  }

  function back() {
    if (playing) setPlaying(null);
    else if (adding) cancelAdd();
    else if (active && active.path.length > 1) {
      invalidate();
      const path = active.path.slice(0, -1);
      const toAggregate = active.fromAggregate && path.length === 1;
      save({ ...active, path, fromAggregate: active.fromAggregate && !toAggregate });
      if (toAggregate) setActiveId("");
    } else {
      leave();
      onClose();
    }
  }

  return {
    refreshLibrary, refresh, supportsFavorites, resumeFailed, favorites, retryFavorites: () => setFavoritesVersion(v => v + 1),
    preview, openPreview, latest, latestStatus, openLatest, goRoot, query, setQuery, remote, results, searchStatus,
    retryDiscovery: () => setRefresh(v => v + 1),
    choose: onSelect ?? ((id: string) => void connectSaved(id)),
    saved, savedBusy, savedError, editing, serverName, setServerName, saveEnabled, setSaveEnabled,
    editSaved, removeSaved, connectSaved, adding, recent: combinedRecent, historyFailed,
    openRecent: (item: Recent) => active && combinedRecent.includes(item) && playFile(active, item),
    removeRecent: async (item: Recent) => {
      if (!active || !recent.includes(item)) return;
      const session = sessions.current.get(active.id);
      try {
        await invoke("library_recent_remove", { session, id: item.id });
        setHistoryVersion(v => v + 1);
      } catch { setHistoryFailed(true); }
    },
    canAdd: servers.length < MAX_SERVERS, opening,
    connections, activeId, addServer, cancelAdd, disconnect, switchServer,
    canSwitchAuth, tokenLogin, switchAuth: () => {
      if (!form || !canSwitchAuth || pending.current) return;
      setDraft({ ...blank(draft.kind), url: draft.url });
      setFormError(null);
      setTokenLogin(!tokenLogin);
    },
    draft, fields, change, reset, connect, current, playing, busy, error, open, back,
    loadMore: () => { if (active && current && (current.more || error)) void read(active); },
  };
}

export type LibraryBrowser = ReturnType<typeof useLibrary>;
