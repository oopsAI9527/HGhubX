import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useMemo } from "react";
import type { Chapter } from "../playback/native/tracks";

type Info = { local?: boolean; session?: string; resume: number; chapters: Chapter[]; sync: boolean };
type Report = { event: "start" | "progress" | "stop" | "ended"; time: number; paused: boolean };
const writes = new Map<string, Promise<void>>();

const active = new Map<() => void, string>();
const outstanding = new Map<Promise<void>, string>();

// A parent can disconnect before the player layout cleanup has queued its stop.
export async function drainProgress(session: string) {
  for (const [finish, owner] of active) if (owner === session) finish();
  const tasks = Array.from(outstanding).filter(([, owner]) => owner === session).map(([task]) => task);
  if (!tasks.length) return;
  let timeout: number | undefined;
  try {
    await Promise.race([
      Promise.all(tasks),
      new Promise<void>(resolve => { timeout = window.setTimeout(resolve, 5000); }),
    ]);
  } finally { window.clearTimeout(timeout); }
}

// A quick replay must not overtake the preceding stop for the same file.
export async function playbackInfo(id: string, session: string, local: boolean): Promise<Info> {
  await writes.get(id);
  const remote = await invoke<Info>("library_playback_info", { id }).catch(() => null);
  const resume = remote?.sync ? remote.resume : local
    ? await invoke<number | null>("library_local_resume", { session, id }).catch(() => null) : null;
  return { resume: resume ?? 0, chapters: remote?.chapters ?? [], sync: !!remote?.sync, session, local };
}

function reporter(id: string, info: Info) {
  let time = info.resume, duration = 0, running = false, paused = true, sent = 0;
  let awaitingResume = info.resume > 1;
  let pending: Report | undefined;
  const push = (event: Report["event"]) => {
    if (!info.sync && !info.local) return;
    sent = performance.now();
    const report = { event, time, paused };
    if (event === "progress" && pending) { Object.assign(pending, report); return; }
    pending = event === "progress" ? report : undefined;
    const task = (writes.get(id) ?? Promise.resolve()).then(async () => {
      if (pending === report) pending = undefined;
      if (info.local && report.time > 0) {
        await invoke("library_local_progress", { session: info.session, id,
          position: report.time, duration: duration || null }).catch(() => {});
      }
      if (info.sync) await invoke("library_report_playback", { id, ...report });
    }).catch(() => {});
    writes.set(id, task);
    if (info.session) outstanding.set(task, info.session);
    void task.then(() => {
      outstanding.delete(task);
      if (writes.get(id) === task) writes.delete(id);
    });
  };
  return {
    duration(value: number) { if (Number.isFinite(value) && value > 0) duration = value; },
    time(value: number) {
      if (!Number.isFinite(value) || value < 0) return;
      if (awaitingResume && value < 1) return;
      awaitingResume = false;
      const jumped = Math.abs(time - value) >= 5;
      time = value;
      if (running && (jumped || (!paused && performance.now() - sent > 15000))) push("progress");
    },
    play() {
      if (running && !paused) return;
      paused = false;
      push(running ? "progress" : "start");
      running = true;
    },
    pause() {
      if (!running || paused) return;
      paused = true;
      push("progress");
    },
    finish(ended = false) {
      if (!running) return;
      running = false;
      paused = true;
      if (ended && duration > 0) time = duration;
      push(ended ? "ended" : "stop");
    },
  };
}

export function useLibraryProgress(item: { id: string; info: Info }) {
  const current = useMemo(() => reporter(item.id, item.info), [item.id, item.info]);
  useLayoutEffect(() => {
    if (item.info.session && (item.info.sync || item.info.local)) active.set(current.finish, item.info.session);
    return () => {
      active.delete(current.finish);
      current.finish();
    };
  }, [current, item.info]);
  return current;
}

export type PlaybackInfo = Info;
