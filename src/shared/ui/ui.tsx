import { Button, Image, Surface } from "./ios/controls";
import React, { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { coverCandidates, isMobile, platform } from "../api/api";
import { getFullscreenElement, onFullscreenChange } from "../lib/fullscreen";
import { Modal, useDialogTitle } from "./ios/overlays";
export { Sheet, Modal } from "./ios/overlays";
import { useToasts } from "../model/store";
import { ensureIosDuoStyles } from "../diagnostics/runtimeDiagnostics";

ensureIosDuoStyles();
import { Loader } from "./ios/effects";
import { IBoltF, ICheck, IClose, IGlobe, IHeartF, IMinus, ISparkF, IStarF } from "./icons";
import { tr } from "../i18n";
import { useAndroidMd3Enabled } from "../lib/dynamicColor";
import {
  getActiveCoverAspect,
  getActiveCoverAspectEpoch,
  getCachedCoverRatio,
  recordCoverDimensions,
  shouldContainCoverForAspect,
  useCoverAspect,
  type CoverRole,
} from "./coverFit";

/* ——— 头像 ——— */
export function Avatar({ hue = 250, icon, name, size = 40, ring = false, className = "" }: {
  hue?: number; icon?: React.ReactNode; name?: string; size?: number; ring?: boolean; className?: string;
}) {
  const safeHue = Number.isFinite(hue) ? hue : 250;
  const monogram = ((name || "").trim().replace(/^@+/, "")[0] || "H").toUpperCase();
  const inner = (
    <div className="w-full h-full rounded-full flex items-center justify-center overflow-hidden font-semibold"
      style={{ background: `hsl(${safeHue} 22% 30%)`, color: `hsl(${safeHue} 70% 88%)` }}>
      {icon ?? <span style={{ fontSize: size * 0.42 }} className="leading-none">{monogram}</span>}
    </div>
  );
  return (
    <div className={`shrink-0 ${className}`} style={{ width: size, height: size }}>
      {ring ? <div className="w-full h-full rounded-full p-[2px]" style={{ background: "linear-gradient(135deg, var(--p-accent), color-mix(in srgb, var(--p-accent) 36%, var(--ios-edge)))" }}><div className="w-full h-full rounded-full bg-bg p-[2px]">{inner}</div></div> : inner}
    </div>
  );
}

/* ——— 开关 ——— */
export function Toggle({ on, onChange, label, disabled = false }: {
  on: boolean; onChange: (b: boolean) => void; label?: string; disabled?: boolean; desktop?: boolean;
}) {
  const md3 = useAndroidMd3Enabled();
  return (
    <Button disabled={disabled} onClick={() => onChange(!on)} role="switch" aria-checked={on} aria-label={label}
      className="ios-switch" data-state={on ? "on" : "off"}>
      <span className="ios-switch-track" aria-hidden="true">
        <span className="ios-switch-thumb">
          <ICheck size={md3 ? 16 : 14} className="ios-switch-mark is-on" />
          {!md3 && <IMinus size={14} className="ios-switch-mark is-off" />}
        </span>
      </span>
    </Button>
  );
}

/* ——— 空状态 ——— */
export function Empty({ icon, title, sub, action, onAction, children }: {
  icon: React.ReactNode; title: string; sub?: string; action?: string; onAction?: () => void; children?: React.ReactNode;
}) {
  return (
    <div className="ios-empty flex flex-col items-center justify-center py-16 px-8 text-center a-rise">
      <div className="w-16 h-16 rounded-(--r-md) tonal flex items-center justify-center mb-4">{icon}</div>
      <div className="text-[16px] font-semibold text-on/90">{title}</div>
      {sub && <div className="text-xs text-mut mt-1.5 leading-relaxed">{sub}</div>}
      {action && (
        <Button onClick={onAction} className="mt-5 px-6 h-10 rounded-(--r-ctl) bg-primary text-on-primary text-[14px] font-bold pressable">{action}</Button>
      )}
      {children}
    </div>
  );
}

/* ——— Toast ——— */
let rotatedToastHost: Element | null = null;
const rotatedHostListeners = new Set<() => void>();
const emitRotatedHost = () => { rotatedHostListeners.forEach((fn) => fn()); };
const subscribeRotatedHost = (fn: () => void) => {
  rotatedHostListeners.add(fn);
  return () => { rotatedHostListeners.delete(fn); };
};
const getRotatedToastHost = () => (rotatedToastHost?.isConnected ? rotatedToastHost : null);
/** Register the active CSS-rotated fullscreen stage so ToastHost reacts before paint. */
export function registerRotatedToastHost(el: Element | null) {
  if (!el) return undefined;
  if (rotatedToastHost !== el) {
    rotatedToastHost = el;
    emitRotatedHost();
  }
  return () => {
    if (rotatedToastHost !== el) return;
    rotatedToastHost = null;
    emitRotatedHost();
  };
}

export function ToastHost({ bottomOffset }: { bottomOffset?: number } = {}) {
  const toasts = useToasts();
  const [fsHost, setFsHost] = useState<Element | null>(() => getFullscreenElement());
  const registeredRotatedHost = useSyncExternalStore(subscribeRotatedHost, getRotatedToastHost);
  useEffect(() => onFullscreenChange(() => setFsHost(getFullscreenElement())), []);
  /* The CSS-rotated landscape stage is itself a rotated coordinate system: local
     bottom: 96px sits horizontally centered above the bottom controls when viewed
     in landscape (#181). */
  const rotatedHost = fsHost ? null : (registeredRotatedHost ?? document.querySelector(".player-root.fs-landscape"));
  const host = fsHost || rotatedHost;
  const resolvedBottomOffset = bottomOffset ?? (isMobile ? 96 : 24);
  const content = (
    <div role="status" aria-live="polite" aria-atomic="true"
      className={`ios-toast-host plat-${platform} absolute inset-x-0 z-[300] flex flex-col items-center gap-2 pointer-events-none px-6`}
      data-rotated={rotatedHost ? "true" : undefined}
      style={{
        bottom: rotatedHost ? "96px" : isMobile ? `calc(var(--sab, 0px) + ${resolvedBottomOffset}px)` : `${resolvedBottomOffset}px`,
        paddingLeft: rotatedHost ? "calc(24px + var(--sat, 0px))" : "calc(24px + var(--sal, 0px))",
        paddingRight: rotatedHost ? "calc(24px + var(--sab, 0px))" : "calc(24px + var(--sar, 0px))",
      }}>
      {toasts.map((t) =>
        t.line ? (
          <div
            key={t.id}
            className="a-toast pointer-events-auto relative flex items-center gap-2.5 max-w-full bg-s2 rounded-[16px] pl-2 pr-3 py-2 elev-3 ring-1 ring-white/10"
          >
            <span
              className={`grid place-items-center size-9 rounded-[12px] shrink-0 ${
                t.line.region === "cn"
                  ? "bg-mint/15 text-mint"
                  : "bg-cyan/15 text-cyan"
              }`}
            >
              {t.line.region === "cn" ? <IBoltF size={17} /> : <IGlobe size={17} />}
            </span>
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-on leading-tight">
                {t.line.region === "cn" ? tr("shared.cnLine") : tr("shared.intlLine")}
              </div>
              <div className="text-[12px] text-dim leading-tight mt-0.5 truncate">{t.line.host}</div>
            </div>
            <div className="ml-1.5 flex items-baseline gap-0.5 shrink-0 pl-2.5 border-l border-white/10">
              <span
                className={`text-[16px] font-bold tabular-nums ${
                  t.line.ms <= 0
                    ? "text-dim"
                    : t.line.ms < 500
                      ? "text-mint"
                      : t.line.ms < 1000
                        ? "text-amber"
                        : "text-danger"
                }`}
              >
                {t.line.ms > 0 ? t.line.ms : "—"}
              </span>
              {t.line.ms > 0 && <span className="text-[12px] font-semibold text-dim">ms</span>}
            </div>
          </div>
        ) : (
          <Surface key={t.id} className="a-toast pointer-events-auto flex items-center gap-2.5 max-w-full bg-s2 rounded-(--r-sm) pl-3.5 pr-4 py-2.5 elev-3">
            {t.icon === "ok" && <ICheck size={16} className="text-mint shrink-0" />}
            {t.icon === "heart" && <IHeartF size={16} className="text-neon shrink-0" />}
            {t.icon === "star" && <IStarF size={16} className="text-amber shrink-0" />}
            {t.icon === "info" && <ISparkF size={15} className="text-cyan shrink-0" />}
            <span className="text-[14px] text-on leading-snug clamp-2 break-words">{t.msg}</span>
          </Surface>
        ),
      )}
    </div>
  );
  return host ? createPortal(content, host) : content;
}

/* ——— 图片（骨架 + 渐显，自动走本地解密协议；竖版壳可选按原图比例缩放 + 低开销渐变底衬） ——— */
const shimmerIntersecting = new Map<HTMLElement, boolean>();
let shimmerObserver: IntersectionObserver | null | undefined;
let shimmerVisibilityAttached = false;

function syncShimmerElement(el: HTMLElement, intersecting: boolean) {
  const hidden = typeof document !== "undefined" && document.hidden;
  if (intersecting && !hidden) el.removeAttribute("data-shimmer");
  else el.setAttribute("data-shimmer", "paused");
}

function syncAllShimmers() {
  for (const [el, intersecting] of shimmerIntersecting) {
    syncShimmerElement(el, intersecting);
  }
}

function getShimmerObserver(): IntersectionObserver | null {
  if (shimmerObserver !== undefined) return shimmerObserver;
  if (typeof IntersectionObserver === "undefined") {
    shimmerObserver = null;
    return null;
  }
  shimmerObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target as HTMLElement;
      shimmerIntersecting.set(el, entry.isIntersecting);
      syncShimmerElement(el, entry.isIntersecting);
    }
  });
  if (!shimmerVisibilityAttached && typeof document !== "undefined") {
    shimmerVisibilityAttached = true;
    document.addEventListener("visibilitychange", syncAllShimmers);
  }
  return shimmerObserver;
}

