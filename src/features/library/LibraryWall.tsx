import { useState } from "react";
import { tr } from "../../shared/i18n";
import { IFilm, IPlayF } from "../../shared/ui/icons";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Empty } from "../../shared/ui/ui";
import { LibraryPoster } from "./LibraryPoster";
import { LibraryItemText } from "./LibraryItemText";
import type { LibraryBrowser, LibraryItem } from "./useLibrary";

const grid = "grid grid-cols-3 gap-x-3 gap-y-5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7";
function Tile({ item, wide, onClick, busy }: {
  item: LibraryItem; wide?: boolean; onClick: () => void; busy: boolean;
}) {
  return <Button disabled={busy} onClick={onClick} className="relative grid min-w-0 content-start gap-2 overflow-hidden text-left text-sm text-on pressable">
    <LibraryPoster item={item} wide={wide} className={wide ? "aspect-video w-full rounded-2xl" : "aspect-[2/3] w-full rounded-xl"} />
    {wide ? <span className="absolute inset-x-0 bottom-0 truncate rounded-b-2xl bg-linear-to-t from-black/90 to-transparent px-3 pt-7 pb-3 font-semibold text-white">{item.title}</span>
      : <LibraryItemText item={{ ...item, overview: undefined }} />}
  </Button>;
}

export function LibraryHome({ browser: b, browse, children }: {
  browser: LibraryBrowser; browse: () => void; children: React.ReactNode;
}) {
  const hero = b.latest.find(item => !item.folder) ?? b.latest[0];
  return <>
    {hero && <Button disabled={b.busy} onClick={() => b.openLatest(hero)}
      className="relative isolate flex h-[clamp(17rem,42dvh,30rem)] w-full items-end overflow-hidden rounded-3xl text-left text-white pressable">
      <LibraryPoster wide item={hero} className="absolute inset-0 -z-20" />
      <span className="absolute inset-0 -z-10 bg-linear-to-t from-black/95 via-black/30 to-transparent" />
      <span className="grid w-full min-w-0 gap-2 p-5 sm:p-8">
        <strong className="truncate text-3xl tracking-tight sm:text-5xl">{hero.title}</strong>
        {hero.year && <span className="text-sm">{hero.year}</span>}
        {hero.overview && <span className="line-clamp-2 max-w-xl text-sm opacity-85">{hero.overview}</span>}
        <span className="mt-2 flex min-h-11 w-fit items-center gap-2 rounded-full bg-white px-6 font-semibold text-black">
          {!hero.folder && <IPlayF size={16} />}{hero.folder ? tr("library.browse") : tr("common.play")}
        </span>
      </span>
    </Button>}
    {children}
    {b.latestStatus === "loading" ? <Loader label={tr("common.loading")} /> : b.latestStatus === "failed" ?
      <Button className="min-h-11 text-primary" onClick={b.retryDiscovery}>{tr("library.listFailed")} {tr("common.retry")}</Button> : null}
    {hero && <section><h2 className="mb-3 text-lg font-semibold">{tr("library.latest")}</h2>
      <div className={grid}>{b.latest.map(item => <Tile key={item.id} busy={b.busy} item={item} onClick={() => b.openLatest(item)} />)}</div>
    </section>}
    {!hero && b.latestStatus !== "loading" && <Button className="min-h-14 rounded-2xl bg-s2 text-primary" onClick={browse}>{tr("nav.categories")}</Button>}
  </>;
}

export function LibraryWall({ browser: b, search }: { browser: LibraryBrowser; search: boolean }) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState(false);
  const remote = search && b.remote;
  const query = remote ? b.query : filter;
  const hint = remote ? tr("common.search") : tr("library.searchLoaded");
  const section = !b.current?.parent && !remote;
  const items = remote ? b.results : b.current?.items ?? [];
  const rows = items.map((item, index) => ({ item, index })).filter(({ item }) => remote || item.title.toLowerCase().includes(query.trim().toLowerCase()));
  if (sort) rows.sort((a, z) => a.item.title.localeCompare(z.item.title));
  const loading = remote ? b.searchStatus === "loading" : b.busy;
  const failed = remote ? b.searchStatus === "failed" : !!b.error;
  return <section className="grid min-w-0 grid-cols-1 gap-4">
    <div className="flex items-center gap-2">
      <Input type="search" value={query} maxLength={128} onChange={e => (remote ? b.setQuery : setFilter)(e.target.value)}
        aria-label={hint} placeholder={hint} className="min-h-11 min-w-0 flex-1 rounded-full bg-s2 px-4 text-[16px]" />
      <Button className="min-h-11 text-sm text-mut aria-pressed:text-primary" aria-pressed={sort} onClick={() => setSort(!sort)}>{tr("library.sortTitle")}</Button>
    </div>
    <div className={section ? "grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" : grid}>
      {rows.map(({ item, index }) => <Tile key={item.id} item={item} wide={section && item.folder} busy={b.busy}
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
