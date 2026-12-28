import { useEffect, useRef, useState, type ChangeEvent, type PointerEvent } from "react";

type Props = {
  time: number; duration: number; enabled?: boolean; resetKey?: string;
  onSeek: (time: number, input: string) => void;
  onInteraction?: (phase: string, input: string, target: number, pointerTarget?: number) => void;
};

/** Preview pointer movement locally; commit a single seek on release. Keyboard stays native. */
export function useSeekInput({ time, duration, enabled = true, resetKey, onSeek, onInteraction }: Props) {
  const [preview, setPreview] = useState<number | null>(null);
  const pointer = useRef<{ id: number; x: number; moved: boolean; target: number; el: HTMLInputElement; left: number; width: number } | null>(null);
  const latest = useRef({ onSeek, onInteraction }); latest.current = { onSeek, onInteraction };
  const seekable = enabled && Number.isFinite(duration) && duration > 0;
  const release = () => {
    const p = pointer.current; pointer.current = null;
    if (p?.el.hasPointerCapture(p.id)) p.el.releasePointerCapture(p.id);
  };
  const cancel = () => {
    const p = pointer.current;
    if (p) latest.current.onInteraction?.("cancel", p.moved ? "drag" : "click", p.target);
    release(); setPreview(null);
  };
  useEffect(() => { cancel(); }, [seekable, duration, resetKey]);
  useEffect(() => () => { release(); }, []);
  const targetForRect = (clientX: number, left: number, width: number) => (
    width ? Math.max(0, Math.min(1, (clientX - left) / width)) * duration : 0
  );
  const displayTime = preview ?? time;
  return {
    time: displayTime,
    scrubbing: preview !== null,
    inputProps: {
      disabled: !seekable, min: 0, max: seekable ? duration : 1, step: .01,
      value: Math.max(0, Math.min(displayTime, seekable ? duration : 0)),
      style: { touchAction: "none" },
      onPointerDown: (e: PointerEvent<HTMLInputElement>) => {
        if (!seekable || e.button !== 0 || pointer.current) return;
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        const rect = e.currentTarget.getBoundingClientRect();
        const target = targetForRect(e.clientX, rect.left, rect.width);
        pointer.current = { id: e.pointerId, x: e.clientX, moved: false, target, el: e.currentTarget, left: rect.left, width: rect.width };
        e.currentTarget.setPointerCapture(e.pointerId);
        setPreview(target);
        latest.current.onInteraction?.("down", "pointer", time, target);
        latest.current.onInteraction?.("change", "click", target);
      },
      onPointerMove: (e: PointerEvent<HTMLInputElement>) => {
        const p = pointer.current;
        if (!p || p.id !== e.pointerId) return;
        if (Math.abs(e.clientX - p.x) > 3) p.moved = true;
        p.target = targetForRect(e.clientX, p.left, p.width); setPreview(p.target);
        latest.current.onInteraction?.("change", p.moved ? "drag" : "click", p.target);
      },
      onPointerUp: (e: PointerEvent<HTMLInputElement>) => {
        const p = pointer.current;
        if (!p || p.id !== e.pointerId) return;
        const target = targetForRect(e.clientX, p.left, p.width), input = p.moved ? "drag" : "click";
        release(); setPreview(null);
        // Mouse focus is only needed during capture. Hand arrows back to the player
        // instead of leaving them on the range's 0.01s native keyboard step.
        if (e.pointerType === "mouse") p.el.blur();
        latest.current.onInteraction?.("up", input, target);
        if (seekable) latest.current.onSeek(target, input);
      },
      onPointerCancel: cancel,
      onLostPointerCapture: () => { if (pointer.current) cancel(); },
      onBlur: cancel,
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        if (!seekable || pointer.current) return;
        const target = Number(e.target.value);
        latest.current.onInteraction?.("change", "keyboard", target);
        latest.current.onSeek(target, "keyboard");
      },
    },
  };
}
