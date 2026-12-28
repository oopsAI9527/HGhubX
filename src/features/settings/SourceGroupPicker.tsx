import { useId, useState } from "react";
import { formatI18nList, tr } from "../../shared/i18n";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IChevronDown, IChevronUp } from "../../shared/ui/icons";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import SourceCheckbox from "./SourceCheckbox";
import {
  assignSourceGroups, saveSourceGroup, SOURCE_GROUP_NAME_LIMIT, updateSourceOrganization,
  type SourceOrganization,
} from "./sourceOrganization";

export type GroupSelection = { ids: readonly string[]; name: string };
export const EMPTY_GROUP_SELECTION: GroupSelection = { ids: [], name: "" };
export type GroupMode = "add" | "remove" | "replace";

export function applyGroupSelection(state: SourceOrganization, ids: readonly string[], selection: GroupSelection, mode: GroupMode) {
  if (!ids.length) return state;
  const groups = [...selection.ids];
  const name = selection.name.trim().replace(/\s+/g, " ");
  if (mode !== "remove" && name) {
    const key = name.normalize("NFKC").toLowerCase();
    const existing = state.groups.find(group => group.name.normalize("NFKC").toLowerCase() === key);
    if (!existing) state = saveSourceGroup(state, null, name);
    groups.push(existing?.id ?? state.groups[state.groups.length - 1].id);
  }
  return assignSourceGroups(state, ids, groups, mode);
}

// Import has already succeeded. A storage failure must not cause a second installation.
export function assignImportGroups(ids: readonly string[], selection: GroupSelection): string {
  if (!ids.length || (!selection.ids.length && !selection.name.trim())) return "";
  try {
    updateSourceOrganization(state => applyGroupSelection(state, ids, selection, "add"));
    return "";
  } catch {
    return tr("source.importGroupFailed");
  }
}

type Props = {
  value: GroupSelection;
  onChange: (next: GroupSelection) => void;
  disabled?: boolean;
  inline?: boolean;
  allowCreate?: boolean;
};
export function SourceGroupPicker({ value, onChange, disabled, inline, allowCreate = true }: Props) {
  const { groups } = useSourceOrganization();
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const panelId = useId();
  const selected = new Set(value.ids);
  const names = groups.filter(g => selected.has(g.id)).map(g => g.name);
  const stale = selected.size > names.length;
  if (value.name.trim()) names.push(value.name.trim());
  const summary = formatI18nList(names);
  const Chevron = expanded ? IChevronUp : IChevronDown;
  const filter = groups.length > 8 ? search.trim().toLowerCase() : "";
  const options = groups.filter(g => g.name.toLowerCase().includes(filter));
  return <div className="min-w-0 w-full text-[13px] text-on">
    {!inline && <Button type="button" className="flex min-h-11 w-full items-center gap-2 text-[13px]" disabled={disabled}
      aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded(!expanded)}>
      <span className="shrink-0 font-medium">{tr("settings.group")}</span>
      <span className="ml-auto min-w-0 truncate text-mut">{summary || tr("source.noGroupChange")}</span>
      <Chevron size={15} />
    </Button>}
    <div id={panelId} hidden={!inline && !expanded}>
      <div className="grid min-w-0 grid-cols-1 gap-2 py-1">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 wrap-anywhere text-mut">{inline ? tr("source.pickGroups") : tr("source.importIntoGroupHint")}</span>
          <Button type="button" className="shrink-0 min-h-11 text-primary" disabled={disabled || (!value.ids.length && !value.name)}
            onClick={() => onChange(EMPTY_GROUP_SELECTION)}>{tr("common.clearShort")}</Button>
        </div>
        {stale && <p role="alert" className="text-danger">{tr("settings.theSelectedGroupNoLongerExists")}</p>}
        {groups.length > 8 && <LocalSearchInput value={search} onChange={setSearch} disabled={disabled}
          placeholder={tr("settings.filterByGroup")} ariaLabel={tr("settings.filterByGroup")} clearLabel={tr("common.clearSearch")} />}
        {groups.length > 0 && <div className="scroll-y max-h-44 overflow-y-auto grid grid-cols-1 gap-1 sm:grid-cols-2" role="group" aria-label={tr("settings.group")}>
          {options.map(g => <label key={g.id} className="flex min-h-11 min-w-0 items-center gap-2 cursor-pointer rounded-(--r-sm) bg-s3 px-3 py-1.5">
            <SourceCheckbox checked={selected.has(g.id)} disabled={disabled} onChange={() => onChange({
              ...value, ids: selected.has(g.id) ? value.ids.filter(id => id !== g.id) : [...value.ids, g.id],
            })} />
            <span className="min-w-0 wrap-anywhere">{g.name}</span>
          </label>)}
          {!options.length && <span className="text-mut">{tr("source.noGroupMatches")}</span>}
        </div>}
        {allowCreate && <Input className="w-full min-w-0 min-h-11 rounded-(--r-sm) bg-s3 px-3 text-[14px]" disabled={disabled}
          maxLength={SOURCE_GROUP_NAME_LIMIT} value={value.name} onChange={e => onChange({ ...value, name: e.target.value })}
          aria-label={tr("settings.newGroup")} placeholder={tr("source.newGroupOptional")} />}
      </div>
    </div>
  </div>;
}
