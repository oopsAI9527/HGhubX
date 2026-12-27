import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { fmtTime, isMobile } from "../../shared/api/api";
import { formatI18nList, tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { Loader } from "../../shared/ui/ios/effects";
import { LibraryPoster } from "./LibraryPoster";
import type { LibraryItem } from "./useLibrary";

type Person = { name: string; job?: string; role?: string; portrait?: string };
type Track = { kind: string; title?: string; language?: string; codec?: string; width?: number; height?: number; channels?: number; hdr?: string; bitrate?: number };
type Detail = Partial<LibraryItem> & { originalTitle?: string; people: Person[]; streams: Track[]; rating?: string; favorite?: boolean | null };

export function episode(item: LibraryItem) {
  const season = item.season === 0 ? tr("library.specials") : item.season != null ? tr("library.season", item.season) : "";
  return [season, item.episode != null && tr("library.episode", item.episode)].filter(Boolean).join(" · ");
}

function PersonCard({ person, id }: { person: Person; id: string }) {
  const el = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState("");
  useEffect(() => {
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

export function LibraryDetail({ item, close, open }: { item: LibraryItem; close: () => void; open: () => void }) {
  const [detail, setDetail] = useState<Detail | null>();
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  useEffect(() => {
    let live = true;
    setDetail(undefined);
    void invoke<Detail>("library_detail", { id: item.id }).then(value => { if (live) setDetail(value); })
      .catch(() => { if (live) setDetail(null); });
    return () => { live = false; };
  }, [item.id, retry]);
  const toggle = async () => {
    if (saving || detail?.favorite == null) return;
    setSaving(true);
    setSaveError(false);
    const favorite = !detail.favorite;
    try {
      await invoke("library_set_favorite", { id: item.id, favorite });
      setDetail({ ...detail, favorite });
      window.dispatchEvent(new Event("hg:library-favorites"));
    } catch { setSaveError(true); } finally { setSaving(false); }
  };
  const info = { ...item, ...detail };
  const title = info.title || tr("library.untitled");
  const Frame = isMobile ? Sheet : Modal;
  const facts = [info.series, info.year?.toString(), episode(info), info.duration ? fmtTime(info.duration) : undefined, detail?.rating, ...(info.genres ?? [])].filter((v): v is string => !!v);
  return <Frame open onClose={close} label={title}>
    <DialogHeader title={title} onClose={close} />
    <div className="scroll-y min-h-0 pb-4 text-on">
      <div className="relative mx-4 overflow-hidden rounded-2xl">
        <LibraryPoster item={item} wide className="aspect-video w-full" />
        <div className="absolute inset-x-0 bottom-0 bg-linear-to-t from-black/95 to-transparent px-4 pt-10 pb-3 text-sm text-white">
          {detail?.originalTitle && detail.originalTitle !== title && <div className="mb-1 font-medium">{detail.originalTitle}</div>}
          {!!info.score && <span className="mr-2 text-amber-300">★ {info.score.toFixed(1)}</span>}{formatI18nList(facts)}
        </div>
      </div>
      <div className="grid gap-4 px-4 pt-4">
        <div className="flex gap-3">
          <Button variant="primary" className="min-h-11 flex-1" onClick={() => { close(); open(); }}>{item.folder ? tr("library.browse") : tr("common.play")}</Button>
          {detail?.favorite != null && <Button variant="secondary" className="min-h-11 px-4" disabled={saving} aria-pressed={detail.favorite} onClick={toggle}>{detail.favorite ? tr("account.unfavorite") : tr("common.favorite")}</Button>}
        </div>
        {saveError && <div role="alert" className="text-danger">{tr("library.favoriteFailed")}</div>}
        {detail === undefined ? <Loader label={tr("common.loading")} /> : detail === null && <Button className="min-h-11 text-primary" onClick={() => setRetry(n => n + 1)}>{tr("common.loadFailed")} · {tr("common.retry")}</Button>}
        {info.overview && <p className="text-sm leading-relaxed wrap-anywhere">{info.overview}</p>}
        {!!detail?.people.length && <section className="min-w-0">
          <h3 className="mb-3 font-semibold">{tr("library.cast")}</h3>
          <div className="flex gap-2 overflow-x-auto pb-2" data-tab-swipe-ignore="">{detail.people.map((person, i) => <PersonCard key={i} person={person} id={item.id} />)}</div>
        </section>}
        {!!detail?.streams.length && <section><h3 className="font-semibold">{tr("library.streams")}</h3>
          {detail.streams.filter(t => ["video", "audio", "subtitle"].includes(t.kind)).map((track, i) => <StreamInfo key={i} track={track} />)}
        </section>}
      </div>
    </div>
  </Frame>;
}
