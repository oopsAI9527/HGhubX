import { useState } from "react";
import type { PlaybackClock } from "./playbackClock";
import type { VideoHandle } from "./VideoSurface";

// 只重建当前文件的内核边界，重置原生回退次数，保留外层进度上报和全屏宿主。
export function useLibraryRetry(clock: PlaybackClock, initialStartTime?: number) {
  const [attempt, setAttempt] = useState({ key: 0, start: initialStartTime });
  function retry(player: VideoHandle) {
    const time = player.el()?.currentTime || clock.getSnapshot();
    setAttempt(previous => ({ key: previous.key + 1, start: time > 0 ? time : previous.start }));
  }
  return { ...attempt, retry };
}
