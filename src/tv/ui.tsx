import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { coverCandidates } from "../shared/api/api";
import { tr, useLocale } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import {
  cssBackgroundUrl,
  getActiveCoverAspectEpoch,
  getCachedCoverRatio,
  recordCoverDimensions,
  shouldContainCoverForAspect,
  useCoverAspect,
} from "../shared/ui/coverFit";
import { contentKey, type TvContent } from "./model";
import { focusElement, focusables, registerModalElement, useRemoteScope } from "./remote";

/** Propagated by TvApp around each kept-alive tab so offscreen/hidden tabs release decoded cover bitmaps. */
export const TvTabActiveContext = createContext(true);

/** Callback provided by TvApp to open the remote-friendly LAN cookie sync modal over any page/player. */
export const TvLanCookieSyncContext = createContext<(() => void) | null>(null);

export function useTvLanCookieSync(): (() => void) | null {
  return useContext(TvLanCookieSyncContext);
}

const SUPPORTS_NATIVE_LAZY = typeof HTMLImageElement !== "undefined" && "loading" in HTMLImageElement.prototype;

let sharedCoverObserver: IntersectionObserver | null = null;
const coverObserverCallbacks = new WeakMap<Element, () => void>();

function observeLazyCover(element: Element, onEnter: () => void): () => void {
  if (typeof IntersectionObserver !== "function") {
    onEnter();
    return () => {};
  }
  if (!sharedCoverObserver) {
    sharedCoverObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.isIntersecting || entry.intersectionRatio > 0) {
            const cb = coverObserverCallbacks.get(entry.target);
            if (cb) {
              coverObserverCallbacks.delete(entry.target);
              sharedCoverObserver?.unobserve(entry.target);
              cb();
            }
          }
        }
      },
      { rootMargin: "200px" },
    );
  }
  coverObserverCallbacks.set(element, onEnter);
  sharedCoverObserver.observe(element);
  return () => {
    coverObserverCallbacks.delete(element);
    sharedCoverObserver?.unobserve(element);
  };
}

function TvCoverImageLoad({ urls, alt, loading, fallback, adaptive }: {
  urls: string[]; alt: string; loading?: "lazy" | "eager"; fallback?: ReactNode; adaptive: boolean;
}) {
  const frameAspect = useCoverAspect();
  const needsManualLazy = loading === "lazy" && !SUPPORTS_NATIVE_LAZY && typeof IntersectionObserver === "function";
  const [entered, setEntered] = useState(!needsManualLazy);
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loadedUrl, setLoadedUrl] = useState("");
  const [ratioByUrl, setRatioByUrl] = useState<Record<string, number>>({});
  const sourceEpochRef = useRef(getActiveCoverAspectEpoch());
  const imgRef = useRef<HTMLImageElement>(null);
  const placeholderRef = useRef<HTMLSpanElement>(null);
  const url = urls[index] ?? "";
  const loaded = Boolean(url) && loadedUrl === url;
  const coverRatio = !failed && Boolean(url) ? (ratioByUrl[url] ?? getCachedCoverRatio(url)) : undefined;
  const useContain = adaptive && coverRatio !== undefined && shouldContainCoverForAspect(coverRatio, frameAspect);

  useEffect(() => {
    if (entered || !needsManualLazy) return;
    const node = placeholderRef.current;
    if (!node) return;
    return observeLazyCover(node, () => setEntered(true));
  }, [entered, needsManualLazy]);

  const syncLoaded = (img: HTMLImageElement) => {
    if (!url) return;
    if (adaptive && img.naturalWidth > 0 && img.naturalHeight > 0) {
      recordCoverDimensions(url, img.naturalWidth, img.naturalHeight, {
        vote: true,
        role: "video",
        sourceEpoch: sourceEpochRef.current,
      });
      const ratio = img.naturalWidth / img.naturalHeight;
      setRatioByUrl((prev) => (prev[url] === ratio ? prev : { ...prev, [url]: ratio }));
    }
    setLoadedUrl(url);
  };
  useEffect(() => {
    if (!entered || !adaptive || !url || failed) return;
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) syncLoaded(img);
  }, [entered, url, adaptive, failed]);
  const handleError = () => {
    if (index < urls.length - 1) setIndex(index + 1);
    else setFailed(true);
  };
  if (!url || failed) return <>{fallback ?? null}</>;
  if (!entered) return <span ref={placeholderRef} className="tv-cover-parked" aria-hidden="true" />;
  if (!adaptive) {
    return <img src={url} alt={alt} loading={loading} decoding="async" onError={handleError} />;
  }
  return (
    <span className="tv-cover-frame" data-cover-fit={useContain ? "contain" : "cover"}>
      {useContain && loaded && (
        <span className="tv-cover-backdrop" aria-hidden="true" style={{ backgroundImage: cssBackgroundUrl(url) }} />
      )}
      <img
        ref={imgRef}
        className="tv-cover-fg"
        src={url}
        alt={alt}
        loading={loading}
        decoding="async"
        draggable={false}
        onLoad={(event) => syncLoaded(event.currentTarget)}
        onError={handleError}
      />
    </span>
  );
}

