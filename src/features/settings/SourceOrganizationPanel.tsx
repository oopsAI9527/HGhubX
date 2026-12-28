import { useId, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { Button, Input, SegmentedControl, Surface, TextArea } from "../../shared/ui/ios/controls";
import { SourceGroupPicker, EMPTY_GROUP_SELECTION, applyGroupSelection, type GroupSelection, type GroupMode } from "./SourceGroupPicker";
import {
  deleteSourceGroup, groupIdsOf, normalizeSourceAlias, organizationEntry, saveSourceGroup,
  SOURCE_ALIAS_LIMIT, SOURCE_GROUP_NAME_LIMIT, SOURCE_NOTE_LIMIT,
  updateOrganizationEntry, type SourceOrganization, type SourceOrganizationUpdate,
} from "./sourceOrganization";

type Commit = (update: SourceOrganizationUpdate) => string;
const FIELD = isMobile
  ? "w-full min-h-11 min-w-0 rounded-(--r-sm) bg-s3 px-3 text-[14px] text-on"
  : "w-full min-w-0 rounded-(--r-sm) bg-s3 px-3 text-[14px] text-on";
const BUTTON = isMobile ? "min-h-11 text-[13px] font-medium" : "min-h-[38px] text-[13px] font-medium";

export function SourceOrganizationFields({ sourceId, sourceName, organization, commit, onDone }: {
  sourceId: string; sourceName: string; organization: SourceOrganization; commit: Commit; onDone: () => void;
}) {
  const aliasId = useId(), noteId = useId();
  const [initial] = useState(() => organizationEntry(organization, sourceId));
  const [alias, setAlias] = useState(initial.alias);
  const [note, setNote] = useState(initial.note);
  const [groups, setGroups] = useState<GroupSelection>(() => ({ ids: groupIdsOf(initial), name: "" }));
  const [error, setError] = useState("");
  const normalizedAlias = normalizeSourceAlias(alias);
  return (
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      const aliasChanged = normalizedAlias !== initial.alias;
      const updates = {
        ...(aliasChanged ? { alias: normalizedAlias } : {}),
        ...(note !== initial.note ? { note } : {}),
      };
      const changed = !!groups.name.trim() || groups.ids.join() !== groupIdsOf(initial).join();
      const result = aliasChanged || note !== initial.note || changed
        ? commit(state => {
          const next = updateOrganizationEntry(state, sourceId, updates);
          return changed ? applyGroupSelection(next, [sourceId], groups, "replace") : next;
        }) : "";
      if (result) setError(result);
      else onDone();
    }}>
      <label htmlFor={aliasId} className="block space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[14px] font-medium text-on">{tr("settings.sourceAlias")}</span>
          {alias.trim() && (
            <button
              type="button"
              onClick={() => setAlias("")}
              className="text-[12px] font-medium text-primary hover:underline"
            >
              {tr("settings.sourceAliasClear")}
            </button>
          )}
        </div>
        <Input
          id={aliasId}
          value={alias}
          maxLength={SOURCE_ALIAS_LIMIT}
          placeholder={sourceName}
          className={FIELD}
          onChange={event => setAlias(event.target.value)}
        />
        <p className="text-[12px] text-mut">{tr("settings.sourceAliasHint")}</p>
      </label>
      <label htmlFor={noteId} className="block space-y-1.5">
        <span className="text-[14px] font-medium text-on">{tr("settings.personalNote")}</span>
        <TextArea id={noteId} value={note} maxLength={SOURCE_NOTE_LIMIT} rows={3}
          className={`${FIELD} py-2`} onChange={event => setNote(event.target.value)} />
      </label>
      <SourceGroupPicker inline value={groups} onChange={setGroups} />
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      <div className="flex justify-end gap-3">
        <Button type="button" variant="secondary" className={BUTTON} onClick={onDone}>{tr("common.cancel")}</Button>
        <Button type="submit" variant="primary" className={`${BUTTON} px-5`}>{tr("common.save")}</Button>
      </div>
    </form>
  );
}