export function observeShimmer(el: HTMLElement, fallbackVisible = false): () => void {
  const observer = getShimmerObserver();
  if (!observer) {
    syncShimmerElement(el, fallbackVisible);
    return () => {
      el.removeAttribute("data-shimmer");
    };
  }
  el.setAttribute("data-shimmer", "paused");
  shimmerIntersecting.set(el, false);
  observer.observe(el);
  return () => {
    shimmerIntersecting.delete(el);
    observer.unobserve(el);
    el.removeAttribute("data-shimmer");
  };
}

export function Img({ src, fallbacks, sourceId, alt = "", className = "", eager = false, fetchPriority, raw = false, loadingIndicator = false, adaptive = false, coverRole = "video", shimmer = true, onError }: {
  src: string; fallbacks?: readonly string[]; sourceId?: string | null; alt?: string; className?: string; eager?: boolean; fetchPriority?: "high" | "low" | "auto"; raw?: boolean; loadingIndicator?: boolean; adaptive?: boolean; coverRole?: CoverRole; shimmer?: boolean; onError?: () => void;
}) {
  const urls = coverCandidates(src, fallbacks, raw, sourceId);
  // 每个候选列表独立持有状态，避免换图后的 effect 把缓存命中的 onLoad 重置掉。
  return <ImageLoad key={urls.join("\n")} urls={urls} alt={alt} className={className} eager={eager} fetchPriority={fetchPriority} raw={raw} loadingIndicator={loadingIndicator} adaptive={adaptive} coverRole={coverRole} shimmer={shimmer} onError={onError} />;
}