/** 渲染 TV 端封面，主地址加载失败时按顺序尝试源声明的备选封面。 */
export function TvCoverImg({ src, fallbacks, sourceId, alt = "", loading, fallback, adaptive = false, active = true }: {
  src: string; fallbacks?: readonly string[]; sourceId?: string | null; alt?: string; loading?: "lazy" | "eager"; fallback?: ReactNode; adaptive?: boolean; active?: boolean;
}) {
  const tabActive = useContext(TvTabActiveContext);
  if (!active || !tabActive) return <span className="tv-cover-parked" aria-hidden="true" />;
  const urls = coverCandidates(src, fallbacks, false, sourceId);
  if (!urls.length) return <>{fallback ?? null}</>;
  return <TvCoverImageLoad key={urls.join("\n")} urls={urls} alt={alt} loading={loading} fallback={fallback} adaptive={adaptive} />;
}

type TvCardProps = {
  content: TvContent;
  onOpen: (content: TvContent) => void;
  placeholder?: boolean;
  progress?: number;
  resumeText?: string;
  onFocusCard?: () => void;
  itemIndex?: number;
  /** Caller already filtered blocked tags; skip per-card contentPreferences subscription & regex work. */
  preFiltered?: boolean;
};

const TvCardBody = memo(function TvCardBody({
  content,
  onOpen,
  blocked,
  progress,
  resumeText,
  onFocusCard,
  itemIndex,
}: Omit<TvCardProps, "placeholder" | "preFiltered"> & { blocked: boolean }) {
  useLocale();
  const clamped = !blocked && typeof progress === "number" && Number.isFinite(progress) && progress > 0
    ? Math.max(0, Math.min(1, progress))
    : 0;
  return (
    <button
      className={`tv-card ${content.kind === "post" ? "tv-card-wide" : ""}`}
      data-tv-focus={contentKey(content)}
      data-tv-item-index={itemIndex}
      onClick={() => onOpen(content)}
      onFocus={onFocusCard ? () => onFocusCard() : undefined}
      aria-label={blocked ? tr("tv.blockedContent") : content.title}
    >
      <div className="tv-card-art">
        {blocked ? (
          <span className="tv-neutral">{tr("tv.blocked")}</span>
        ) : (
          <TvCoverImg
            src={content.cover}
            fallbacks={content.coverFallbacks}
            loading="lazy"
            adaptive={content.kind !== "post"}
            fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>}
          />
        )}
        {!blocked && !!content.score && <span className="tv-score">{content.score.toFixed(1)}</span>}
        {clamped > 0 && (
          <span className="tv-card-progress" aria-hidden="true">
            <span className="tv-card-progress-fill" style={{ transform: `scaleX(${clamped})` }} />
          </span>
        )}
      </div>
      <strong>{blocked ? tr("tv.blockedContent") : content.title}</strong>
      <small>
        {blocked
          ? tr("tv.recordKept")
          : content.kind === "post"
            ? tr("common.posts")
            : content.episodeCount
              ? tr("tv.eps", content.episodeCount)
              : tr("tv.viewDetails")}
      </small>
      {!blocked && resumeText && <span className="tv-card-resume">{resumeText}</span>}
    </button>
  );
});

const TvFilteredCard = memo(function TvFilteredCard({
  placeholder = false,
  ...rest
}: Omit<TvCardProps, "preFiltered">) {
  const { blockReason } = useContentPreferences();
  const blocked = Boolean(blockReason(rest.content.tags));
  if (blocked && !placeholder) return null;
  return <TvCardBody {...rest} blocked={blocked} />;
});

export const TvCard = memo(function TvCard({
  preFiltered = false,
  placeholder = false,
  ...rest
}: TvCardProps) {
  if (preFiltered) return <TvCardBody {...rest} blocked={false} />;
  return <TvFilteredCard {...rest} placeholder={placeholder} />;
});

