import { useLayoutEffect, useRef, useState } from "react";
import { fmtTime } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { useNavigation } from "../../shared/model/store";
import { selectLibrary, useLibrarySource } from "../../shared/model/librarySource";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import { LibraryWall, LibraryHome } from "./LibraryWall";
import { IBack, IPlus, ITrash, IChevR, ILayers } from "../../shared/ui/icons";
import { Button, Form, Input, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { registerOverlayBack } from "../../shared/lib/back";
import { ConfirmDialog, Toggle } from "../../shared/ui/ui";
import { LibraryPoster } from "./LibraryPoster";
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
          aria-pressed={selected} onClick={() => browser.choose(server.id, server.name)}>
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
    <h2 className="mb-2 text-[17px] font-semibold text-on">{browser.recent.some(item => item.resume > 0) ? tr("feed.continueWatching") : tr("library.recent")}</h2>
    <div className="flex gap-3 overflow-x-auto pb-2">
      {browser.recent.map(item => <Surface key={item.id} className="relative w-52 shrink-0 rounded-(--r-md) bg-s1 overflow-hidden">
        <Button className="grid w-full grid-cols-1 gap-2 pb-2 text-left pressable" disabled={browser.busy} onClick={() => void browser.openRecent(item)}>
          <LibraryPoster item={item} wide className="aspect-video w-full" />
          <span className="truncate px-2 text-sm font-semibold text-on">{item.title}</span>
          <span className="px-2 text-xs text-mut tabular-nums">{item.resume ? fmtTime(item.resume) : tr("common.play")}</span>
          {!!item.duration && <span className="h-1 overflow-hidden rounded-full bg-s2"><span className="block h-full bg-primary" style={{ width: Math.min(100, item.resume / item.duration * 100) + "%" }} /></span>}
        </Button>
        <Button className="absolute right-0 top-0 grid size-11 place-items-center rounded-full bg-black/50 text-white" aria-label={tr("common.delete")}
          onClick={() => void browser.removeRecent(item)}><ITrash size={15} /></Button>
      </Surface>)}
    </div>
  </section>;
}

export default function LibraryPage({ active }: { active: boolean }) {
  useLocale();
  const source = useLibrarySource();
  const { tab, setTab } = useNavigation();
  const browser = useLibrary(() => {}, active, (id, name) => {
    setTab("home", "root");
    selectLibrary(id, name);
  });
  const { current, playing, activeId, back, saved, savedBusy, busy, adding } = browser;
  const selected = !!source.id;
  const view = selected ? tab : "library";
  const previous = useRef(view);
  const inner = !!current?.parent || adding;
  const managing = view === "library" && (selected || !current);
  const form = managing && (adding || (!saved.length && !selected));
  useLayoutEffect(() => {
    if (previous.current === view) return;
    previous.current = view;
    if (adding) browser.cancelAdd();
    browser.goRoot();
  }, [view, browser, adding]);
  useLayoutEffect(() => {
    if (!active || playing || !inner) return;
    return registerOverlayBack(() => { back(); return true; });
  }, [active, playing, inner, back]);
  useLayoutEffect(() => {
    if (!active || !selected || playing || (view !== "home" && view !== "search")) return;
    const event = view === "home" ? "hg:home-refresh" : "hg:search-reset";
    const reset = () => {
      browser.goRoot();
      if (view === "search") browser.setQuery("");
      else browser.retryDiscovery();
    };
    window.addEventListener(event, reset);
    return () => window.removeEventListener(event, reset);
  }, [active, selected, playing, view, browser]);
  const search = view === "search" && !inner;
  const browse = () => setTab("category", "root");
  const title = current?.title || (browser.editing ? tr("library.editServer") : form ? tr("library.addServer")
    : search ? tr("common.search") : view === "category" ? tr("nav.categories") : tr("library.title"));
  return <div className="ios-page absolute inset-0 flex flex-col bg-bg text-on">
    <header className="ios-page-heading flex shrink-0 items-center gap-2">
      {inner && <Button className="ios-icon-button" aria-label={tr("common.back")} onClick={back}><IBack size={20} /></Button>}
      {view !== "home" || inner ? <h1 className="ios-page-title min-w-0 flex-1 truncate">{title}</h1> : null}
      {!inner && <ActiveSourcePill />}
      {view === "home" && !inner && <Button className="ml-auto min-h-11 text-primary" onClick={() => setTab("search", "root")}>{tr("common.search")}</Button>}
      {managing && !form && <Button className="ios-filter-pill flex min-h-11 shrink-0 items-center gap-1 text-primary" disabled={busy || savedBusy} onClick={browser.addServer}>
        <IPlus size={17} />{tr("library.addServer")}
      </Button>}
      {!selected && current && !inner && <Button className="min-h-11 text-mut" onClick={() => browser.disconnect(activeId)}>{tr("library.disconnect")}</Button>}
    </header>
    <div key={JSON.stringify([view, current?.parent])} className="ios-page-body scroll-y min-h-0 flex-1 pb-28 pt-3">
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5">
        {browser.savedError && <p role="alert" className="text-sm text-danger">{tr("library.saveFailed")}</p>}
        {browser.opening && <div role="status">{tr("library.opening")}</div>}
        {savedBusy ? <Loader label={tr("common.loading")} /> : form ? <Surface className="mx-auto w-full max-w-xl rounded-(--r-md) bg-s1 p-4">
          <ConnectionForm browser={browser} />
        </Surface> : managing ? <ServerList browser={browser} /> : !current ? busy ? <Loader label={tr("common.loading")} /> :
          <div className="grid gap-3 text-center">
            <p role="alert">{tr("library.connectFailed")}</p>
            <Button variant="primary" className="min-h-11" onClick={() => selectLibrary(source.id, source.name)}>{tr("common.retry")}</Button>
            <Button className="min-h-11 text-primary" onClick={() => setTab("library", "root")}>{tr("library.saved")}</Button>
          </div> : view === "home" && !inner ? <LibraryHome browser={browser} browse={browse}><RecentShelf browser={browser} /></LibraryHome>
          : <LibraryWall browser={browser} search={search} />}
      </div>
    </div>
    {active && playing && <LibraryPlayer item={playing} onBack={back} />}
  </div>;
}
