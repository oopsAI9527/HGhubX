export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5] as const;

export const QUICK_CYCLE_RATES = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5] as const;

export const DEFAULT_PLAYBACK_RATE = 1;

const ALLOWED_RATES: readonly number[] = PLAYBACK_RATES;

export function normalizePlaybackRate(raw: unknown, fallback = DEFAULT_PLAYBACK_RATE): number {
  const n = Number(raw);
  return ALLOWED_RATES.includes(n) ? n : fallback;
}

/** Step playback speed along the canonical rate scale, clamping at both ends. */
export function stepPlaybackRate(current: number, dir: -1 | 1): number {
  const exact = PLAYBACK_RATES.indexOf(current as (typeof PLAYBACK_RATES)[number]);
  if (exact >= 0) {
    return PLAYBACK_RATES[Math.max(0, Math.min(PLAYBACK_RATES.length - 1, exact + dir))];
  }
  if (dir > 0) {
    return PLAYBACK_RATES.find((rate) => rate > current) ?? PLAYBACK_RATES[PLAYBACK_RATES.length - 1];
  }
  for (let i = PLAYBACK_RATES.length - 1; i >= 0; i -= 1) {
    if (PLAYBACK_RATES[i] < current) return PLAYBACK_RATES[i];
  }
  return PLAYBACK_RATES[0];
}

/** Advance a quick-tap speed button through 1× → 5× and wrap back to 1×. */
export function nextQuickRate(current: number): number {
  return QUICK_CYCLE_RATES.find((rate) => rate > current) ?? QUICK_CYCLE_RATES[0];
}