export function TvModal({
  id,
  title,
  onClose,
  hideClose = false,
  compact = false,
  footer,
  children,
}: {
  id: string;
  title: string;
  onClose: () => void;
  hideClose?: boolean;
  compact?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    const backdrop = backdropRef.current;
    const root = ref.current;
    if (!backdrop || !root) return;

    const changed: [HTMLElement, boolean, boolean, string | null][] = [];
    const changedSet = new Set<HTMLElement>();
    let child: HTMLElement = backdrop;
    while (child.parentElement) {
      const parent = child.parentElement;
      for (const sibling of parent.children) {
        if (!(sibling instanceof HTMLElement) || sibling === child || changedSet.has(sibling)) continue;
        changedSet.add(sibling);
        const prevInertAttr = sibling.hasAttribute("inert");
        const prevInertProp = "inert" in sibling ? Boolean((sibling as HTMLElement & { inert?: boolean }).inert) : prevInertAttr;
        const prevAriaHidden = sibling.getAttribute("aria-hidden");
        changed.push([sibling, prevInertAttr, prevInertProp, prevAriaHidden]);
        if ("inert" in sibling) (sibling as HTMLElement & { inert?: boolean }).inert = true;
        sibling.setAttribute("inert", "");
        sibling.setAttribute("aria-hidden", "true");
      }
      if (parent === document.body) break;
      child = parent;
    }

    const unregisterModal = registerModalElement(root);
    const preferred = root.querySelector<HTMLElement>("[data-tv-initial], [aria-pressed='true'], [aria-checked='true'], [aria-current='true']")
      || focusables(root).find(el => !el.closest("header"))
      || focusables(root)[0];
    focusElement(preferred);

    return () => {
      unregisterModal();
      for (let i = changed.length - 1; i >= 0; i--) {
        const [el, prevInertAttr, prevInertProp, prevAriaHidden] = changed[i];
        if ("inert" in el) (el as HTMLElement & { inert?: boolean }).inert = prevInertProp;
        if (!prevInertAttr) el.removeAttribute("inert");
        if (prevAriaHidden === null) el.removeAttribute("aria-hidden");
        else el.setAttribute("aria-hidden", prevAriaHidden);
      }
      if (trigger?.isConnected) focusElement(trigger);
      if (document.activeElement !== trigger) {
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if ((!active || active === document.body) && trigger?.isConnected) focusElement(trigger);
        });
      }
    };
  }, []);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let rafId = 0;
    const measure = () => {
      const hasOverflow = body.scrollHeight > body.clientHeight + 2
        && body.scrollTop + body.clientHeight < body.scrollHeight - 2;
      setOverflowing((prev) => (prev === hasOverflow ? prev : hasOverflow));
    };
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };
    measure();
    scheduleMeasure();
    body.addEventListener("scroll", scheduleMeasure, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(scheduleMeasure);
      ro.observe(body);
    }
    const mo = new MutationObserver(scheduleMeasure);
    mo.observe(body, { childList: true, subtree: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      body.removeEventListener("scroll", scheduleMeasure);
      ro?.disconnect();
      mo.disconnect();
    };
  }, []);

  useRemoteScope({ id, priority: 100, onKey: key => { if (key === "back") { onClose(); return true; } } });

  return (
    <div ref={backdropRef} className="tv-modal-backdrop">
      <div
        ref={ref}
        data-tv-modal={id}
        className={compact ? "tv-modal tv-modal-compact" : "tv-modal"}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
      >
        <header className="tv-modal-head" data-tv-region={`${id}-header`}>
          <h2 id={`${id}-title`}>{title}</h2>
          {!hideClose && <button data-tv-focus={`${id}-close`} onClick={onClose}>{tr("common.close")}</button>}
        </header>
        <div className={overflowing ? "tv-modal-body-wrap is-overflowing" : "tv-modal-body-wrap"}>
          <div ref={bodyRef} className={overflowing ? "tv-modal-body is-overflowing" : "tv-modal-body"}>
            {children}
          </div>
        </div>
        {footer && <div className="tv-modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function TvStatus({
  busy,
  error,
  needsSiteAccess = false,
  onRetry,
  empty,
}: {
  busy?: boolean;
  error?: string;
  needsSiteAccess?: boolean;
  onRetry?: () => void;
  empty?: string;
}) {
  const openLanCookieSync = useContext(TvLanCookieSyncContext);
  const showSyncCookies = Boolean(!busy && error && needsSiteAccess && openLanCookieSync);
  return (
    <div className="tv-status" role="status">
      <span>{busy ? tr("common.loadingPending") : error || empty}</span>
      {!busy && error && (showSyncCookies || onRetry) && (
        <span className="tv-status-actions" data-tv-region="tv-status-actions">
          {showSyncCookies && (
            <button
              type="button"
              className="tv-primary"
              data-tv-focus="sync-cookies-lan"
              onClick={openLanCookieSync!}
            >
              {tr("tv.syncCookiesFromPhoneOrPc")}
            </button>
          )}
          {onRetry && (
            <button type="button" data-tv-focus="retry" onClick={onRetry}>
              {tr("common.retry")}
            </button>
          )}
        </span>
      )}
    </div>
  );
}