function ImageLoad({ urls, alt, className, eager, fetchPriority, raw, loadingIndicator, adaptive, coverRole, shimmer, onError }: {
  urls: string[]; alt: string; className: string; eager: boolean; fetchPriority?: "high" | "low" | "auto"; raw: boolean; loadingIndicator: boolean; adaptive: boolean; coverRole: CoverRole; shimmer: boolean; onError?: () => void;
}) {
  const frameAspect = useCoverAspect(adaptive);
  const [ok, setOk] = useState(false);
  const [err, setErr] = useState(false);
  const [index, setIndex] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const sourceEpochRef = useRef(getActiveCoverAspectEpoch());
  const imgRef = useRef<HTMLImageElement>(null);
  const shimmerRef = useRef<HTMLDivElement>(null);
  const url = urls[index] ?? "";
  const isLast = index >= urls.length - 1;
  const maxRetries = !raw && isLast ? (urls.length > 1 ? 1 : 2) : 0;
  /* 封面走本地解密代理，网络抖动会偶发失败：主地址失败时依次切换备选地址，无更多备选后按上限重试再落到占位。
     代理入口只读 `u`，多余查询参数会被忽略，用它做重试的缓存戳。 */
  const retryUrl = !url || raw || attempt === 0 ? url : `${url}${url.includes("?") ? "&" : "?"}r=${attempt}`;
  const ratioRef = useRef<{ url: string; ratio: number | undefined }>({
    url,
    ratio: adaptive && url ? getCachedCoverRatio(url) : undefined,
  });
  if (ratioRef.current.url !== url) {
    ratioRef.current = { url, ratio: adaptive && url ? getCachedCoverRatio(url) : undefined };
  }
  const coverRatio = adaptive && !err && Boolean(url) ? (ratioRef.current.ratio ?? getCachedCoverRatio(url)) : undefined;
  const useContain = adaptive && coverRatio !== undefined && shouldContainCoverForAspect(coverRatio, frameAspect);
  const [, setContainState] = useState(useContain);
  const wantShimmer = shimmer && Boolean(url) && !ok && !err;
  const syncLoaded = (img: HTMLImageElement) => {
    if (adaptive && url && img.naturalWidth > 0 && img.naturalHeight > 0) {
      recordCoverDimensions(url, img.naturalWidth, img.naturalHeight, {
        vote: true,
        role: coverRole,
        sourceEpoch: sourceEpochRef.current,
      });
      const ratio = img.naturalWidth / img.naturalHeight;
      ratioRef.current = { url, ratio };
      const nextContain = shouldContainCoverForAspect(ratio, getActiveCoverAspect());
      setContainState((prev) => (prev === nextContain ? prev : nextContain));
    }
    setOk(true);
    setErr(false);
  };
  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) syncLoaded(img);
  }, [retryUrl, adaptive]);
  useLayoutEffect(() => {
    if (!wantShimmer) return;
    const el = shimmerRef.current;
    if (!el) return;
    return observeShimmer(el, eager);
  }, [wantShimmer, eager]);
  const handleError = () => {
    if (!isLast) { setIndex(index + 1); setAttempt(0); return; }
    if (attempt < maxRetries) { setAttempt(attempt + 1); return; }
    if (!err) {
      setErr(true);
      onError?.();
    }
  };
  return (
    <div className={`ios-image absolute inset-0 overflow-hidden ${className}`} data-ui="image-frame" data-cover-fit={useContain ? "contain" : "cover"}>
      {wantShimmer && <div ref={shimmerRef} className="absolute inset-0 shimmer" />}
      {loadingIndicator && !ok && !err && Boolean(url) && <div className="absolute inset-0 grid place-items-center"><Loader label={tr("shared.loadingCover")} /></div>}
      {err && !loadingIndicator && <div className="ios-image-error" role="img" aria-label={alt || tr("shared.coverUnavailable")}>HG</div>}
      {url && <Image ref={imgRef} src={retryUrl} alt={alt} loading={eager ? "eager" : "lazy"} fetchPriority={fetchPriority}
        onLoad={(event) => syncLoaded(event.currentTarget)}
        onError={handleError}
        className={`ios-image-fg transition-opacity duration-300 ${ok ? "opacity-100" : "opacity-0"}`} draggable={false} />}
    </div>
  );
}

