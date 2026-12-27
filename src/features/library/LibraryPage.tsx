import { useLayoutEffect, useRef, useState } from "react";
import { fmtTime } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { SourceSelect } from "../../shared/ui/SourceSelect";
import { IBack, IPlus, ITrash, IChevR, IFilm, ILayers, IPlayF } from "../../shared/ui/icons";
import { Button, Form, Input, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { registerOverlayBack } from "../../shared/lib/back";
import { ConfirmDialog, Empty, Toggle } from "../../shared/ui/ui";
import { LibraryItemText } from "./LibraryItemText";
import LibraryPlayer from "./LibraryPlayer";
import { labels, services, useLibrary, type LibraryBrowser } from "./useLibrary";

function ConnectionForm({ browser }: { browser: LibraryBrowser }) {
  const { draft, fields, busy, error, change, reset, connect } = browser;
  return (
    <Form className="grid gap-4" autoComplete="off" noValidate onSubmit={event => {
      event.preventDefault();
      void connect();
    }}>
      <div role="group" aria-label={tr("library.kind")} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {services.map(service => <Button key={service.value} type="button" disabled={busy}
          aria-pressed={draft.kind === service.value} onClick={() => { if (draft.kind !== service.value) reset(service.value); }}
          className="min-h-11 rounded-(--r-ctl) bg-s2 text-sm font-semibold text-on aria-pressed:bg-primary aria-pressed:text-on-primary">
          {tr(service.label)}
        </Button>)}
      </div>
      <label className="grid gap-1.5 text-sm text-on">{tr("library.serverName")}
        <Input className="min-h-11 w-full min-w-0 rounded-(--r-ctl) bg-s2 px-3 text-[16px]" maxLength={80}
          readOnly={busy} value={browser.serverName} placeholder={tr(services.find(s => s.value === draft.kind)!.label)}
          onChange={event => browser.setServerName(event.target.value)} />
      </label>
      {browser.canSwitchAuth && <Button type="button" disabled={busy} onClick={browser.switchAuth}
        className="min-h-11 text-sm text-primary">{browser.tokenLogin ? tr("library.usePassword") : tr("library.useToken")}</Button>}
      {fields.map(field => (
        <label key={field} className="grid min-w-0 gap-1.5 text-sm text-on">
          {tr(labels[field])}
          <Input className="w-full min-w-0 min-h-11 bg-s2 rounded-(--r-ctl) px-3 text-[16px]"
            type={field === "password" || field === "token" ? "password" : field === "url" ? "url" : "text"}
            aria-label={tr(labels[field])} autoCapitalize="none" autoCorrect="off" autoComplete="off"
            spellCheck={false} readOnly={busy} value={draft[field]} onChange={event => change(field, event.target.value)} />
        </label>
      ))}
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-on">{tr("library.saveConnect")}</span>
        <Toggle label={tr("library.saveConnect")} on={browser.saveEnabled} disabled={busy || !!browser.editing} onChange={browser.setSaveEnabled} />
      </div>
      <p className="text-xs text-mut">{browser.editing ? tr("library.replaceHint") : tr("library.policy")}</p>
      {error && <p role="alert" className="text-sm text-danger">{tr(error)}</p>}
      <Button variant="primary" type="submit" className="min-h-11 rounded-(--r-ctl) font-semibold"
        disabled={busy} aria-busy={busy}>
        {busy ? tr("common.loadingPending") : browser.saveEnabled ? tr("library.saveConnect") : tr("library.connect")}
      </Button>
    </Form>
  );
}

function DirectoryList({ browser }: { browser: LibraryBrowser }) {
  const { current, busy, error, open, loadMore } = browser;
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const previousCount = useRef(0);
  const count = current?.items.length ?? 0;
  useLayoutEffect(() => {
    const root = list.current;
    if (!root || !current || busy) return;
    const previous = previousCount.current;
    previousCount.current = count;
    const active = document.activeElement;
    if (active && active !== document.body && !root.contains(active) && !active.closest(".ios-dialog")) return;
    if (previous && active !== document.body && active !== root.querySelector("[data-more]")) return;
    const index = previous && previous < count ? previous : current.selected;
    root.querySelector<HTMLElement>(`[data-row="${index}"]`)?.focus();
  }, [busy, count, current]);
  if (!current) return null;
  const term = query.trim().toLowerCase();
  const rows = current.items.map((item, index) => ({ item, index }))
    .filter(({ item }) => !term || item.title.toLowerCase().includes(term));
  return (
    <div ref={list} role="region" aria-label={tr("library.browse")} className="grid min-w-0 grid-cols-1 gap-3">
      {count > 0 && <Input type="search" value={query} onChange={e => setQuery(e.target.value)}
        aria-label={tr("library.searchLoaded")} placeholder={tr("library.searchLoaded")}
        className="min-h-11 w-full min-w-0 rounded-(--r-ctl) bg-s2 px-3 text-[16px]" />}
      {term && !rows.length && <Empty icon={<IFilm />} title={tr("library.noMatches")} />}
      {browser.opening && <div role="status" className="text-center text-sm text-mut">{tr("library.opening")}</div>}
      {count > 0 && (
        <Surface className="overflow-hidden rounded-(--r-md) bg-s1">
          {rows.map(({ item, index }) => (
            <Button key={index} data-row={index} data-autofocus={index === current.selected || undefined}
              aria-disabled={busy} onClick={() => open(index)}
              className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left text-sm text-on pressable">
              {item.folder ? <ILayers size={18} className="shrink-0 text-mut" /> : <IPlayF size={18} className="shrink-0 text-primary" />}
              <LibraryItemText item={item} />
              {item.folder && <IChevR size={14} className="shrink-0 text-mut" />}
            </Button>
          ))}
        </Surface>
      )}
      {busy && <div className="flex justify-center py-4"><Loader label={tr("common.loading")} /></div>}
      {error && <p role="alert" className="text-center text-sm text-danger">{tr(error)}</p>}
      {!count && !busy && !error && <Empty icon={<IFilm />} title={tr("library.empty")} />}
      {(error || current.more) && <Button data-more="" variant="secondary" className="min-h-11 rounded-(--r-ctl)"
        onClick={loadMore} aria-disabled={busy}>{error ? tr("common.retry") : tr("common.loadMore")}</Button>}
    </div>
  );
}

function ServerList({ browser }: { browser: LibraryBrowser }) {
  const [removeId, setRemoveId] = useState("");
  const removing = browser.saved.find(s => s.id === removeId);
  const busy = browser.busy || browser.savedBusy;
  return <section className="grid min-w-0 gap-3">
    <h2 className="text-[17px] font-semibold text-on">{tr("library.saved")}</h2>
    {browser.saved.map(server => {
      const service = services.find(item => item.value === server.kind);
      const selected = browser.connections.some(c => c.savedId === server.id && c.id === browser.activeId);
      return <Surface key={server.id} className="min-w-0 rounded-(--r-md) bg-s1 p-3">
        <Button className="flex min-h-12 w-full items-center gap-3 text-left pressable" disabled={busy}
          aria-pressed={selected} onClick={() => void browser.connectSaved(server.id)}>
          <span className="grid size-10 shrink-0 place-items-center rounded-(--r-ctl) bg-primary/10 text-primary"><ILayers size={21} /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-semibold text-on">{server.name}</span>
            {service && <span className="block text-xs text-mut">{tr(service.label)}</span>}
          </span>
          <IChevR className={selected ? "text-primary" : "text-mut"} size={16} />
        </Button>
        <div className="mt-1 flex items-center justify-between gap-2">
          <Button disabled={busy} className="min-h-11 px-1 text-sm text-primary" onClick={() => browser.editSaved(server.id)}>{tr("library.editServer")}</Button>
          <Button disabled={busy} aria-label={tr("library.removeServer")} className="grid size-11 place-items-center text-danger" onClick={() => setRemoveId(server.id)}><ITrash size={18} /></Button>
        </div>
      </Surface>;
    })}
    <ConfirmDialog open={!!removing} title={tr("library.removeServer")} confirmLabel={tr("library.removeServer")}
      body={tr("library.confirmRemove", removing?.name ?? "")} busy={busy} onClose={() => setRemoveId("")}
      onConfirm={async () => { await browser.removeSaved(removeId); setRemoveId(""); }} />
  </section>;
}

function RecentShelf({ browser }: { browser: LibraryBrowser }) {
  if (browser.historyFailed) return <p role="alert" className="text-sm text-danger">{tr("library.historyFailed")}</p>;
  if (!browser.recent.length) return null;
  return <section className="min-w-0">
    <h2 className="mb-2 text-[17px] font-semibold text-on">{tr("library.recent")}</h2>
    <div className="flex gap-3 overflow-x-auto pb-2">
      {browser.recent.map(item => <Surface key={item.id} className="relative w-52 shrink-0 rounded-(--r-md) bg-s1 p-3">
        <Button className="grid w-full gap-2 text-left pressable" disabled={browser.busy} onClick={() => void browser.openRecent(item)}>
          <IPlayF size={20} className="text-primary" />
          <span className="truncate text-sm font-semibold text-on">{item.title}</span>
          <span className="text-xs text-mut tabular-nums">{item.resume ? fmtTime(item.resume) : tr("common.play")}</span>
          {!!item.duration && <span className="h-1 overflow-hidden rounded-full bg-s2"><span className="block h-full bg-primary" style={{ width: Math.min(100, item.resume / item.duration * 100) + "%" }} /></span>}
        </Button>
        <Button className="absolute right-0 top-0 grid size-11 place-items-center text-mut" aria-label={tr("common.delete")}
          onClick={() => void browser.removeRecent(item)}><ITrash size={15} /></Button>
      </Surface>)}
    </div>
  </section>;
}

export default function LibraryPage({ active }: { active: boolean }) {
  useLocale();
  const browser = useLibrary(() => {}, active);
  const { current, playing, activeId, connections, back, saved, savedBusy, busy, adding } = browser;
  const inner = !!current?.parent || adding;
  useLayoutEffect(() => {
    if (!active || playing || !inner) return;
    return registerOverlayBack(() => { back(); return true; });
  }, [active, playing, inner, back]);
  const options = connections.map(({ id, name }) => ({ value: id, label: name }));
  if (options.length > 1) options.unshift({ value: "all", label: tr("library.allServers") });
  const form = !current && (adding || !saved.length);
  const showServers = !!saved.length && !inner;
  return <div className="ios-page absolute inset-0 flex flex-col bg-bg">
    <header className="ios-page-heading flex shrink-0 items-center gap-2">
      {inner && <Button className="ios-icon-button" aria-label={tr("common.back")} onClick={back}><IBack size={20} /></Button>}
      <h1 className="ios-page-title min-w-0 flex-1 truncate text-on">{current?.title || (browser.editing ? tr("library.editServer") : adding ? tr("library.addServer") : tr("library.title"))}</h1>
      {!form && browser.canAdd && <Button className="ios-filter-pill flex min-h-11 shrink-0 items-center gap-1 text-primary" disabled={busy || savedBusy} onClick={browser.addServer}>
        <IPlus size={17} />{tr("library.addServer")}
      </Button>}
    </header>
    <div className="ios-page-body scroll-y min-h-0 flex-1 pb-28 pt-3">
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5">
        {browser.savedError && <p role="alert" className="text-sm text-danger">{tr("library.saveFailed")}</p>}
        {savedBusy ? <Loader label={tr("common.loading")} /> : <div className={showServers && current ? "grid grid-cols-1 items-start gap-5 lg:grid-cols-[17rem_minmax(0,1fr)]" : "grid grid-cols-1 gap-4"}>
          {showServers && <ServerList browser={browser} />}
          {form ? <Surface className="mx-auto w-full max-w-xl rounded-(--r-md) bg-s1 p-4">
            <ConnectionForm browser={browser} />
          </Surface> : current ? <section className="grid min-w-0 grid-cols-1 gap-4">
            <div className="flex min-w-0 items-center justify-between gap-2">
              {connections.length > 1 ? <SourceSelect label={tr("library.title")} value={activeId || "all"}
                groups={[{ options }]} onChange={id => browser.switchServer(id === "all" ? "" : id)} /> :
                <h2 className="truncate font-semibold text-on">{connections[0]?.name}</h2>}
              {activeId && <Button className="min-h-11 shrink-0 text-sm text-mut" onClick={() => browser.disconnect(activeId)}>{tr("library.disconnect")}</Button>}
            </div>
            <RecentShelf browser={browser} />
            <DirectoryList key={JSON.stringify([activeId, current.parent])} browser={browser} />
          </section> : busy ? <Loader label={tr("common.loading")} /> : null}
          {!current && !form && browser.error && <p className="text-sm text-danger" role="alert">{tr(browser.error)}</p>}
        </div>}
      </div>
    </div>
    {active && playing && <LibraryPlayer item={playing} onBack={back} />}
  </div>;
}
