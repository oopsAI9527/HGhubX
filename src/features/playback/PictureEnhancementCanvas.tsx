import { useEffect, useRef, type RefObject } from "react";
import { isMobile } from "../../shared/api/api";
import type { EnhanceStrength } from "../../shared/model/store";
import { isAnyPipActive, subscribeAnyPip } from "./pip";
import "../../styles/super-resolution.css";

type GL = WebGLRenderingContext | WebGL2RenderingContext;
type TimerQuery = {
  TIME_ELAPSED_EXT: number;
  QUERY_RESULT_AVAILABLE_EXT: number;
  createQueryEXT(): object | null;
  beginQueryEXT(target: number, query: object): void;
  endQueryEXT(target: number): void;
  getQueryObjectEXT(query: object, name: number): boolean;
  deleteQueryEXT(query: object): void;
};

export type PictureEnhancementSession = { key: string; enabled: boolean; bypass: boolean };

const RAW_SAMPLE_MS = 600;
const SAMPLE_MS = 1400;
const MIN_COVERAGE = 0.93;
const WARM_UP_LIMIT_MS = 500;
const SOURCE_PIXEL_BUDGET = 1920 * 1080;
const OUTPUT_PIXEL_BUDGET = isMobile ? 1280 * 720 : 1920 * 1080;
const STRENGTH: Record<EnhanceStrength, number> = { standard: 0.12, strong: 0.16, extreme: 0.20 };

const FRAGMENT_PRECISION = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif`;

const FRAGMENT = `
VARYING vec2 uv;
uniform sampler2D source;
uniform vec2 texel;
uniform mediump float strength;