/* ——— 统一对话框页头（18px 语义 h2 + 关闭按钮，自动绑定 aria-labelledby） ——— */
export type DialogHeaderProps = {
  title: React.ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  closeTitle?: string;
  subtitle?: React.ReactNode;
  id?: string;
  leading?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
};

export function DialogHeader({
  title, onClose, closeLabel, closeDisabled = false, closeTitle, subtitle, id, leading, actions, className = "",
}: DialogHeaderProps) {
  const headingId = useDialogTitle(id);
  const resolvedCloseLabel = closeLabel ?? tr("common.close");
  return (
    <div className={`ios-dialog-header ${className}`.trim()}>
      {leading}
      <div className="ios-dialog-header-copy">
        <h2 id={headingId} className="ios-dialog-header-title">{title}</h2>
        {subtitle && <p className="ios-dialog-header-subtitle">{subtitle}</p>}
      </div>
      {actions}
      {onClose && (
        <Button
          type="button"
          onClick={onClose}
          disabled={closeDisabled}
          aria-label={resolvedCloseLabel}
          title={closeTitle ?? (closeDisabled ? resolvedCloseLabel : undefined)}
          className="ios-icon-button ios-dialog-header-close"
        >
          <IClose size={17} />
        </Button>
      )}
    </div>
  );
}

