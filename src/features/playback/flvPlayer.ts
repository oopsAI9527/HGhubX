import { Channel, invoke } from "@tauri-apps/api/core";
import { FlvRemuxer, type FlvMediaSegment, type FlvTrackInit } from "./flvRemuxer";
import { releaseMediaElement } from "./mediaTransport";

export interface FlvPlayerOptions {
  url: string;
  video: HTMLVideoElement;
  isCurrent: () => boolean;
  isActive: () => boolean;
  isPlayWanted?: () => boolean;
  onReady: () => void;
  onError: (code: string, status?: number) => void;
}

export interface FlvPlayerHandle {
  destroy: () => void;
  pauseStream: () => void;
  resumeStream: () => void;
  reconnect: () => void;
}

type MseCtor = {
  new (): MediaSource;
  isTypeSupported?: (mime: string) => boolean;
};

type MseGlobal = typeof globalThis & {
  MediaSource?: MseCtor;
  ManagedMediaSource?: MseCtor;
  WebKitMediaSource?: MseCtor;
};

const FRAME_DATA = 1;
const FRAME_EOF = 2;
const FRAME_ERROR = 3;

const MAX_RETRIES = 4;
const RETRY_BASE_MS = 500;
const BACK_BUFFER_KEEP_SECS = 15;
const TRIM_INTERVAL_MS = 5_000;
const LIVE_JUMP_THRESHOLD_SECS = 6.5;
const LIVE_TARGET_LATENCY_SECS = 0.8;
const MAX_PENDING_SEGMENTS = 120;

const FAST_FAIL_CODES = new Set([
  "HTTP_401",
  "HTTP_403",
  "HTTP_404",
  "HTTP_410",
  "HTTP_451",
  "MEDIA_CODEC",
]);

function getMseCtor(): { ctor: MseCtor; managed: boolean } | null {
  const g = globalThis as MseGlobal;
  if (typeof g.MediaSource === "function") {
    return { ctor: g.MediaSource, managed: false };
  }
  if (typeof g.ManagedMediaSource === "function") {
    return { ctor: g.ManagedMediaSource, managed: true };
  }
  if (typeof g.WebKitMediaSource === "function") {
    return { ctor: g.WebKitMediaSource, managed: false };
  }
  return null;
}

export function isFlvMseSupported(): boolean {
  const mse = getMseCtor();
  if (!mse || typeof mse.ctor.isTypeSupported !== "function") return false;
  return (
    mse.ctor.isTypeSupported('video/mp4; codecs="avc1.42e01e"')
    || mse.ctor.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"')
  );
}

function toUint8Array(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (Array.isArray(payload)) return Uint8Array.from(payload);
  return null;
}

function isFastFail(code: string, status?: number): boolean {
  if (code.startsWith("SEC_POLICY")) return true;
  if (FAST_FAIL_CODES.has(code)) return true;
  return status === 401 || status === 403 || status === 404 || status === 410 || status === 451;
}

interface QueuedSegment {
  data: Uint8Array;
  isKeyframe: boolean;
}

interface TrackBufferState {
  mime: string;
  sb: SourceBuffer | null;
  queue: QueuedSegment[];
  initSegment: Uint8Array;
  appendedInit: boolean;
  pendingKind: "init" | "media" | null;
  hasAppendedMedia: boolean;
}

