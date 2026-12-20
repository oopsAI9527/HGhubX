import type { ReactNode } from "react";
import { tr } from "../../shared/i18n";
import {
  isPlaybackButtonAlwaysVisible,
  MINIMAL_HIDDEN_PLAYBACK_BUTTONS,
  PLAYBACK_BUTTONS,
  type PlaybackButton,
} from "../../shared/model/playbackControls";
import { usePreferences } from "../../shared/model/store";
import { IBoltF, IComment, IExpand, IHeart, IList, ILockF, IMore, IPip, IStar, IVertSwap, IVolMute } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import "../../styles/playback-controls.css";

const ICONS: Record<PlaybackButton, ReactNode> = {
  like: <IHeart size={16} />,
  favorite: <IStar size={16} />,
  comments: <IComment size={16} />,
  settings: <IMore size={16} />,
  mute: <IVolMute size={16} />,
  episodePicker: <IList size={16} />,
  swipeEpisode: <IVertSwap size={16} />,
  fullscreen: <IExpand size={16} />,
  rate: <IBoltF size={16} />,
  lockControls: <ILockF size={16} />,
  pip: <IPip size={16} />,
};

/**
 * Independent mobile on-screen button customizer across Android, iOS, and mobile HarmonyOS.
 * 「更多」(`settings`) is locked non-hideable so hidden actions stay reachable inside the Quick Control Center.
 */
export default function PlaybackControlSettings() {
  const { hiddenPlaybackButtons, setHiddenPlaybackButtons } = usePreferences();
  const hidden = new Set(hiddenPlaybackButtons);
  const isMinimalPreset = MINIMAL_HIDDEN_PLAYBACK_BUTTONS.every(id => hidden.has(id))
    && hidden.size === MINIMAL_HIDDEN_PLAYBACK_BUTTONS.length;

  const setScreenVisible = (id: PlaybackButton, visible: boolean) => {
    if (isPlaybackButtonAlwaysVisible(id)) return;
    const next = new Set(hiddenPlaybackButtons);
    if (visible) next.delete(id); else next.add(id);
    setHiddenPlaybackButtons([...next]);
  };

  return <div className="playback-control-settings">
    <div className="playback-control-heading space-y-0.5">
      <div className="text-[13px] font-medium text-mut">{tr("settings.onScreenButtons")}</div>
      <p className="text-[12px] text-dim leading-snug">{tr("settings.hiddenButtonsAvailableInMore")}</p>
    </div>
    {PLAYBACK_BUTTONS.map(button => {
      const locked = isPlaybackButtonAlwaysVisible(button.id);
      const visible = locked || !hidden.has(button.id);
      return <div className="ios-settings-row playback-control-setting" key={button.id} data-playback-control-id={button.id}>
        <span className="ios-setting-icon" aria-hidden="true">{ICONS[button.id]}</span>
        <div className="flex-1 min-w-0">
          <div className="playback-control-label-row text-[14px] text-on">
            <span>{tr(button.label)}</span>
            {locked && <span className="playback-control-locked-badge">{tr("settings.pinned")}</span>}
          </div>
          <div className="playback-control-hint text-[12px] text-mut">{tr(button.hint)}</div>
        </div>
        <Toggle
          desktop
          on={visible}
          disabled={locked}
          onChange={value => setScreenVisible(button.id, value)}
          label={tr("settings.showOnScreen", tr(button.label))}
        />
      </div>;
    })}
    <div className="playback-control-actions">
      <Button
        variant="secondary"
        className="min-h-[44px] flex-1"
        disabled={isMinimalPreset}
        onClick={() => setHiddenPlaybackButtons([...MINIMAL_HIDDEN_PLAYBACK_BUTTONS])}
      >
        {tr("settings.minimalView")}
      </Button>
      <Button
        variant="secondary"
        className="min-h-[44px] flex-1"
        disabled={hidden.size === 0}
        onClick={() => setHiddenPlaybackButtons([])}
      >
        {tr("settings.restoreScreenButtons")}
      </Button>
    </div>
  </div>;
}
