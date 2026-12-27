import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fmtTime } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr, trDynamic, useLocale } from "../shared/i18n";
import type { LanHandoffPayload, SourceCookiesUpdatedEvent } from "../shared/lan/types";
import { exitApp } from "../shared/lib/appLifecycle";
import { runBack } from "../shared/lib/back";
import QuickLanguageBar from "../shared/ui/QuickLanguageBar";
import { IHome, IGrid, ISearch, IStar, ISettings, ILayers, IChevronDown, Logo } from "../shared/ui/icons";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { sourceDisplayName } from "../shared/model/sourceOrganization";
import { useSourceOrganization } from "../shared/model/useSourceOrganization";
import { pruneRecentSourceIds, recordRecentSourceId } from "../shared/storage/storage";
import { contentKey, type TvContent, type TvProgress } from "./model";
import { useTvActions, useTvFavorite, useTvLibraryEntry, useTvSource } from "./TvProvider";
import { focusContent, registerRemoteInterceptor, rememberFocus, restoreFocus, subscribeRemoteActivity, useRemoteScope } from "./remote";
import { indexMetadata, setCatalogPaused } from "./search/catalog";
import { saveContent, type TvCrossSourceLibraryEntry } from "./library";
import { setPlaybackPreferences, usePlaybackPreferences } from "./preferences";
import { checkTvUpdate, useTvHasUpdate } from "./updater";
import { watchUpdateChecks } from "../shared/lib/updateSchedule";
import HomePage from "./HomePage";
import BrowsePage from "./BrowsePage";
import SearchPage from "./SearchPage";
import { selectedLibrary, selectLibrary } from "../features/library/selection";
import TvMediaLibraryPage from "../features/library/TvLibraryDialog";
import LibraryPage from "./LibraryPage";
import SettingsPage from "./SettingsPage";
import DetailPage from "./DetailPage";
import PlayerPage from "./PlayerPage";
import TvLanInterconnect from "./TvLanInterconnect";
import TvDeepLinkImportModal from "./TvDeepLinkImportModal";
import TvSourceSwitcher from "./TvSourceSwitcher";
import { TvLanCookieSyncContext, TvModal, TvStatus, TvTabActiveContext } from "./ui";
import { isTvLanCookieUpdateForSource, TV_COOKIES_UPDATED_DOM_EVENT, TvSiteAccessContext } from "./siteAccessError";
import { useLongPress } from "../shared/ui/hooks/useLongPress";
import OledBurnInGuard from "../shared/ui/OledBurnInGuard";
import {
  SLEEP_TIMER_FIRED_EVENT,
  SLEEP_TIMER_WARN_EVENT,
  type SleepTimerFiredDetail,
  type SleepTimerWarnDetail,
} from "../shared/model/sleepTimer";
import TvErrorBoundary from "./TvErrorBoundary";
import { usePendingDeepLink } from "../shared/lib/deepLink";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import {
  buildDemoOfflinePackageJson,
  DEMO_OFFLINE_SOURCE_ID,
  hasPlaybackCapability,
  isDemoOfflineSource,
} from "../shared/lib/demoSource";
type Tab = "home"|"browse"|"search"|"library"|"mediaLibrary"|"settings";
// A null part defers selection until the new season's actual episode list is available.
type Route = {kind:"detail";content:TvContent}|{kind:"player";content:TvContent;part:string|null;seconds:number};
const nav = [{id:"home",label:N_("nav.home"),Icon:IHome},{id:"browse",label:N_("tv.browse"),Icon:IGrid},{id:"search",label:N_("common.search"),Icon:ISearch},{id:"library",label:N_("tv.library"),Icon:IStar},{id:"mediaLibrary",label:N_("library.title"),Icon:ILayers},{id:"settings",label:N_("nav.settings"),Icon:ISettings}] as const;
const registerOledWake = (onWake: () => boolean) => registerRemoteInterceptor(() => onWake());
function TvSleepTimerNotice() {
  const [message, setMessage] = useState("");
  useEffect(() => {
    let hideTimer: number | undefined;
    const show = (text: string) => {
      setMessage(text);
      if (hideTimer !== undefined) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => { hideTimer = undefined; setMessage(""); }, 5000);
    };
    const onWarn = (event: Event) => {
      const detail = (event as CustomEvent<SleepTimerWarnDetail>).detail;
      if (!detail) return;
      show(detail.action === "exit"
        ? tr("sleepTimer.warningExit", detail.seconds)
        : detail.action === "background"
          ? tr("sleepTimer.warningBackground", detail.seconds)
          : tr("sleepTimer.warningPause", detail.seconds));
    };
    const onFired = (event: Event) => {
      const detail = (event as CustomEvent<SleepTimerFiredDetail>).detail;
      const action = detail?.action ?? "pause";
      show(action === "exit"
        ? tr("sleepTimer.exitingNow")
        : action === "background"
          ? tr("sleepTimer.backgroundNow")
          : tr("sleepTimer.pausedNow"));
    };
    window.addEventListener(SLEEP_TIMER_WARN_EVENT, onWarn);
    window.addEventListener(SLEEP_TIMER_FIRED_EVENT, onFired);
    return () => {
      if (hideTimer !== undefined) window.clearTimeout(hideTimer);
      window.removeEventListener(SLEEP_TIMER_WARN_EVENT, onWarn);
      window.removeEventListener(SLEEP_TIMER_FIRED_EVENT, onFired);
    };
  }, []);
  if (!message) return null;
  return <div className="tv-sleep-notice" role="status">{message}</div>;
}