export function SourceGroupsPanel({ organization, commit }: { organization: SourceOrganization; commit: Commit }) {
  const nameId = useId();
  const [edit, setEdit] = useState<{ id: string | null; name: string } | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const deleting = organization.groups.find(group => group.id === deleteId);
  return (
    <div className="space-y-3">
      {edit ? (
        <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          const result = commit(state => saveSourceGroup(state, edit.id, edit.name));
          setError(result);
          if (!result) setEdit(null);
        }}>
          <label className="block space-y-1.5" htmlFor={nameId}>
            <span className="text-[14px] font-medium text-on">{tr("settings.groupName")}</span>
            <Input id={nameId} value={edit.name} autoFocus maxLength={SOURCE_GROUP_NAME_LIMIT}
              className={FIELD} onChange={event => { setEdit({ ...edit, name: event.target.value }); setError(""); }} />
          </label>
          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" className={BUTTON} onClick={() => { setEdit(null); setError(""); }}>{tr("common.cancel")}</Button>
            <Button type="submit" variant="primary" className={`${BUTTON} px-5`} disabled={!edit.name.trim()}>{tr("common.save")}</Button>
          </div>
        </form>
      ) : deleting ? (
        <Surface className="rounded-(--r-md) bg-s2 p-3 space-y-2">
          <p className="text-[14px] text-on break-words">{tr("settings.deleteGroupItsVideoSourcesWill", deleting.name)}</p>
          <div className="flex justify-end gap-3">
            <Button variant="secondary" className={BUTTON} autoFocus onClick={() => { setDeleteId(null); setError(""); }}>{tr("common.cancel")}</Button>
            <Button variant="danger" className={`${BUTTON} px-5`} onClick={() => {
              const result = commit(state => deleteSourceGroup(state, deleting.id));
              setError(result);
              if (!result) setDeleteId(null);
            }}>{tr("common.delete")}</Button>
          </div>
        </Surface>
      ) : (
        <>
          <Button variant="secondary" className={BUTTON} onClick={() => { setEdit({ id: null, name: "" }); setError(""); }}>{tr("settings.newGroup")}</Button>
          {organization.groups.map(group => (
            <Surface key={group.id} className="rounded-(--r-md) bg-s2 flex items-center flex-wrap gap-2 p-2.5">
              <span className="flex-1 min-w-0 break-words px-1 text-[14px] text-on">{group.name}</span>
              <div className="flex gap-1.5">
                <Button variant="secondary" className={BUTTON} aria-label={tr("settings.renameGroup", group.name)}
                  onClick={() => { setEdit(group); setError(""); }}>{tr("settings.rename")}</Button>
                <Button variant="secondary" className={BUTTON} aria-label={tr("settings.deleteGroup", group.name)}
                  onClick={() => { setDeleteId(group.id); setError(""); }}>{tr("common.delete")}</Button>
              </div>
            </Surface>
          ))}
        </>
      )}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    </div>
  );
}

export function BatchGroupsPanel({ ids, hidden, commit, onCancel, onDone }: {
  ids: string[]; hidden: number; commit: Commit; onCancel: () => void; onDone: () => void;
}) {
  const [mode, setMode] = useState<GroupMode>("add");
  const [selection, setSelection] = useState(EMPTY_GROUP_SELECTION);
  const [error, setError] = useState("");
  const modes = [
    ["add", tr("source.groupsAdd")], ["remove", tr("source.groupsRemove")], ["replace", tr("source.groupsReplace")],
  ] as const;
  const empty = !selection.ids.length && !selection.name.trim();
  const clearing = mode === "replace" && empty;
  return <div className="space-y-3">
    <SegmentedControl activeIndex={modes.findIndex(([key]) => key === mode)} aria-label={tr("settings.group")}>
      {modes.map(([key, label]) => <Button key={key} aria-pressed={mode === key} className="min-h-11" onClick={() => {
        setMode(key);
        setError("");
        if (key === "remove") setSelection(prev => ({ ...prev, name: "" }));
      }}>{label}</Button>)}
    </SegmentedControl>
    {hidden > 0 && <p className="text-sm text-mut">{tr("source.ofThemAreHiddenByThe", hidden)}</p>}
    <SourceGroupPicker inline value={selection} onChange={setSelection} allowCreate={mode !== "remove"} />
    {mode === "replace" && <p className="text-[13px] text-danger">{clearing ? tr("source.groupsClearWarning") : tr("source.groupsReplaceWarning")}</p>}
    {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    <div className="flex justify-end gap-2">
      <Button variant="secondary" className={BUTTON} onClick={onCancel}>{tr("common.cancel")}</Button>
      <Button variant={clearing ? "danger" : "primary"} className={BUTTON} disabled={!ids.length || (empty && !clearing)}
        onClick={() => {
          const result = commit(state => applyGroupSelection(state, ids, selection, mode));
          if (result) setError(result);
          else onDone();
        }}>{clearing ? tr("source.groupsClear", ids.length) : tr("source.groupsSave", ids.length)}</Button>
    </div>
  </div>;
}
