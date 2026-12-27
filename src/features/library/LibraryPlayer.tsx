import { useLibraryProgress, type PlaybackInfo } from "./progress";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { registerOverlayBack, runBack } from "../../shared/lib/back";
import { usePlaybackAudio, usePreferences } from "../../shared/model/store";
import { IBack } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { useDialogFocusTrap } from "../../shared/ui/ios/dialogFocus";
import Player from "../playback/Player";
import { librarySrc, type LibraryItem } from "./useLibrary";

type Props = { item: LibraryItem & { info: PlaybackInfo }; onBack: () => void };

export default function LibraryPlayer(props: Props) {
  return <PlaybackSession key={props.item.id} {...props} />;
}

function PlaybackSession({ item, onBack }: Props) {
  const report = useLibraryProgress(item);
  const root = useRef<HTMLElement>(null);
  const { muted, setMuted, volume } = usePlaybackAudio();
  const prefs = usePreferences();
  const title = item.title || tr("library.untitled");
  const back = useRef(onBack);
  back.current = onBack;
  // 播放时替换浏览弹层，避免弹层将 Player 的全屏宿主设为 inert。
  useLayoutEffect(() => registerOverlayBack(() => {
    if (root.current?.closest("[inert]")) return false;
    back.current();
    return true;
  }), []);
  useDialogFocusTrap(true, root, runBack);
  return createPortal(
    <section ref={root} aria-label={title} tabIndex={-1}
      className="fixed inset-0 z-[80] flex flex-col bg-bg text-on"
      style={{
        paddingTop: "var(--sat, var(--native-sat, 0px))", paddingBottom: "var(--sab, var(--native-sab, 0px))",
        paddingLeft: "var(--sal, 0px)", paddingRight: "var(--sar, 0px)",
      }}>
      <header className="flex shrink-0 items-center gap-2 px-3 py-1">
        <Button className="ios-nav-btn" aria-label={tr("common.back")} onClick={onBack}><IBack size={20} /></Button>
        <h1 className="min-w-0 truncate text-base font-semibold">{title}</h1>
      </header>
      <Player className="min-h-0 w-full flex-1" src={librarySrc(item)} onBackToLibrary={onBack} preferDirect autoPlay
        initialStartTime={item.info.resume} chapters={item.info.chapters}
        onProgress={report.time} onMediaDuration={report.duration} onPlaying={report.play}
        onTogglePlay={playing => { if (!playing) report.pause(); }} onEnded={() => report.finish(true)}
        muted={muted} onToggleMute={() => setMuted(value => !value)} volume={isMobile ? 1 : volume}
        backgroundPlay={prefs.backgroundPlay} autoPip={prefs.autoPip}
        ambientGlow={prefs.ambientGlow} balanceVolume={prefs.balanceVolume}
        rate={prefs.playbackRate} onRateChange={prefs.setPlaybackRate}
        pictureEnhancement={{ enabled: prefs.enhanceMode === "detail", strength: prefs.enhanceStrength }}
        diagnosticContext={{ view: "library" }} mediaMeta={{ title }} />
    </section>,
    document.getElementById("root") ?? document.body,
  );
}
