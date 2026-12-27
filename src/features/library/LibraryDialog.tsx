import { useLayoutEffect, useRef, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { SourceSelect } from "../../shared/ui/SourceSelect";
import { IBack, IChevR, IFilm, ILayers, IPlayF } from "../../shared/ui/icons";
import { Button, Form, Input, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Modal, Sheet } from "../../shared/ui/ios/overlays";
import { DialogHeader, Empty } from "../../shared/ui/ui";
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
      <p className="text-xs text-mut">{tr("library.policy")}</p>
      {error && <p role="alert" className="text-sm text-danger">{tr(error)}</p>}
      <Button variant="primary" type="submit" className="min-h-11 rounded-(--r-ctl) font-semibold"
        disabled={busy} aria-busy={busy}>
        {busy ? tr("common.loadingPending") : tr("library.connect")}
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
    <div ref={list} className="grid min-w-0 grid-cols-1 gap-3">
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

export default function LibraryDialog({ onClose }: { onClose: () => void }) {
  useLocale();
  const browser = useLibrary(onClose);
  const { current, playing, activeId, connections, back } = browser;
  if (playing) return <LibraryPlayer item={playing} onBack={back} />;

  const title = current?.title || (current ? connections.find(s => s.id === activeId)?.name : undefined) || tr("library.title");
  const options = connections.map(({ id, name }) => ({ value: id, label: name }));
  if (connections.length > 1) options.unshift({ value: "all", label: tr("library.allServers") });
  const body = (
    <div data-sheet-body="" className="flex min-h-0 flex-col max-h-full">
      <DialogHeader title={title} onClose={onClose}
        leading={current?.parent ? (
          <Button className="ios-icon-button" aria-label={tr("common.back")} onClick={back}><IBack size={18} /></Button>
        ) : undefined}
        actions={current && browser.canAdd ? <Button className="shrink-0 px-2 min-h-11 text-sm text-primary"
          onClick={browser.addServer}>{tr("library.addServer")}</Button> : !current && connections.length ?
          <Button className="min-h-11 px-2 text-sm text-primary" onClick={browser.cancelAdd}>{tr("common.cancel")}</Button> : undefined} />
      {current && <div className="flex shrink-0 items-center justify-between gap-2 px-4">
        {connections.length > 1 && <SourceSelect label={tr("library.title")} value={activeId || "all"}
          groups={[{ options }]} onChange={id => browser.switchServer(id === "all" ? "" : id)} />}
        {activeId && <Button className="ml-auto min-h-11 shrink-0 text-sm text-mut" onClick={() => browser.disconnect(activeId)}>
          {tr("library.disconnect")}
        </Button>}
      </div>}
      <div className="scroll-y min-h-0 overflow-y-auto p-4" key={activeId + (current?.parent ?? (current ? "root" : "connect"))}>
        {current ? <DirectoryList browser={browser} /> : <ConnectionForm browser={browser} />}
      </div>
    </div>
  );
  return isMobile
    ? <Sheet open label={title} avoidNativeKeyboard onClose={back}>{body}</Sheet>
    : <Modal open label={title} width={720} onClose={back}>{body}</Modal>;
}
