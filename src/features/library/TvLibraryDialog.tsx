import { LibraryPoster } from "./LibraryPoster";
import { useLayoutEffect, useRef, useState } from "react";
import { fmtTime } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { IChevR, ILayers, IPlayF } from "../../shared/ui/icons";
import { focusElement, useRemoteScope } from "../../tv/remote";
import { TvModal, TvStatus } from "../../tv/ui";
import { labels, services, useLibrary, type LibraryBrowser, type LibraryField } from "./useLibrary";
import { LibraryItemText } from "./LibraryItemText";
import TvLibraryPlayer from "./TvLibraryPlayer";
import "./tv-library.css";

type EditorField = LibraryField | "serverName";
const isSecret = (field: EditorField) => field === "token" || field === "password";

// TV 的全局遥控器捕获数字、确认与返回；没有系统输入法时也能输入区分大小写的令牌。
function TvFieldEditor({ field, browser, close }: {
  field: EditorField; browser: LibraryBrowser; close: () => void;
}) {
  const [upper, setUpper] = useState(false);
  const [symbols, setSymbols] = useState(false);
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const keys = symbols ? "!@#$%^&*()_+-=[]{}|\\:;\"'<>,.?/~`" : (upper ? letters.toUpperCase() : letters) + "0123456789.:/-";
  const input = useRef<HTMLInputElement>(null);
  const label = field === "serverName" ? tr("library.serverName") : tr(labels[field]);
  const value = field === "serverName" ? browser.serverName : browser.draft[field];
  const write = (text: string) => field === "serverName" ? browser.setServerName(text) : browser.change(field, text);
  useRemoteScope({
    id: "library-edit", priority: 110,
    onKey(key) {
      if (/^\d$/.test(key)) { write(value + key); return true; }
      if (key === "confirm" && document.activeElement === input.current) { close(); return true; }
    },
  });
  return (
    <TvModal id="library-edit" title={label} onClose={close} hideClose>
      <input ref={input} data-tv-focus="library-input" className="tv-library-input"
        aria-label={label} type={isSecret(field) ? "password" : "text"}
        spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="none"
        value={value} onChange={event => write(event.target.value)} />
      <div className="tv-search-keyboard tv-library-keys" data-tv-region="library-keys" data-tv-columns="10">
        {keys.split("").map((key, index) => (
          <button key={index} data-tv-focus={`library-key-${index}`} data-tv-initial={index === 0 || undefined}
            onClick={() => write(value + key)}>{key}</button>
        ))}
      </div>
      <div className="tv-options" data-tv-region="library-edit-actions">
        <button data-tv-focus="library-case" aria-pressed={upper} onClick={() => { setUpper(!upper); setSymbols(false); }}>
          {tr("library.uppercase")}
        </button>
        <button data-tv-focus="library-symbols" aria-pressed={symbols} onClick={() => setSymbols(!symbols)}>{tr("library.symbols")}</button>
        <button data-tv-focus="library-space" onClick={() => write(value + " ")}>{tr("library.space")}</button>
        <button data-tv-focus="library-delete" onClick={() => write(Array.from(value).slice(0, -1).join(""))}>{tr("common.delete")}</button>
        <button data-tv-focus="library-clear" onClick={() => write("")}>{tr("common.clearShort")}</button>
        <button data-tv-focus="library-done" className="tv-primary" onClick={close}>{tr("common.done")}</button>
      </div>
    </TvModal>
  );
}

