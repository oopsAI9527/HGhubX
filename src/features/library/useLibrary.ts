import { drainProgress, playbackInfo, type PlaybackInfo } from "./progress";
import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useRef, useState } from "react";
import { LOCAL } from "../../shared/api/api";
import { N_ } from "../../shared/i18n";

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

export type LibraryItem = { id: string; title: string; folder: boolean };
type Page = { items: LibraryItem[]; more: boolean };
type Directory = Page & { parent: string | null; title: string; selected: number };
const directory = (item?: LibraryItem): Directory => ({
  parent: item?.id ?? null, title: item?.title ?? "", items: [], more: false, selected: 0,
});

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

export function useLibrary(onClose: () => void) {
  const [tokenLogin, setTokenLogin] = useState(false);
  const [draft, setDraft] = useState(() => blank("emby"));
  const [path, setPath] = useState<Directory[]>([]);
  const [playing, setPlaying] = useState<(LibraryItem & {info: PlaybackInfo}) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"library.invalidUrl" | "library.connectFailed" | "library.listFailed" | null>(null);
  const session = useRef("");
  const generation = useRef(0);
  const pending = useRef(false);
  const current = path[path.length - 1] as Directory | undefined;
  const canSwitchAuth = draft.kind === "emby" || draft.kind === "jellyfin";
  const fields: LibraryField[] = draft.kind === "webdav" || (canSwitchAuth && !tokenLogin) ? ["url", "username", "password"]
    : draft.kind === "plex" ? ["url", "token"] : ["url", "userId", "token"];

  function invalidate() {
    generation.current++;
    pending.current = false;
    if (session.current) release(session.current);
    session.current = "";
  }

  useLayoutEffect(() => {
    const leave = () => {
      invalidate();
      setPlaying(null);
      setPath([]);
      setDraft(blank("emby"));
      setBusy(false);
      setError(null);
    };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      invalidate();
    };
  }, []);

  function reset(kind: Kind) {
    invalidate();
    setTokenLogin(false);
    setDraft(blank(kind));
    setPath([]);
    setPlaying(null);
    setBusy(false);
    setError(null);
  }

  function change(field: LibraryField, value: string) {
    if (pending.current) return;
    setError(null);
    setDraft(prev => ({ ...prev, [field]: value }));
  }

  async function read(stack: Directory[]) {
    const folder = stack[stack.length - 1];
    const offset = folder.items.length;
    const request = ++generation.current;
    pending.current = true;
    setPath(stack);
    setError(null);
    setBusy(true);
    try {
      const page = await invoke<Page>("library_list", { session: session.current, parent: folder.parent, offset });
      if (request !== generation.current) return;
      if (!Array.isArray(page?.items) || typeof page.more !== "boolean" || (page.more && !page.items.length)
        || !page.items.every(item => typeof item?.id === "string" && item.id.length > 0
          && typeof item.title === "string" && typeof item.folder === "boolean")) {
        setError(N_("library.listFailed"));
        return;
      }
      setPath([...stack.slice(0, -1), { ...folder, items: folder.items.concat(page.items), more: page.more }]);
    } catch {
      if (request === generation.current) setError(N_("library.listFailed"));
    } finally {
      if (request === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  async function connect() {
    if (pending.current || session.current) return;
    const url = draft.url.trim();
    if (!validAddress(url)) {
      setError(N_("library.invalidUrl"));
      return;
    }
    const request = ++generation.current;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const config = { ...draft, url, userId: draft.userId.trim(), token: draft.token.trim() };
      const handle = await invoke<string>("library_connect", { config });
      if (typeof handle !== "string" || !handle) {
        if (request === generation.current) setError(N_("library.connectFailed"));
        return;
      }
      if (request !== generation.current) {
        release(handle);
        return;
      }
      session.current = handle;
      setDraft(blank(draft.kind));
      void read([directory()]);
    } catch {
      if (request === generation.current) setError(N_("library.connectFailed"));
    } finally {
      if (request === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  async function open(index: number) {
    const item = current?.items[index];
    if (!current || !item || pending.current) return;
    const stack = [...path.slice(0, -1), { ...current, selected: index }];
    if (item.folder) void read([...stack, directory(item)]);
    else {
      setPath(stack);
      const request = ++generation.current;
      pending.current = true;
      setBusy(true);
      const info = await playbackInfo(item.id, session.current).catch(() => ({ resume: 0, chapters: [], sync: false }));
      if (request !== generation.current) return;
      pending.current = false;
      setBusy(false);
      setPlaying({ ...item, info });
    }
  }

  function back() {
    if (playing) setPlaying(null);
    else if (path.length > 1) {
      generation.current++;
      pending.current = false;
      setBusy(false);
      setError(null);
      setPath(path.slice(0, -1));
    } else onClose();
  }

  return {
    canSwitchAuth, tokenLogin, switchAuth: () => {
      if (!canSwitchAuth || pending.current || session.current) return;
      setDraft({ ...blank(draft.kind), url: draft.url });
      setError(null);
      setTokenLogin(!tokenLogin);
    },
    draft, fields, change, reset, connect, current, playing, busy, error, open, back,
    loadMore: () => { if (current && !pending.current && (current.more || error)) void read(path); },
  };
}

export type LibraryBrowser = ReturnType<typeof useLibrary>;
