import { Channel } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { api, APP_VERSION, platform, type UpdateInfo } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { copyText } from "../../shared/lib/clipboard";
import { checkAppUpdate } from "../../shared/model/appUpdater";
import { useStore } from "../../shared/model/store";
import { IChevR, ILink, IRefresh } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Modal } from "../../shared/ui/ui";
import ReleaseNotes from "./ReleaseNotes";
import SettingsDisclosure from "./SettingsDisclosure";

export default function AppUpdateSettings({ available }: { available: UpdateInfo | null }) {
  const { toast } = useStore();
  const checking = useRef(false);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<UpdateInfo | null>(null);

  async function check() {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    try {
      const info = await checkAppUpdate();
      if (info.has_update) setSelected(info);
      else {
        setSelected(null);
        toast(tr("已是最新版本 v{0}", info.current), "ok");
      }
    } catch {
      toast(tr("检查更新失败"), "info");
    } finally {
      checking.current = false;
      setBusy(false);
    }
  }

  return <>
    <Button onClick={() => available?.has_update ? setSelected(available) : void check()} disabled={busy} className="ios-settings-row text-left pressable disabled:opacity-60">
      <span className="ios-setting-icon">{busy ? <Loader label={tr("正在检查更新")} className="size-4" /> : <IRefresh size={16} />}</span>
      <div className="flex-1">
        <div className="text-[14px] text-on">{available?.has_update ? tr("发现新版本") : tr("检查更新")}</div>
        <div className="text-[12px] text-mut">{busy ? tr("检查中…") : available?.has_update ? `v${available.latest}` : tr("当前版本 v{0}", APP_VERSION)}</div>
      </div>
      <IChevR size={15} className="text-mut" />
    </Button>
    {selected && <UpdateDialog key={selected.tag ?? selected.latest} info={selected} checking={busy}
      onRecheck={() => void check()} onClose={() => setSelected(null)} />}
  </>;
}

function UpdateDialog({ info, checking, onRecheck, onClose }: {
  info: UpdateInfo; checking: boolean; onRecheck: () => void; onClose: () => void;
}) {
  const { toast } = useStore();
  const [action, setAction] = useState<"download" | "browser" | null>(null);
  const [progress, setProgress] = useState<{ phase: string; percent: number | null } | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [cached, setCached] = useState(false);
  const [result, setResult] = useState("");
  const active = useRef(false);
  const canceled = useRef(false);
  const downloading = useRef(false);
  const tag = info.tag;
  const native = platform === "android" && typeof window.__HG_ANDROID__?.installCachedUpdate === "function"
    && Boolean(tag && !tag.includes("+") && info.asset?.size && info.asset.sha256);

  useEffect(() => () => {
    if (!downloading.current) return;
    canceled.current = true;
    void api.cancelAndroidUpdate().catch(() => {});
  }, []);

  function install() {
    let outcome = "failed";
    try { outcome = window.__HG_ANDROID__?.installCachedUpdate?.() ?? "failed"; } catch { /* show fallback */ }
    setResult(outcome);
    if (outcome === "missing" || outcome === "invalid_package") setCached(false);
  }

  async function startDownload() {
    if (active.current || !tag) return;
    if (cached) {
      install();
      return;
    }
    active.current = true;
    canceled.current = false;
    downloading.current = true;
    setResult("");
    setProgress(null);
    setAction("download");
    const onProgress = new Channel<{ phase: string; percent: number | null }>(setProgress);
    try {
      const downloaded = await api.downloadAndroidUpdate(tag, onProgress);
      if (!downloaded.ok) throw new Error("update not ready");
      if (!canceled.current) {
        setCached(true);
        install();
      }
    } catch {
      if (!canceled.current) setResult("download_failed");
    } finally {
      if (canceled.current) setResult("canceled");
      active.current = false;
      downloading.current = false;
      setCanceling(false);
      setAction(null);
    }
  }

  function cancelDownload() {
    if (canceled.current) return;
    canceled.current = true;
    setCanceling(true);
    void api.cancelAndroidUpdate().catch(() => {});
  }

  async function openRelease() {
    if (active.current) return;
    active.current = true;
    setAction("browser");
    try {
      await api.openUrl(info.url);
    } catch {
      await copyText(info.url)
        .then(() => toast(tr("下载地址已复制，可在浏览器粘贴打开"), "ok"))
        .catch(() => toast(tr("打开失败"), "info"));
    } finally {
      active.current = false;
      setAction(null);
    }
  }

  const message =
    result === "launched" ? tr("请在系统安装界面确认更新。")
    : result === "permission_requested" ? tr("请允许安装未知应用，返回后将打开系统安装界面。")
    : result === "canceled" ? tr("已取消下载。")
    : result === "download_failed" ? tr("更新包下载或校验失败，请重试。")
    : result ? tr("未能打开系统安装界面，请重试或前往下载。") : "";
  const progressLabel = canceling ? tr("正在取消…")
    : progress?.phase === "verifying" || progress?.phase === "ready" ? tr("正在校验更新包…")
    : tr("正在下载更新包…");

  return <Modal label={tr("发现新版本")} open onClose={() => { if (!action && !checking) onClose(); }} width={392}>
    <div className="p-5">
      <h2 className="text-[16px] font-bold text-on">{tr("发现新版本")}</h2>
      <p className="text-[12px] text-mut mt-1.5">
        v{info.current} → <b className="text-on">v{info.latest}</b>
        {info.published_at ? ` · ${info.published_at.slice(0, 10)}` : ""}
      </p>
      {!!info.notes && <ReleaseNotes notes={info.notes} />}
      {!info.asset && <p className="text-[13px] text-mut mt-3">{tr("此版本暂未提供适用于本机的安装包。")}</p>}
      {!!info.asset && (platform === "ios" || platform === "harmony") &&
        <p className="text-[13px] text-mut mt-3">{tr("安装包需自行签名后安装。")}</p>}
      {message && <p role="status" className="text-[13px] text-on mt-3">{message}</p>}
      {action === "download" && <div className="mt-3 text-[13px] text-on">
        <p role="status">{progressLabel}</p>
        <progress className="w-full mt-1" aria-label={tr("更新下载进度")} max={100} value={progress?.percent ?? undefined} />
      </div>}
      <div className="flex gap-2 mt-4">
        <Button variant="secondary" onClick={action === "download" ? cancelDownload : onClose}
          disabled={action === "browser" || canceling || checking} className="flex-1 min-h-11">
          {action === "download" ? tr("取消下载") : tr("稍后")}
        </Button>
        <Button variant="primary" onClick={() => void (native ? startDownload() : openRelease())}
          disabled={!!action || checking} className="flex-1 min-h-11 font-semibold">
          {action === "browser" ? tr("打开中…") : native ? (cached ? tr("安装已下载更新") : tr("下载并安装")) : tr("前往下载")}
        </Button>
      </div>
      <div className="mt-2.5">
        <SettingsDisclosure title={tr("下载地址")} icon={<ILink size={16} />}>{info.url}</SettingsDisclosure>
        {["download_failed", "failed", "missing", "invalid_package"].includes(result) && <div className="flex flex-wrap gap-2 mt-2">
          <Button variant="secondary" className="min-h-11 px-3" disabled={!!action || checking}
            onClick={() => void openRelease()}>{tr("前往下载")}</Button>
          <Button variant="secondary" className="min-h-11 px-3" disabled={!!action || checking} onClick={onRecheck}>{tr("检查更新")}</Button>
        </div>}
      </div>
    </div>
  </Modal>;
}