function TvConnection({ browser }: { browser: LibraryBrowser }) {
  const [field, setField] = useState<EditorField | null>(null);
  const [removeId, setRemoveId] = useState("");
  const { draft, fields, error, reset, connect, connections, cancelAdd, saved, editing,
    saveEnabled, setSaveEnabled, serverName, savedBusy } = browser;
  const busy = browser.busy || savedBusy;
  const removing = saved.find(server => server.id === removeId);
  const root = useRef<HTMLDivElement>(null);
  const lastEdit = useRef("");
  useLayoutEffect(() => {
    if (busy || field || removing) return;
    const el = root.current;
    if (!el || el.closest("[inert]")) return;
    const enteringEdit = editing && lastEdit.current !== editing;
    lastEdit.current = editing;
    if (enteringEdit) {
      focusElement(el.querySelector<HTMLElement>('[data-tv-focus="library-serverName"]'));
    } else if (document.activeElement === document.body) {
      focusElement(el.querySelector<HTMLElement>("[data-tv-initial]")
        ?? el.querySelector<HTMLElement>('[aria-pressed="true"]'));
    }
  }, [busy, editing, field, removing, saved.length]);
  return (
    <div ref={root}>
      {saved.length > 0 && (
        <section className="tv-library-saved" aria-label={tr("library.saved")}>
          <h2>{tr("library.saved")}</h2>
          {saved.map(({ id, name, kind }, index) => {
            const service = services.find(item => item.value === kind);
            return (
              <div key={id} className="tv-library-server" data-tv-region={`library-saved-${index}`} data-tv-columns="3">
                <button data-tv-focus={`library-open-${index}`} data-tv-initial={index === 0 || undefined}
                  disabled={busy} onClick={() => void browser.connectSaved(id)}>
                  <span>{name}</span>{service && <small>{tr(service.label)}</small>}<IChevR size={18} />
                </button>
                <button data-tv-focus={`library-edit-${index}`} disabled={busy}
                  onClick={() => void browser.editSaved(id)}>{tr("library.editServer")}</button>
                <button data-tv-focus={`library-remove-${index}`} disabled={busy}
                  onClick={() => setRemoveId(id)}>{tr("library.removeServer")}</button>
              </div>
            );
          })}
        </section>
      )}
      {removing && (
        <TvModal id="library-remove" title={tr("library.removeServer")} hideClose onClose={() => setRemoveId("")}>
          <p>{tr("library.confirmRemove", removing.name)}</p>
          <div className="tv-options" data-tv-region="library-remove-actions">
            <button data-tv-focus="library-remove-cancel" data-tv-initial onClick={() => setRemoveId("")}>
              {tr("common.cancel")}
            </button>
            <button data-tv-focus="library-remove-confirm" className="tv-danger-btn" disabled={busy}
              onClick={() => { setRemoveId(""); void browser.removeSaved(removing.id); }}>
              {tr("library.removeServer")}
            </button>
          </div>
        </TvModal>
      )}
      <div className="tv-options" data-tv-region="library-kind" role="group" aria-label={tr("library.kind")}>
        {services.map(({ value, label }) => (
          <button key={value} data-tv-focus={`library-${value}`} aria-pressed={draft.kind === value} disabled={busy}
            onClick={() => { if (draft.kind !== value) reset(value); }}>{tr(label)}</button>
        ))}
      </div>
      <p className="tv-lan-muted">{editing ? tr("library.replaceHint") : tr("library.policy")}</p>
      <div className="tv-library-rows" data-tv-region="library-fields" data-tv-columns="1">
        <button data-tv-focus="library-serverName" disabled={busy} onClick={() => setField("serverName")}>
          {tr("library.serverName")}<small>{serverName}</small><IChevR size={18} />
        </button>
        {browser.canSwitchAuth && <button data-tv-focus="library-auth" disabled={busy} onClick={browser.switchAuth}>
          {browser.tokenLogin ? tr("library.usePassword") : tr("library.useToken")}
        </button>}
        {fields.map(name => (
          <button key={name} data-tv-focus={`library-${name}`} disabled={busy} onClick={() => setField(name)}>
            {tr(labels[name])}
            <small>{isSecret(name) && draft[name] ? "••••••" : draft[name]}</small>
            <IChevR size={18} />
          </button>
        ))}
        <button data-tv-focus="library-save" role="switch" aria-checked={saveEnabled} disabled={busy || !!editing}
          onClick={() => setSaveEnabled(!saveEnabled)}>
          {tr("library.saveConnect")}<small>{saveEnabled ? tr("common.enabled") : tr("common.disabled")}</small>
        </button>
        {(editing || connections.length > 0) && (
          <button data-tv-focus="library-cancel" onClick={cancelAdd}>{tr("common.cancel")}</button>
        )}
        <button data-tv-focus="library-connect" className="tv-primary" aria-disabled={busy}
          onClick={() => { if (!busy) void connect(); }}>{busy ? tr("common.loadingPending") : saveEnabled ? tr("library.saveConnect") : tr("library.connect")}</button>
      </div>
      {error && <p role="alert" className="tv-lan-error">{tr(error)}</p>}
      {field && <TvFieldEditor field={field} browser={browser} close={() => setField(null)} />}
    </div>
  );
}