void main() {
  mediump vec3 center = SAMPLE(source, uv).rgb;
  mediump vec3 left = SAMPLE(source, uv - vec2(texel.x, 0.0)).rgb;
  mediump vec3 right = SAMPLE(source, uv + vec2(texel.x, 0.0)).rgb;
  mediump vec3 top = SAMPLE(source, uv - vec2(0.0, texel.y)).rgb;
  mediump vec3 bottom = SAMPLE(source, uv + vec2(0.0, texel.y)).rgb;
  mediump float lo = min(center.g, min(min(left.g, right.g), min(top.g, bottom.g)));
  mediump float hi = max(center.g, max(max(left.g, right.g), max(top.g, bottom.g)));
  mediump float weight = -strength * sqrt(clamp(min(lo, 1.0 - hi) / max(hi, 0.001), 0.0, 1.0));
  COLOR = vec4(clamp((center + weight * (left + right + top + bottom)) / (1.0 + 4.0 * weight), 0.0, 1.0), 1.0);
}`;

function shader(gl: GL, kind: number, source: string) {
  const result = gl.createShader(kind);
  if (!result) return null;
  gl.shaderSource(result, source);
  gl.compileShader(result);
  if (gl.getShaderParameter(result, gl.COMPILE_STATUS)) return result;
  gl.deleteShader(result);
  return null;
}

// WebGL 2 fences and the WebGL 1 timer extension both expose nonblocking
// completion. Keep one frame in flight and poll it on the next source frame.
function frameCompletion(gl: GL, gl2: WebGL2RenderingContext | null) {
  if (gl2) {
    let fence: WebGLSync | null = null;
    return {
      begin() {},
      end() {
        fence = gl2.fenceSync(gl2.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (!fence) throw new Error("Picture enhancement fence unavailable");
      },
      poll() {
        if (!fence) return true;
        const status = gl2.clientWaitSync(fence, 0, 0);
        if (status === gl2.TIMEOUT_EXPIRED) return false;
        if (status === gl2.WAIT_FAILED) throw new Error("Picture enhancement fence failed");
        gl2.deleteSync(fence);
        fence = null;
        return true;
      },
      dispose() { if (fence) gl2.deleteSync(fence); },
    };
  }
  const ext = gl.getExtension("EXT_disjoint_timer_query") as TimerQuery | null;
  const query = ext?.createQueryEXT();
  if (!ext || !query) return null;
  return {
    begin() { ext.beginQueryEXT(ext.TIME_ELAPSED_EXT, query); },
    end() { ext.endQueryEXT(ext.TIME_ELAPSED_EXT); },
    poll() { return ext.getQueryObjectEXT(query, ext.QUERY_RESULT_AVAILABLE_EXT); },
    dispose() { ext.deleteQueryEXT(query); },
  };
}

function createRenderer(canvas: HTMLCanvasElement) {
  const options: WebGLContextAttributes = { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "low-power" };
  const gl2 = canvas.getContext("webgl2", options) as WebGL2RenderingContext | null;
  const gl = gl2 ?? (canvas.getContext("webgl", options) as WebGLRenderingContext | null);
  if (!gl) return null;
  const releaseContext = () => {
    if (!gl.isContextLost()) gl.getExtension("WEBGL_lose_context")?.loseContext();
    canvas.width = 0;
    canvas.height = 0;
  };
  const completion = frameCompletion(gl, gl2);
  if (!completion) {
    releaseContext();
    return null;
  }
  const version = gl2 ? "#version 300 es\n" : "";
  const out = gl2 ? "out" : "varying";
  const input = gl2 ? "in" : "attribute";
  const vertex = shader(gl, gl.VERTEX_SHADER, `${version}
    precision highp float;
    ${input} vec2 position;
    ${out} vec2 uv;
    void main() {
      gl_Position = vec4(position, 0.0, 1.0);
      uv = vec2(position.x * 0.5 + 0.5, 0.5 - position.y * 0.5);
    }`);
  const fragment = shader(gl, gl.FRAGMENT_SHADER, `${version}
    ${FRAGMENT_PRECISION}
    #define VARYING ${gl2 ? "in" : "varying"}
    #define SAMPLE ${gl2 ? "texture" : "texture2D"}
    #define COLOR ${gl2 ? "color" : "gl_FragColor"}
    ${gl2 ? "out vec4 color;" : ""}
    ${FRAGMENT}`);
  const program = gl.createProgram();
  const points = gl.createBuffer();
  const texture = gl.createTexture();
  const dispose = () => {
    completion.dispose();
    gl.deleteTexture(texture);
    gl.deleteBuffer(points);
    gl.deleteProgram(program);
    releaseContext();
  };
  if (vertex && fragment && program) {
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, "position");
    gl.linkProgram(program);
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!program || !points || !texture || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
    dispose();
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, points);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const texel = gl.getUniformLocation(program, "texel");
  const strength = gl.getUniformLocation(program, "strength");
  let width = 0;
  let height = 0;
  return {
    draw(video: HTMLVideoElement, power: EnhanceStrength, targetW: number, targetH: number, validateUpload = false) {
      const w = video.videoWidth;
      const h = video.videoHeight;
      const sourceResized = width !== w || height !== h;
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        gl.viewport(0, 0, targetW, targetH);
      }
      if (sourceResized) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.uniform2f(texel, 1 / w, 1 / h);
        width = w;
        height = h;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      }
      if ((sourceResized || validateUpload) && gl.getError() !== gl.NO_ERROR) {
        throw new Error("Picture enhancement texture unavailable");
      }
      gl.uniform1f(strength, STRENGTH[power]);
      completion.begin();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      completion.end();
      gl.flush();
    },
    poll: completion.poll,
    dispose,
  };
}

type Props = {
  videoRef: RefObject<HTMLVideoElement | null>;
  fit: "contain" | "cover";
  strength: EnhanceStrength;
  active?: boolean;
  session: PictureEnhancementSession;
  onStatus: (data: Record<string, unknown>) => void;
};

export default function PictureEnhancementCanvas({ videoRef, fit, strength, active = true, session, onStatus }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const options = useRef({ fit, strength, active, onStatus });
  options.current = { fit, strength, active, onStatus };
  const syncHostActivityRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    syncHostActivityRef.current?.();
  }, [active]);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    if (session.bypass) {
      canvas.style.display = "none";
      canvas.width = 0;
      canvas.height = 0;
      canvas.dataset.pictureEnhancement = "original";
      return;
    }
    let renderer: ReturnType<typeof createRenderer> = null;
    let callback: number | undefined;
    let timer = 0;
    let pausedDrawRaf = 0;
    let pendingPausedDraw = false;
    let stopped = false;
    let listenersAttached = false;
    let unsubNativePip: (() => void) | null = null;
    let resizeObserver: ResizeObserver | null = null;
    // Continuous per-frame `dataset.frames` DOM mutations are only needed in dev/test harnesses;
    // production writes `dataset.frames = "1"` once on entering enhanced mode.
    const trackFrameCounter = import.meta.env.DEV
      || (typeof window !== "undefined" && (
        new URLSearchParams(window.location.search).has("picture-enhancement-test")
        || "__HG_DEBUG_FRAMES__" in window
      ));
    let pendingAt: number | null = null;
    let enhanced = false;
    let frames = 0;
    let rawAt = 0;
    let rawFrame = 0;
    let rawMediaTime = 0;
    let frameMs = 0;
    let probeAt = 0;
    let probeFrame = 0;
    let probeMediaTime = 0;
    let completed = 0;
    let late = 0;
    let staleTicks = 0;
    let warming = false;
    let suspended = false;
    let resumedAt = 0;
    let previousMediaTime = -1;
    let lastSubmissionTime = 0;
    let lastSubmissionVideoTime = 0;
    let lastRate = Math.max(0.25, video.playbackRate || 1);

    let zeroSized = false;
    let displayWidth = 0;
    let displayHeight = 0;
    const measureLayout = () => {
      const host = canvas.parentElement;
      const vw = video.clientWidth;
      const vh = video.clientHeight;
      const hw = host ? host.clientWidth : vw;
      const hh = host ? host.clientHeight : vh;
      zeroSized = vw <= 0 || vh <= 0 || hw <= 0 || hh <= 0;
      displayWidth = Math.max(0, vw);
      displayHeight = Math.max(0, vh);
    };
    measureLayout();
    const isZeroSized = () => zeroSized;
    const targetCanvasSize = (w: number, h: number) => {
      const budgetScale = Math.sqrt(OUTPUT_PIXEL_BUDGET / (w * h));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      let displayPhysicalScale = 1.5;
      if (displayWidth > 0 && displayHeight > 0) {
        const ratio = options.current.fit === "cover"
          ? Math.max(displayWidth / w, displayHeight / h)
          : Math.min(displayWidth / w, displayHeight / h);
        displayPhysicalScale = ratio * dpr;
      }
      const scale = Math.min(1.5, displayPhysicalScale, budgetScale);
      return {
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
      };
    };
    const isPausedByHost = () => !options.current.active || document.hidden || isAnyPipActive(video);
    const canRun = () =>
      !stopped && !isPausedByHost() && !video.paused && !video.ended && !video.seeking
      && video.readyState >= 3 && video.videoWidth > 0 && video.videoHeight > 0 && !isZeroSized();
    const hide = () => {
      if (canvas.style.display !== "none") canvas.style.display = "none";
      enhanced = false;
    };
    const stopPausedDraw = () => {
      if (pausedDrawRaf) {
        window.cancelAnimationFrame(pausedDrawRaf);
        pausedDrawRaf = 0;
      }
    };
    const stopTimers = () => {
      if (callback !== undefined) {
        video.cancelVideoFrameCallback?.(callback);
        callback = undefined;
      }
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
    };
    const settlePending = (countFrame = true): boolean => {
      if (pendingAt === null) return true;
      if (!renderer?.poll()) return false;
      if (countFrame && !suspended && !warming) {
        completed += 1;
        if (enhanced) {
          frames += 1;
          if (trackFrameCounter) canvas.dataset.frames = String(frames);
        }
      }
      pendingAt = null;
      warming = false;
      suspended = false;
      resumedAt = 0;
      late = 0;
      staleTicks = 0;
      return true;
    };
    const suspendPending = () => {
      if (pendingAt === null) {
        warming = false;
        suspended = false;
        resumedAt = 0;
        return;
      }
      try {
        if (!settlePending(false)) {
          suspended = true;
          resumedAt = 0;
        }
      } catch {
        bypass("graphics-error");
      }
    };
    const resetToProbing = () => {
      hide();
      pendingPausedDraw = false;
      canvas.dataset.pictureEnhancement = "probing";
      delete canvas.dataset.frames;
      rawAt = rawFrame = rawMediaTime = frameMs = probeAt = probeFrame = probeMediaTime = completed = late = staleTicks = frames = 0;
      previousMediaTime = -1;
      lastSubmissionTime = 0;
      lastSubmissionVideoTime = 0;
      lastRate = Math.max(0.25, video.playbackRate || 1);
      suspendPending();
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      syncHostActivityRef.current = null;
      pendingPausedDraw = false;
      hide();
      stopTimers();
      stopPausedDraw();
      resizeObserver?.disconnect();
      if (listenersAttached) {
        listenersAttached = false;
        unsubNativePip?.();
        unsubNativePip = null;
        canvas.removeEventListener("webglcontextlost", contextLost);
        video.removeEventListener("emptied", onEmptied);
        video.removeEventListener("seeking", onSeeking);
        video.removeEventListener("seeked", onSeeked);
        video.removeEventListener("ratechange", onRateChange);
        video.removeEventListener("pause", onPauseOrWait);
        video.removeEventListener("waiting", onPauseOrWait);
        video.removeEventListener("ended", onPauseOrWait);
        video.removeEventListener("play", syncTimers);
        video.removeEventListener("playing", syncTimers);
        video.removeEventListener("canplay", onMediaReady);
        video.removeEventListener("loadeddata", onMediaReady);
        video.removeEventListener("resize", onVideoResize);
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      renderer?.dispose();
      renderer = null;
      canvas.width = 0;
      canvas.height = 0;
    };
    const bypass = (reason: string) => {
      session.bypass = true;
      canvas.dataset.pictureEnhancement = "original";
      delete canvas.dataset.frames;
      options.current.onStatus({ mode: "original", reason });
      stop();
    };
    const contextLost = () => bypass("context-lost");
    if (typeof video.requestVideoFrameCallback !== "function") {
      bypass("frame-callback-unavailable");
      return;
    }

    const drawPausedFrame = () => {
      pausedDrawRaf = 0;
      if (stopped || !enhanced || !renderer || isPausedByHost() || video.seeking || !video.paused || video.ended || video.readyState < 2 || !video.videoWidth || !video.videoHeight || isZeroSized()) {
        return;
      }
      try {
        if (video.videoWidth * video.videoHeight > SOURCE_PIXEL_BUDGET) {
          bypass("resolution-budget");
          return;
        }
        if (!settlePending(false)) {
          pausedDrawRaf = window.requestAnimationFrame(drawPausedFrame);
          return;
        }
        pendingPausedDraw = false;
        const target = targetCanvasSize(video.videoWidth, video.videoHeight);
        renderer.draw(video, options.current.strength, target.width, target.height);
        const now = performance.now();
        pendingAt = now;
        suspended = true;
        resumedAt = 0;
        lastSubmissionTime = now;
        lastSubmissionVideoTime = video.currentTime;
        staleTicks = 0;
        // Draw and reveal in the same rendering cycle. A hidden canvas's
        // previous default framebuffer need not survive compositing.
        canvas.style.display = "block";
        canvas.dataset.pictureEnhancement = "enhanced";
        frames += 1;
        if (trackFrameCounter || !canvas.dataset.frames) {
          canvas.dataset.frames = String(frames);
        }
      } catch {
        bypass("graphics-error");
      }
    };
    const schedulePausedDraw = () => {
      if (!stopped && enhanced && video.paused && !video.ended && !isPausedByHost() && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && !isZeroSized()) {
        if (!pausedDrawRaf) pausedDrawRaf = window.requestAnimationFrame(drawPausedFrame);
      }
    };

    const render = (frame: VideoFrameCallbackMetadata) => {
      callback = undefined;
      if (!canRun()) {
        stopTimers();
        suspendPending();
        return;
      }
      staleTicks = 0;
      callback = video.requestVideoFrameCallback(drawFrame);
      const now = performance.now();
      if (!settlePending()) {
        if (!timer) armWatchdog();
        if (!warming && ++late >= 3) bypass("missed-frame-budget");
        return;
      }
      if (!timer) armWatchdog();
      if (frame.mediaTime <= previousMediaTime) return;
      previousMediaTime = frame.mediaTime;
      const rate = Math.max(0.25, video.playbackRate || 1);
      if (!rawAt) {
        rawAt = now;
        rawFrame = frame.presentedFrames;
        rawMediaTime = frame.mediaTime;
        lastRate = rate;
        if (!frameMs) return;
      }
      if (rawAt > 0) {
        const elapsed = now - rawAt;
        const frameCount = frame.presentedFrames - rawFrame;
        const mediaDelta = frame.mediaTime - rawMediaTime;
        if (elapsed >= RAW_SAMPLE_MS && frameCount >= 6 && mediaDelta > 0.25 && video.videoWidth > 0 && video.videoHeight > 0) {
          if (elapsed > (mediaDelta * 1000 / rate) * 1.35 + 100) {
            rawAt = now;
            rawFrame = frame.presentedFrames;
            rawMediaTime = frame.mediaTime;
            if (!frameMs) return;
          } else {
            const measuredMs = Math.max(1000 / 120, (mediaDelta * 1000) / (frameCount * rate));
            frameMs = frameMs ? frameMs * 0.5 + measuredMs * 0.5 : measuredMs;
            rawAt = -1;
          }
        } else if (!frameMs) {
          return;
        }
      }
      if (!frameMs) return;
      const firstProbeFrame = !probeAt;
      if (firstProbeFrame) {
        if (video.videoWidth * video.videoHeight > SOURCE_PIXEL_BUDGET) {
          bypass("resolution-budget");
          return;
        }
        if (!renderer) {
          renderer = createRenderer(canvas);
          if (!renderer) {
            bypass("graphics-unavailable");
            return;
          }
          const target = targetCanvasSize(video.videoWidth, video.videoHeight);
          renderer.draw(video, options.current.strength, target.width, target.height);
          pendingAt = performance.now();
          lastSubmissionTime = pendingAt;
          lastSubmissionVideoTime = video.currentTime;
          warming = true;
          return;
        }
        probeAt = now;
        probeFrame = frame.presentedFrames;
        probeMediaTime = frame.mediaTime;
      }
      const elapsed = now - probeAt;
      const mediaElapsedMs = Math.max(0, (frame.mediaTime - probeMediaTime) * 1000 / rate);
      const check = elapsed >= SAMPLE_MS && mediaElapsedMs >= SAMPLE_MS * 0.5;
      let coverage = 0;
      if (check) {
        const presentedDelta = frame.presentedFrames - probeFrame;
        const effectiveElapsed = Math.min(elapsed, mediaElapsedMs);
        const expected = Math.max(1, presentedDelta > 0 ? presentedDelta : Math.round(effectiveElapsed / frameMs));
        coverage = completed / expected;
        if (coverage < MIN_COVERAGE) {
          bypass("missed-frame-budget");
          return;
        }
        if (presentedDelta >= 6 && mediaElapsedMs >= SAMPLE_MS * 0.8) {
          const cleanMs = Math.max(1000 / 120, mediaElapsedMs / presentedDelta);
          frameMs = frameMs * 0.7 + cleanMs * 0.3;
        }
        probeAt = now;
        probeFrame = frame.presentedFrames;
        probeMediaTime = frame.mediaTime;
        completed = late = 0;
      }
      if (video.videoWidth * video.videoHeight > SOURCE_PIXEL_BUDGET) {
        bypass("resolution-budget");
        return;
      }
      const target = targetCanvasSize(video.videoWidth, video.videoHeight);
      renderer?.draw(video, options.current.strength, target.width, target.height, firstProbeFrame);
      pendingAt = now;
      lastSubmissionTime = now;
      lastSubmissionVideoTime = video.currentTime;
      if (check || (enhanced && canvas.style.display !== "block")) {
        // Draw and reveal in the same rendering cycle. A hidden canvas's
        // previous default framebuffer need not survive compositing.
        canvas.style.display = "block";
        canvas.dataset.pictureEnhancement = "enhanced";
        if (!enhanced) {
          enhanced = true;
          frames = Math.max(1, frames);
          canvas.dataset.frames = String(frames);
          options.current.onStatus({ mode: "enhanced", coverage: Math.round(coverage * 100), source_fps: Math.round(1000 / frameMs) });
        }
      }
    };
    const drawFrame = (_: number, frame: VideoFrameCallbackMetadata) => {
      try { render(frame); } catch { bypass("graphics-error"); }
    };
    const computeWatchdogDelayMs = (forStallFollowup = false): number => {
      if (forStallFollowup) return 60;
      const rate = Math.max(0.25, video.playbackRate || 1);
      const effectiveFrameMs = frameMs || (1000 / 30 / rate);
      const limit = warming ? WARM_UP_LIMIT_MS : Math.max(90, 3 * effectiveFrameMs);
      const staleLimit = Math.max(180, 4 * effectiveFrameMs);
      const elapsed = lastSubmissionTime > 0 ? Math.max(0, performance.now() - lastSubmissionTime) : 0;
      return Math.min(250, Math.max(150, Math.round(limit), Math.round(staleLimit - elapsed)));
    };
    const armWatchdog = (forStallFollowup = false) => {
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
      if (!canRun()) return;
      timer = window.setTimeout(watchdogTick, computeWatchdogDelayMs(forStallFollowup));
    };
    const watchdogTick = () => {
      timer = 0;
      if (!canRun()) {
        stopTimers();
        suspendPending();
        return;
      }
      const rate = Math.max(0.25, video.playbackRate || 1);
      const effectiveFrameMs = frameMs || (1000 / 30 / rate);
      const limit = warming ? WARM_UP_LIMIT_MS : Math.max(90, 3 * effectiveFrameMs);
      const staleLimit = Math.max(180, 4 * effectiveFrameMs);
      const now = performance.now();
      if (suspended && !resumedAt) resumedAt = now;
      const pendingElapsed = pendingAt !== null ? now - (suspended ? resumedAt : pendingAt) : 0;
      if (pendingAt !== null && pendingElapsed > limit * 0.8) {
        try {
          settlePending();
        } catch {
          bypass("graphics-error");
          return;
        }
      }
      if (pendingAt !== null && now - (suspended ? resumedAt : pendingAt) > limit) {
        staleTicks = 0;
        bypass("missing-frame-completion");
        return;
      } else if (enhanced && lastSubmissionTime > 0 && now - lastSubmissionTime > staleLimit &&
                 video.currentTime - lastSubmissionVideoTime > staleLimit * Math.max(1, rate) / 1000) {
        if (++staleTicks >= 2) {
          bypass("stale-frame-output");
          return;
        }
      } else {
        staleTicks = 0;
      }
      if (!stopped && canRun()) {
        const isStalling = staleTicks > 0 || (pendingAt !== null && now - (suspended ? resumedAt : pendingAt) > limit * 0.8);
        armWatchdog(isStalling);
      }
    };
    const syncTimers = () => {
      if (!canRun()) {
        stopTimers();
        if (isPausedByHost() || video.ended || isZeroSized()) stopPausedDraw();
        suspendPending();
        return;
      }
      pendingPausedDraw = false;
      stopPausedDraw();
      if (!timer || callback === undefined) {
        lastSubmissionTime = performance.now();
        lastSubmissionVideoTime = video.currentTime;
        staleTicks = 0;
      }
      if (!timer) armWatchdog();
      if (callback === undefined) callback = video.requestVideoFrameCallback(drawFrame);
    };
    const onEmptied = () => {
      stopPausedDraw();
      resetToProbing();
      syncTimers();
    };
    const onSeeking = () => {
      stopPausedDraw();
      pendingPausedDraw = false;
      if (enhanced) canvas.style.display = "none";
      previousMediaTime = -1;
      probeAt = probeFrame = probeMediaTime = 0;
      completed = late = staleTicks = 0;
      suspendPending();
      syncTimers();
    };
    const onSeeked = () => {
      previousMediaTime = -1;
      lastSubmissionTime = performance.now();
      lastSubmissionVideoTime = video.currentTime;
      staleTicks = 0;
      syncTimers();
      if (enhanced && video.paused && !video.ended) {
        pendingPausedDraw = true;
        schedulePausedDraw();
      }
    };
    const onMediaReady = () => {
      syncTimers();
      if (enhanced && video.paused && !video.ended && !isPausedByHost() && video.readyState >= 2 && (pendingPausedDraw || canvas.style.display !== "block")) {
        schedulePausedDraw();
      }
    };
    const onRateChange = () => {
      const nextRate = Math.max(0.25, video.playbackRate || 1);
      if (frameMs > 0 && nextRate !== lastRate) {
        frameMs = Math.max(1000 / 120, frameMs * (lastRate / nextRate));
      }
      lastRate = nextRate;
      rawAt = rawFrame = rawMediaTime = 0;
      probeAt = probeFrame = probeMediaTime = 0;
      completed = late = staleTicks = 0;
      lastSubmissionTime = performance.now();
      lastSubmissionVideoTime = video.currentTime;
    };
    const onPauseOrWait = () => {
      if (probeAt > 0) {
        probeAt = probeFrame = probeMediaTime = 0;
        completed = late = 0;
      }
      if (!frameMs) rawAt = rawFrame = rawMediaTime = 0;
      suspendPending();
      syncTimers();
    };
    const onVideoResize = () => {
      measureLayout();
      if (!video.videoWidth || !video.videoHeight) {
        resetToProbing();
        stopTimers();
        return;
      }
      syncTimers();
    };
    const onVisibilityChange = () => {
      if (isPausedByHost()) {
        if (probeAt > 0) {
          probeAt = probeFrame = probeMediaTime = 0;
          completed = late = 0;
        }
        if (!frameMs) rawAt = rawFrame = rawMediaTime = 0;
        previousMediaTime = -1;
        if (canvas.style.display !== "none") {
          canvas.style.display = "none";
        }
        stopTimers();
        stopPausedDraw();
        suspendPending();
        return;
      }
      lastSubmissionTime = performance.now();
      lastSubmissionVideoTime = video.currentTime;
      staleTicks = 0;
      syncTimers();
      schedulePausedDraw();
    };
    resizeObserver = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          measureLayout();
          if (isZeroSized()) {
            stopTimers();
            suspendPending();
          } else {
            syncTimers();
            schedulePausedDraw();
          }
        })
      : null;
    resizeObserver?.observe(video);
    if (canvas.parentElement) resizeObserver?.observe(canvas.parentElement);

    canvas.addEventListener("webglcontextlost", contextLost);
    video.addEventListener("emptied", onEmptied);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("pause", onPauseOrWait);
    video.addEventListener("waiting", onPauseOrWait);
    video.addEventListener("ended", onPauseOrWait);
    video.addEventListener("play", syncTimers);
    video.addEventListener("playing", syncTimers);
    video.addEventListener("canplay", onMediaReady);
    video.addEventListener("loadeddata", onMediaReady);
    video.addEventListener("resize", onVideoResize);
    document.addEventListener("visibilitychange", onVisibilityChange);
    unsubNativePip = subscribeAnyPip(onVisibilityChange);
    syncHostActivityRef.current = onVisibilityChange;
    listenersAttached = true;
    syncTimers();
    return stop;
  }, [session, videoRef]);

  return <div className="hg-super-resolution" aria-hidden="true">
    <canvas ref={canvasRef} className={`hg-super-resolution-canvas sr-fit-${fit}`} data-picture-enhancement="probing" />
  </div>;
}