function TvLaunchLanguageBar({ suppressed }: { suppressed: boolean }) {
  useRemoteScope({
    id: "locale-picker",
    priority: 100,
    onKey: (key) => (key === "back" ? runBack() : false),
  });
  return <QuickLanguageBar surface="tv-launch" tv suppressed={suppressed} />;
}
function DetailRoute({
  content,
  sourceKey,
  onSeason,
  onFavorite,
  onBack,
  onMetadata,
  onPlay,
}: {
  content: TvContent;
  sourceKey: string;
  onSeason: (content: TvContent) => void;
  onFavorite: (content: TvContent) => Promise<void>;
  onBack: () => void;
  onMetadata: (content: TvContent) => void;
  onPlay: (content: TvContent, part: string, seconds?: number) => void;
}) {
  const entry = useTvLibraryEntry(contentKey(content));
  return (
    <DetailPage
      content={content}
      sourceKey={sourceKey}
      progress={entry?.progress}
      favorite={!!entry?.favorite}
      onSeason={onSeason}
      onFavorite={onFavorite}
      onBack={onBack}
      onMetadata={onMetadata}
      onPlay={onPlay}
    />
  );
}

function PlayerRoute({
  content,
  sourceKey,
  onSeason,
  preferDirect,
  preferFlv,
  part,
  resumeSeconds,
  rate,
  quality,
  autoNext,
  skipIntroSecs,
  skipOutroSecs,
  onFavorite,
  onProgress,
  onMetadata,
  onBack,
}: {
  content: TvContent;
  sourceKey: string;
  onSeason: (content: TvContent) => void;
  preferDirect: boolean;
  preferFlv?: boolean;
  part: string | null;
  resumeSeconds: number;
  rate: number;
  quality: "main" | "hevc";
  autoNext: boolean;
  skipIntroSecs: number;
  skipOutroSecs: number;
  onFavorite: (content: TvContent) => Promise<void>;
  onProgress: (progress: TvProgress, options?: { flushPeer?: boolean }) => Promise<void>;
  onMetadata: (content: TvContent) => void;
  onBack: () => void;
}) {
  const favorite = useTvFavorite(contentKey(content));
  return (
    <PlayerPage
      content={content}
      sourceKey={sourceKey}
      onSeason={onSeason}
      preferDirect={preferDirect}
      preferFlv={preferFlv}
      part={part}
      resumeSeconds={resumeSeconds}
      favorite={favorite}
      rate={rate}
      quality={quality}
      autoNext={autoNext}
      skipIntroSecs={skipIntroSecs}
      skipOutroSecs={skipOutroSecs}
      onPreferencesChange={setPlaybackPreferences}
      onFavorite={onFavorite}
      onProgress={onProgress}
      onMetadata={onMetadata}
      onBack={onBack}
    />
  );
}

