import { useLibrarySource } from "../../shared/model/librarySource";
import { Button } from "../../shared/ui/ios/controls";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useAccount, useNavigation, useNavigationActions, usePlaybackChrome, usePreferences, useSourceState, useToast, type Tab } from "../../shared/model/store";
import { api, APP_VERSION, platform } from "../../shared/api/api";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { organizationEntry, sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { readRecentSourceIds, RECENT_SOURCES_CHANGED_EVENT, STORAGE_KEYS } from "../../shared/storage/storage";
import { Avatar } from "../../shared/ui/ui";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import AppUpdateDot from "../../shared/ui/AppUpdateDot";
import {
  IFilm, IGrid, IGridF, IHome, IHomeF, IMoon, IPortraitDock, IPortraitDockExit, ISearch, ISettings, ISidebar,
  ISun, ITrophy, IUser, IUserF,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { isDesktopPortraitDockSupported, togglePortraitDock, usePortraitDock } from "../../shared/model/portraitDock";
import { useLongPress } from "../../shared/ui/hooks/useLongPress";
import { DesktopWindowBar, ResizeHandles } from "./DesktopWindowBar";
import "./desktop-chrome.css";

export { DesktopWindowBar, ResizeHandles };

function IHelpCircle({ size = 17, strokeWidth = 1.7 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.5a2.6 2.6 0 0 1 5 .8c0 1.7-2.6 2.2-2.6 3.5" />
      <circle cx="12" cy="16.8" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

export const DesktopTitleBar = memo(function DesktopTitleBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { theme, setTheme } = usePreferences();
  const { setTab } = useNavigationActions();
  const { theater, setTheater } = usePlaybackChrome();
  const { capabilities } = useSourceState();
  const portraitDock = usePortraitDock();
  const docked = portraitDock.active;
  const showPortraitBtn = isDesktopPortraitDockSupported() && (portraitDock.isPortrait || docked);
  const portraitLabel = docked ? tr("app.exitPortraitDock") : tr("app.portraitDock");
  return (
    <DesktopWindowBar
      platform={platform}
      leftTools={
        !docked ? (
          <Button
            className="win-caption-tool"
            aria-label={collapsed || theater ? tr("app.expandSidebar") : tr("app.collapseSidebar")}
            aria-expanded={!collapsed && !theater}
            title={tr("common.toggleSidebar")}
            onClick={() => { if (theater) { setTheater(false); if (collapsed) onToggle(); } else onToggle(); }}
          >
            <ISidebar size={17} strokeWidth={1.7} />
          </Button>
        ) : undefined
      }
      rightTools={
        <>
          {!docked && (
            <>
              <Button
                className="win-caption-tool"
                aria-label={tr("common.keyboardShortcuts")}
                title={`${tr("common.keyboardShortcuts")} (?)`}
                onClick={() => window.dispatchEvent(new Event("hg:open-shortcuts"))}
              >
                <IHelpCircle size={17} strokeWidth={1.7} />
              </Button>
              <Button
                className="win-caption-tool"
                aria-label={tr("app.switchAppearance")}
                title={tr("app.switchAppearance")}
                onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              >
                {theme === "dark" ? <ISun size={17} strokeWidth={1.7} /> : <IMoon size={17} strokeWidth={1.7} />}
              </Button>
              {capabilities.search && theater && (
                <Button
                  className="win-caption-tool"
                  aria-label={tr("common.search")}
                  title={`${tr("common.search")} (/)`}
                  onClick={() => setTab("search")}
                >
                  <ISearch size={17} strokeWidth={1.7} />
                </Button>
              )}
            </>
          )}
          {showPortraitBtn && (
            <Button
              className="win-caption-tool win-portrait-btn"
              aria-label={portraitLabel}
              aria-pressed={docked}
              aria-keyshortcuts="Shift+F"
              title={`${portraitLabel} (Shift+F)`}
              disabled={portraitDock.busy}
              onClick={() => { void togglePortraitDock(); }}
            >
              {docked ? <IPortraitDockExit size={16} strokeWidth={1.7} /> : <IPortraitDock size={16} strokeWidth={1.7} />}
            </Button>
          )}
        </>
      }
    />
  );
});

export const DesktopPinnedSources = memo(function DesktopPinnedSources() {
  const { sourceState } = useSourceState();
  const toast = useToast();
  const organization = useSourceOrganization();
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSourceIds());
  const [busyId, setBusyId] = useState("");
  const busyRef = useRef(false);
  useEffect(() => {
    const refresh = () => setRecentIds(readRecentSourceIds());
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.recentSources || event.key === null) refresh();
    };
    window.addEventListener(RECENT_SOURCES_CHANGED_EVENT, refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(RECENT_SOURCES_CHANGED_EVENT, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const installed = sourceState && sourceState !== "unsupported" ? sourceState.sources : [];
  const items = useMemo(() => {
    if (installed.length <= 1) return [];
    const pinned = installed.filter((src) => organizationEntry(organization, src.id).pinned && (src.active || !organizationEntry(organization, src.id).archived));
    if (pinned.length > 0) return pinned.slice(0, 5);
    if (installed.length > 2 && recentIds.length >= 2) {
      const byId = new Map(installed.map((src) => [src.id, src]));
      const out: typeof installed = [];
      for (const id of recentIds) {
        const src = byId.get(id);
        if (!src || (!src.active && organizationEntry(organization, src.id).archived)) continue;
        out.push(src);
        if (out.length >= 4) break;
      }
      if (out.length >= 2) return out;
    }
    return [];
  }, [installed, organization, recentIds]);
  if (!items.length) return null;
  const activate = (id: string, name: string, active: boolean) => {
    if (busyRef.current || active) return;
    busyRef.current = true;
    setBusyId(id);
    void api.sourceActivate(id)
      .then((next) => {
        notifySourceChanged(next);
        toast(tr("settings.enabled", name), "ok");
      })
      .catch((error) => {
        toast(error instanceof Error ? error.message : tr("network.switchFailed"), "info");
      })
      .finally(() => {
        busyRef.current = false;
        setBusyId("");
      });
  };
  return (
    <div className="win-quick-sources" role="group" aria-label={tr("source.quickSwitch")}>
      {items.map((src) => {
        const name = sourceDisplayName(src, organization);
        return (
          <Button
            key={src.id}
            type="button"
            disabled={!!busyId}
            aria-pressed={src.active}
            title={name}
            onClick={() => activate(src.id, name, src.active)}
            className={`win-quick-source-btn pressable ${src.active ? "is-active" : ""}`}
          >
            <span className="truncate">{name}</span>
          </Button>
        );
      })}
    </div>
  );
});

export const DesktopRail = memo(function DesktopRail({ collapsed, onOpenSourceSwitcher }: { collapsed: boolean; onOpenSourceSwitcher?: () => void }) {
  const updateDescription = useId();
  const { tab, railBucket, setTab, openRootPage, stack } = useNavigation();
  const { user } = useAccount();
  const { capabilities, activeSource } = useSourceState();
  const homeLongPress = useLongPress({
    enabled: Boolean(onOpenSourceSwitcher),
    onLongPress: () => onOpenSourceSwitcher?.(),
    allowContextMenu: false,
    allowKeyboardMenu: true,
  });
  /* 从侧栏进入的栈页（排行榜 / 设置）接管高亮，否则「我的」会一直亮着，看起来不像独立页面 */
  const onTab = (key: Tab | "search") => railBucket === null && !stack.length && tab === key;
  const onOriginTab = (key: Tab | "search") => railBucket === null && stack.length > 0 && tab === key;
  const onRailRoot = (key: "ranks" | "settings") => railBucket === key && stack.length <= 1;
  const onRailAncestor = (key: "ranks" | "settings") => railBucket === key && stack.length > 1;
  const libraryMode = !!useLibrarySource().id;
  const libraryEntry = libraryMode || tab === "library";
  const canCategory = libraryMode || capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const items: { key: Tab; label: string; Icon: typeof IHome; Filled: typeof IHomeF }[] = [
    ...(libraryMode || capabilities.home ? [{ key: "home" as const, label: tr("nav.home"), Icon: IHome, Filled: IHomeF }] : []),
    ...(canCategory ? [{ key: "category" as const, label: tr("nav.categories"), Icon: IGrid, Filled: IGridF }] : []),
    { key: "library", label: tr("library.title"), Icon: IFilm, Filled: IFilm },
  ];
  const profileSelected = onTab("profile");
  const profileAncestor = onOriginTab("profile");
  const showAccount = !libraryEntry && capabilities.account;
  const accountTitle = showAccount
    ? (user?.nickname ? `${tr("nav.profile")} · ${user.nickname}` : tr("app.accountAndProfile"))
    : tr("account.localLibrary");
  return (
    <nav className={`win-sidebar ${collapsed ? "is-compact" : ""}`} aria-label={tr("app.mainNavigation")}>
      <div className="win-sidebar-inner">
        <ActiveSourcePill variant="sidebar" collapsed={collapsed} onClick={onOpenSourceSwitcher} />
        {!libraryEntry && !collapsed && <DesktopPinnedSources />}
        {(libraryMode || capabilities.search) && (
          <Button
            data-tab="search"
            className={`win-search-launch ${onTab("search") ? "is-selected" : onOriginTab("search") ? "is-ancestor" : ""}`}
            onClick={() => setTab("search")}
            aria-label={tr("common.search")}
            title={`${tr("common.search")} (/)`}
          >
            <span className="win-nav-symbol"><ISearch size={18} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">{tr("common.search")}</span>
            <kbd className="win-nav-key">/</kbd>
          </Button>
        )}
        <div className="win-nav-items">
          {items.map(({ key, label, Icon, Filled }) => {
            const selected = onTab(key);
            const ancestor = onOriginTab(key);
            const isHome = key === "home";
            return (
              <Button key={key} data-tab={key} aria-label={label} title={label} aria-current={selected ? "page" : undefined}
                aria-keyshortcuts={isHome && onOpenSourceSwitcher ? "Shift+F10" : undefined}
                className={`win-nav-item ${selected ? "is-selected" : ancestor ? "is-ancestor" : ""}`}
                {...(isHome ? homeLongPress.bind : {})}
                onClick={(event) => {
                  if (isHome && homeLongPress.consumeSuppressedClick(event)) return;
                  if (selected && key === "home") {
                    window.dispatchEvent(new Event("hg:home-refresh"));
                    return;
                  }
                  setTab(key);
                }}>
                <span className="win-nav-symbol">{selected || ancestor ? <Filled size={20} /> : <Icon size={20} strokeWidth={1.7} />}</span>
                <span className="win-nav-copy">{label}</span>
              </Button>
            );
          })}
          {!libraryEntry && capabilities.catalog.rankings && (
            <Button aria-label={tr("app.rankings")} title={tr("app.rankings")} className={`win-nav-item ${onRailRoot("ranks") ? "is-selected" : onRailAncestor("ranks") ? "is-ancestor" : ""}`}
              aria-current={onRailRoot("ranks") ? "page" : undefined}
              onClick={() => { if (railBucket !== "ranks" || stack.length > 1) openRootPage({ kind: "ranks" }); }}>
              <span className="win-nav-symbol"><ITrophy size={21} strokeWidth={1.7} /></span>
              <span className="win-nav-copy">{tr("app.rankings")}</span>
            </Button>
          )}
          <Button aria-label={tr("nav.settings")} title={tr("nav.settings")} aria-describedby={updateDescription} className={`win-nav-item ${onRailRoot("settings") ? "is-selected" : onRailAncestor("settings") ? "is-ancestor" : ""}`}
            aria-current={onRailRoot("settings") ? "page" : undefined}
            onClick={() => { if (railBucket !== "settings" || stack.length > 1) openRootPage({ kind: "settings" }); }}>
            <span className="win-nav-symbol relative"><ISettings size={21} strokeWidth={1.7} /><AppUpdateDot descriptionId={updateDescription} /></span>
            <span className="win-nav-copy">{tr("nav.settings")}</span>
          </Button>
        </div>
        <div className="win-sidebar-bottom">
          <Button
            data-tab="profile"
            aria-label={tr("nav.profile")}
            aria-current={profileSelected ? "page" : undefined}
            title={accountTitle}
            className={`win-account ${profileSelected ? "is-selected" : profileAncestor ? "is-ancestor" : ""}`}
            onClick={() => {
              if (profileSelected) {
                window.dispatchEvent(new Event("hg:profile-reset"));
                return;
              }
              setTab("profile");
            }}
          >
            <Avatar
              size={34}
              hue={220}
              name={showAccount ? user?.nickname : undefined}
              icon={showAccount && user ? undefined : (profileSelected ? <IUserF size={17} /> : <IUser size={17} />)}
              ring={profileSelected}
            />
            <span className="win-account-copy">
              <strong>{showAccount ? (user?.nickname || tr("nav.profile")) : tr("account.localLibrary")}</strong>
              <small>{showAccount ? (user ? tr("nav.profile") : tr("account.signInToHghubx")) : tr("nav.profile")}</small>
            </span>
          </Button>
          <span className="win-sidebar-version">HGhubX for {platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} {APP_VERSION}</span>
        </div>
      </div>
    </nav>
  );
});
