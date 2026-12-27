import { invoke } from "@tauri-apps/api/core";

// 宿主为每个连接独立签发条目 id；同一条目的横图和竖图不能混用。
const MAX_IMAGES = 128;
const MAX_CHARS = 16 * 1024 * 1024;
const images = new Map<string, Artwork>();
const pending = new Map<string, Promise<Artwork>>();
const listeners = new Set<() => void>();
let chars = 0;
let generation = 0;

export type Artwork = { key: string; src: string };
export const artworkGeneration = () => generation;

export function subscribeArtwork(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function clearLibraryArtwork() {
  generation++;
  images.clear();
  pending.clear();
  chars = 0;
  listeners.forEach(notify => notify());
}

export function discardArtwork(image: Artwork) {
  if (images.get(image.key) !== image) return;
  images.delete(image.key);
  chars -= image.src.length;
}

export function loadArtwork(id: string, backdrop: boolean, epoch: number): Promise<Artwork> {
  if (epoch !== generation) return Promise.reject();
  const key = (backdrop ? "wide:" : "poster:") + id;
  const cached = images.get(key);
  if (cached) {
    images.delete(key);
    images.set(key, cached);
    return Promise.resolve(cached);
  }
  const active = pending.get(key);
  if (active) return active;

  const request = invoke<string>("library_poster", { id, backdrop }).then(src => {
    if (epoch !== generation || !src?.startsWith("data:image/")) throw new Error();
    const image = { key, src };
    if (src.length <= MAX_CHARS) {
      images.set(key, image);
      chars += src.length;
      while (images.size > MAX_IMAGES || chars > MAX_CHARS) {
        discardArtwork(images.values().next().value!);
      }
    }
    return image;
  }).finally(() => {
    // 清空后同键可能已发起新请求。
    if (pending.get(key) === request) pending.delete(key);
  });
  pending.set(key, request);
  return request;
}
