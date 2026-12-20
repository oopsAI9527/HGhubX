import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type Hls from "hls.js";
import { isBackgroundSessionActive, registerVideoPlayWanted } from "./mediaSession";
import { isNativePipActive, subscribeNativePip } from "./nativePip";
import { bindVideoWebPipEvents, isVideoInWebPip } from "./webPip";

/** Delay before detaching HLS workers and hardware decoders while backgrounded without backgroundPlay/PiP. */
export const BACKGROUND_SUSPEND_DELAY_MS = 30_000;

/** Keep asynchronous autoplay and error recovery subject to the latest page activity. */
export function usePlaybackActivity(
  videoRef: RefObject<HTMLVideoElement | null>, hlsRef: RefObject<Hls | null>,
  { active, autoPlay, src, trace, backgroundPlay = false, backgroundSuspendDelayMs = BACKGROUND_SUSPEND_DELAY_MS, beforePlay }: {
    active: boolean;
    autoPlay: boolean;
    src: string;
    trace: (event: string, data?: Record<string, unknown>) => void;
    backgroundPlay?: boolean;
    backgroundSuspendDelayMs?: number;
    beforePlay?: (video: HTMLVideoElement, source: string, isStillCurrent: () => boolean) => Promise<void> | void;
  },
) {
  const [docHidden, setDocHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  const [nativePip, setNativePip] = useState(isNativePipActive);
  const [webPip, setWebPip] = useState(() => isVideoInWebPip(videoRef.current));
  const [bgActive, setBgActive] = useState(
    () => typeof document !== "undefined" && document.hidden && backgroundPlay && active && autoPlay && isBackgroundSessionActive(),
  );
  const [backgroundSuspended, setBackgroundSuspended] = useState(false);
  const bgKeepAlive = active && backgroundPlay && bgActive;
  const effectiveActive = active && (!docHidden || nativePip || bgKeepAlive);
  const pipActive = webPip || (nativePip && active);
  const shouldBackgroundSuspend = docHidden && !bgKeepAlive && !pipActive;
  const latest = useRef({ active: effectiveActive, propActive: active, backgroundPlay, bgActive, bgKeepAlive, trace, beforePlay });
  latest.current = { active: effectiveActive, propActive: active, backgroundPlay, bgActive, bgKeepAlive, trace, beforePlay };
  const wanted = useRef(autoPlay);
  const mounted = useRef(true);
  const playSeq = useRef(0);
  const previous = useRef(effectiveActive);
  const suspendedByHidden = useRef(false);
  useLayoutEffect(() => { wanted.current = autoPlay; }, [src, autoPlay]);

  const inPip = (v: HTMLVideoElement | null) =>
    !!v && (
      isVideoInWebPip(v)
      || (isNativePipActive() && latest.current.propActive)
    );

  useEffect(() => {
    if ((!active || !backgroundPlay) && bgActive) {
      setBgActive(false);
    }
  }, [active, backgroundPlay, bgActive]);

  useEffect(() => {
    if (!shouldBackgroundSuspend) {
      setBackgroundSuspended(false);
      return;
    }
    const timer = window.setTimeout(() => {
      const v = videoRef.current;
      if (typeof document !== "undefined" && document.hidden && !latest.current.bgKeepAlive && !inPip(v)) {
        setBackgroundSuspended(true);
      }
    }, backgroundSuspendDelayMs);
    return () => window.clearTimeout(timer);
  }, [shouldBackgroundSuspend, backgroundSuspendDelayMs, videoRef]);
  const isBackgroundSuspended = backgroundSuspended && shouldBackgroundSuspend;

  const suspend = useCallback((source?: string, syncWantedFromElement = true) => {
    const v = videoRef.current;
    if (!v || inPip(v)) return false;
    playSeq.current += 1;
    if (syncWantedFromElement && v.readyState >= 2) wanted.current = !v.paused;
    v.pause();
    const hls = hlsRef.current;
    // Let an in-flight manifest finish, but stop fragment loading for hidden pages.
    if (hls?.levels.length) hls.stopLoad();
    latest.current.trace("page.suspended", source ? { play_wanted: wanted.current, source } : { play_wanted: wanted.current });
    return true;
  }, [videoRef, hlsRef]);

  const play = useCallback((source: string, automatic = false) => {
    const v = videoRef.current;
    if (!v) return;
    // Explicit media-session play may resume an opt-in background session while hidden.
    if (
      source === "media_session"
      && !automatic
      && mounted.current
      && latest.current.backgroundPlay
      && latest.current.propActive
      && typeof document !== "undefined"
      && document.hidden
    ) {
      latest.current.bgActive = true;
      latest.current.bgKeepAlive = true;
      latest.current.active = true;
      previous.current = true;
      setBgActive(true);
    }
    if (!mounted.current || (!latest.current.active && !inPip(v)) || (automatic && !wanted.current)) {
      latest.current.trace("play.blocked", { source, inactive: !latest.current.active, play_wanted: wanted.current });
      return;
    }
    wanted.current = true;
    const hls = hlsRef.current;
    if (hls?.levels.length && !hls.loadingEnabled) {
      const target = v.currentTime > 0 ? v.currentTime : (hls.config.startPosition >= 0 ? hls.config.startPosition : -1);
      hls.startLoad(target);
    }
    const seq = ++playSeq.current;
    const isStillCurrent = () =>
      playSeq.current === seq
      && mounted.current
      && (latest.current.active || inPip(v))
      && wanted.current;
    const runPlay = () => {
      if (playSeq.current !== seq) return;
      if (!mounted.current || (!latest.current.active && !inPip(v)) || !wanted.current) {
        latest.current.trace("play.blocked", { source, inactive: !latest.current.active, play_wanted: wanted.current });
        return;
      }
      latest.current.trace("play.request", { source });
      v.play().then(() => {
        // The page or explicit pause intent may have changed while play() was pending.
        if (!mounted.current || (!latest.current.active && !inPip(v)) || !wanted.current) v.pause();
      }).catch(e => latest.current.trace("play.rejected", { source, error_name: e?.name }));
    };
    const prep = latest.current.beforePlay?.(v, source, isStillCurrent);
    if (prep && typeof (prep as PromiseLike<void>).then === "function") {
      void Promise.resolve(prep).then(runPlay, runPlay);
      return;
    }
    runPlay();
  }, [videoRef, hlsRef]);

  const resume = useCallback((source: string) => {
    const v = videoRef.current;
    if (!v) return;
    const hls = hlsRef.current;
    if (hls?.levels.length && !hls.loadingEnabled) {
      const target = v.currentTime > 0 ? v.currentTime : (hls.config.startPosition >= 0 ? hls.config.startPosition : -1);
      hls.startLoad(target);
    }
    if (wanted.current && (hls?.levels.length || v.readyState > 0)) play(source, true);
  }, [play, videoRef, hlsRef]);

  const pause = useCallback((source = "handle") => {
    playSeq.current += 1;
    wanted.current = false;
    latest.current.trace("pause.request", { source });
    const v = videoRef.current;
    v?.pause();
    if (
      typeof document !== "undefined"
      && document.hidden
      && !inPip(v)
      && latest.current.bgActive
    ) {
      latest.current.bgActive = false;
      latest.current.bgKeepAlive = false;
      latest.current.active = false;
      setBgActive(false);
      const hls = hlsRef.current;
      if (hls?.levels.length) hls.stopLoad();
    }
  }, [videoRef, hlsRef]);

  useEffect(() => subscribeNativePip(({ active: pipActive, dismissed }) => {
    setNativePip(pipActive);
    if (pipActive) {
      if (latest.current.propActive) {
        latest.current.active = true;
        previous.current = true;
      }
      return;
    }
    const v = videoRef.current;
    if (!dismissed && (typeof document === "undefined" || !document.hidden)) {
      return;
    }
    if (
      latest.current.backgroundPlay
      && latest.current.propActive
      && (wanted.current || (!!v && !v.paused && !v.ended))
    ) {
      latest.current.bgActive = true;
      latest.current.bgKeepAlive = true;
      latest.current.active = true;
      previous.current = true;
      setBgActive(true);
      latest.current.trace("page.background_continue", {
        play_wanted: wanted.current,
        source: dismissed ? "native_pip_dismiss" : "native_pip_exit",
      });
      return;
    }
    const hidden = typeof document !== "undefined" && document.hidden;
    latest.current.bgActive = false;
    latest.current.bgKeepAlive = false;
    setBgActive(false);
    if (hidden) {
      latest.current.active = false;
      previous.current = false;
    }
    if (dismissed) wanted.current = false;
    if (v && !inPip(v)) {
      playSeq.current += 1;
      v.pause();
      if (hlsRef.current?.levels.length) hlsRef.current.stopLoad();
      latest.current.trace("page.suspended", {
        play_wanted: wanted.current,
        source: dismissed ? "native_pip_dismiss" : "native_pip_exit",
      });
    }
  }), [videoRef, hlsRef]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      const hidden = document.hidden;
      if (hidden) {
        const v = videoRef.current;
        if (inPip(v)) {
          setDocHidden(true);
          return;
        }
        const keepInBackground = latest.current.backgroundPlay
          && latest.current.propActive
          && (wanted.current || (!!v && !v.paused && !v.ended));
        if (keepInBackground) {
          latest.current.bgActive = true;
          latest.current.bgKeepAlive = true;
          latest.current.active = true;
          previous.current = true;
          setBgActive(true);
          setDocHidden(true);
          latest.current.trace("page.background_continue", { play_wanted: wanted.current });
          return;
        }
        latest.current.bgActive = false;
        latest.current.bgKeepAlive = false;
        setBgActive(false);
        latest.current.active = false;
        if (previous.current) {
          previous.current = false;
          // Pause and halt HLS segment downloads synchronously before the OS freezes WebView JS.
          // Do not overwrite wanted from v.paused here because mobile WebView may have already
          // paused the media element natively right before dispatching visibilitychange.
          if (suspend("page_hidden", false)) suspendedByHidden.current = true;
        }
        setDocHidden(true);
        return;
      }
      const nextActive = latest.current.propActive;
      latest.current.bgActive = false;
      latest.current.bgKeepAlive = false;
      setBgActive(false);
      latest.current.active = nextActive;
      if (suspendedByHidden.current) {
        suspendedByHidden.current = false;
        if (nextActive) {
          previous.current = true;
          resume("page_visible");
        }
      }
      setDocHidden(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [suspend, resume, videoRef]);

  useLayoutEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    mounted.current = true;
    if (!effectiveActive) {
      if (suspendedByHidden.current) {
        suspendedByHidden.current = false;
        previous.current = false;
        return;
      }
      // Keep Picture-in-Picture playing across tab/page navigation until PiP exits.
      if (inPip(v)) {
        previous.current = effectiveActive;
        return;
      }
      // Include pauses made through native/PiP controls, which bypass our buttons.
      suspend(undefined, !docHidden);
    } else if (!previous.current) {
      resume("page_active");
    }
    previous.current = effectiveActive;
  }, [effectiveActive, docHidden, suspend, resume, videoRef]);

  useLayoutEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const guard = () => {
      if (latest.current.active || inPip(v)) return;
      latest.current.trace("play.blocked", { source: "media_event", inactive: true });
      v.pause();
      if (hlsRef.current?.levels.length) hlsRef.current.stopLoad();
    };
    const unbindWebPip = bindVideoWebPipEvents(v, (entered) => {
      if (entered) {
        setWebPip(true);
        return;
      }
      setWebPip(false);
      if (latest.current.active) return;
      const hidden = typeof document !== "undefined" && document.hidden;
      if (
        hidden
        && latest.current.backgroundPlay
        && latest.current.propActive
        && (wanted.current || (!v.paused && !v.ended))
      ) {
        latest.current.bgActive = true;
        latest.current.bgKeepAlive = true;
        latest.current.active = true;
        previous.current = true;
        setBgActive(true);
        latest.current.trace("page.background_continue", {
          play_wanted: wanted.current,
          source: "pip_exit",
        });
        return;
      }
      wanted.current = !v.paused;
      v.pause();
      if (hlsRef.current?.levels.length) hlsRef.current.stopLoad();
      latest.current.trace("page.suspended", { play_wanted: wanted.current, source: "pip_exit" });
    });
    const unregisterPlayWanted = registerVideoPlayWanted(v, () => wanted.current);
    v.addEventListener("play", guard);
    v.addEventListener("playing", guard);
    return () => {
      playSeq.current += 1;
      mounted.current = false;
      unregisterPlayWanted();
      unbindWebPip();
      v.removeEventListener("play", guard);
      v.removeEventListener("playing", guard);
      v.pause();
    };
  }, [videoRef, hlsRef]);

  return {
    active: effectiveActive,
    hidden: docHidden,
    backgroundSuspended: isBackgroundSuspended,
    play,
    pause,
    setPlayWanted: (on: boolean) => { wanted.current = on; },
    isActive: () => mounted.current && (latest.current.active || inPip(videoRef.current)),
    isPlayWanted: () => wanted.current,
  };
}
