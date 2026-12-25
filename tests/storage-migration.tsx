import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useStore } from "../src/shared/model/store";

function Probe() {
  const store = useStore();
  useEffect(() => {
    Object.assign(window, { storageMigrationFixture: { ...store, getThemePreference: () => store.themePreference } });
  }, [store]);
  return <pre>{JSON.stringify({
    likes: store.likes, favs: store.favs, history: store.history, follows: store.follows,
    searchHist: store.searchHist, volume: store.volume, muted: store.muted,
    muteOnStartup: store.muteOnStartup, playbackRate: store.playbackRate, swipeEp: store.swipeEp,
    preferHevc: store.preferHevc, balanceVolume: store.balanceVolume, fsIdleSecs: store.fsIdleSecs, idleControlsTransparency: store.idleControlsTransparency, startupTab: store.startupTab, ambientGlow: store.ambientGlow, enhanceMode: store.enhanceMode, enhanceStrength: store.enhanceStrength, skipIntroSecs: store.skipIntroSecs, skipOutroSecs: store.skipOutroSecs, hlsAdFilter: store.hlsAdFilter, holdSlowEnabled: store.holdSlowEnabled, oledGuard: store.oledGuard, theme: store.theme,
    hiddenPlaybackButtons: store.hiddenPlaybackButtons,
  })}</pre>;
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><AppProvider><Probe /></AppProvider></React.StrictMode>,
);
