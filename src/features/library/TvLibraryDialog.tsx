import { useLayoutEffect, useRef, useState } from "react";
import { tr, useLocale } from "../../shared/i18n";
import { IChevR, ILayers, IPlayF } from "../../shared/ui/icons";
import { focusElement, useRemoteScope } from "../../tv/remote";
import { TvModal, TvStatus } from "../../tv/ui";
import { labels, services, useLibrary, type LibraryBrowser, type LibraryField } from "./useLibrary";
import { LibraryItemText } from "./LibraryItemText";
import TvLibraryPlayer from "./TvLibraryPlayer";
import "./tv-library.css";

const MODAL = "media-library";
const isSecret = (field: LibraryField) => field === "token" || field === "password";

// TV 的全局遥控器捕获数字、确认与返回；没有系统输入法时也能输入区分大小写的令牌。
function TvFieldEditor({ field, browser, close }: {
  field: LibraryField; browser: LibraryBrowser; close: () => void;
}) {
  const [upper, setUpper] = useState(false);
  const [symbols, setSymbols] = useState(false);
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const keys = symbols ? "!@#$%^&*()_+-=[]{}|\\:;\"'<>,.?/~`" : (upper ? letters.toUpperCase() : letters) + "0123456789.:/-";
  const input = useRef<HTMLInputElement>(null);
  const value = browser.draft[field];
  const write = (text: string) => browser.change(field, text);
  useRemoteScope({
    id: "library-edit", priority: 110,
    onKey(key) {
      if (/^\d$/.test(key)) { write(value + key); return true; }
      if (key === "confirm" && document.activeElement === input.current) { close(); return true; }
    },
  });
  return (
    <TvModal id="library-edit" title={tr(labels[field])} onClose={close} hideClose>
      <input ref={input} data-tv-focus="library-input" className="tv-library-input"
        aria-label={tr(labels[field])} type={isSecret(field) ? "password" : "text"}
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
  const [field, setField] = useState<LibraryField | null>(null);
  const { draft, fields, busy, error, reset, connect, connections, cancelAdd } = browser;
  const kinds = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) {
      focusElement(kinds.current?.querySelector<HTMLElement>('[aria-pressed="true"]'));
    }
  }, []);
  return (
    <>
      <div ref={kinds} className="tv-options" data-tv-region="library-kind" role="group" aria-label={tr("library.kind")}>
        {services.map(({ value, label }) => (
          <button key={value} data-tv-focus={`library-${value}`} aria-pressed={draft.kind === value}
            onClick={() => { if (draft.kind !== value) reset(value); }}>{tr(label)}</button>
        ))}
      </div>
      <p className="tv-lan-muted">{tr("library.policy")}</p>
      <div className="tv-library-rows" data-tv-region="library-fields" data-tv-columns="1">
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
        {connections.length > 0 && (
          <button data-tv-focus="library-cancel" onClick={cancelAdd}>{tr("common.cancel")}</button>
        )}
        <button data-tv-focus="library-connect" className="tv-primary" aria-disabled={busy}
          onClick={() => void connect()}>{busy ? tr("common.loadingPending") : tr("library.connect")}</button>
      </div>
      {error && <p role="alert" className="tv-lan-error">{tr(error)}</p>}
      {field && <TvFieldEditor field={field} browser={browser} close={() => setField(null)} />}
    </>
  );
}

function TvDirectory({ browser }: { browser: LibraryBrowser }) {
  const { current, busy, error, open, loadMore, back, connections, activeId, switchServer, addServer, disconnect } = browser;
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(0);
  const count = current?.items.length ?? 0;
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
      {browser.opening && <p role="status" className="tv-lan-muted">{tr("library.opening")}</p>}
      {busy && !count && <div tabIndex={0} data-tv-focus="library-loading" data-tv-initial><TvStatus busy /></div>}
      {!busy && !error && !count && <TvStatus empty={tr("library.empty")} />}
      <div className="tv-library-rows" data-tv-region="library-items" data-tv-columns="1">
        {current.items.map((item, index) => (
          <button key={index} data-tv-focus={`library-row-${index}`} data-tv-initial={index === current.selected || undefined}
            aria-disabled={busy} onClick={() => open(index)}>
            {item.folder ? <ILayers size={20} /> : <IPlayF size={20} />}
            <LibraryItemText item={item} />
            {item.folder && <IChevR size={18} />}
          </button>
        ))}
        {error && <p role="alert" className="tv-lan-error">{tr(error)}</p>}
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

export default function TvLibraryDialog({ onClose }: { onClose: () => void }) {
  useLocale();
  const browser = useLibrary(onClose);
  const { current, playing, back, activeId, connections } = browser;
  const title = current?.title || (current
    ? connections.find(server => server.id === activeId)?.name || tr("library.allServers")
    : connections.length ? tr("library.addServer") : tr("library.title"));
  useRemoteScope({ id: MODAL, priority: 110, onKey(key) { if (key === "back") { back(); return true; } } });
  if (playing) return <TvLibraryPlayer item={playing} onBack={back} />;
  return (
    <TvModal id={MODAL} title={title} onClose={onClose}>
      {current ? <TvDirectory key={JSON.stringify([activeId, current.parent])} browser={browser} /> : <TvConnection browser={browser} />}
    </TvModal>
  );
}
