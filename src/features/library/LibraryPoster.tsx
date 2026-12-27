import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { PageCoveredContext } from "../../shared/model/pageVisibility";
import { IFilm, ILayers } from "../../shared/ui/icons";
import { artworkGeneration, discardArtwork, loadArtwork, subscribeArtwork, type Artwork } from "./imageCache";
import type { LibraryItem } from "./useLibrary";

export { clearLibraryArtwork } from "./imageCache";

type PosterProps = { item: LibraryItem; wide?: boolean; fallback?: string; className?: string };

export function LibraryPoster(props: PosterProps) {
  const epoch = useSyncExternalStore(subscribeArtwork, artworkGeneration);
  const { item, wide } = props;
  return <Poster key={epoch + ":" + Number(!!wide) + Number(!!item.poster) + ":" + item.id} {...props} epoch={epoch} />;
}

const RETRY_MS = [800, 2400];

function Poster({ item, fallback, wide = false, className = "", epoch }: PosterProps & { epoch: number }) {
  const box = useRef<HTMLSpanElement>(null);
  const covered = useContext(PageCoveredContext);
  const [visible, setVisible] = useState(false);
  const [image, setImage] = useState<Artwork>();
  const [failures, setFailures] = useState(0);
  const { id, poster } = item;

  useEffect(() => {
    const node = box.current;
    if (!poster || !node || image) return;
    let intersecting = typeof IntersectionObserver === "undefined";
    const update = () => setVisible(intersecting && !document.hidden);
    const observer = intersecting ? null : new IntersectionObserver(entries => {
      intersecting = entries[entries.length - 1].isIntersecting;
      update();
    });
    observer?.observe(node);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [poster, image]);

  useEffect(() => {
    if (!poster || image || covered || !visible || failures > RETRY_MS.length) return;
    let live = true;
    const load = async () => {
      try {
        const result = wide
          ? await loadArtwork(id, true, epoch).catch(() => live ? loadArtwork(id, false, epoch) : undefined)
          : await loadArtwork(id, false, epoch);
        if (live && result && epoch === artworkGeneration()) setImage(result);
      } catch {
        if (live && epoch === artworkGeneration()) setFailures(n => n + 1);
      }
    };
    const timer = failures ? window.setTimeout(load, RETRY_MS[failures - 1]) : undefined;
    if (!failures) void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [id, wide, poster, epoch, covered, visible, failures, image]);

  const [broken, setBroken] = useState<string>();
  const Icon = item.folder ? ILayers : IFilm;
  const title = item.title.trim();
  return <span ref={box} aria-hidden="true" className={"grid place-items-center overflow-hidden bg-linear-to-br from-primary/20 via-s2 to-s1 text-mut " + className}>
    {image ? <img src={image.src} alt="" loading="lazy" className="size-full object-cover" onError={() => {
      discardArtwork(image);
      setImage(undefined);
      setVisible(false);
      setFailures(n => n + 1);
    }} /> : fallback && fallback !== broken ? (
      <img alt="" src={fallback} className={wide ? "size-full object-contain" : "size-full object-cover"} onError={() => setBroken(fallback)} />
    ) : title ? (
      <span className="line-clamp-3 min-w-0 max-w-full px-2 text-center text-sm font-semibold leading-snug whitespace-normal wrap-anywhere text-fg">
        {title}
      </span>
    ) : <Icon size={28} />}
  </span>;
}
