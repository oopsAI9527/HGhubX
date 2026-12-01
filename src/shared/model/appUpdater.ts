import { useSyncExternalStore } from "react";
import { api, type UpdateInfo } from "../api/api";

let info: UpdateInfo | null = null;
let pending: Promise<UpdateInfo> | null = null;
const listeners = new Set<() => void>();

export function checkAppUpdate(): Promise<UpdateInfo> {
  if (!pending) {
    pending = api.checkUpdate().then(next => {
      info = next;
      listeners.forEach(listener => listener());
      return next;
    }).finally(() => { pending = null; });
  }
  return pending;
}

export const checkAppUpdateInBackground = () => checkAppUpdate().then(() => true, () => false);

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAppUpdate() {
  return useSyncExternalStore(subscribe, () => info);
}

export function useAppHasUpdate() {
  return useSyncExternalStore(subscribe, () => info?.has_update === true);
}