export function createFlvPlayer(opts: FlvPlayerOptions): FlvPlayerHandle {
  const mseInfo = getMseCtor();
  if (!mseInfo) {
    opts.onError("MEDIA_CODEC");
    return {
      destroy: () => {},
      pauseStream: () => {},
      resumeStream: () => {},
      reconnect: () => {},
    };
  }

  let disposed = false;
  let pausedStream = false;
  let openSeq = 0;
  let streamId: number | null = null;
  let fetchAbort: AbortController | null = null;
  let retryCount = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  let mediaSource: MediaSource | null = null;
  let objectUrl: string | null = null;
  let sourceOpen = false;
  let readyNotified = false;

  const tracks: Record<"video" | "audio", TrackBufferState | null> = {
    video: null,
    audio: null,
  };

  const alive = () => !disposed && opts.isCurrent();
  const playWanted = () => opts.isPlayWanted?.() ?? true;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearMaintenanceTimer = () => {
    if (maintenanceTimer !== null) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
  };

  const closeUpstream = () => {
    openSeq += 1;
    if (fetchAbort) {
      fetchAbort.abort();
      fetchAbort = null;
    }
    if (streamId !== null) {
      const id = streamId;
      streamId = null;
      if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
        void invoke("media_flv_close", { streamId: id }).catch(() => {});
      }
    }
  };

  const teardownMediaSource = () => {
    sourceOpen = false;
    readyNotified = false;
    tracks.video = null;
    tracks.audio = null;
    if (mediaSource) {
      try {
        if (mediaSource.readyState === "open") {
          mediaSource.endOfStream();
        }
      } catch {
        /* ignore */
      }
      mediaSource = null;
    }
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        /* ignore */
      }
      objectUrl = null;
    }
    releaseMediaElement(opts.video);
  };

  const pumpTrack = (kind: "video" | "audio") => {
    if (!alive() || !sourceOpen || !mediaSource || mediaSource.readyState !== "open") return;
    const state = tracks[kind];
    if (!state) return;

    if (!state.sb) {
      const supported =
        typeof mseInfo.ctor.isTypeSupported !== "function" || mseInfo.ctor.isTypeSupported(state.mime);
      if (!supported) {
        if (kind === "video") {
          fatalError("MEDIA_CODEC");
        } else {
          // Drop unsupported audio track rather than killing video playback.
          tracks.audio = null;
        }
        return;
      }
      try {
        const sb = mediaSource.addSourceBuffer(state.mime);
        sb.mode = "segments";
        sb.addEventListener("updateend", () => {
          if (!alive() || tracks[kind] !== state || state.sb !== sb) return;
          if (state.pendingKind === "media") {
            state.hasAppendedMedia = true;
          }
          state.pendingKind = null;
          if (!readyNotified && state.hasAppendedMedia && (kind === "video" || !tracks.video)) {
            readyNotified = true;
            retryCount = 0;
            opts.onReady();
          }
          pumpTrack(kind);
        });
        sb.addEventListener("error", () => {
          if (alive() && tracks[kind] === state && state.sb === sb) {
            scheduleReconnect("MEDIA_DECODE");
          }
        });
        state.sb = sb;
      } catch {
        if (kind === "video") fatalError("MEDIA_CODEC");
        else tracks.audio = null;
        return;
      }
    }

    const sb = state.sb;
    if (!sb || sb.updating) return;

    if (!state.appendedInit) {
      state.appendedInit = true;
      state.pendingKind = "init";
      try {
        sb.appendBuffer(state.initSegment as BufferSource);
      } catch (err) {
        state.appendedInit = false;
        state.pendingKind = null;
        if (err instanceof DOMException && err.name === "QuotaExceededError") {
          trimBackBuffer(true);
        } else {
          scheduleReconnect("MEDIA_DECODE");
        }
      }
      return;
    }

    const next = state.queue.shift();
    if (!next) return;
    state.pendingKind = "media";
    try {
      sb.appendBuffer(next.data as BufferSource);
    } catch (err) {
      state.pendingKind = null;
      if (err instanceof DOMException && err.name === "QuotaExceededError") {
        state.queue.unshift(next);
        trimBackBuffer(true);
      } else {
        scheduleReconnect("MEDIA_DECODE");
      }
    }
  };

  const trimBackBuffer = (aggressive = false) => {
    if (!alive() || !sourceOpen || !mediaSource || mediaSource.readyState !== "open") return;
    const ct = opts.video.currentTime;
    const keep = aggressive ? 4 : BACK_BUFFER_KEEP_SECS;
    const removeEnd = ct - keep;
    if (removeEnd <= 0.5) return;
    for (const kind of ["video", "audio"] as const) {
      const sb = tracks[kind]?.sb;
      if (!sb || sb.updating || sb.buffered.length === 0) continue;
      const start = sb.buffered.start(0);
      if (removeEnd > start + 0.5) {
        try {
          sb.remove(start, removeEnd);
        } catch {
          /* ignore */
        }
      }
    }
  };

  const chaseLiveEdge = () => {
    if (!alive() || opts.video.paused || opts.video.ended || opts.video.readyState < 2) return;
    const buffered = opts.video.buffered;
    if (!buffered || buffered.length === 0) return;
    const end = buffered.end(buffered.length - 1);
    const latency = end - opts.video.currentTime;
    if (Number.isFinite(latency) && latency > LIVE_JUMP_THRESHOLD_SECS) {
      try {
        opts.video.currentTime = Math.max(0, end - LIVE_TARGET_LATENCY_SECS);
      } catch {
        /* ignore */
      }
    }
  };

  const initMediaSource = () => {
    teardownMediaSource();
    const ms = new mseInfo.ctor();
    mediaSource = ms;
    ms.addEventListener("sourceopen", () => {
      if (!alive() || mediaSource !== ms) return;
      sourceOpen = true;
      try {
        ms.duration = Infinity;
      } catch {
        /* ignore if duration cannot be set yet */
      }
      pumpTrack("video");
      pumpTrack("audio");
    });

    if (mseInfo.managed) {
      opts.video.disableRemotePlayback = true;
      (opts.video as HTMLVideoElement & { srcObject: unknown }).srcObject = ms;
    } else {
      objectUrl = URL.createObjectURL(ms);
      opts.video.src = objectUrl;
    }
  };

  const remuxer = new FlvRemuxer({
    onTrackInit: (init: FlvTrackInit) => {
      if (!alive()) return;
      const existing = tracks[init.kind];
      if (existing && existing.mime === init.mime) {
        existing.initSegment = init.initSegment;
        existing.appendedInit = false;
        pumpTrack(init.kind);
        return;
      }
      if (existing && existing.sb) {
        const sb = existing.sb as SourceBuffer & { changeType?: (mime: string) => void };
        if (typeof sb.changeType === "function") {
          try {
            sb.changeType(init.mime);
            existing.mime = init.mime;
            existing.initSegment = init.initSegment;
            existing.appendedInit = false;
            pumpTrack(init.kind);
            return;
          } catch {
            /* fall through to clean MediaSource rebuild */
          }
        }
        scheduleReconnect("MEDIA_DECODE");
        return;
      }
      tracks[init.kind] = {
        mime: init.mime,
        sb: null,
        queue: [],
        initSegment: init.initSegment,
        appendedInit: false,
        pendingKind: null,
        hasAppendedMedia: false,
      };
      pumpTrack(init.kind);
    },
    onMediaSegment: (seg: FlvMediaSegment) => {
      if (!alive()) return;
      const state = tracks[seg.kind];
      if (!state) return;
      if (state.queue.length >= MAX_PENDING_SEGMENTS) {
        if (seg.kind === "video") {
          const half = Math.floor(state.queue.length / 2);
          let cut = -1;
          for (let i = half; i < state.queue.length; i += 1) {
            if (state.queue[i].isKeyframe) {
              cut = i;
              break;
            }
          }
          if (cut === -1) {
            for (let i = 1; i < half; i += 1) {
              if (state.queue[i].isKeyframe) {
                cut = i;
                break;
              }
            }
          }
          if (cut > 0) {
            state.queue.splice(0, cut);
          } else if (seg.isKeyframe) {
            state.queue.length = 0;
          }
        } else {
          state.queue.splice(0, Math.floor(state.queue.length / 2));
        }
      }
      state.queue.push({ data: seg.data, isKeyframe: seg.isKeyframe });
      pumpTrack(seg.kind);
    },
    onError: (code: string) => {
      if (!alive()) return;
      fatalError(code);
    },
  });

  const fatalError = (code: string, status?: number) => {
    clearRetryTimer();
    clearMaintenanceTimer();
    closeUpstream();
    if (alive()) opts.onError(code, status);
  };

  const scheduleReconnect = (code: string, status?: number) => {
    if (!alive() || pausedStream) return;
    closeUpstream();
    if (isFastFail(code, status)) {
      fatalError(code, status);
      return;
    }
    if (!opts.isActive()) return;
    if (retryCount >= MAX_RETRIES) {
      fatalError(code, status);
      return;
    }
    retryCount += 1;
    const delayMs = RETRY_BASE_MS * retryCount;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!alive() || pausedStream || !opts.isActive()) return;
      openStream(true);
    }, delayMs);
  };

  const handleFrame = (raw: unknown, seq: number) => {
    if (!alive() || pausedStream || seq !== openSeq) return;
    const bytes = toUint8Array(raw);
    if (!bytes || bytes.byteLength === 0) return;
    const kind = bytes[0];
    if (kind === FRAME_DATA) {
      if (bytes.byteLength > 1) {
        remuxer.push(bytes.subarray(1));
      }
    } else if (kind === FRAME_EOF) {
      remuxer.flush();
      scheduleReconnect("MEDIA_NET");
    } else if (kind === FRAME_ERROR) {
      let code = "MEDIA_NET";
      let status: number | undefined;
      if (bytes.byteLength > 1) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(1))) as {
            code?: string;
            status?: number | null;
          };
          if (typeof parsed.code === "string" && parsed.code) code = parsed.code;
          if (typeof parsed.status === "number") status = parsed.status;
        } catch {
          /* keep default MEDIA_NET */
        }
      }
      scheduleReconnect(code, status);
    }
  };

  const openViaFetchFallback = async (seq: number) => {
    const controller = new AbortController();
    fetchAbort = controller;
    try {
      const resp = await fetch(opts.url, { signal: controller.signal, cache: "no-store" });
      if (seq !== openSeq) return;
      if (!resp.ok) {
        scheduleReconnect(`HTTP_${resp.status}`, resp.status);
        return;
      }
      const reader = resp.body?.getReader();
      if (!reader) {
        scheduleReconnect("MEDIA_NET");
        return;
      }
      while (alive() && !pausedStream && seq === openSeq) {
        const { done, value } = await reader.read();
        if (seq !== openSeq) break;
        if (done) {
          remuxer.flush();
          scheduleReconnect("MEDIA_NET");
          break;
        }
        if (value && value.byteLength > 0) {
          remuxer.push(value);
        }
      }
    } catch {
      if (!controller.signal.aborted && alive() && !pausedStream && seq === openSeq) {
        scheduleReconnect("MEDIA_NET");
      }
    }
  };

  const openStream = (resetPipeline: boolean) => {
    if (!alive()) return;
    closeUpstream();
    clearRetryTimer();
    const seq = openSeq;
    if (resetPipeline) {
      remuxer.reset();
      initMediaSource();
    }
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      const channel = new Channel<ArrayBuffer>();
      channel.onmessage = raw => handleFrame(raw, seq);
      void invoke<number>("media_flv_open", { url: opts.url, onChunk: channel })
        .then(id => {
          if (!alive() || pausedStream || seq !== openSeq) {
            void invoke("media_flv_close", { streamId: id }).catch(() => {});
            return;
          }
          if (streamId !== null && streamId !== id) {
            void invoke("media_flv_close", { streamId }).catch(() => {});
          }
          streamId = id;
        })
        .catch(err => {
          if (seq !== openSeq) return;
          const msg = String(err ?? "");
          const code = msg.includes("SEC_POLICY") ? msg : "MEDIA_NET";
          scheduleReconnect(code);
        });
    } else {
      void openViaFetchFallback(seq);
    }
  };

  initMediaSource();
  if (opts.isActive() && playWanted()) {
    openStream(false);
  } else {
    pausedStream = true;
  }

  maintenanceTimer = setInterval(() => {
    if (!alive()) return;
    trimBackBuffer(false);
    chaseLiveEdge();
  }, TRIM_INTERVAL_MS);

  return {
    destroy: () => {
      disposed = true;
      clearRetryTimer();
      clearMaintenanceTimer();
      closeUpstream();
      remuxer.reset();
      teardownMediaSource();
    },
    pauseStream: () => {
      pausedStream = true;
      clearRetryTimer();
      closeUpstream();
    },
    resumeStream: () => {
      if (disposed || !pausedStream || !opts.isActive() || !playWanted()) return;
      pausedStream = false;
      retryCount = 0;
      openStream(true);
    },
    reconnect: () => {
      if (disposed) return;
      pausedStream = false;
      retryCount = 0;
      openStream(true);
    },
  };
}
