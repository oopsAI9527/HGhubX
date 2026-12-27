import { useEffect, useState, type RefObject } from "react";
import { fmtTime } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { ILayers } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ios/overlays";
import { DialogHeader } from "../../shared/ui/ui";
import type { VideoHandle } from "./VideoSurface";
import type { Chapter, TrackKind, TrackList } from "./native/tracks";

type Props = { video: RefObject<VideoHandle | null>; chapters?: Chapter[]; row?: boolean };

export function TrackMenu({ video, chapters = [], row }: Props) {
  const [owner, setOwner] = useState<VideoHandle | null>(null);
  const [list, setList] = useState<TrackList>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!owner) return;
    let live = true;
    const load = async () => {
      try {
        const result = await owner.tracks?.();
        if (live && owner === video.current) setList(result);
      } catch { if (live) setFailed(true); }
    };
    void load();
    return () => { live = false; };
  }, [owner, video]);

  const close = () => setOwner(null);
  async function select(kind: TrackKind, id: number) {
    if (!owner?.selectTrack || busy || owner !== video.current) return;
    setBusy(true);
    setFailed(false);
    try {
      await owner.selectTrack(kind, id);
      if (owner !== video.current) return;
      setList(prev => {
        if (!prev) return prev;
        const key = kind === "audio" ? "audio" : "subtitles";
        return { ...prev, [key]: prev[key].map(t => ({ ...t, selected: t.id === id })) };
      });
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  const choices = (kind: TrackKind, items: TrackList["audio"]) => {
    if (!items.length) return null;
    const subtitle = kind === "subtitle";
    const options = subtitle ? [
      { id: -1, title: tr("player.subtitleOff"), language: "", selected: !items.some(t => t.selected) }, ...items,
    ] : items;
    return <section>
      <h3 className="mb-2 text-sm font-semibold">{subtitle ? tr("player.subtitles") : tr("player.audioTracks")}</h3>
      <div className="flex flex-wrap gap-2">
        {options.map((track, i) => <Button key={track.id} aria-pressed={track.selected} disabled={busy}
          className="max-w-full min-h-11 rounded-(--r-ctl) px-3 text-sm break-words bg-s1 aria-pressed:bg-primary aria-pressed:text-white"
          onClick={() => void select(kind, track.id)}>
          {track.title.trim() || tr("player.trackNumber", subtitle ? i : i + 1)}
          {track.language && track.language !== track.title && <small className="ml-2">{track.language}</small>}
        </Button>)}
      </div>
    </section>;
  };
  const entries = list?.chapters.length ? list.chapters : chapters;
  const title = tr("player.tracks");
  return <>
    <Button className={row ? "ios-settings-row playback-setting-row w-full" : "player-control pressable"} aria-label={title}
      title={title} onClick={() => {
        setList(undefined); setFailed(false); setBusy(false); setOwner(video.current);
      }}><ILayers size={16} />{row && <span className="text-sm text-on">{title}</span>}</Button>
    {owner && <Modal open onClose={close} label={title} width={480}>
      <DialogHeader title={title} onClose={close} />
      <div className="scroll-y max-h-[60vh] overflow-y-auto grid gap-4 p-4 text-on">
        {failed && <p role="alert">{tr("player.trackFailed")}</p>}
        {!list && !failed && <p role="status">{tr("common.loadingPending")}</p>}
        {list && !list.audio.length && !list.subtitles.length && !entries.length && <p>{tr("category.noContent")}</p>}
        {list && choices("audio", list.audio)}
        {list && choices("subtitle", list.subtitles)}
        {!!entries.length && <section><h3 className="text-sm font-semibold">{tr("player.chapters")}</h3>
          {entries.map(({ time, title: name }, index) => <Button key={index}
            className="flex w-full gap-3 min-h-11 items-center text-left text-sm" onClick={() => {
              if (video.current === owner) owner.seek(time, "chapter");
              close();
            }}><span className="tabular-nums text-mut">{fmtTime(time)}</span>
            {name.trim() || tr("player.chapterNumber", index + 1)}</Button>)}
        </section>}
      </div>
    </Modal>}
  </>;
}
