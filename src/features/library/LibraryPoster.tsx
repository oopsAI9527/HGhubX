import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { IFilm, ILayers } from "../../shared/ui/icons";
import type { LibraryItem } from "./useLibrary";

export function LibraryPoster({ item, wide = false, className = "" }: {
  item: LibraryItem; wide?: boolean; className?: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<{ id: string; src: string }>();
  const { id, poster } = item;
  useEffect(() => {
    const node = box.current;
    if (!poster || !node) return;
    let live = true;
    let started = false;
    const load = async () => {
      if (started || !live) return;
      started = true;
      const request = (backdrop: boolean) => invoke<string>("library_poster", { id, backdrop });
      try {
        const src = wide ? await request(true).catch(() => live ? request(false) : "") : await request(false);
        if (live && src) setImage({ id, src });
      } catch { /* Missing artwork must not prevent playback. */ }
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { observer?.disconnect(); void load(); }
    }, { rootMargin: "120px" });
    if (observer) observer.observe(node); else void load();
    return () => { live = false; observer?.disconnect(); };
  }, [id, wide, poster]);
  const Icon = item.folder ? ILayers : IFilm;
  return <span ref={box} aria-hidden="true" className={"grid place-items-center overflow-hidden bg-linear-to-br from-primary/20 via-s2 to-s1 text-mut " + className}>
    {image?.id === id ? <img src={image.src} alt="" loading="lazy" className="size-full object-cover" /> : <Icon size={28} />}
  </span>;
}
