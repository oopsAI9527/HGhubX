import { useEffect, useId, useRef, useState } from "react";
import { api } from "../../shared/api/api";
import type { MetadataQuery, MetadataRequest, Supplement } from "../../shared/api/libraryMetadata";
import { tr, useLocale } from "../../shared/i18n";
import { IChevronDown, IChevronUp } from "../../shared/ui/icons";
import { Button, Form, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import { artworkGeneration } from "./imageCache";
import { combine, lookupQuery, normalize, validQuery, writeSources, type Profile, type Sources } from "./metadata";
import tmdbLogo from "./tmdb.svg";
import type { LibraryItem } from "./useLibrary";

type Props = { item: LibraryItem; detail?: Profile | null; sources?: Sources };
type Action = MetadataRequest["action"];

export function MetadataPanel({ item, detail, sources }: Props) {
  const locale = useLocale();
  const language = /^zh-(TW|HK|MO|Hant)/i.test(locale) ? "zh-TW" : /^zh/i.test(locale) ? "zh-CN" : "en-US";
  const [enabled, setEnabled] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<Action | null>("inspect");
  const [error, setError] = useState<Action>();
  const [draft, setDraft] = useState<MetadataQuery>();
  const [remember, setRemember] = useState(false);
  const [token, setToken] = useState("");
  const pendingOptIn = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const sequence = useRef(0);
  const { id } = item;
  const seed = lookupQuery(item, combine(item, detail, sources));
  const query = draft ?? seed;
  const chooseKind = item.kind === "webdav" && item.episode == null && !sources?.nfo?.kind;
  const movie = query.kind === "movie";
  const child = query.kind === "season" || query.kind === "episode";
  const ready = detail !== undefined || item.kind === "webdav" || !item.poster;
  const attempted = useRef(false);
  const allowed = (input: MetadataQuery) => validQuery(input) && compatible(item, detail, input);
  const canQuery = !busy && ready && allowed(query) && (enabled || !!token.trim());

  async function run(action: Action, file?: File, auto = false) {
    const request = ++sequence.current;
    const epoch = artworkGeneration();
    const current = () => request === sequence.current && epoch === artworkGeneration();
    setBusy(action);
    setError(undefined);
    try {
      let args: MetadataRequest;
      if (action === "import") {
        if (!file || file.size > 512 * 1024 || !/\.nfo$/i.test(file.name)) throw new Error();
        const xml = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        if (!current()) return;
        args = { action, xml };
      } else if (action === "lookup") {
        const input = auto ? seed : query;
        if (!allowed(input)) throw new Error();
        args = { ...input, action, language, remember: !auto && remember,
          title: input.tmdbId ? undefined : input.title?.trim(), year: input.tmdbId ? undefined : input.year,
          token: enabled || auto ? undefined : token.trim() };
        pendingOptIn.current = !auto && remember && !enabled;
        if (!auto) setToken("");
      } else args = { action };
      const reply = await api.libraryMetadata(id, args);
      if (!current()) return;
      setEnabled(reply.enabled);
      const data = normalize(reply.data);
      if (action === "inspect") {
        if (item.kind === "webdav" && !sources?.imported) {
          const valid = data && compatible(item, detail, data);
          const nfo = valid ? data : undefined;
          // 旁车被替换或移除后，不能沿用上一次匹配的剧集和海报。
          if (JSON.stringify(sources?.nfo) !== JSON.stringify(nfo)) writeSources(id, epoch, { nfo });
          if (data && !valid) {
            attempted.current = true;
            setError("import");
          }
        }
      } else if (action === "import" || action === "lookup") {
        if (!data || !compatible(item, detail, data)) throw new Error();
        writeSources(id, epoch, action === "import" ? { nfo: data, imported: true } : { ...sources, tmdb: data });
        setDraft(undefined);
      } else {
        setRemember(false);
      }
    } catch {
      if (current()) setError(action);
    } finally {
      if (request === sequence.current) {
        pendingOptIn.current = false;
        setBusy(null);
      }
    }
  }

  useEffect(() => {
    void run("inspect");
    return () => {
      sequence.current++;
      if (pendingOptIn.current) {
        pendingOptIn.current = false;
        void api.libraryMetadata(id, { action: "forget" }).catch(() => {});
      }
    };
  }, [id]);
  useEffect(() => {
    if (busy || !ready || attempted.current) return;
    attempted.current = true;
    if (enabled && !sources?.tmdb && allowed(seed)) void run("lookup", undefined, true);
  }, [busy, ready, enabled, sources, seed]);

  const numeric = (key: "year" | "tmdbId" | "season" | "episode", label: string, digits: number) =>
    <label className="grid min-w-0 gap-1 text-xs text-mut">{label}
      <Input inputMode="numeric" className="w-full min-w-0 text-on" aria-label={label} value={query[key] ?? ""}
        disabled={!!busy || !ready} readOnly={key === "season" || key === "episode" ? (detail?.[key] ?? item[key]) != null : false}
        maxLength={digits} onChange={e => {
          const value = e.target.value;
          if (/^\d*$/.test(value)) setDraft({ ...query, [key]: value ? Number(value) : undefined });
        }} />
    </label>;
  const Chevron = expanded ? IChevronUp : IChevronDown;
  const applied = sources?.nfo && sources.tmdb ? tr("library.bothApplied") : sources?.nfo
    ? tr("library.nfoApplied") : sources?.tmdb ? tr("library.tmdbApplied") : null;
  return <section className="min-w-0 rounded-2xl bg-s2 px-3">
    <Button aria-controls={panelId} aria-expanded={expanded} className="flex min-h-11 w-full items-center gap-2 text-sm"
      onClick={() => { setExpanded(!expanded); setToken(""); }}>
      <span className="font-medium">{tr("library.enrich")}</span>
      <span className="ml-auto text-xs text-mut" role="status">{busy ? tr("common.loading") : applied}</span>
      <Chevron size={16} />
    </Button>
    {error && <div className="pb-3 text-sm text-danger" role="alert">{error === "import" ? tr("library.nfoFailed")
      : error === "lookup" ? tr("library.tmdbFailed") : tr("common.loadFailed")}</div>}
    <div id={panelId} hidden={!expanded}>
      <div className="grid grid-cols-1 gap-3 pb-3">
        <input hidden type="file" accept=".nfo" ref={picker} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void run("import", file);
        }} />
        <Button disabled={!!busy || !ready} variant="secondary" className="min-h-11" onClick={() => picker.current?.click()}>{tr("library.importNfo")}</Button>
        <Form className="grid grid-cols-1 gap-3" onSubmit={e => { e.preventDefault(); if (canQuery) void run("lookup"); }}>
          {chooseKind && <SegmentedControl activeIndex={movie ? 0 : 1} aria-label={tr("library.matchType")}>
            <Button type="button" disabled={!!busy} aria-pressed={movie} onClick={() => {
              if (!movie) setDraft(lookupQuery(item, item));
            }}>{tr("library.matchMovie")}</Button>
            <Button type="button" disabled={!!busy} aria-pressed={!movie} onClick={() => {
              if (movie) setDraft({ kind: "episode", season: item.season });
            }}>{tr("library.matchEpisode")}</Button>
          </SegmentedControl>}
          {numeric("tmdbId", movie ? tr("library.movieId") : tr("library.seriesId"), 10)}
          {!query.tmdbId && <div className="grid grid-cols-[minmax(0,1fr)_6rem] items-end gap-2">
            <label className="grid gap-1 text-xs text-mut">{movie ? tr("library.filmName") : tr("library.seriesName")}
              <Input className="min-w-0 w-full text-on" aria-label={movie ? tr("library.filmName") : tr("library.seriesName")}
                disabled={!!busy || !ready} maxLength={180} value={query.title ?? ""} onChange={e => setDraft({ ...query, title: e.target.value })} />
            </label>
            {numeric("year", movie ? tr("library.releaseYear") : tr("library.firstYear"), 4)}
          </div>}
          {child && <div className="grid grid-cols-2 gap-2">
            {numeric("season", tr("library.seasonNumber"), 3)}
            {query.kind === "episode" && numeric("episode", tr("library.episodeNumber"), 4)}
          </div>}
          {!enabled && !(busy === "lookup" && remember) && <>
            <Input type="password" aria-label={tr("library.tmdbToken")} disabled={!!busy} autoComplete="off" spellCheck={false} maxLength={4096} placeholder={tr("library.tmdbToken")}
              value={token} onChange={e => setToken(e.target.value)} />
            <div className="flex items-center justify-between gap-2 text-sm">
              {tr("library.autoMetadata")}<Toggle disabled={!!busy} on={remember} onChange={setRemember} label={tr("library.autoMetadata")} />
            </div>
          </>}
          <p className="text-xs leading-relaxed text-mut">{tr("library.metadataPrivacy")}</p>
          <Button type="submit" variant="primary" className="min-h-11" disabled={!canQuery}>{tr("library.queryTmdb")}</Button>
          {(enabled || (busy === "lookup" && remember)) && <Button type="button" disabled={busy === "forget"} className="min-h-11 text-sm text-primary" onClick={() => void run("forget")}>{tr("library.stopAutoMetadata")}</Button>}
        </Form>
        {applied && <Button disabled={!!busy} className="min-h-11 text-sm text-mut" onClick={() => {
          writeSources(id, artworkGeneration(), {});
          setDraft(undefined);
          setError(undefined);
        }}>{tr("library.removeMetadata")}</Button>}
        <footer className="grid justify-items-start gap-2 text-xs text-mut">
          <img src={tmdbLogo} width="78" height="10" alt="" />
          {tr("library.tmdbCredit")}
        </footer>
      </div>
    </div>
  </section>;
}

function compatible(item: LibraryItem, detail: Profile | null | undefined, data: Supplement) {
  if (item.folder !== (data.kind === "series" || data.kind === "season")) return false;
  for (const known of [item, detail]) {
    if (!known) continue;
    const type = known.kind === "show" ? "series" : known.kind;
    if (type && ["movie", "episode", "series", "season"].includes(type) && type !== data.kind) return false;
    if (known.episode != null && data.kind !== "episode") return false;
    if (known.season != null && data.season != null && known.season !== data.season) return false;
    if (known.episode != null && data.episode != null && known.episode !== data.episode) return false;
  }
  return true;
}
