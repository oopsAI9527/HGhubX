export const HOLD_DELAY_MS = 280;
export const DOUBLE_TAP_MS = 230;
export const TAP_JUMP_SECS = 10;
export const HOLD_SPEED_STEPS = [1.5, 2, 2.5, 3, 4, 5] as const;
const HOLD_SPEED_NOTCH_PX = 28;
const SPEED_REVERSAL_SLOP_PX = 6;
const LOCK_APPROACH_PX = 22;
const LOCK_RETREAT_PX = 14;
const LOCK_APPROACH_SIDE_PX = 88;
const LOCK_ZONE_FRACTION = .36;
const LOCK_IN_ZONE_TRAVEL_PX = 15;
const LOCK_RELATIVE_LIFT_PX = 64;
const LOCK_DISARM_DROP_PX = 24;
export const SIDE_ZONE_FRACTION = 0.30;
export type GestureZone = "left" | "center" | "right";
export type MobileGestureCue =
  | { kind: "jump"; zone: "left" | "right"; seconds: number }
  | { kind: "fast"; rate: number; armed: boolean; canDecrease: boolean; canIncrease: boolean };
export type SpeedHold = {
  step: number;
  anchorX: number;
  extremeX: number;
  direction: -1 | 0 | 1;
  laneX: number;
  laneY: number;
  lowPoint: { x: number; y: number };
  approachingLock: boolean;
  armed: boolean;
  armedPeakY: number | null;
};

export type HoldRotation = 0 | 90;
export type HoldRect = { left: number; top: number; width: number; height: number };

/** Invert the CSS-rotated landscape stage; native landscape is already in player coordinates. */
export type HoldPoint = { x: number; y: number; width: number; height: number };

export function getHoldPoint(clientX: number, clientY: number, rect: HoldRect, rotation: HoldRotation = 0): HoldPoint {
  return rotation === 90
    ? { x: clientY - rect.top, y: rect.left + rect.width - clientX, width: rect.height, height: rect.width }
    : { x: clientX - rect.left, y: clientY - rect.top, width: rect.width, height: rect.height };
}

export function getGestureZone(x: number, width: number): GestureZone {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) return "center";
  const position = x / width;
  return position < SIDE_ZONE_FRACTION ? "left" : position > 1 - SIDE_ZONE_FRACTION ? "right" : "center";
}

export function clampGestureSeek(time: number, duration: number) {
  // The player treats the last 0.3s as an ended fallback; side taps must not directly trigger it.
  return Math.max(0, Math.min(duration - 0.4, time));
}

export function initialHoldSpeedStep(baseRate: number): number {
  if (!Number.isFinite(baseRate) || baseRate < 2) return 1;
  const faster = HOLD_SPEED_STEPS.findIndex((step) => step > baseRate);
  return faster >= 0 ? faster : HOLD_SPEED_STEPS.length - 1;
}

export function startSpeedHold(point: HoldPoint, step: number): SpeedHold {
  return {
    step,
    anchorX: point.x,
    extremeX: point.x,
    direction: 0,
    laneX: point.x,
    laneY: point.y,
    lowPoint: { x: point.x, y: point.y },
    approachingLock: false,
    armed: false,
    armedPeakY: null,
  };
}

type SpeedDetent = Pick<SpeedHold, "step" | "anchorX" | "extremeX" | "direction">;

function trackSpeedDetent(hold: SpeedDetent, x: number, maxStep: number, notchPx: number): SpeedDetent {
  let { anchorX, extremeX, direction } = hold;
  const fromExtreme = x - extremeX;
  // Small jitter keeps the current direction; a real turn counts from the peak, not the old detent.
  if (Math.abs(fromExtreme) >= SPEED_REVERSAL_SLOP_PX && Math.sign(fromExtreme) !== direction) {
    anchorX = extremeX;
    direction = fromExtreme > 0 ? 1 : -1;
  }
  if ((x - extremeX) * direction > 0) extremeX = x;
  const notches = Math.trunc((x - anchorX) / notchPx);
  const step = Math.max(0, Math.min(maxStep, hold.step + notches));
  const atEnd = direction === 1 && step === maxStep || direction === -1 && step === 0;
  return { step, anchorX: atEnd ? extremeX : anchorX + (step - hold.step) * notchPx, extremeX, direction };
}