function TvDirectory({ browser }: { browser: LibraryBrowser }) {
  const { current, busy, error, open, loadMore, back, connections, activeId, switchServer, addServer, disconnect } = browser;
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(0);
  const count = current?.items.length ?? 0;
  const home = current?.parent === null;
  const latest = home ? (browser.latest ?? []) : [];
  const recent = home ? browser.recent : [];
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !current || (busy && count) || el.closest("[inert]")) return;
    const start = previous.current;
    previous.current = count;
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches('[data-tv-focus="library-more"]')
      && !active.matches('[data-tv-focus="library-retry"]') && !active.matches('[data-tv-focus="library-loading"]')) return;
    const target = start && start < count ? start : current.selected;
    focusElement(el.querySelector<HTMLElement>(`[data-tv-focus="library-row-${target}"]`)
      ?? el.querySelector<HTMLElement>("[data-tv-initial]")
      ?? el.querySelector<HTMLElement>(".tv-shelf-track button:not(:disabled)")
      ?? el.querySelector<HTMLElement>('[aria-current="page"]'));
  }, [current, count, busy]);
  if (!current) return null;
  return (
    <div ref={root}>
      <div className="tv-options" data-tv-region="library-servers" role="group" aria-label={tr("library.title")}>
        <button data-tv-focus="library-all" aria-current={!activeId ? "page" : undefined}
          onClick={() => switchServer("")}>{tr("library.allServers")}</button>
        {connections.map(({ id, name }) => (
          <button key={id} data-tv-focus={`library-server-${id}`} aria-current={activeId === id ? "page" : undefined}
            onClick={() => switchServer(id)}>{name}</button>
        ))}
      </div>
      <div className="tv-options tv-library-actions" data-tv-region="library-navigation">
        {current.parent && <button data-tv-focus="library-up" onClick={back}>{tr("common.back")}</button>}
        <button data-tv-focus="library-add" disabled={!browser.canAdd} onClick={addServer}>
          {tr("library.addServer")}
        </button>
        {activeId && <button data-tv-focus="library-disconnect" onClick={() => disconnect(activeId)}>
          {tr("library.disconnect")}
        </button>}
      </div>
      {browser.historyFailed && <p role="alert" className="tv-lan-error">{tr("library.historyFailed")}</p>}
      {recent.length > 0 && <section className="tv-shelf tv-library-shelf">
        <h2>{tr("feed.continueWatching")}</h2>
        <div className="tv-shelf-track" data-tv-region="library-recent" data-tv-columns={recent.length}>
          {recent.map((item, index) => <button key={item.id} data-tv-focus={"library-resume-" + index}
            disabled={busy} onClick={() => void browser.openRecent(item)}>
            <LibraryPoster item={item} wide className="tv-library-poster" /><span>{item.title || tr("library.untitled")}</span>
            {item.resume > 0 && <small>{fmtTime(item.resume)}</small>}
          </button>)}
        </div>
      </section>}
      {latest.length > 0 && <section className="tv-shelf tv-library-shelf">
        <h2>{tr("library.latest")}</h2>
        <div className="tv-shelf-track" data-tv-region="library-latest" data-tv-columns={latest.length}>
          {latest.map((item, index) => <button key={item.id} data-tv-focus={"library-latest-" + index}
            disabled={busy} onClick={() => void browser.openLatest(item)}>
            <LibraryPoster item={item} className="tv-library-poster" />
            <LibraryItemText item={item} />
          </button>)}
        </div>
      </section>}
      {browser.opening && <p role="status" className="tv-lan-muted">{tr("library.opening")}</p>}
      {busy && !count && <div tabIndex={0} data-tv-focus="library-loading" data-tv-initial><TvStatus busy /></div>}
      {!busy && !error && !count && !latest.length && !recent.length && <TvStatus empty={tr("library.empty")} />}
      {error && <p role="alert" className="tv-lan-error">{tr(error)}</p>}
      <div className={home ? "tv-shelf-track tv-library-root" : "tv-library-rows"}
        data-tv-region="library-items" data-tv-columns={home ? count + 1 : 1}>
        {current.items.map((item, index) => (
          <button key={index} data-tv-focus={`library-row-${index}`} data-tv-initial={index === current.selected || undefined}
            aria-disabled={busy} onClick={() => open(index)}>
            {item.folder ? <ILayers size={20} /> : <IPlayF size={20} />}
            {home && item.folder ? <span>{item.title || tr("library.untitled")}</span> : <LibraryItemText item={item} />}
            {!home && item.folder && <IChevR size={18} />}
          </button>
        ))}
        {(error || current.more) && (
          <button data-tv-focus={error ? "library-retry" : "library-more"} data-tv-initial={!count || undefined}
            aria-disabled={busy} onClick={loadMore}>
            {busy ? tr("common.loadingPending") : error ? tr("common.retry") : tr("common.loadMore")}
          </button>
        )}
      </div>
    </div>
  );
}

