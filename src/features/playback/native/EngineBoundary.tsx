import { forwardRef, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState,
  type ForwardRefExoticComponent, type RefAttributes } from "react";
import { tr } from "../../../shared/i18n";
import { PageCoveredContext } from "../../../shared/model/pageVisibility";
import type { VideoHandle, VideoSurfaceProps } from "../VideoSurface";
import { directRoute, preference, watchFrames } from "./engine";
import NativeSurface from "./NativeSurface";

type Transition = { native: boolean; returned: boolean; time: number; wanted: boolean };
type Scope = { route: string; stream?: string; measurement?: string };

export function withNativeEngine(WebSurface: ForwardRefExoticComponent<VideoSurfaceProps & RefAttributes<VideoHandle>>) {
  return forwardRef<VideoHandle, VideoSurfaceProps>(function EngineBoundary(props, forwarded) {
    const covered = useContext(PageCoveredContext);
    const eligible = !covered && props.active !== false;
    const route = useMemo(() => directRoute(props.src, props.preferDirect, props.preferFlv),
      [props.src, props.preferDirect, props.preferFlv]);
    const scope = useMemo<Scope>(() => ({ route, stream: props.streamKey, measurement: props.measurementKey }),
      [route, props.streamKey, props.measurementKey]);
    const mode = useMemo(() => route ? preference() : "web", [scope, route, eligible]);
    const [attempt, setAttempt] = useState<{ scope: Scope; state: Transition } | null>(null);
    const current = attempt?.scope === scope ? attempt.state : null;
    const resume = useRef<{scope: Scope; time: number; wanted: boolean} | null>(null);
    const saved = resume.current?.scope === scope ? resume.current : null;
    const handle = useRef<VideoHandle | null>(null);
    const bind = useCallback((api: VideoHandle | null) => {
      handle.current = api;
      if (typeof forwarded === "function") forwarded(api);
      else if (forwarded) forwarded.current = api;
    }, [forwarded]);
    const latest = useRef(props);
    latest.current = props;
    const useNative = !!route && mode !== "web" && (current?.native ??
      (mode === "native" || route.startsWith("/seg?library=")));
    const recover = eligible && !useNative && !!route && mode !== "web" && !current?.returned;
    const requested = useRef<Scope | null>(null);
    useLayoutEffect(() => {
      requested.current = null;
      if (resume.current?.scope !== scope) resume.current = null;
      if (attempt && attempt.scope !== scope) setAttempt(null);
    }, [scope]);
    const switchToNative = useCallback(() => {
      const player = handle.current;
      const video = player?.el();
      if (!recover || !player || !video || !player.isActive() || document.hidden) return false;
      if (requested.current === scope) return true;
      requested.current = scope;
      const state = { native: true, returned: false, time: video.currentTime || latest.current.initialStartTime || 0,
        wanted: player.isPlayWanted() };
      setAttempt({ scope, state });
      return true;
    }, [recover, scope]);
    useLayoutEffect(() => {
      const video = handle.current?.el();
      if (recover && video) return watchFrames(video, switchToNative);
      if (current?.returned && eligible && video) {
        // Both decoders have now failed. Do not loop back into silent video.
        return watchFrames(video, () => {
          handle.current?.pause("no_video_frames");
          latest.current.onError?.(tr("player.videoDecodingErrorPleaseRetry"), 3);
        });
      }
    }, [recover, switchToNative, props.src, current?.returned, eligible]);
    const webError = useCallback((message: string, code?: number) => {
      if ((code === 3 || code === 4) && switchToNative()) return;
      latest.current.onError?.(message, code);
    }, [switchToNative]);
    if (useNative && eligible) {
      return <NativeSurface ref={bind} {...props} route={route}
        remember={(time, wanted) => { resume.current = {scope, time, wanted}; }}
        startAt={saved?.time ?? current?.time ?? props.initialStartTime ?? 0}
        wanted={saved?.wanted ?? current?.wanted ?? props.autoPlay !== false}
        fallback={(time, wanted) => setAttempt({ scope, state: { native: false, returned: true, time, wanted } })} />;
    }
    return <WebSurface {...props} ref={bind} onError={recover ? webError : props.onError}
      initialStartTime={current?.returned ? current.time : saved?.time ?? props.initialStartTime}
      autoPlay={current?.returned ? current.wanted : saved?.wanted ?? props.autoPlay} />;
  });
}
