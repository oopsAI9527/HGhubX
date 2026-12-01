import { api } from "../api/api";
import { tr } from "../i18n";
import { copyText } from "../lib/clipboard";
import { useStore } from "../model/store";
import { IChevR, IInfo } from "./icons";
import { Button } from "./ios/controls";

const ISSUES_URL = "https://github.com/zxsos/HGhubX/issues";

export default function ProjectFeedbackButton() {
  const { toast } = useStore();

  const open = async () => {
    try {
      await api.openUrl(ISSUES_URL);
    } catch {
      try {
        await copyText(ISSUES_URL);
        toast(tr("链接已复制"), "ok");
      } catch {
        toast(tr("复制失败"), "info");
      }
    }
  };

  return (
    <Button onClick={() => void open()}
      className="w-full min-h-11 flex items-center gap-2 rounded-(--r-sm) bg-pc px-2.5 text-left text-on-pc pressable">
      <IInfo size={16} />
      <span className="min-w-0 flex-1 text-[13px] font-semibold">{tr("导入遇到问题？")}</span>
      <span className="shrink-0 text-[12px] font-semibold">GitHub Issues</span>
      <IChevR size={14} />
    </Button>
  );
}
