import type { ReactNode } from "react";
import { Button, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import {
  IBoltF, IClock, IClose, IComment, ICompress, IDanmaku, IExpand, IGlobe, IHeart, IHeartF,
  IList, ILockF, IPip, IRefresh, IStar, IStarF, IVertSwap, IVol, IVolMute,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { VIDEO_FITS, videoFitLabel, type VideoFit } from "../playback/videoFit";
import type { ResolvedQualityOption } from "../playback/qualityPolicy";
import { PLAYBACK_RATES } from "../playback/playbackRates";
import { LanHandoffIcon } from "../settings/lan/lanIcons";

type QuickTile = {
  id: string;
  label: string;
  ariaLabel?: string;
  icon: ReactNode;
  active?: boolean;
  tone?: "like" | "gold";
  toggle?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
};

export type PlaybackSettingsPanelProps = {
  rate: number;
  onRate: (rate: number) => void;
  preferHevc: boolean;
  onPreferHevc: (on: boolean) => void;
  qualityOptions?: readonly ResolvedQualityOption[];
  activeQualityId?: string | null;
  onSelectQuality?: (option: ResolvedQualityOption) => void;
  videoFit: VideoFit;
  onVideoFit: (fit: VideoFit) => void;
  hasMedia?: boolean;
  playbackDisabled?: boolean;
  muted?: boolean;
  onToggleMuted?: () => void;
  onLock?: () => void;
  collected?: boolean;
  collectPending?: boolean;
  onFav?: () => void | Promise<void>;
  liked?: boolean;
  likePending?: boolean;
  onLike?: () => void | Promise<void>;
  canComments?: boolean;
  onOpenComments?: () => void;
  canSwipeEpisode?: boolean;
  swipeEp?: boolean;
  onToggleSwipe?: () => void;
  canEpisodes?: boolean;
  onOpenEpisodes?: () => void;
  canLines?: boolean;
  onOpenLines?: () => void;
  onReplay?: () => void;
  onEnterPip?: () => void;
  fs?: boolean;
  fullscreenHidden?: boolean;
  onToggleFullscreen?: () => void;
  onOpenHandoff?: () => void;
  danmakuOn?: boolean;
  onOpenDanmaku?: () => void;
  onClose: () => void;
};

export function PlaybackSettingsPanel({
  rate, onRate, preferHevc, onPreferHevc, qualityOptions, activeQualityId = null, onSelectQuality, videoFit, onVideoFit,
  hasMedia = true, playbackDisabled = false,
  muted = false, onToggleMuted, onLock,
  collected = false, collectPending = false, onFav,
  liked = false, likePending = false, onLike,
  canComments = false, onOpenComments,
  canSwipeEpisode = false, swipeEp = false, onToggleSwipe,
  canEpisodes = false, onOpenEpisodes,
  canLines = false, onOpenLines,
  onReplay, onEnterPip, fs = false, fullscreenHidden = false, onToggleFullscreen,
  onOpenHandoff, danmakuOn = false, onOpenDanmaku, onClose,
}: PlaybackSettingsPanelProps) {
  const tiles: QuickTile[] = [];
  if (canEpisodes && onOpenEpisodes) {
    tiles.push({
      id: "episodePicker",
      label: tr("common.episodes"),
      icon: <IList size={18} />,
      onClick: onOpenEpisodes,
    });
  }
  if (canSwipeEpisode && onToggleSwipe) {
    tiles.push({
      id: "swipeEpisode",
      label: tr("feed.swipeEp"),
      ariaLabel: swipeEp ? tr("feed.disableEpisodeSwipe") : tr("feed.enableEpisodeSwipe"),
      icon: <IVertSwap size={18} />,
      active: swipeEp,
      toggle: true,
      disabled: playbackDisabled,
      onClick: onToggleSwipe,
    });
  }
  if (hasMedia && !playbackDisabled && onReplay) {
    tiles.push({
      id: "replay",
      label: tr("feed.replayEpisode"),
      icon: <IRefresh size={18} />,
      onClick: onReplay,
    });
  }
  if (hasMedia && onToggleMuted) {
    tiles.push({
      id: "mute",
      label: muted ? tr("feed.unmute") : tr("common.mute"),
      icon: muted ? <IVolMute size={18} /> : <IVol size={18} />,
      active: muted,
      toggle: true,
      disabled: playbackDisabled,
      onClick: onToggleMuted,
    });
  }
  if (canLines && onOpenLines) {
    tiles.push({
      id: "lines",
      label: tr("common.switchLine"),
      icon: <IGlobe size={18} />,
      onClick: onOpenLines,
    });
  }
  if (hasMedia && !playbackDisabled && onOpenDanmaku) {
    tiles.push({
      id: "danmaku",
      label: tr("danmaku.title"),
      icon: <IDanmaku size={18} />,
      active: danmakuOn,
      toggle: true,
      onClick: onOpenDanmaku,
    });
  }
  if (hasMedia && !playbackDisabled && onEnterPip) {
    tiles.push({
      id: "pip",
      label: tr("player.pip"),
      icon: <IPip size={18} />,
      onClick: onEnterPip,
    });
  }
  if (hasMedia && !playbackDisabled && onLock) {
    tiles.push({
      id: "lockControls",
      label: tr("feed.lockScreen"),
      icon: <ILockF size={18} />,
      onClick: onLock,
    });
  }
  if (fullscreenHidden && hasMedia && !playbackDisabled && onToggleFullscreen) {
    tiles.push({
      id: "fullscreen",
      label: fs ? tr("feed.exitFullscreen") : tr("common.fullscreen"),
      icon: fs ? <ICompress size={18} /> : <IExpand size={18} />,
      onClick: onToggleFullscreen,
    });
  }
  if (onLike) {
    tiles.push({
      id: "like",
      label: liked ? tr("feed.liked") : tr("common.likes"),
      ariaLabel: tr("common.likes"),
      icon: liked ? <IHeartF size={18} /> : <IHeart size={18} />,
      active: liked,
      tone: "like",
      toggle: true,
      disabled: likePending,
      busy: likePending,
      onClick: () => { void onLike(); },
    });
  }
  if (onFav) {
    tiles.push({
      id: "favorite",
      label: collected ? tr("feed.savedToFavorites") : tr("common.favorites"),
      icon: collected ? <IStarF size={18} /> : <IStar size={18} />,
      active: collected,
      tone: "gold",
      toggle: true,
      disabled: collectPending,
      busy: collectPending,
      onClick: () => { void onFav(); },
    });
  }
  if (canComments && onOpenComments) {
    tiles.push({
      id: "comments",
      label: tr("common.comments"),
      icon: <IComment size={18} />,
      onClick: onOpenComments,
    });
  }

  return <div className="playback-settings-sheet" data-sheet-body="">
    <header className="playback-settings-header">
      <h2>{tr("feed.playbackSettings")}</h2>
      <Button aria-label={tr("feed.closePlaybackSettings")} className="ios-icon-button" onClick={onClose}><IClose size={18} /></Button>
    </header>
    <div className="playback-settings-list">
      {tiles.length > 0 && (
        <div className="playback-quick-grid" data-tile-count={tiles.length} role="group" aria-label={tr("feed.quickActions")}>
          {tiles.map(tile => (
            <Button
              key={tile.id}
              type="button"
              data-quick-action={tile.id}
              disabled={tile.disabled}
              aria-busy={tile.busy}
              aria-pressed={tile.toggle ? tile.active : undefined}
              aria-label={tile.ariaLabel ?? tile.label}
              onClick={tile.onClick}
              className={`playback-quick-tile pressable${tile.active ? " is-on" : ""}${tile.tone ? ` is-${tile.tone}` : ""}`}
            >
              <span className="playback-quick-tile-icon" aria-hidden="true">{tile.icon}</span>
              <span className="playback-quick-tile-label">{tile.label}</span>
            </Button>
          ))}
        </div>
      )}
      {hasMedia && (
        <Surface className="ios-setting-group playback-settings-group">
          {qualityOptions && qualityOptions.length >= 2 && onSelectQuality && (
            <div className="ios-settings-row playback-setting-row playback-setting-rate-row">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="playback-setting-copy flex-1 min-w-0">
                <div className="playback-setting-title text-[14px] text-on">{tr("player.quality")}</div>
              </div>
              <div className="playback-setting-qualities scroll-x" role="group" aria-label={tr("player.quality")}>
                <div className="ios-segmented-items playback-quality-pills">
                  {qualityOptions.map((opt) => {
                    const active = opt.id === activeQualityId;
                    const showBadge = Boolean(opt.badge && opt.badge !== opt.label);
                    return (
                      <Button
                        key={opt.id}
                        type="button"
                        className={`playback-rate-pill playback-quality-pill pressable${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        aria-label={tr("feed.currentQuality", opt.label)}
                        onClick={() => {
                          triggerHaptic("tap");
                          onSelectQuality(opt);
                        }}
                      >
                        <span>{opt.label}</span>
                        {showBadge && <span className="playback-quality-pill-badge">{opt.badge}</span>}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <div className="ios-settings-row playback-setting-row">
            <span className="ios-setting-icon"><IBoltF size={16} /></span>
            <div className="playback-setting-copy flex-1 min-w-0">
              <div className="playback-setting-title text-[14px] text-on">{tr("feed.preferHd")}</div>
              <div className="playback-setting-desc text-[12px] text-mut">{tr("feed.preferHdWhenEnabledDefaultTo")}</div>
            </div>
            <Toggle desktop on={preferHevc} onChange={onPreferHevc} label={tr("feed.preferHd")} />
          </div>
          <div className="ios-settings-row playback-setting-row playback-setting-fit-row">
            <span className="ios-setting-icon"><IExpand size={16} /></span>
            <div className="playback-setting-title text-[14px] text-on">{tr("feed.aspectFit")}</div>
            <SegmentedControl className="playback-setting-size" aria-label={tr("feed.aspectFit")} activeIndex={VIDEO_FITS.indexOf(videoFit)}>
              {VIDEO_FITS.map(value => (
                <Button key={value} aria-pressed={videoFit === value} onClick={() => onVideoFit(value)}>{videoFitLabel(value)}</Button>
              ))}
            </SegmentedControl>
          </div>
          <div className="ios-settings-row playback-setting-row playback-setting-rate-row">
            <span className="ios-setting-icon"><IClock size={16} /></span>
            <div className="playback-setting-copy flex-1 min-w-0">
              <div className="playback-setting-title text-[14px] text-on">{tr("common.speed")}</div>
            </div>
            <div className="playback-setting-rates scroll-x" role="group" aria-label={tr("feed.playbackSpeed")}>
              <div className="ios-segmented-items playback-rate-pills">
                {PLAYBACK_RATES.map(value => (
                  <Button key={value} type="button"
                    className={`playback-rate-pill pressable${rate === value ? " is-active" : ""}`}
                    aria-pressed={rate === value} aria-label={tr("feed.speedX", value)} onClick={() => onRate(value)}>
                    {value}×
                  </Button>
                ))}
              </div>
            </div>
          </div>
        </Surface>
      )}
      {onOpenHandoff && (
        <Button type="button" onClick={onOpenHandoff} className="playback-handoff-btn pressable">
          <LanHandoffIcon size={16} />
          <span>{tr("lan.handoffTitle")}</span>
        </Button>
      )}
    </div>
  </div>;
}
