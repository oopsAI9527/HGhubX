import { tr, useLocale } from "../i18n";
import { useAppHasUpdate } from "../model/appUpdater";

export default function AppUpdateDot({ descriptionId }: { descriptionId: string }) {
  useLocale();
  const hasUpdate = useAppHasUpdate();
  return <span id={descriptionId} className="pointer-events-none absolute top-0 right-0">
    {hasUpdate && <>
      <span aria-hidden="true" className="block size-2 rounded-full bg-primary ring-2 ring-s1" />
      <span className="sr-only">{tr("发现新版本")}</span>
    </>}
  </span>;
}