export default function TvMediaLibraryPage({ onClose, onSwitch, onActiveChange, startAdding, onAddHandled }: {
  onClose: () => void;
  onSwitch?: () => void;
  onActiveChange: (id: string) => void;
  startAdding: boolean;
  onAddHandled: () => void;
}) {
  useLocale();
  const browser = useLibrary(onClose);
  const { current, playing, back, activeId, connections, editing } = browser;
  const savedId = connections.find(server => server.id === activeId)?.savedId ?? "";
  useLayoutEffect(() => { onActiveChange(savedId); }, [savedId, onActiveChange]);
  const addPending = useRef(startAdding);
  useLayoutEffect(() => {
    if (!addPending.current) return;
    onAddHandled();
    if (browser.savedBusy || browser.busy) return;
    addPending.current = false;
    if (current) browser.addServer();
  }, [browser, current, onAddHandled]);
  const title = current?.title || (current
    ? connections.find(server => server.id === activeId)?.name || tr("library.allServers")
    : editing ? tr("library.editServer") : connections.length ? tr("library.addServer") : tr("library.title"));
  useRemoteScope({
    id: "media-library", priority: 10,
    onKey(key) {
      if (key === "menu" && !playing && onSwitch) { onSwitch(); return true; }
      if (key !== "back" || document.activeElement?.closest(".tv-sidebar")) return;
      if (editing && !current) browser.cancelAdd();
      else back();
      return true;
    },
  });
  if (playing) return <TvLibraryPlayer item={playing} onBack={back} />;
  return (
    <section className="tv-media-library">
      <header className="tv-page-heading"><h1>{title}</h1></header>
        {onSwitch && <button data-tv-focus="library-switch" onClick={onSwitch}>{tr("common.switchSource")}</button>}

      {browser.savedError && <p role="alert" className="tv-lan-error">{tr("library.saveFailed")}</p>}
      {browser.savedBusy && <TvStatus busy />}
      {current ? <TvDirectory key={JSON.stringify([activeId, current.parent])} browser={browser} /> : <TvConnection browser={browser} />}
    </section>
  );
}
