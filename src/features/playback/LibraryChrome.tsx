import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { IBack } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import "../../styles/video-details.css";

type Props = {
  root: RefObject<HTMLDivElement | null>;
  title?: string;
  onBack: () => void;
  hidden: boolean;
  idleSecs: number;
  children: (visible: boolean, setMenuOpen: (open: boolean) => void) => ReactNode;
};

export function LibraryChrome({ root, title, onBack, hidden, idleSecs, children }: Props) {
  const [idle, setIdle] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (isMobile) return;
    const player = root.current;
    setIdle(false);
    if (!player || !idleSecs || menuOpen) return;
    let timer: number;
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!CSS.supports("selector(:focus-visible)") || !player.querySelector(":focus-visible")) setIdle(true);
      }, idleSecs * 1000);
    };
    const events = ["pointermove", "pointerdown", "focusin", "focusout", "keydown"];
    events.forEach(event => player.addEventListener(event, wake, true));
    wake();
    return () => {
      window.clearTimeout(timer);
      events.forEach(event => player.removeEventListener(event, wake, true));
    };
  }, [root, idleSecs, menuOpen]);

  if (isMobile) return hidden ? null : <>
    <div className="mobile-fs-top-scrim" aria-hidden />
    <div className="mobile-fs-header" style={{
      top: "calc(max(var(--sat,0px),var(--native-sat,0px),env(safe-area-inset-top,0px)) + 8px)",
      paddingLeft: "calc(max(var(--sal,0px),env(safe-area-inset-left,0px)) + 10px)",
      paddingRight: "calc(max(var(--sar,0px),env(safe-area-inset-right,0px)) + 10px)",
    }}>
      <div className="mobile-fs-header-main">
        <Button onClick={onBack} aria-label={tr("common.back")}
          className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
          <IBack size={19} />
        </Button>
        <span className="mobile-fs-title" style={{ pointerEvents: "none" }}>{title}</span>
      </div>
    </div>
  </>;

  const visible = !idle || !idleSecs || menuOpen;
  return <>
    <div className="desktop-context-header" style={{ opacity: visible ? 1 : 0, pointerEvents: "none" }}>
      <Button onClick={onBack} aria-label={tr("common.back")} title={tr("common.back")}
        style={{ pointerEvents: visible ? "auto" : "none" }}><IBack size={17} /></Button>
      <span>{title}</span>
    </div>
    {visible && <div className="desktop-feed-bottom-scrim" aria-hidden />}
    {children(visible, setMenuOpen)}
  </>;
}