export default function TvApp(){
  useLocale();
  const tv=useTvSource(),actions=useTvActions(),prefs=useContentPreferences(),playback=usePlaybackPreferences(),hasUpdate=useTvHasUpdate();
  const sourceOrganization=useSourceOrganization();
  const [tab,setTab]=useState<Tab>(()=>selectedLibrary().id?"mediaLibrary":"home"),[visited,setVisited]=useState<Tab[]>([tab]),[stack,setStack]=useState<Route[]>([]);
  const [deepLink,clearDeepLink]=usePendingDeepLink();
  const [demoBusy,setDemoBusy]=useState(false);
  const [demoErr,setDemoErr]=useState("");
  const [addingLibrary,setAddingLibrary]=useState(false);
  const [libraryRevision,setLibraryRevision]=useState(0);
  const [activeLibrary,setActiveLibrary]=useState("");
  const [sourceSwitcherOpen,setSourceSwitcherOpen]=useState(false);
  const [lanCookieSyncOpen,setLanCookieSyncOpen]=useState(false);
  const [settingsGroupRequest,setSettingsGroupRequest]=useState<{group:string;seq:number}|null>(null);
  const [handoffBusy,setHandoffBusy]=useState(false);
  const [handoffErr,setHandoffErr]=useState("");
  const pendingHandoffRef=useRef<LanHandoffPayload|null>(null);
  const pendingFavoriteNavRef=useRef<TvCrossSourceLibraryEntry|null>(null);
  const favoriteSwitchBusyRef=useRef(false);
  const navHomeRef=useRef<HTMLButtonElement|null>(null);
  const { sourceState, activeSource, incomingHandoff } = tv;
  const activeSourceLabel=activeSource?sourceDisplayName(activeSource,sourceOrganization):"";
  const { refreshSourceState, clearIncomingHandoff } = actions;
  const sourceSwitchAvailable=sourceState!==null&&sourceState!=="unsupported";
  const needsSource=sourceState!==null&&sourceState!=="unsupported"&&!activeSource;
  const mediaActive=tab==="mediaLibrary";
  const demoActive=!mediaActive&&!needsSource&&isDemoOfflineSource(activeSource);
  const canOpenLanCookieSync=Boolean(activeSource&&!demoActive);
  const openLanCookieSync=useCallback(()=>{setLanCookieSyncOpen(true);},[]);
  const siteAccessState=useMemo(()=>({covered:sourceSwitcherOpen||Boolean(deepLink)||Boolean(incomingHandoff),syncing:lanCookieSyncOpen}),[sourceSwitcherOpen,deepLink,incomingHandoff,lanCookieSyncOpen]);
  const allowPlayback=!activeSource||hasPlaybackCapability(activeSource.capabilities);
  const openHandoffRoute=(payload:LanHandoffPayload,canPlay:boolean)=>{
    const content:TvContent={
      id:payload.id,
      kind:payload.kind,
      title:payload.title?.trim()||`${payload.id}`,
      cover:"",
      tags:[],
      hot:0,
      metadataState:"missing",
    };
    const ep=payload.kind==="video"&&payload.ep&&payload.ep>0?String(Math.floor(payload.ep)):null;
    const secs=payload.positionSecs&&payload.positionSecs>0?Math.floor(payload.positionSecs):0;
    if(canPlay&&ep){
      setStack([{kind:"detail",content},{kind:"player",content,part:ep,seconds:secs}]);
    }else{
      setStack([{kind:"detail",content}]);
    }
  };
  const openFavoriteRoute=(entry:TvCrossSourceLibraryEntry,canPlay:boolean)=>{
    const content=entry.content;
    const blocked=Boolean(prefs.blockReason(content.tags));
    const part=entry.progress?.part||"1";
    const seconds=entry.progress?.seconds&&entry.progress.seconds>0?Math.floor(entry.progress.seconds):0;
    if(content.kind==="video"&&canPlay&&!blocked){
      setStack([{kind:"detail",content},{kind:"player",content,part,seconds}]);
    }else{
      setStack([{kind:"detail",content}]);
    }
  };
  const enabledNav=useMemo(()=>nav.filter(({id})=>{
    if(!activeSource)return true;
    const c=activeSource.capabilities;
    if(id==="home")return c.home;
    if(id==="browse")return Boolean(c.catalog.categories||c.catalog.rankings||c.catalog.tags||c.posts||activeSource.catalog?.channels?.some((ch)=>(ch.kind==="post"?c.posts:c.catalog.categories)));
    if(id==="search")return c.search;
    return true;
  }),[activeSource]);
  const defaultTab=enabledNav[0]?.id??"library";
  const prevSourceId=useRef<string|null>(null);
  useEffect(()=>{
    if(sourceState&&sourceState!=="unsupported"){
      pruneRecentSourceIds(new Set(sourceState.sources.map((s)=>s.id)));
    }
    if(activeSource?.id)recordRecentSourceId(activeSource.id);
  },[sourceState,activeSource?.id]);
  // TV 版广告过滤偏好存于本端，Rust 默认关闭：仅已开启时启动同步一次，默认关闭零启动 IPC。
  useEffect(()=>{
    if(playback.hlsAdFilter){
      void api.hlsAdFilterSet(true).catch(()=>{ /* 浏览器预览无宿主时忽略 */ });
    }
  // 只在启动且已开启时同步；后续变更由设置页 handle 同步。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  useEffect(()=>{
    const nextId=activeSource?.id??null;
    if(pendingHandoffRef.current&&nextId&&pendingHandoffRef.current.sourceId===nextId){
      const queued=pendingHandoffRef.current;
      pendingHandoffRef.current=null;
      const canPlay=!activeSource||hasPlaybackCapability(activeSource.capabilities);
      openHandoffRoute(queued,canPlay);
    }else if(pendingFavoriteNavRef.current&&nextId&&pendingFavoriteNavRef.current.sourceId===nextId){
      const queued=pendingFavoriteNavRef.current;
      pendingFavoriteNavRef.current=null;
      const canPlay=!activeSource||hasPlaybackCapability(activeSource.capabilities);
      openFavoriteRoute(queued,canPlay);
      const targetName=activeSource?sourceDisplayName(activeSource,sourceOrganization):nextId;
      actions.notifySyncNotice(tr("account.switchedSourceForPlayback",targetName));
    }else if((prevSourceId.current!==null&&prevSourceId.current!==nextId)||needsSource){
      setStack([]);
    }
    if(prevSourceId.current!==nextId){
      setDemoErr("");
      setLanCookieSyncOpen(false);
    }
    prevSourceId.current=nextId;
  },[activeSource?.id,needsSource]);
  useEffect(()=>{
    if(!lanCookieSyncOpen)return;
    const onCookiesUpdated=(event:Event)=>{
      const detail=(event as CustomEvent<SourceCookiesUpdatedEvent>).detail;
      if(isTvLanCookieUpdateForSource(detail,activeSource?.id)){
        setLanCookieSyncOpen(false);
      }
    };
    window.addEventListener(TV_COOKIES_UPDATED_DOM_EVENT,onCookiesUpdated);
    return()=>window.removeEventListener(TV_COOKIES_UPDATED_DOM_EVENT,onCookiesUpdated);
  },[lanCookieSyncOpen,activeSource?.id]);
  useEffect(()=>{
    if(!enabledNav.some(item=>item.id===tab)){
      setTab(defaultTab);
      setVisited(v=>v.includes(defaultTab)?v:[...v,defaultTab]);
    }
  },[enabledNav,tab,defaultTab]);
  const current=stack[stack.length-1],playing=current?.kind==="player";
  const page=current?`${current.kind}:${contentKey(current.content)}`:tab;
  const searchActive=!needsSource&&!current&&tab==="search";
  useEffect(()=>{setCatalogPaused(!searchActive);return()=>setCatalogPaused(true);},[searchActive]);
  const updateReady=tv.ready&&sourceState!==null;
  useEffect(()=>{
    if(updateReady)return watchUpdateChecks(()=>checkTvUpdate(false));
  },[updateReady]);
  const bootScrollResetDone=useRef(false);
  useEffect(()=>{
    if(bootScrollResetDone.current||!tv.ready||sourceState===null)return;
    bootScrollResetDone.current=true;
    // Clear a restored WebView scroll once on boot so the first page opens on its heading.
    const reset=()=>document.querySelectorAll<HTMLElement>(".tv-page-scroll").forEach(element=>{element.scrollTop=0;element.scrollLeft=0;});
    reset();const frame=requestAnimationFrame(reset);return()=>cancelAnimationFrame(frame);
  },[tv.ready,sourceState]);
  useEffect(()=>{restoreFocus(page);},[page,tv.ready]);
  const pageRef=useRef(page);pageRef.current=page;
  const navRef=useRef({tab,stackLen:stack.length,defaultTab,source:tv.source,allowPlayback});
  navRef.current={tab,stackLen:stack.length,defaultTab,source:tv.source,allowPlayback};
  const back=useCallback(()=>{
    rememberFocus(pageRef.current);
    if(navRef.current.stackLen){setStack(s=>s.slice(0,-1));return;}
    if(navRef.current.tab!==navRef.current.defaultTab){setTab(navRef.current.defaultTab);return;}
    void exitApp().catch(() => {});
  },[]);
  useEffect(()=>{
    if(!sourceSwitchAvailable||playing)return;
    const onLongPress=(event:Event)=>{
      if(navHomeRef.current&&event.target===navHomeRef.current)setSourceSwitcherOpen(true);
    };
    document.addEventListener("tv-long-press",onLongPress);
    return()=>document.removeEventListener("tv-long-press",onLongPress);
  },[sourceSwitchAvailable,playing]);
  const homeLongPress=useLongPress({
    enabled:sourceSwitchAvailable&&!playing,
    onLongPress:()=>setSourceSwitcherOpen(true),
    allowContextMenu:true,
    allowKeyboardMenu:true,
  });
  useRemoteScope({id:"app",priority:0,onKey:key=>{
    if(key==="back"){
      const active=document.activeElement as HTMLElement|null;
      if(!current&&active?.closest(".tv-sidebar")&&focusContent(page))return true;
      back();return true;
    }
    if(key==="menu"&&!mediaActive&&!playing&&!sourceSwitcherOpen&&!lanCookieSyncOpen&&sourceSwitchAvailable){
      setSourceSwitcherOpen(true);
      return true;
    }
  }});
  const open=useCallback((content:TvContent)=>{rememberFocus(pageRef.current);setStack(s=>[...s,{kind:"detail",content}]);},[]);
  const openFavoriteDirect=useCallback((entry:TvCrossSourceLibraryEntry)=>{
    rememberFocus(pageRef.current);
    const targetSourceId=entry.sourceId?.trim()||activeSource?.id||"";
    if(!targetSourceId||targetSourceId===activeSource?.id){
      openFavoriteRoute(entry,navRef.current.allowPlayback);
      return;
    }
    if(favoriteSwitchBusyRef.current)return;
    favoriteSwitchBusyRef.current=true;
    pendingFavoriteNavRef.current=entry;
    void api.sourceActivate(targetSourceId)
      .then((next)=>{
        const resolvedActive=next?.sources?.find((s)=>s.active)?.id??next?.activeSourceId??null;
        if(resolvedActive!==targetSourceId){
          pendingFavoriteNavRef.current=null;
          actions.notifySyncNotice(tr("account.failedToSwitchSourceForFavorite"));
          return;
        }
        notifySourceChanged(next);
      })
      .catch((error)=>{
        pendingFavoriteNavRef.current=null;
        actions.notifySyncNotice(formatUserError(error,N_("account.failedToSwitchSourceForFavorite")));
      })
      .finally(()=>{favoriteSwitchBusyRef.current=false;});
  },[activeSource?.id,actions]);
  const openCrossSourceContent=useCallback((sourceId:string,content:TvContent)=>{
    const targetId=sourceId.trim();
    if(!targetId||targetId===activeSource?.id){
      open(content);
      return;
    }
    openFavoriteDirect({key:contentKey(content),content,favorite:false,sourceId:targetId});
  },[activeSource?.id,open,openFavoriteDirect]);
  const navigate=useCallback((next:Tab)=>{
    if(next===navRef.current.tab&&navRef.current.stackLen===0){focusContent(pageRef.current);return;}
    rememberFocus(pageRef.current);setTab(next);setVisited(v=>v.includes(next)?v:[...v,next]);setStack([]);
  },[]);
  const openLibrary=(id:string)=>{
    setAddingLibrary(!id);
    selectLibrary(id, "", !id);
    setActiveLibrary(id);
    setLibraryRevision(prev=>prev+1);
    setSourceSwitcherOpen(false);
    navigate("mediaLibrary");
  };
  const selectOrdinarySource=()=>{
    setAddingLibrary(false);
    selectLibrary("");
    setActiveLibrary("");
    setSourceSwitcherOpen(false);
    if(mediaActive)navigate(defaultTab);
  };
  const goHome=useCallback(()=>{navigate("home");},[navigate]);
  const metadata=useCallback((content:TvContent)=>{void indexMetadata(navRef.current.source,[content]).catch(()=>{});void saveContent(content).catch(()=>{});},[]);
  const playFromDetail=useCallback((content:TvContent,part:string,seconds=0)=>{
    if(!navRef.current.allowPlayback)return;
    rememberFocus(pageRef.current);
    setStack(s=>[...s,{kind:"player",content,part,seconds}]);
  },[]);
  const switchSeason = (content: TvContent) => {
    if (!current || current.content.kind !== "video" || content.id === current.content.id || prefs.blockReason(content.tags)) return;
    setStack(routes => {
      if (routes[routes.length - 1] !== current) return routes;
      // Replace both levels together: Back from playback must land on the selected season.
      const detail: Route = { kind: "detail", content };
      if (current.kind === "detail") return [...routes.slice(0, -1), detail];
      return [...routes.slice(0, -2), detail, { kind: "player", content, part: null, seconds: 0 }];
    });
  };
  const tryDemoOffline=async()=>{
    if(demoBusy)return;
    setDemoBusy(true);setDemoErr("");
    try{
      await api.sourceImport(buildDemoOfflinePackageJson(),true);
      notifySourceChanged();
    }catch(e){
      setDemoErr(formatUserError(e,N_("common.failed")));
    }finally{
      setDemoBusy(false);
    }
  };
  const removeDemoOffline=async()=>{
    if(demoBusy)return;
    setDemoBusy(true);setDemoErr("");
    try{
      const next=await api.sourceRemove(DEMO_OFFLINE_SOURCE_ID);
      notifySourceChanged(next);
    }catch(e){
      setDemoErr(formatUserError(e,N_("common.failed")));
    }finally{
      setDemoBusy(false);
    }
  };
  const globalNotice=tv.error||prefs.storageError||(!needsSource?demoErr:"");
  const installedCount=sourceState&&sourceState!=="unsupported"?sourceState.sources.length:0;
  if(!tv.ready||sourceState===null)return <main className="tv-boot-status"><h1>{tr("tv.preparingLocalLibrary")}</h1><TvStatus busy={!tv.error} error={tv.error} onRetry={actions.retry}/></main>;
  return <TvSiteAccessContext.Provider value={siteAccessState}><TvLanCookieSyncContext.Provider value={canOpenLanCookieSync?openLanCookieSync:null}><div className="tv-app">
    {!current&&<nav className="tv-sidebar" aria-label={tr("app.mainNavigation")} data-tv-region="navigation" data-tv-columns="1"><div className="tv-brand"><Logo size={32}/><span>HGhubX <small>TV</small></span></div>{enabledNav.map(({id,label,Icon})=>{const labelText=tr(label);const disabledNav=needsSource&&id!=="settings"&&id!=="mediaLibrary";const navClass=id==="settings"?"tv-nav-settings":undefined;return <button key={id} ref={id==="home"?navHomeRef:undefined} data-tv-focus={`nav-${id}`} data-tv-long-press={id==="home"&&sourceSwitchAvailable&&!disabledNav?"true":undefined} disabled={disabledNav} className={navClass} aria-label={id==="settings"&&hasUpdate?tr("tv.updateAvailable",labelText):labelText} title={id==="home"&&sourceSwitchAvailable&&!disabledNav?tr("tv.longPressOrPressMenuTo"):undefined} aria-current={tab===id&&!disabledNav?"page":undefined} {...(id==="home"&&!disabledNav?homeLongPress.bind:{})} onClick={event=>{if(disabledNav)return;if(id==="home"&&homeLongPress.consumeSuppressedClick(event))return;navigate(id);}}><Icon size={26}/><span>{labelText}</span>{id==="settings"&&hasUpdate&&<em className="tv-update-dot" aria-hidden="true"/>}</button>;})}</nav>}
    {!current&&<div className="tv-sidebar-scrim" aria-hidden="true"/>}
    <main className={`tv-main-area${demoActive&&!current?" is-demo-active":""}`} hidden={!!current}>
      {demoActive&&!current&&tab!=="settings"&&(
        <div className="tv-demo-banner" role="status" data-tv-region="demo-banner" data-tv-columns="1">
          <span>{tr("source.offlineDemo")}</span>
          <button data-tv-focus="demo-remove" disabled={demoBusy} onClick={()=>void removeDemoOffline()}>
            {demoBusy?tr("tv.removing"):tr("source.removeDemo")}
          </button>
        </div>
      )}
      {needsSource&&!mediaActive&&tab!=="settings"?(
        <div className="tv-page-scroll tv-source-empty" data-tv-scroll-id="page-source-empty">
          <div className="tv-connect-hero tv-lan-hero">
            <h1 className="tv-connect-hero-head">{tr("common.importSource")}</h1>
            {!current && <TvLanInterconnect compact onImported={refreshSourceState} />}
            <div className="tv-demo-entry">
              <div className="tv-demo-entry-body">
                <p>{tr("tv.demoSourceDesc")}</p>
              </div>
              <div className="tv-demo-entry-actions" data-tv-region="source-demo" data-tv-columns="2">
                <button data-tv-focus="source-enable-installed" disabled={demoBusy} onClick={()=>setSourceSwitcherOpen(true)}>
                  {installedCount>0?tr("tv.enableInstalledSource"):tr("common.switchSource")}
                </button>
                <button data-tv-focus="source-try-demo" disabled={demoBusy} onClick={()=>void tryDemoOffline()}>
                  {demoBusy?tr("tv.loadingPending"):tr("source.tryOfflineDemoSource")}
                </button>
              </div>
            </div>
            {demoErr&&<p role="alert" className="tv-lan-error">{demoErr}</p>}
          </div>
        </div>
      ):visited.filter(name=>needsSource?name===tab:enabledNav.some(item=>item.id===name)).map(name=><div key={name} hidden={tab!==name} className="tv-page-scroll" data-tv-scroll-id={`page-${name}`}>
        {name!=="settings"&&name!=="mediaLibrary"&&sourceSwitchAvailable&&activeSource&&(
          <nav className="tv-top-source-bar" aria-label={tr("common.switchSource")} data-tv-region={`top-source-${name}`} data-tv-columns="1">
            <button
              type="button"
              className="tv-source-pill"
              data-tv-focus="nav-source"
              aria-label={`${tr("common.switchSource")}: ${activeSourceLabel}`}
              onClick={()=>setSourceSwitcherOpen(true)}
            >
              <ILayers size={18}/>
              <span>{activeSourceLabel}</span>
              <IChevronDown size={16}/>
            </button>
          </nav>
        )}
        <TvErrorBoundary name={`tv-tab:${name}`} resetKeys={name==="mediaLibrary"?[name]:[name,tv.sourceKey]} onHome={name!==defaultTab?()=>navigate(defaultTab):undefined}>
          <TvTabActiveContext.Provider value={tab===name&&!current}>
            {name==="mediaLibrary"&&mediaActive&&!current&&<TvMediaLibraryPage
              startAdding={addingLibrary} onAddHandled={()=>{setAddingLibrary(false);}}
              key={libraryRevision} onClose={back} onActiveChange={id=>{if(id && selectedLibrary().id!==id)selectLibrary(id);setActiveLibrary(id);}}
              onSwitch={sourceSwitchAvailable?()=>setSourceSwitcherOpen(true):undefined}
            />}
            {name==="home"&&<HomePage active={tab==="home"&&!current} onOpen={open}/>}{name==="browse"&&<BrowsePage active={tab==="browse"&&!current} onOpen={open}/>}{name==="search"&&<SearchPage key={tv.sourceKey} source={tv.source} paused={playing||tab!=="search"||!!current} allowVideos={!activeSource||activeSource.capabilities.home} allowPosts={!activeSource||activeSource.capabilities.posts} onOpen={open} onOpenCrossSource={openCrossSourceContent}/>}{name==="library"&&<LibraryPage active={tab==="library"&&!current} onOpen={open} onOpenFavorite={openFavoriteDirect} onGoHome={goHome}/>}{name==="settings"&&<SettingsPage active={tab==="settings"&&!current} requestedGroup={settingsGroupRequest}/>}
          </TvTabActiveContext.Provider>
        </TvErrorBoundary>
      </div>)}
    </main>
    {current?.kind==="detail"&&<main key={page} className="tv-detail-route" data-tv-scroll-id={page}><TvErrorBoundary name="tv-detail" modal resetKeys={[page,tv.sourceKey]} onBack={back} onHome={()=>setStack([])}><DetailRoute key={contentKey(current.content)} content={current.content} sourceKey={tv.sourceKey} onSeason={switchSeason} onFavorite={actions.toggleFavorite} onBack={back} onMetadata={metadata} onPlay={playFromDetail}/></TvErrorBoundary></main>}
    {current?.kind === "player" && (
      <main className="w-full h-full">
        <TvErrorBoundary name="tv-player" modal resetKeys={[page, tv.sourceKey]} onBack={back} onHome={() => setStack([])}>
          <PlayerRoute
            key={contentKey(current.content)}
            content={current.content}
            sourceKey={tv.sourceKey}
            onSeason={switchSeason}
            preferDirect={Boolean(activeSource?.capabilities.playback.mp4 && !activeSource?.capabilities.playback.hls && !activeSource?.capabilities.playback.flv)}
            preferFlv={Boolean(activeSource?.capabilities.playback.flv && !activeSource?.capabilities.playback.hls && !activeSource?.capabilities.playback.mp4)}
            part={current.part}
            resumeSeconds={current.seconds}
            rate={playback.rate}
            quality={playback.quality}
            autoNext={playback.autoplayNext}
            skipIntroSecs={playback.skipIntroSecs}
            skipOutroSecs={playback.skipOutroSecs}
            onFavorite={actions.toggleFavorite}
            onProgress={actions.progress}
            onMetadata={metadata}
            onBack={back}
          />
        </TvErrorBoundary>
      </main>
    )}
    {globalNotice&&<div className="tv-notice" role="alert">{globalNotice}</div>}
    {tv.syncNotice&&<div className="tv-sync-toast" role="status">{tv.syncNotice}</div>}
    {sourceSwitcherOpen&&sourceSwitchAvailable&&<TvSourceSwitcher
      libraryActive={mediaActive} activeLibrary={activeLibrary} onLibrary={openLibrary} onSource={selectOrdinarySource}
      onClose={()=>setSourceSwitcherOpen(false)} onManage={()=>{setSourceSwitcherOpen(false);setSettingsGroupRequest(prev=>({group:"sources",seq:(prev?.seq??0)+1}));navigate("settings");}}/>}
    {deepLink&&<TvDeepLinkImportModal key={deepLink} input={deepLink} onClose={clearDeepLink}/>}
    {incomingHandoff&&(()=>{
      const payload=incomingHandoff.payload;
      const installedMatch=sourceState&&sourceState!=="unsupported"
        ? sourceState.sources.find(s=>s.id===payload.sourceId)??null
        : null;
      const isSourceInstalled=incomingHandoff.sourceInstalled||Boolean(installedMatch);
      const titleText=payload.title?.trim()||`${payload.kind==="post"?tr("common.posts"):tr("tv.details")} #${payload.id}`;
      const metaParts:string[]=[];
      if(payload.kind==="video"&&payload.ep&&payload.ep>0)metaParts.push(`E${Math.floor(payload.ep)}`);
      if(payload.positionSecs&&payload.positionSecs>0)metaParts.push(fmtTime(payload.positionSecs));
      const acceptHandoff=async()=>{
        if(handoffBusy)return;
        setHandoffErr("");
        if(activeSource?.id===payload.sourceId){
          clearIncomingHandoff();
          openHandoffRoute(payload,allowPlayback);
          return;
        }
        setHandoffBusy(true);
        pendingHandoffRef.current=payload;
        try{
          const next=await api.sourceActivate(payload.sourceId);
          notifySourceChanged(next);
          clearIncomingHandoff();
        }catch(e){
          pendingHandoffRef.current=null;
          setHandoffErr(formatUserError(e,N_("common.failed")));
        }finally{
          setHandoffBusy(false);
        }
      };
      return <TvModal
        id="tv-lan-handoff-incoming"
        title={tr("lan.handoffReceived",trDynamic(incomingHandoff.fromName))}
        compact
        onClose={()=>{if(!handoffBusy){setHandoffErr("");clearIncomingHandoff();}}}
      >
        <p className="tv-lan-handoff-target">{titleText}</p>
        {metaParts.length>0&&<p className="tv-lan-muted">{metaParts.join(" · ")}</p>}
        {!isSourceInstalled&&<p role="status" className="tv-lan-alert">{tr("lan.handoffSourceMissing")}</p>}
        {handoffErr&&<p role="alert" className="tv-lan-alert">{handoffErr}</p>}
        {isSourceInstalled?(
          <div className="tv-options tv-lan-modal-actions" data-tv-region="handoff-incoming-actions">
            <button
              className="tv-primary"
              data-tv-initial=""
              data-tv-focus="handoff-play-now"
              disabled={handoffBusy}
              onClick={()=>void acceptHandoff()}
            >
              {handoffBusy?tr("common.loadingPending"):tr("lan.handoffPlayNow")}
            </button>
            <button
              data-tv-focus="handoff-dismiss"
              disabled={handoffBusy}
              onClick={()=>{setHandoffErr("");clearIncomingHandoff();}}
            >
              {tr("lan.cancel")}
            </button>
          </div>
        ):(
          <div className="tv-options tv-lan-modal-actions" data-tv-region="handoff-missing-actions">
            <button
              className="tv-primary"
              data-tv-initial=""
              data-tv-focus="handoff-go-lan"
              onClick={()=>{
                setHandoffErr("");
                clearIncomingHandoff();
                setSettingsGroupRequest(prev=>({group:"sync",seq:(prev?.seq??0)+1}));
                navigate("settings");
              }}
            >
              {tr("lan.handoffGoReceiveSource")}
            </button>
            <button
              data-tv-focus="handoff-dismiss"
              onClick={()=>{setHandoffErr("");clearIncomingHandoff();}}
            >
              {tr("lan.cancel")}
            </button>
          </div>
        )}
      </TvModal>;
    })()}
    {lanCookieSyncOpen&&(
      <TvModal
        id="tv-lan-cookie-sync"
        title={tr("tv.receiveCookiesViaLan")}
        onClose={()=>setLanCookieSyncOpen(false)}
      >
        <TvLanInterconnect compact onImported={refreshSourceState}/>
      </TvModal>
    )}
    <TvLaunchLanguageBar suppressed={!needsSource || mediaActive || Boolean(current) || tab === "settings" || sourceSwitcherOpen || Boolean(deepLink) || Boolean(incomingHandoff) || lanCookieSyncOpen} />
    <TvSleepTimerNotice />
    <OledBurnInGuard
      enabled={playback.oledGuard}
      edition="tv"
      dimAfterMs={120_000}
      subscribeActivity={subscribeRemoteActivity}
      registerWakeInterceptor={registerOledWake}
    />
  </div></TvLanCookieSyncContext.Provider></TvSiteAccessContext.Provider>;
}
