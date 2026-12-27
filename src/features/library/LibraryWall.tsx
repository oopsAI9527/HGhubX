import { useEffect, useRef, useState, type ReactNode } from "react";
import { combine, useCatalogSources, useSources } from "./metadata";
import { episode, LibraryDetail } from "./LibraryDetail";
import { tr } from "../../shared/i18n";
import { IFilm, ILayers, ISpark, IStar, IFlame } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Empty, ShelfSkeleton } from "../../shared/ui/ui";
import { CollectionLink, CollectionLinks } from "../../shared/ui/CollectionLink";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { ChannelHeading } from "../../shared/ui/ChannelHeading";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { MediaCard } from "../../shared/ui/cards";
import { PosterCarousel } from "../category/CategoryHeroCarousel";
import { MAX_HERO_SLIDES, MIN_HERO_SLIDES } from "../category/categoryOverview";
import { LibraryPoster } from "./LibraryPoster";
import type { LibraryBrowser, LibraryItem } from "./useLibrary";

const grid = "grid grid-cols-3 gap-x-3 gap-y-5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7";
const icons = [IFilm, ILayers, IFlame, ISpark, IStar];
export function LibraryCard({ item, onClick, progress, ratio, busy }: {
  item: LibraryItem; onClick: () => void; progress?: string; ratio?: number; busy?: boolean;
}) {
  const [details, setDetails] = useState(false);
  const info = combine(item, undefined, useSources(item.id));
  const title = info.title || tr("library.untitled");
  const close = () => setDetails(false);
  const inspect = !item.folder || item.kind === "series" || item.kind === "season";
  const direct = progress != null || item.episode != null || item.kind === "episode" || item.kind === "season";
  return <>
    <MediaCard title={title} cover="" artwork={<LibraryPoster item={item} fallback={info.fallback} className="size-full" />}
      score={info.score} episode={episode(info)} progress={progress} watchRatio={ratio ?? (item.duration && item.resume ? item.resume / item.duration : undefined)}
      subtitle={info.series || info.year?.toString()} onOpen={inspect && !direct ? () => setDetails(true) : onClick}
      onLongPress={inspect ? () => setDetails(true) : undefined} />
    {details && <LibraryDetail key={item.id} item={item} busy={busy} close={close} open={onClick} />}
  </>;
}

function FolderShelf({ browser, folder, index }: { browser: LibraryBrowser; folder: LibraryItem; index: number }) {
  const node = useRef<HTMLElement>(null);
  const [items, setItems] = useState<LibraryItem[] | null>();
  const [retry, setRetry] = useState(0);
  const load = useRef(browser.preview);
  load.current = browser.preview;
  useEffect(() => {
    let live = true;
    const fetch = () => {
      void load.current(folder).then(rows => { if (live) setItems(rows); }, () => { if (live) setItems(null); });
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { observer?.disconnect(); fetch(); }
    }, { rootMargin: "160px" });
    if (observer && node.current) observer.observe(node.current); else fetch();
    return () => { live = false; observer?.disconnect(); };
  }, [folder, retry]);
  return <section ref={node} className="mb-6 a-rise" aria-label={folder.title}>
    <ChannelHeading label={folder.title} allLabel={tr("common.more")} onOpenAll={() => void browser.open(index)} />
    {items === undefined ? <ShelfSkeleton count={5} /> : items === null ?
      <Button className="min-h-11 text-primary" onClick={() => { setItems(undefined); setRetry(n => n + 1); }}>{tr("common.retry")}</Button>
      : !items.length ? <p className="text-sm text-mut">{tr("library.empty")}</p> :
        <HorizontalShelf label={folder.title} active itemCount={items.length}>
          {items.map(item => <div className="ios-row-card" key={item.id}>
            <LibraryCard item={item} busy={browser.busy} onClick={() => void browser.openPreview(folder, item)} />
          </div>)}
        </HorizontalShelf>}
  </section>;
}

