import type { ReactNode } from "react";
import { tr } from "../i18n";
import { Button } from "./ios/controls";
import { IChevR } from "./icons";

/** Section heading with a dedicated "all" hit target; the row itself must stay inert for vertical scrolling. */
export function ChannelHeading({ label, allLabel = tr("common.all"), onOpenAll }: {
  icon?: ReactNode; label: string; allLabel?: string; onOpenAll: () => void;
}) {
  return <div className="ios-channel-heading">
    <span className="flex-1 min-w-0">
      <span role="heading" aria-level={2} className="ios-channel-heading-title">{label}</span>
    </span>
    <Button onClick={onOpenAll} aria-label={`${allLabel} · ${label}`}
      className="ios-channel-heading-more pressable">
      <span className="truncate">{allLabel}</span><IChevR size={14} className="shrink-0" />
    </Button>
  </div>;
}
