import { useEffect, useRef, type RefObject } from "react";
import { isLinuxWebKit, isMobile } from "../../shared/api/api";
import { isAnyPipActive, subscribeAnyPip } from "./pip";
import "../../styles/ambient-glow.css";

// Rely on GPU bilinear upscaling of a tiny sample grid on both desktop (12x7 @ 4 Hz)
// and mobile (8x5 @ 2.5 Hz) instead of CPU/Skia canvas or viewport CSS blur passes (#240).
const MOBILE_GLOW = isMobile;
const SAMPLE_WIDTH = MOBILE_GLOW ? 8 : 12;
const SAMPLE_HEIGHT = MOBILE_GLOW ? 5 : 7;
const SAMPLE_INTERVAL_MS = MOBILE_GLOW ? 400 : 250;

/**
 * Linux WebKitGTK + GStreamer hardware decode (DMABUF / External OES) fails to map
 * `<video>` textures back into a 2D canvas and can hang the WebProcess on first frame (#291).
 */
export function isAmbientGlowSupported(): boolean {
  return !isLinuxWebKit;
}

type VideoFrameCallback = (now: number, metadata: unknown) => void;
type FrameVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: VideoFrameCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/** A low-resolution color wash sampled from the playing video. */
export default function AmbientGlow({ videoRef, active }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  active: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const supported = isAmbientGlowSupported();

  useEffect(() => {
    if (!active || !supported) return;
    const video = videoRef.current as FrameVideo | null;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return;

    if (canvas.width !== SAMPLE_WIDTH) canvas.width = SAMPLE_WIDTH;
    if (canvas.height !== SAMPLE_HEIGHT) canvas.height = SAMPLE_HEIGHT;

    let disposed = false;
    let frameHandle = 0;
    let nextFrameTimer = 0;
    let fallbackTimer = 0;
    let lastDraw = 0;
    let rendered = 0;

    const cancelNextFrameTimer = () => {
      if (nextFrameTimer) {
        window.clearTimeout(nextFrameTimer);
        nextFrameTimer = 0;
      }
    };

    const stopRvfc = () => {
      cancelNextFrameTimer();
      if (frameHandle && video.cancelVideoFrameCallback) {
        video.cancelVideoFrameCallback(frameHandle);
        frameHandle = 0;
      }
    };

    const stopFallback = () => {
      if (fallbackTimer) {
        window.clearInterval(fallbackTimer);
        fallbackTimer = 0;
      }
    };

    const isPausedByHost = () => document.hidden || isAnyPipActive(video);
    let pausedByHost = isPausedByHost();

    const draw = (force = false) => {
      if (disposed) return;
      const now = performance.now();
      if (!force && lastDraw > 0 && now - lastDraw < SAMPLE_INTERVAL_MS) return;
      if (pausedByHost || isPausedByHost() || video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      if (!force && video.paused && rendered > 0) return;
      lastDraw = now;
      try {
        context.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
        rendered += 1;
        if (rendered === 1) canvas.dataset.frames = "1";
      } catch {
        // A tainted source cannot be sampled; keep the player usable without the glow.
        disposed = true;
        stopRvfc();
        stopFallback();
      }
    };

    const hasRvfc = typeof video.requestVideoFrameCallback === "function";
    const syncFallback = () => {
      if (disposed || hasRvfc) return;
      if (pausedByHost || isPausedByHost() || video.paused || video.ended) {
        stopFallback();
      } else if (!fallbackTimer) {
        fallbackTimer = window.setInterval(() => draw(), SAMPLE_INTERVAL_MS);
      }
    };

    const armNextRvfc = () => {
      if (disposed || !hasRvfc || pausedByHost || isPausedByHost()) return;
      if (video.ended || (video.paused && rendered > 0)) {
        stopRvfc();
        return;
      }
      if (frameHandle || nextFrameTimer) return;
      const waitMs = lastDraw > 0
        ? Math.max(0, SAMPLE_INTERVAL_MS - (performance.now() - lastDraw))
        : 0;
      if (waitMs > 0) {
        nextFrameTimer = window.setTimeout(() => {
          nextFrameTimer = 0;
          if (disposed || pausedByHost || isPausedByHost() || video.ended || (video.paused && rendered > 0) || frameHandle) return;
          frameHandle = video.requestVideoFrameCallback!(onFrame);
        }, waitMs);
      } else {
        frameHandle = video.requestVideoFrameCallback!(onFrame);
      }
    };

    const onFrame: VideoFrameCallback = () => {
      frameHandle = 0;
      if (disposed || pausedByHost || isPausedByHost()) return;
      draw();
      armNextRvfc();
    };

    const schedule = () => {
      if (disposed || pausedByHost || isPausedByHost()) return;
      if (hasRvfc) {
        armNextRvfc();
        return;
      }
      syncFallback();
    };

    const onPlay = () => {
      schedule();
    };
    const onPauseOrEnded = () => {
      if (hasRvfc) stopRvfc();
      else stopFallback();
    };
    const drawNow = () => {
      cancelNextFrameTimer();
      draw(true);
      schedule();
    };
    const onVisibility = () => {
      pausedByHost = isPausedByHost();
      if (pausedByHost) {
        stopRvfc();
        stopFallback();
        return;
      }
      draw(true);
      schedule();
    };

    video.addEventListener("loadeddata", drawNow);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", drawNow);
    video.addEventListener("pause", onPauseOrEnded);
    video.addEventListener("ended", onPauseOrEnded);
    video.addEventListener("seeked", drawNow);
    document.addEventListener("visibilitychange", onVisibility);
    const unsubPip = subscribeAnyPip(onVisibility);
    draw(true);
    schedule();

    return () => {
      disposed = true;
      unsubPip();
      stopRvfc();
      stopFallback();
      video.removeEventListener("loadeddata", drawNow);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", drawNow);
      video.removeEventListener("pause", onPauseOrEnded);
      video.removeEventListener("ended", onPauseOrEnded);
      video.removeEventListener("seeked", drawNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, supported, videoRef]);

  if (!supported) return null;

  return (
    <div className={`hg-ambient-glow${MOBILE_GLOW ? " is-mobile" : ""}`} data-ambient-glow="on" aria-hidden="true">
      <canvas
        ref={canvasRef}
        width={SAMPLE_WIDTH}
        height={SAMPLE_HEIGHT}
        className="hg-ambient-glow-canvas"
      />
    </div>
  );
}