/* ——— 统一确认弹窗（420px，默认危险操作 variant="danger"） ——— */
export type ConfirmDialogProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  label?: string;
  body: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void | Promise<void>;
  width?: number;
};

export function ConfirmDialog({
  open, onClose, title, label, body, confirmLabel, cancelLabel, danger = true, busy = false, error, onConfirm, width = 420,
}: ConfirmDialogProps) {
  const titleId = useId();
  const bodyId = useId();
  return (
    <Modal open={open} onClose={onClose} width={width} label={label ?? title} labelledBy={label ? "" : titleId} describedBy={bodyId} dismissible={!busy} confirmDialog>
      <DialogHeader id={titleId} title={title} onClose={onClose} closeDisabled={busy} />
      <div id={bodyId} className="ios-confirm-body">
        {body}
        {error && <p role="alert" className="mt-2.5 text-[13px] text-danger">{error}</p>}
      </div>
      <div className="ios-confirm-actions" data-confirm-dialog="true">
        <Button type="button" variant="secondary" disabled={busy} onClick={onClose} data-confirm-action="cancel">
          {cancelLabel ?? tr("common.cancel")}
        </Button>
        <Button type="button" variant={danger ? "danger" : "primary"} disabled={busy} aria-busy={busy || undefined} onClick={() => void onConfirm()} data-confirm-action="confirm">
          {busy && <Loader className="w-4 h-4 mr-1.5" />}
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

/* ——— 3:4 海报网格与横排骨架屏（匹配 MediaCard 尺寸，避免 CLS） ——— */
function PosterCardSkeleton() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    return observeShimmer(el, true);
  }, []);
  return (
    <div ref={ref} className="ios-poster-skeleton" aria-hidden="true">
      <div className="ios-poster-skeleton-art shimmer" />
      <div className="ios-poster-skeleton-line shimmer" />
      <div className="ios-poster-skeleton-line is-sub shimmer" />
    </div>
  );
}

export function PosterGridSkeleton({ count = 10, wide = true, className = "" }: {
  count?: number;
  wide?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={tr("shared.loading")}
      className={`ios-media-grid ${wide ? "is-wide" : ""} ${className}`.trim()}
    >
      {Array.from({ length: count }, (_, index) => (
        <PosterCardSkeleton key={index} />
      ))}
    </div>
  );
}

export function ShelfSkeleton({ count = 7, contained = false, className = "" }: {
  count?: number;
  contained?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={tr("shared.loading")}
      className={`ios-shelf-wrap ${contained ? "is-contained" : ""} ${className}`.trim()}
    >
      <div className="ios-shelf-rail overflow-hidden">
        {Array.from({ length: count }, (_, index) => (
          <div key={index} className="ios-row-card">
            <PosterCardSkeleton />
          </div>
        ))}
      </div>
    </div>
  );
}