export function moveSpeedHold(
  hold: SpeedHold,
  point: HoldPoint,
  maxStep: number,
  canTune: boolean,
  notchPx = HOLD_SPEED_NOTCH_PX,
): SpeedHold {
  const inBounds = point.width > 0 && point.height > 0 && point.x >= 0 && point.x <= point.width && point.y >= 0;
  const boundary = point.height * LOCK_ZONE_FRACTION;
  const inUpperZone = inBounds && point.y <= boundary;
  const lowPoint = point.y > hold.lowPoint.y ? { x: point.x, y: point.y } : hold.lowPoint;
  const upFromLow = lowPoint.y - point.y;
  const dxFromLow = Math.abs(point.x - lowPoint.x);
  // Top 36% lock zone stays active; lower-screen holds can also arm with a >= 64px
  // one-handed upward lift, while dropping >= 24px from peak cleanly disarms.
  const crossedUpFromBelow = lowPoint.y > boundary
    && upFromLow >= LOCK_APPROACH_PX
    && upFromLow >= dxFromLow * 0.6;
  const liftedInsideZone = upFromLow >= LOCK_IN_ZONE_TRAVEL_PX && upFromLow >= dxFromLow * 1.2;
  const liftedRelative = inBounds && upFromLow >= LOCK_RELATIVE_LIFT_PX && upFromLow >= dxFromLow * 0.9;
  const newlyArmed = (inUpperZone && (crossedUpFromBelow || liftedInsideZone)) || liftedRelative;
  const peakY = hold.armed ? Math.min(hold.armedPeakY ?? point.y, point.y) : null;
  const dropFromPeak = peakY !== null ? point.y - peakY : 0;
  const staysArmed = hold.armed && inBounds && (
    inUpperZone
    || (upFromLow >= LOCK_RELATIVE_LIFT_PX - LOCK_RETREAT_PX && dropFromPeak < LOCK_DISARM_DROP_PX)
  );
  const armed = staysArmed || (!hold.armed && newlyArmed);
  const armedPeakY = armed ? Math.min(peakY ?? point.y, point.y) : null;
  const dx = point.x - hold.laneX;
  const rise = hold.laneY - point.y;
  const approachingLock = armed || (!hold.armed && (hold.approachingLock
    ? rise >= LOCK_RETREAT_PX && Math.abs(dx) <= LOCK_APPROACH_SIDE_PX
    : rise >= LOCK_APPROACH_PX && rise >= Math.abs(dx) * 1.2));
  if (approachingLock) {
    // An upward approach freezes the selected rate but never changes the area's geometry.
    return hold.approachingLock && armed === hold.armed && armedPeakY === hold.armedPeakY && lowPoint === hold.lowPoint
      ? hold : { ...hold, lowPoint, approachingLock: true, armed, armedPeakY };
  }

  // A retreat cancels the lock and starts a fresh horizontal move.
  const tuning = hold.approachingLock
    ? { step: hold.step, anchorX: point.x, extremeX: point.x, direction: 0 as const }
    : canTune ? trackSpeedDetent(hold, point.x, maxStep, notchPx) : hold;
  const steer = hold.approachingLock || (Math.abs(dx) >= 12 && (rise <= 0 || Math.abs(dx) >= rise * .84));
  if (!steer && lowPoint === hold.lowPoint && tuning.step === hold.step && tuning.anchorX === hold.anchorX
    && tuning.extremeX === hold.extremeX && tuning.direction === hold.direction) return hold;
  return {
    ...tuning,
    laneX: steer ? point.x : hold.laneX,
    laneY: steer ? point.y : hold.laneY,
    // Re-anchor lowPoint on horizontal tuning strokes so grazing across the boundary never accumulates into a
    // false lock, while a deliberate straight upward lift after horizontal tuning measures from the turn point.
    lowPoint: steer ? { x: point.x, y: point.y } : lowPoint,
    approachingLock: false,
    armed: false,
    armedPeakY: null,
  };
}
