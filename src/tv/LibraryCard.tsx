import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fmtTime } from "../shared/api/api";
import { tr, useLocale } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, needsLibraryMetadata, type TvContent, type TvProgress } from "./model";
import { loadCrossSourceLibraryMetadata, loadLibraryMetadata } from "./libraryMetadata";
import { useTvSource } from "./TvProvider";
import { TvCoverImg } from "./ui";

const foregroundListeners = new Set<() => void>();
let foregroundBound = false;
function onDocumentVisibilityChange() {
  foregroundListeners.forEach((listener) => listener());
}
function subscribeForeground(listener: () => void): () => void {
  foregroundListeners.add(listener);
  if (!foregroundBound) {
    foregroundBound = true;
    document.addEventListener("visibilitychange", onDocumentVisibilityChange);
  }
  return () => {
    foregroundListeners.delete(listener);
    if (!foregroundListeners.size && foregroundBound) {
      foregroundBound = false;
      document.removeEventListener("visibilitychange", onDocumentVisibilityChange);
    }
  };
}
const getForegroundSnapshot = () => !document.hidden;
function useDocumentForeground(): boolean {
  return useSyncExternalStore(subscribeForeground, getForegroundSnapshot, getForegroundSnapshot);
}

let sharedLibraryObserver: IntersectionObserver | null = null;
const libraryObserverCallbacks = new WeakMap<Element, (visible: boolean) => void>();
function observeLibraryCard(element: Element, onChange: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver !== "function") {
    onChange(true);
    return () => {};
  }
  if (!sharedLibraryObserver) {
    sharedLibraryObserver = new IntersectionObserver((entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const cb = libraryObserverCallbacks.get(entry.target);
        if (cb) cb(entry.isIntersecting && entry.intersectionRatio > 0);
      }
    });
  }
  libraryObserverCallbacks.set(element, onChange);
  sharedLibraryObserver.observe(element);
  return () => {
    libraryObserverCallbacks.delete(element);
    sharedLibraryObserver?.unobserve(element);
  };
}

function formatPartLabel(kind: TvContent["kind"], part: string) {
  if (kind === "post") {
    const idx = Number(part);
    return Number.isInteger(idx) && idx >= 0 ? tr("tv.segment", idx + 1) : tr("tv.segment", part);
  }
  return tr("common.ep", part);
}

export function computeProgressRatio(progress?: TvProgress): number | undefined {
  if (!progress || !Number.isFinite(progress.duration) || !Number.isFinite(progress.seconds)) return undefined;
  if (progress.duration <= 0 || progress.seconds <= 0) return undefined;
  return Math.max(0.02, Math.min(1, progress.seconds / progress.duration));
}

export function formatLibraryProgress(content: TvContent, progress: TvProgress, showNewHint = false): string {
  const watchedEp = content.kind === "video" ? Number(progress.part) || 0 : 0;
  const finishedPart = progress.duration > 0 && progress.seconds >= Math.max(1, progress.duration - 3);
  const base = finishedPart && watchedEp > 0
    ? tr("shared.finishedEp", watchedEp)
    : `${formatPartLabel(content.kind, progress.part)} · ${fmtTime(progress.seconds)}`;
  if (showNewHint && watchedEp > 0 && content.episodeCount && content.episodeCount > watchedEp && finishedPart) {
    return tr("tv.new", base, content.episodeCount - watchedEp);
  }
  return base;
}

