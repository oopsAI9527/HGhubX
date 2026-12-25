import SeasonBar from "./SeasonBar";
import { Button, Form, Image, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, fmt, cover as imageCover, isMobile } from "../../shared/api/api";
import { handleArticleClick, parseInternalVideoId, sanitizeHtml } from "../../shared/lib/html";
import { formatTimestamp } from "../../shared/lib/time";
import { episodeDisplayTitle } from "../../shared/lib/episodeDisplay";
import { isEpisodeFinished } from "../../shared/model/favoriteProgress";
import { commentText } from "./commentText";
import type { Comment, CommentPage, Episode } from "../../shared/api/types";
import { useAccount, useHistory, useNavigationActions, usePreferences, useSourceState, useToast } from "../../shared/model/store";
import { copyText } from "../../shared/lib/clipboard";
import { Avatar, Empty } from "../../shared/ui/ui";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { ICheck, IClose, IComment, IHeart, IPlayF, ISendF } from "../../shared/ui/icons";
import "../../styles/video-details.css";
import { tr } from "../../shared/i18n";

const EPISODE_CHUNK_SIZE = 50;

/* ================= 选集 ================= */
export function EpisodesPanel({ videoId, seasonPicker, episodes, current, onPick, onClose, bare = false }: {
  seasonPicker?: Parameters<typeof SeasonBar>[0];
  videoId: number; episodes: Episode[]; current: number; onPick: (ep: number) => void; onClose: () => void;
  /** 嵌在双栏抽屉里时，隐藏自带的标题栏 */
  bare?: boolean;
}) {
  const [asc, setAsc] = useState(true);
  const history = useHistory();
  const gridRef = useRef<HTMLDivElement>(null);
  const chunkBarRef = useRef<HTMLDivElement>(null);

  const chunks = useMemo(() => {
    if (episodes.length <= EPISODE_CHUNK_SIZE) return null;
    const groups: { id: number; label: string; items: Episode[] }[] = [];
    for (let start = 0; start < episodes.length; start += EPISODE_CHUNK_SIZE) {
      const slice = episodes.slice(start, start + EPISODE_CHUNK_SIZE);
      const first = slice[0]?.ep_num ?? start + 1;
      const last = slice[slice.length - 1]?.ep_num ?? start + slice.length;
      groups.push({
        id: groups.length,
        label: first === last ? String(first) : `${first}-${last}`,
        items: slice,
      });
    }
    return groups;
  }, [episodes]);

  const currentChunkId = useMemo(() => {
    if (!chunks) return 0;
    const idx = episodes.findIndex((e) => e.ep_num === current);
    return idx >= 0 ? Math.floor(idx / EPISODE_CHUNK_SIZE) : 0;
  }, [chunks, episodes, current]);

  const [selectedChunkId, setSelectedChunkId] = useState(currentChunkId);
  useEffect(() => {
    setSelectedChunkId(currentChunkId);
  }, [videoId, currentChunkId]);

  const activeChunkId = chunks && selectedChunkId >= 0 && selectedChunkId < chunks.length
    ? selectedChunkId
    : currentChunkId;

  const displayChunks = useMemo(
    () => (chunks ? (asc ? chunks : [...chunks].reverse()) : null),
    [chunks, asc],
  );

  const list = useMemo(() => {
    const source = chunks ? (chunks[activeChunkId]?.items ?? episodes) : episodes;
    return asc ? source : [...source].reverse();
  }, [chunks, activeChunkId, episodes, asc]);

  const historyEntry = useMemo(
    () => history.find((item) => item.id === videoId),
    [history, videoId],
  );
  const highestWatchedEp = useMemo(() => {
    const fromHistory = historyEntry
      ? (isEpisodeFinished(historyEntry) ? historyEntry.ep : historyEntry.ep - 1)
      : 0;
    return Math.max(current - 1, fromHistory);
  }, [historyEntry, current]);

  const hasNamedTitles = useMemo(() => {
    let namedCount = 0;
    for (const ep of list) {
      const title = episodeDisplayTitle(ep);
      if (!title) continue;
      if (title.length >= 7) return true;
      if (title.length >= 4) {
        namedCount += 1;
        if (namedCount >= Math.min(2, list.length)) return true;
      }
    }
    return false;
  }, [list]);

  useLayoutEffect(() => {
    const activeEl = gridRef.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
    else if (gridRef.current) gridRef.current.scrollTop = 0;
  }, [current, asc, activeChunkId, episodes.length]);

  useLayoutEffect(() => {
    const pill = chunkBarRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    pill?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeChunkId, asc, chunks?.length]);

  return (
    <div className="flex flex-col h-full min-h-0">
      {bare ? (
        <div className="shrink-0 flex items-center gap-2 px-4 pt-2.5 pb-2">
          <span className="text-[12px] text-mut">{tr("feed.epsTotalWithValue", episodes.length)}</span>
          {seasonPicker && <SeasonBar {...seasonPicker} />}
          <Button onClick={() => setAsc((v) => !v)} className="ml-auto ios-filter-pill min-h-[44px] px-3.5 text-[12px] text-on/90 pressable">{asc ? tr("feed.descending") : tr("feed.ascending")}</Button>
        </div>
      ) : (
        <div className="shrink-0 flex items-center gap-2 px-4 py-2 min-h-[52px]">
          <span className="text-[14px] font-bold text-on">{tr("common.episodes")}</span>
          <span className="text-[12px] text-mut">{tr("feed.epsTotalWithValue", episodes.length)}</span>
          {seasonPicker && <SeasonBar {...seasonPicker} />}
          <Button onClick={() => setAsc((v) => !v)} className="ml-auto ios-filter-pill min-h-[44px] px-3.5 text-[12px] text-on/90 pressable">{asc ? tr("feed.descending") : tr("feed.ascending")}</Button>
          <Button onClick={onClose} aria-label={tr("common.close")} className="ios-icon-button">
            <IClose size={15} />
          </Button>
        </div>
      )}
      {displayChunks && (
        <div ref={chunkBarRef} role="group" aria-label={tr("feed.episodeRanges")}
          className={`episode-chunk-bar shrink-0 flex items-center gap-1.5 px-4 pb-2.5 ${isMobile ? "scroll-x" : "flex-wrap max-h-24 overflow-y-auto"}`}>
          {displayChunks.map((chunk) => (
            <Button key={chunk.id} type="button" aria-pressed={chunk.id === activeChunkId}
              onClick={() => setSelectedChunkId(chunk.id)}
              className="episode-chunk-pill ios-filter-pill shrink-0 tabular-nums pressable">
              {chunk.label}
            </Button>
          ))}
        </div>
      )}
      <div ref={gridRef} className="flex-1 min-h-0 scroll-y px-4 pb-4">
        <div className="episode-grid-wrap">
          <div className={hasNamedTitles ? "episode-named-grid" : (isMobile ? "grid grid-cols-4 gap-2" : "desktop-episode-grid")}>
            {list.map((e) => {
              const title = episodeDisplayTitle(e);
              const isCurrent = e.ep_num === current;
              const isWatched = !isCurrent && highestWatchedEp > 0 && e.ep_num <= highestWatchedEp;
              if (hasNamedTitles) {
                const cardTitle = title ?? tr("common.ep", e.ep_num);
                return (
                  <Button key={e.ep_num} aria-current={isCurrent ? "true" : undefined} onClick={() => onPick(e.ep_num)}
                    title={cardTitle}
                    className={`episode-tile is-named pressable${isCurrent ? " is-current" : isWatched ? " is-watched" : ""}`}>
                    <span className="episode-tile-head">
                      <span className="episode-tile-num">{String(e.ep_num).padStart(2, "0")}</span>
                      {isCurrent ? <IPlayF size={10} className="episode-tile-icon" /> : isWatched ? <ICheck size={12} strokeWidth={2.4} className="episode-tile-icon" /> : null}
                    </span>
                    <span className="episode-tile-title">{cardTitle}</span>
                  </Button>
                );
              }
              const label = title ?? String(e.ep_num);
              return (
                <Button key={e.ep_num} aria-current={isCurrent ? "true" : undefined} onClick={() => onPick(e.ep_num)}
                  title={title}
                  className={`episode-tile is-compact pressable${title ? " has-short-title" : ""}${isCurrent ? " is-current" : isWatched ? " is-watched" : ""}`}>
                  {isCurrent ? <IPlayF size={10} className="episode-tile-icon" /> : isWatched && !title ? <ICheck size={10} strokeWidth={2.5} className="episode-tile-icon" /> : null}
                  <span className="min-w-0 truncate">{label}</span>
                </Button>
              );
            })}
          </div>
        </div>
        {!episodes.length && <div className="text-center text-[12px] text-dim py-8">{tr("feed.noEpisodes")}</div>}
      </div>
    </div>
  );
}

