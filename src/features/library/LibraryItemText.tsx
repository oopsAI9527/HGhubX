import { formatI18nList, tr } from "../../shared/i18n";
import type { LibraryItem } from "./useLibrary";

export function LibraryItemText({ item }: { item: LibraryItem }) {
  const facts: string[] = [];
  if (item.year) facts.push(String(item.year));
  if (item.season != null) facts.push(item.season === 0 ? tr("library.specials") : tr("library.season", item.season));
  if (item.episode != null) facts.push(tr("library.episode", item.episode));
  return <span className="min-w-0 flex-1 text-left">
    <span className="block truncate font-medium">{item.title || tr("library.untitled")}</span>
    {facts.length > 0 && <small className="block truncate opacity-75 tabular-nums">{formatI18nList(facts)}</small>}
    {item.overview && <small className="mt-0.5 block truncate opacity-70">{item.overview}</small>}
  </span>;
}
