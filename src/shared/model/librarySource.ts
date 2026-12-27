import { useSyncExternalStore } from "react";
import { STORAGE_KEYS } from "../storage/storage";

// Only the saved server's opaque handle is persisted. Never a plug-in id or URL.
function initial() {
  try { return localStorage.getItem(STORAGE_KEYS.librarySource) || ""; } catch { return ""; }
}
let state = { id: initial(), name: "", revision: 0, adding: false };
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function selectLibrary(id: string, name = "", adding = false) {
  state = { id, name, adding, revision: state.revision + 1 };
  try {
    if (id) localStorage.setItem(STORAGE_KEYS.librarySource, id);
    else localStorage.removeItem(STORAGE_KEYS.librarySource);
  } catch { /* session only */ }
  listeners.forEach(fn => fn());
}
export function labelLibrary(id: string, name: string) {
  if (!id || id !== state.id || name === state.name) return;
  state = { ...state, name };
  listeners.forEach(fn => fn());
}
export const selectedLibrary = () => state;
export const useLibrarySource = () => useSyncExternalStore(subscribe, selectedLibrary);
