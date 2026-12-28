import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { fmtTime, isMobile } from "../../shared/api/api";
import { formatI18nList, tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { Loader } from "../../shared/ui/ios/effects";
import { LibraryPoster } from "./LibraryPoster";
import { MetadataPanel } from "./MetadataPanel";
import { combine, useSources, type Profile } from "./metadata";
import type { Credit as Person } from "../../shared/api/libraryMetadata";
import type { LibraryItem } from "./useLibrary";

type Track = { kind: string; title?: string; language?: string; codec?: string; width?: number; height?: number; channels?: number; hdr?: string; bitrate?: number };
type Detail = Profile & { streams: Track[]; favorite?: boolean | null };

export function episode(item: LibraryItem) {
  const season = item.season === 0 ? tr("library.specials") : item.season != null ? tr("library.season", item.season) : "";
  return [season, item.episode != null && tr("library.episode", item.episode)].filter(Boolean).join(" · ");
}

function PersonCard({ person, id }: { person: Person; id: string }) {
  const el = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState("");
  useEffect(() => {
    setSrc("");
    if (!el.current || person.portrait == null) return;
    let live = true;
    const load = () => void invoke<string>("library_portrait", { id, index: Number(person.portrait) }).then(data => {
      if (live && data.startsWith("data:image/")) setSrc(data);
    }).catch(() => {});
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { observer?.disconnect(); load(); }
    });
    if (observer) observer.observe(el.current); else load();
    return () => { live = false; observer?.disconnect(); };
  }, [person, id]);
  const job = person.job?.toLowerCase();
  const role = job === "director" ? tr("library.director") : job === "writer" ? tr("library.writer") : job === "producer" ? tr("library.producer") : person.role || (job === "actor" ? tr("library.actor") : person.job);
  return <div ref={el} className="w-24 shrink-0 text-center text-sm">
    <div className="mx-auto mb-2 grid size-16 place-items-center overflow-hidden rounded-full bg-s2 text-xl text-mut">
      {src ? <img className="size-full object-cover" alt="" src={src} onError={() => setSrc("")} /> : Array.from(person.name)[0]}
    </div>
    <div className="truncate" title={person.name}>{person.name}</div>
    {role && <div className="truncate text-xs text-mut" title={role}>{role}</div>}
  </div>;
}

function StreamInfo({ track }: { track: Track }) {
  const fields = [track.title, track.language, track.codec?.toUpperCase(),
    track.width && track.height && [track.width, track.height].join("×"), track.hdr,
    track.channels && tr("library.channels", track.channels), track.bitrate && tr("library.bitrate", Math.round(track.bitrate / 1000))];
  return <div className="flex gap-3 py-2 text-sm">
    <span className="shrink-0 text-mut">{track.kind === "video" ? tr("common.video") : track.kind === "subtitle" ? tr("player.subtitles") : tr("player.audioTracks")}</span>
    <span className="min-w-0 wrap-anywhere">{Array.from(new Set(fields.filter(Boolean))).join(" · ")}</span>
  </div>;
}

export function LibraryDetail({ item, close, open, busy }: { item: LibraryItem; close: () => void; open: () => void; busy?: boolean }) {
  const sources = useSources(item.id);
  const [detail, setDetail] = useState<Detail | null>();
  const [retry, setRetry] = useState(0);
  // 详情挂在收藏卡片下，等关闭后再刷新列表，避免取消收藏使对话框意外卸载。
  const favoriteChanged = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (favoriteChanged.current) window.dispatchEvent(new Event("hg:library-favorites"));
    };
  }, []);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  useEffect(() => {
    let live = true;
    if (item.kind === "webdav" || !item.poster) {
      setDetail({ streams: [] });
      return;
    }
    setDetail(undefined);
    void invoke<Detail>("library_detail", { id: item.id }).then(value => { if (live) setDetail(value); })
      .catch(() => { if (live) setDetail(null); });
    return () => { live = false; };
  }, [item.id, item.kind, item.poster, retry]);
  const toggle = async () => {
    if (saving || detail?.favorite == null) return;
    setSaving(true);
    setSaveError(false);
    const favorite = !detail.favorite;
    try {
      await invoke("library_set_favorite", { id: item.id, favorite });
      setDetail({ ...detail, favorite });
      if (mounted.current) favoriteChanged.current = true;
      else window.dispatchEvent(new Event("hg:library-favorites"));
    } catch { setSaveError(true); } finally { setSaving(false); }
  };
  const info = combine(item, detail, sources);
  const title = info.title || tr("library.untitled");
  const Frame = isMobile ? Sheet : Modal;
  const facts = [info.series, info.year?.toString(), episode(info), info.duration ? fmtTime(info.duration) : undefined,
    info.rating, ...(info.genres ?? [])].filter((v): v is string => !!v);
  const tracks = detail?.streams.filter(t => ["video", "audio", "subtitle"].includes(t.kind)) ?? [];
  return <Frame open onClose={close} label={title} {...(isMobile ? { avoidNativeKeyboard: true } : { width: 560 })}>
    <DialogHeader title={title} onClose={close} />
    <div className="scroll-y min-h-0 pb-4 text-on">
      <div className="grid grid-cols-1 gap-3 px-4">
        <LibraryPoster item={item} wide fallback={info.fallback} className="aspect-video w-full rounded-2xl" />
        {info.originalTitle && info.originalTitle !== title && <div className="text-sm font-medium wrap-anywhere">{info.originalTitle}</div>}
        {(!!info.score || !!facts.length) && <div className="text-sm leading-relaxed text-mut wrap-anywhere">
          {!!info.score && <span className="mr-2 inline-block rounded-md bg-s2 px-1.5 font-semibold text-on">★ {info.score.toFixed(1)}</span>}
          {formatI18nList(facts)}
        </div>}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" className="min-h-11 flex-1 px-4" disabled={busy} onClick={() => { close(); open(); }}>{item.folder ? tr("library.browse") : tr("common.play")}</Button>
          {detail?.favorite != null && <Button variant="secondary" className="min-h-11 px-4 aria-pressed:text-primary" disabled={saving} aria-pressed={detail.favorite} onClick={toggle}>{detail.favorite ? tr("account.unfavorite") : tr("common.favorite")}</Button>}
        </div>
        {saveError && <div role="alert" className="text-danger">{tr("library.favoriteFailed")}</div>}
        {detail === undefined ? <Loader label={tr("common.loading")} /> : detail === null && <Button className="min-h-11 text-primary" onClick={() => setRetry(n => n + 1)}>{tr("common.loadFailed")} · {tr("common.retry")}</Button>}
        <MetadataPanel item={item} detail={detail} sources={sources} />
        {info.overview && <p className="text-sm leading-relaxed wrap-anywhere">{info.overview}</p>}
        {!!info.people?.length && <section className="min-w-0">
          <h3 className="mb-3 font-semibold">{tr("library.cast")}</h3>
          <div className="flex gap-2 overflow-x-auto pb-2" data-tab-swipe-ignore="">{info.people.map((person, i) => <PersonCard key={i + ":" + person.name} person={person} id={item.id} />)}</div>
        </section>}
        {!!tracks.length && <section><h3 className="font-semibold">{tr("library.streams")}</h3>
          {tracks.map((track, i) => <StreamInfo key={i} track={track} />)}
        </section>}
      </div>
    </div>
  </Frame>;
}