/* ================= 评论 ================= */
export function CommentsPanel({ videoId, ep, total, kind = "video", onClose, onTotalChange, bare = false }: {
  videoId: number; ep: number; total: number; kind?: "video" | "post"; onClose: () => void; onTotalChange?: (total: number) => void;
  bare?: boolean;
}) {
  const { user, setLoginOpen, accountScope } = useAccount();
  const { lineEpoch, capabilities } = useSourceState();
  const toast = useToast();
  const [items, setItems] = useState<Comment[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loadedTotal, setLoadedTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryPage, setRetryPage] = useState(1);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<Comment[]>([]);
  itemsRef.current = items;
  const loadSequence = useRef(0);
  const loadBusy = useRef(false);
  const sendBusy = useRef(false);
  const sendSequence = useRef(0);
  const scope = `${accountScope}:${lineEpoch}:${kind}:${videoId}:${ep}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const alive = useRef(true);

  const onTotalChangeRef = useRef(onTotalChange);
  onTotalChangeRef.current = onTotalChange;
  const load = useCallback(async (p: number) => {
    if (p > 1 && loadBusy.current) return;
    const token = ++loadSequence.current;
    loadBusy.current = true;
    setLoading(true); setError("");
    try {
      const res: CommentPage | null = kind === "post"
        ? await api.postComments(videoId, p, 20)
        : await api.comments(videoId, ep, p, 20);
      if (!alive.current || token !== loadSequence.current || currentScope.current !== scope) return;
      const rawItems = Array.isArray(res) ? res : (res?.items || []);
      const incoming = rawItems.map((x) => ({ ...x, text: commentText(x.text) }));
      const base = p === 1 ? [] : itemsRef.current;
      const seen = new Set(base.map((x) => x.id).filter((id) => id !== undefined && id !== null));
      const merged = [...base, ...incoming.filter((x) => x.id === undefined || x.id === null || !seen.has(x.id))];
      itemsRef.current = merged;
      setItems(merged);
      setPage(p);
      setPages(Number(res?.pagination?.pages) || 1);
      const rawTotal = res?.pagination?.total;
      const parsedTotal = rawTotal === null || rawTotal === undefined || String(rawTotal).trim() === "" ? Number.NaN : Number(rawTotal);
      const effectiveTotal = Number.isFinite(parsedTotal) && parsedTotal > 0
        ? Math.max(parsedTotal, merged.length)
        : merged.length > 0
          ? Math.max(total, merged.length)
          : (Number.isFinite(parsedTotal) && parsedTotal === 0 ? 0 : null);
      if (effectiveTotal !== null) {
        setLoadedTotal(effectiveTotal);
        onTotalChangeRef.current?.(effectiveTotal);
      }
    } catch (e) {
      if (alive.current && token === loadSequence.current && currentScope.current === scope) {
        setError((e as Error).message || tr("common.failedToLoadPleaseRetry")); setRetryPage(p);
      }
    } finally {
      if (alive.current && token === loadSequence.current && currentScope.current === scope) {
        loadBusy.current = false; setLoading(false);
      }
    }
  }, [videoId, ep, kind, scope]);

  const loadNext = useCallback(() => {
    if (!alive.current || loadBusy.current || loading || error || page < 1 || page >= pages) return;
    void load(page + 1);
  }, [error, load, loading, page, pages]);

  const scrollRafRef = useRef<number | null>(null);
  const checkNearBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 120) loadNext();
  }, [loadNext]);
  const handleCommentsScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      checkNearBottom();
    });
  }, [checkNearBottom]);
  useEffect(() => () => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    setItems([]); setPage(0); setPages(1); setLoadedTotal(null); setText(""); setSending(false); sendBusy.current = false;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    void load(1);
    return () => { alive.current = false; loadSequence.current++; sendSequence.current++; loadBusy.current = false; };
  }, [load]);

  useEffect(() => {
    if (!loading && !error) checkNearBottom();
  }, [checkNearBottom, error, items.length, loading, page]);

  const send = async () => {
    if (kind === "post") return;
    const t = text.trim();
    if (!t || sendBusy.current) return;
    if (!user) { setLoginOpen(true); return; }
    sendBusy.current = true;
    const token = ++sendSequence.current;
    setSending(true);
    try {
      await api.commentSend(videoId, ep, t);
      if (!alive.current || token !== sendSequence.current || currentScope.current !== scope) return;
      setText("");
      toast(tr("feed.commentSubmittedAndPendingModeration"), "ok");
      void load(1);
    } catch (e) {
      if (alive.current && token === sendSequence.current && currentScope.current === scope) toast((e as Error).message || tr("feed.commentFailed"), "info");
    } finally {
      if (alive.current && token === sendSequence.current && currentScope.current === scope) { sendBusy.current = false; setSending(false); }
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {!bare && (
        <div className="shrink-0 flex items-center gap-2 px-4 py-2.5 min-h-[54px] border-b border-[var(--ios-edge)]">
          <span className="text-[14px] font-bold text-on">{tr("common.comments")}</span>
          <span className="text-[12px] text-mut">{fmt(Math.max(loadedTotal ?? total, items.length))}{kind === "video" ? tr("feed.ep", ep) : tr("feed.items")}</span>
          <Button onClick={onClose} aria-label={tr("common.close")} className="ml-auto ios-icon-button">
            <IClose size={15} />
          </Button>
        </div>
      )}

      <div className="relative flex-1 min-h-0 flex flex-col">
        <div ref={scrollRef} className="flex-1 min-h-0 scroll-y px-4" aria-busy={loading} onScroll={handleCommentsScroll} data-testid="comments-scroll">
        {items.length ? items.map((c, idx) => (
          <div key={c.id ?? `comment-${idx}`} className="flex gap-2.5 py-3 border-b border-[var(--ios-edge)] last:border-0" data-testid="comment-item">
            <Avatar size={32} name={c.nickname} hue={Number.isFinite(c.user_id) ? (c.user_id * 37) % 360 : 210} />
            <div className="flex-1 min-w-0">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="min-w-0 text-[12px] font-semibold text-on/90 [overflow-wrap:anywhere]">{c.nickname}</span>
                <span className="shrink-0 text-[12px] text-mut">{formatTimestamp(c.time) || formatTimestamp(c.created_at)}</span>
              </div>
              <p className="select-text text-[14px] text-on/85 mt-1 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{c.text || tr("feed.commentContainsUnsupportedContent")}</p>
              <div className="flex items-center gap-3 mt-1.5 text-[12px] text-mut tabular-nums">
                <span className="inline-flex items-center gap-1"><IHeart size={12} aria-hidden="true" />{c.like_count || 0}</span>
                {c.reply_count > 0 && <span>{tr("feed.replies", c.reply_count)}</span>}
              </div>
            </div>
          </div>
        )) : (
          <div className="min-h-full flex items-center justify-center">
            {loading ? (
              <div className="flex justify-center py-10"><Loader className="w-7 h-7 spinner" /></div>
            ) : error ? (
              <Empty icon={<IComment size={22} />} title={tr("feed.failedToLoadComments")} sub={error} action={tr("common.retry")} onAction={() => void load(1)} />
            ) : (
              <Empty icon={<IComment size={22} />} title={tr("feed.noCommentsYet")} />
            )}
          </div>
        )}
        {items.length > 0 && (loading || error || page >= pages) && (
          <div className="flex justify-center py-4">
            {loading ? <Loader className="w-5 h-5 spinner" label={tr("feed.loadingMoreComments")} />
              : error ? <div role="status" className="flex flex-wrap items-center justify-center gap-2 text-[12px] text-mut"><span>{tr("feed.failedToLoadCommentsWithValue", error)}</span><Button className="px-3 text-primary" onClick={() => void load(retryPage)}>{tr("common.retry")}</Button></div>
              : <span className="text-[12px] text-mut">{tr("feed.endOfList")}</span>}
          </div>
        )}
        </div>
        <ScrollEdgeButtons target={scrollRef} inset="panel" />
      </div>

      {kind === "video" && capabilities.account && (
        <div className="comment-composer-bar shrink-0 px-4 pt-2.5 pb-3 border-t border-[var(--ios-edge)]">
          <Form className="comment-composer-form flex items-center gap-1.5 pl-3 pr-0.5 py-0.5 min-h-[44px]" onSubmit={(e) => { e.preventDefault(); send(); }}>
            {user && <Avatar size={28} name={user.nickname || tr("feed.me")} hue={322} />}
            <Input ref={inputRef} disabled={sending} value={text} onChange={(e) => setText(e.target.value)}
              readOnly={!user} onClick={() => { if (!user) setLoginOpen(true); }}
              onKeyDown={(event) => { if (!user && event.key === "Enter") { event.preventDefault(); setLoginOpen(true); } }}
              placeholder={user ? tr("feed.addAComment") : tr("feed.signInToComment")}
              className="flex-1 min-w-0 min-h-[36px] px-1 text-[16px] text-on placeholder-mut outline-none" />
            <Button type="submit" aria-label={tr("feed.postComment")} disabled={!text.trim() || sending}
              className="comment-send-btn flex items-center justify-center pressable">
              <span className={`comment-send-circle w-8 h-8 rounded-full flex items-center justify-center ${text.trim() ? "brand-grad glow-neon" : "bg-s4 text-on/70"}`}>
                {sending ? <Loader className="w-4 h-4 spinner" /> : <ISendF size={15} />}
              </span>
            </Button>
          </Form>
        </div>
      )}
    </div>
  );
}
/* ================= 图文正文 ================= */
export function ArticlePanel({ title, html, cover, hot, onClose, bare = false }: {
  title: string; html: string; cover?: string; hot?: number; onClose: () => void; bare?: boolean;
}) {
  const toast = useToast();
  const { strictSecurity } = usePreferences();
  const { push } = useNavigationActions();
  const { activeSource } = useSourceState();
  const scrollRef = useRef<HTMLDivElement>(null);
  const safeHtml = useMemo(() => sanitizeHtml(html), [html, strictSecurity]);
  const articleHtml = useMemo(() => ({ __html: safeHtml }), [safeHtml]);
  const openSafeLink = (url: string) => {
    const videoId = parseInternalVideoId(url, activeSource?.origins ?? [], activeSource?.links?.videoIdPathPattern);
    if (videoId !== null) {
      push({ kind: "feed", videoIds: [videoId], index: 0, title: title || tr("feed.articleDetails") });
      return;
    }
    api.openUrl(url).catch(() => {
      copyText(url).then(() => toast(tr("common.linkCopied"), "ok")).catch(() => toast(tr("common.copyFailed"), "info"));
    });
  };
  return (
    <div className="flex flex-col h-full min-h-0">
      {bare ? (
        hot ? <div className="shrink-0 px-4 pt-3 text-[12px] text-mut">{tr("feed.heat", fmt(hot))}</div> : null
      ) : (
        <div className="shrink-0 flex items-center gap-2 px-4 py-2 min-h-[52px]">
          <span className="text-[14px] font-bold text-on">{tr("feed.articleDetails")}</span>
          {hot ? <span className="text-[12px] text-mut">{tr("feed.heat", fmt(hot))}</span> : null}
          <Button onClick={onClose} aria-label={tr("common.close")} className="ml-auto ios-icon-button">
            <IClose size={15} />
          </Button>
        </div>
      )}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div ref={scrollRef} className="flex-1 min-h-0 scroll-y px-4 pb-6">
          {cover && <Image src={imageCover(cover)} alt="" className="w-full rounded-(--r-md) mb-3 object-cover" />}
          <h2 className="select-text text-[16px] font-bold text-on leading-snug">{title}</h2>
          <div className="article-body mt-3" onClick={(e) => handleArticleClick(e, openSafeLink)} dangerouslySetInnerHTML={articleHtml} />
          {!safeHtml && <p className="text-[13px] text-dim mt-4">{tr("feed.thisPostHasNoTextBody")}</p>}
        </div>
        <ScrollEdgeButtons target={scrollRef} inset="panel" />
      </div>
    </div>
  );
}
