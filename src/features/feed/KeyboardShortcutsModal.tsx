import { useEffect } from "react";
import { platform } from "../../shared/api/api";
import { isDesktopPortraitDockSupported } from "../../shared/model/portraitDock";
import { isManualPipSupported } from "../playback/pip";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import { tr } from "../../shared/i18n";

type ShortcutRow = {
  keys: readonly string[];
  label: string;
};

type ShortcutGroup = {
  title: string;
  rows: ShortcutRow[];
};

type Props = {
  open: boolean;
  onClose: () => void;
  isDesktop: boolean;
  mode: "home" | "context" | "global";
  kind: "video" | "post";
  hasVideoUrl: boolean;
  canPlay: boolean;
  canSearch: boolean;
  canComments: boolean;
  canEpisodes: boolean;
};

export default function KeyboardShortcutsModal({
  open, onClose, isDesktop, mode, kind, hasVideoUrl,
  canPlay, canSearch, canComments, canEpisodes,
}: Props) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  const canAlwaysOnTop = platform === "windows" || platform === "macos" || platform === "linux";
  const globalRows: ShortcutRow[] = [
    { keys: ["1–4"], label: tr("shortcuts.switchTabs") },
    ...(canSearch ? [{ keys: ["/"], label: tr("shortcuts.focusSearch") }] : []),
    { keys: ["Ctrl/⌘+Shift+S"], label: tr("shortcuts.quickSwitchSource") },
    ...(canAlwaysOnTop ? [{ keys: ["Ctrl/⌘+Shift+P"], label: tr("shortcuts.toggleAlwaysOnTop") }] : []),
    { keys: ["?"], label: tr("shortcuts.showHelp") },
  ];

  const playbackRows: ShortcutRow[] = [];
  if (canPlay) {
    playbackRows.push(
      { keys: ["Space", "K"], label: tr("feed.playPause") },
      { keys: ["←", "→"], label: tr("feed.seek5sPlus5s") },
      { keys: ["[", "]"], label: tr("feed.slowerFaster") },
      { keys: ["R"], label: tr("feed.replayEpisode") },
      { keys: ["M"], label: tr("feed.muteUnmute") },
    );
    if (isDesktop) {
      playbackRows.push({ keys: ["Shift+↑", "Shift+↓"], label: tr("feed.volumeUpDown") });
    }
  }
  playbackRows.push({ keys: ["F"], label: tr("feed.fullscreenExitFullscreen") });
  if (isDesktop && isDesktopPortraitDockSupported()) {
    playbackRows.push({ keys: ["Shift+F"], label: tr("shortcuts.togglePortraitDock") });
  }
  if (isDesktop && canPlay && isManualPipSupported()) {
    playbackRows.push({ keys: ["P"], label: tr("shortcuts.togglePip") });
  }
  if (isDesktop) {
    playbackRows.push({ keys: ["T"], label: tr("feed.theaterMode") });
  }

  const browseRows: ShortcutRow[] = [
    { keys: ["↑", "↓"], label: tr("feed.previousNext") },
    { keys: ["D"], label: kind === "post" && !hasVideoUrl ? tr("feed.articleDetails") : tr("feed.detailsPanel") },
  ];
  if (kind === "video" && canEpisodes) {
    browseRows.push({ keys: ["E"], label: tr("feed.episodesPanel2") });
  }
  if (canComments) {
    browseRows.push({ keys: ["C"], label: tr("feed.commentsPanel") });
  }
  browseRows.push(
    { keys: ["L"], label: tr("common.likes") },
    { keys: ["S"], label: tr("common.favorites") },
  );
  if (canSearch && (mode === "context" || !isDesktop)) {
    browseRows.push({ keys: ["/"], label: mode === "context" ? tr("feed.searchInPage") : tr("common.search") });
  }
  browseRows.push({ keys: ["Esc"], label: tr("feed.closePanelBack") });
  if (!isDesktop) {
    browseRows.push({ keys: ["?"], label: tr("feed.keyboardShortcuts") });
  }

  const globalGroup: ShortcutGroup = { title: tr("shortcuts.globalNavigation"), rows: globalRows };
  const groups: ShortcutGroup[] = isDesktop
    ? mode === "global"
      ? [
          globalGroup,
          { title: tr("feed.playbackControls"), rows: playbackRows },
          { title: tr("feed.browseAndPanels"), rows: browseRows },
        ]
      : [
          { title: tr("feed.playbackControls"), rows: playbackRows },
          { title: tr("feed.browseAndPanels"), rows: browseRows },
          globalGroup,
        ]
    : [
        { title: tr("feed.playbackControls"), rows: playbackRows },
        { title: tr("feed.browseAndPanels"), rows: browseRows },
      ];

  return (
    <Modal open={open} onClose={onClose} width={460} label={tr("feed.keyboardShortcuts")}>
      <div className="shortcuts-modal">
        <DialogHeader title={tr("feed.keyboardShortcuts")} onClose={onClose} />
        <div className="shortcuts-modal-body scroll-y">
          {groups.map((group) => (
            <section key={group.title} className="shortcuts-group">
              <h3>{group.title}</h3>
              <ul className="shortcuts-list">
                {group.rows.map((row) => (
                  <li key={row.label} className="shortcuts-row">
                    <span className="shortcuts-label">{row.label}</span>
                    <span className="shortcuts-keys">
                      {row.keys.map((keyCap) => (
                        <kbd key={keyCap} className="shortcuts-kbd">{keyCap}</kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </Modal>
  );
}