export const LibraryCard = memo(function LibraryCard({
  content,
  onOpen,
  onOpenEntry,
  active,
  sourceId,
  sourceLabel,
  focusKey,
  progress,
  resumeText,
  onFocusCard,
  itemIndex,
}: {
  content: TvContent;
  onOpen: (content: TvContent) => void;
  onOpenEntry?: () => void;
  active: boolean;
  sourceId?: string | null;
  sourceLabel?: string;
  focusKey?: string;
  progress?: number;
  resumeText?: string;
  onFocusCard?: () => void;
  itemIndex?: number;
}) {
  useLocale();
  const { source, sourceKey, activeSource } = useTvSource(), preferences = useContentPreferences();
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const foreground = useDocumentForeground();
  const [attempt, setAttempt] = useState(0), [failed, setFailed] = useState("");
  const missing = needsLibraryMetadata(content), key = contentKey(content);
  const isCrossSource = Boolean(sourceId && activeSource?.id && sourceId !== activeSource.id);
  const request = `${sourceId ?? ""}:${key}:${sourceKey}:${preferences.revision}:${attempt}`;
  // Unknown tags in a legacy record must first be resolved. Once known, the
  // ordinary block rules decide if any title/cover can be mounted.
  const blockedKnownTags = content.tags.length > 0 && !!preferences.blockReason(content.tags);
  const postSupported = content.kind !== "post" || isCrossSource || !activeSource || activeSource.capabilities.posts;
  const eligible = missing && active && visible && foreground && (isCrossSource ? Boolean(sourceId) : !!source) && !blockedKnownTags && postSupported;
  const latest = useRef({ request, eligible }); latest.current = { request, eligible };
  const error = failed === request;
  useEffect(() => {
    if (!active || !missing || !root.current) { setVisible(false); return; }
    return observeLibraryCard(root.current, setVisible);
  }, [active, missing]);
  useEffect(() => {
    if (!eligible || error) return;
    let alive = true;
    const current = () => alive && latest.current.request === request && latest.current.eligible;
    const task = isCrossSource && sourceId
      ? loadCrossSourceLibraryMetadata(sourceId, content, current)
      : loadLibraryMetadata(content, source, current);
    void task.catch(() => { if (current()) setFailed(request); });
    return () => { alive = false; };
  }, [eligible, error, request, source, isCrossSource, sourceId]);

  const unresolved = missing && !blockedKnownTags;
  const blocked = !unresolved && Boolean(preferences.blockReason(content.tags));
  const clampedProgress = !blocked && typeof progress === "number" && Number.isFinite(progress) && progress > 0
    ? Math.max(0.02, Math.min(1, progress))
    : 0;
  const openCard = () => {
    if (onOpenEntry) onOpenEntry();
    else onOpen(content);
  };
  const resolvedFocusKey = focusKey ?? key;

  return (
    <div ref={root} style={{ minWidth: 0 }}>
      {unresolved ? (
        <button
          type="button"
          className={`tv-card ${content.kind === "post" ? "tv-card-wide" : ""}`}
          data-tv-focus={resolvedFocusKey}
          data-tv-item-index={itemIndex}
          aria-label={error ? tr("tv.failedToLoadInfoConfirmTo") : tr("tv.loadingTitleInfo")}
          onFocus={onFocusCard}
          onClick={() => { if (error) setAttempt(value => value + 1); else openCard(); }}
        >
          <div className="tv-card-art">
            <span className="tv-neutral">{error ? tr("common.retry") : tr("common.loading")}</span>
            {sourceLabel && <span className="tv-card-source">{sourceLabel}</span>}
            {clampedProgress > 0 && (
              <span className="tv-card-progress" aria-hidden="true">
                <span className="tv-card-progress-fill" style={{ transform: `scaleX(${clampedProgress})` }} />
              </span>
            )}
          </div>
          <strong>{error ? tr("tv.failedToLoadInfo") : tr("tv.loadingTitleInfoPending")}</strong>
          {error && <small>{tr("tv.pressOkToRetry")}</small>}
          {!error && resumeText && <span className="tv-card-resume">{resumeText}</span>}
        </button>
      ) : (
        <button
          type="button"
          className={`tv-card ${content.kind === "post" ? "tv-card-wide" : ""}`}
          data-tv-focus={resolvedFocusKey}
          data-tv-item-index={itemIndex}
          aria-label={blocked ? tr("tv.blockedContent") : content.title}
          onFocus={onFocusCard}
          onClick={openCard}
        >
          <div className="tv-card-art">
            {blocked ? (
              <span className="tv-neutral">{tr("tv.blocked")}</span>
            ) : (
              <TvCoverImg
                src={content.cover}
                fallbacks={content.coverFallbacks}
                sourceId={sourceId}
                loading="lazy"
                adaptive={content.kind !== "post"}
                active={active}
                fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>}
              />
            )}
            {sourceLabel && <span className="tv-card-source">{sourceLabel}</span>}
            {!blocked && !!content.score && <span className="tv-score">{content.score.toFixed(1)}</span>}
            {clampedProgress > 0 && (
              <span className="tv-card-progress" aria-hidden="true">
                <span className="tv-card-progress-fill" style={{ transform: `scaleX(${clampedProgress})` }} />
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
      )}
    </div>
  );
});