export function LibraryOverview({ browser: b, home, children }: {
  browser: LibraryBrowser; home: boolean; children?: ReactNode;
}) {
  const [hero, setHero] = useState<LibraryItem>();
  const [expanded, setExpanded] = useState(false);
  const rows = (b.current?.items ?? []).map((item, index) => ({ item, index }));
  const folders = rows.filter(({ item }) => item.folder);
  const files = rows.filter(({ item }) => !item.folder);
  const links = expanded || folders.length <= 5 ? folders : folders.slice(0, 4);
  const display = useCatalogSources();
  const slides = b.latest.filter(item => item.poster || display(item).fallback).slice(0, MAX_HERO_SLIDES).map(item => {
    const info = display(item);
    return {
      key: item.id, channelLabel: "", episode: episode(info), open: () => setHero(item),
      video: { title: info.title, tags: info.genres?.length ? info.genres : info.year ? [String(info.year)] : [], score: info.score ?? 0 },
      artwork: <LibraryPoster item={item} fallback={info.fallback} className="size-full" />,
    };
  });
  const showLatest = home || !folders.length || slides.length < MIN_HERO_SLIDES;
  return <div className="min-w-0">
    {hero && <LibraryDetail key={hero.id} item={hero} busy={b.busy} close={() => setHero(undefined)} open={() => b.openLatest(hero)} />}
    <PosterCarousel slides={slides} loading={b.latestStatus === "loading"} />
    {!home && links.length > 0 && <CollectionLinks className="ios-category-links mb-5" data-count={links.length + Number(links.length < folders.length)}>
      {links.map(({ item, index }, i) => {
        const Icon = icons[i % icons.length];
        return <CollectionLink key={item.id} title={item.title} icon={<Icon size={15} />} onClick={() => void b.open(index)} />;
      })}
      {links.length < folders.length && <CollectionLink title={tr("category.allCategories")} icon={<ILayers size={15} />} onClick={() => setExpanded(true)} />}
    </CollectionLinks>}
    {children}
    {b.latestStatus === "failed" && <Button className="min-h-11 text-primary" onClick={b.retryDiscovery}>{tr("library.listFailed")} {tr("common.retry")}</Button>}
    {showLatest && b.latest.length > 0 && <section className="mb-6">
      <h2 className="ios-channel-heading-title mb-3">{tr("library.latest")}</h2>
      <div className={grid}>{b.latest.map(item => <LibraryCard key={item.id} item={item} busy={b.busy} onClick={() => b.openLatest(item)} />)}</div>
    </section>}
    {(!home || (!b.latest.length && b.latestStatus !== "loading")) && folders.map(({ item, index }) => <FolderShelf key={item.id} folder={item} index={index} browser={b} />)}
    {files.length > 0 && <div className={grid} aria-label={tr("library.browse")} role="region">
      {files.map(({ item, index }) => <LibraryCard key={item.id} item={item} busy={b.busy} onClick={() => void b.open(index)} />)}
    </div>}
    {b.busy && !rows.length && <Loader label={tr("common.loading")} />}
    {!rows.length && !b.busy && !b.error && !b.latest.length && b.latestStatus === "ready" && <Empty icon={<IFilm />} title={tr("library.empty")} />}
    {b.error && <p role="alert" className="text-danger">{tr(b.error)}</p>}
    {(b.error || b.current?.more) && <Button disabled={b.busy} className="min-h-11 text-primary" onClick={b.loadMore}>{b.error ? tr("common.retry") : tr("common.loadMore")}</Button>}
  </div>;
}

export function LibraryWall({ browser: b, search }: { browser: LibraryBrowser; search: boolean }) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState(false);
  const remote = search && b.remote;
  const query = remote ? b.query : filter;
  const hint = remote ? tr("common.search") : tr("library.searchLoaded");

  const items = remote ? b.results : b.current?.items ?? [];
  const display = useCatalogSources();
  const needle = query.trim().toLowerCase();
  const rows = items.map((item, index) => ({ item, index, title: display(item).title }))
    .filter(({ item, title }) => remote || title.toLowerCase().includes(needle) || item.title.toLowerCase().includes(needle));
  if (sort) rows.sort((a, z) => a.title.localeCompare(z.title));
  const loading = remote ? b.searchStatus === "loading" : b.busy;
  const failed = remote ? b.searchStatus === "failed" : !!b.error;
  return <section className="grid min-w-0 grid-cols-1 gap-4">
    <div className="flex items-center gap-2">
      <LocalSearchInput maxLength={128} value={query} onChange={remote ? b.setQuery : setFilter} placeholder={hint} className="min-w-0 flex-1" />
      <Button className="min-h-11 text-sm text-mut aria-pressed:text-primary" aria-pressed={sort} onClick={() => setSort(!sort)}>{tr("library.sortTitle")}</Button>
    </div>
    <div className={grid}>
      {rows.map(({ item, index }) => <LibraryCard key={item.id} item={item} busy={b.busy}
        onClick={() => remote ? b.openLatest(item) : void b.open(index)} />)}
    </div>
    {loading && <Loader label={tr("common.loading")} />}
    {!loading && !failed && !rows.length && (!remote || query.trim()) && <Empty icon={<IFilm />} title={remote ? tr("library.noResults") : query ? tr("library.noMatches") : tr("library.empty")} />}
    {failed && <p role="alert" className="text-danger">{tr("library.listFailed")}</p>}
    {remote && b.searchStatus === "more" && <p className="text-sm text-mut">{tr("library.narrowSearch")}</p>}
    {(failed || (!remote && b.current?.more)) && <Button variant="secondary" className="min-h-11" disabled={loading}
      onClick={remote ? b.retryDiscovery : b.loadMore}>{failed ? tr("common.retry") : tr("common.loadMore")}</Button>}
  </section>;
}
