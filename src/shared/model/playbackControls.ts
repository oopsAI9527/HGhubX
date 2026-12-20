import { N_ } from "../i18n";

export type PlaybackButtonMeta = {
  id: PlaybackButton;
  label: string;
  hint: string;
  alwaysVisible?: true;
};

/**
 * Mobile Feed on-screen controls that users can show or hide independently.
 * 「更多」(`settings`) is locked always-visible so hidden actions remain reachable
 * inside the Quick Control Center.
 */
export const PLAYBACK_BUTTONS = [
  { id: "like", label: N_("common.likes"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "favorite", label: N_("common.favorites"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "comments", label: N_("common.comments"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "episodePicker", label: N_("common.episodes"), hint: N_("shared.portraitAndFullscreenDockStill") },
  { id: "mute", label: N_("common.mute"), hint: N_("shared.portraitDockAndFullscreenTopRight") },
  { id: "swipeEpisode", label: N_("player.swipeForEpisodes"), hint: N_("shared.portraitDockStillAvailableInMore") },
  { id: "fullscreen", label: N_("common.fullscreen"), hint: N_("shared.portraitAndFullscreenDockStill") },
  { id: "rate", label: N_("common.speed"), hint: N_("shared.fullscreenBarHoldVideoOrOpen") },
  { id: "lockControls", label: N_("feed.lockScreen"), hint: N_("shared.fullscreenTopRightAndCleanView") },
  { id: "pip", label: N_("player.pip"), hint: N_("shared.fullscreenTopRightStillAvailableInMore") },
  { id: "settings", label: N_("common.more"), hint: N_("shared.alwaysKeptVisibleSoHiddenControls"), alwaysVisible: true },
] as const;

export type PlaybackButton = (typeof PLAYBACK_BUTTONS)[number]["id"];

export const MINIMAL_HIDDEN_PLAYBACK_BUTTONS: readonly PlaybackButton[] = [
  "like",
  "favorite",
  "comments",
  "episodePicker",
  "mute",
  "swipeEpisode",
  "rate",
  "lockControls",
  "pip",
];

const playbackButtonIds = new Set<string>(PLAYBACK_BUTTONS.map(({ id }) => id));
const alwaysVisibleIds = new Set<string>(
  PLAYBACK_BUTTONS.filter(button => "alwaysVisible" in button && button.alwaysVisible).map(({ id }) => id),
);

export function isPlaybackButtonAlwaysVisible(id: PlaybackButton): boolean {
  return alwaysVisibleIds.has(id);
}

export function normalizeHiddenPlaybackButtons(raw: unknown): PlaybackButton[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(
    (value): value is PlaybackButton =>
      typeof value === "string" && playbackButtonIds.has(value) && !alwaysVisibleIds.has(value),
  ))];
}
