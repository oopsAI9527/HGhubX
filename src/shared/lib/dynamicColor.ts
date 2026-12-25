import { useSyncExternalStore } from "react";
import { isTv } from "../../edition";
import { isAndroid, isHarmony } from "../api/api";
import { ensureAndroidMd3Styles } from "../diagnostics/runtimeDiagnostics";
import {
  ANDROID_UI_STYLES,
  DEFAULT_ANDROID_UI_STYLE,
  DEFAULT_DYNAMIC_COLOR_SPEC,
  DEFAULT_DYNAMIC_COLOR_STYLE,
  DYNAMIC_COLOR_SPECS,
  DYNAMIC_COLOR_STYLES,
  normalizeAndroidUiStyle,
  normalizeDynamicColorSpec,
  normalizeDynamicColorStyle,
  readAndroidUiStyle,
  readDynamicColorEnabled,
  readDynamicColorSpec,
  readDynamicColorStyle,
  STORAGE_KEYS,
  writeAndroidUiStyle,
  writeDynamicColorEnabled,
  writeDynamicColorSpec,
  writeDynamicColorStyle,
  type AndroidUiStyle,
  type DynamicColorSpec,
  type DynamicColorStyle,
} from "../storage/storage";

export {
  ANDROID_UI_STYLES,
  DEFAULT_ANDROID_UI_STYLE,
  DEFAULT_DYNAMIC_COLOR_SPEC,
  DEFAULT_DYNAMIC_COLOR_STYLE,
  DYNAMIC_COLOR_SPECS,
  DYNAMIC_COLOR_STYLES,
  type AndroidUiStyle,
  type DynamicColorSpec,
  type DynamicColorStyle,
};

export type DynamicColorTheme = "dark" | "light";

export type TonalPalette = Partial<Record<string, string>>;

export type SemanticScheme = Partial<Record<
  | "primary"
  | "onPrimary"
  | "primaryContainer"
  | "onPrimaryContainer"
  | "primaryFixed"
  | "primaryFixedDim"
  | "onPrimaryFixed"
  | "onPrimaryFixedVariant"
  | "secondary"
  | "onSecondary"
  | "secondaryContainer"
  | "onSecondaryContainer"
  | "secondaryFixed"
  | "secondaryFixedDim"
  | "onSecondaryFixed"
  | "onSecondaryFixedVariant"
  | "tertiary"
  | "onTertiary"
  | "tertiaryContainer"
  | "onTertiaryContainer"
  | "tertiaryFixed"
  | "tertiaryFixedDim"
  | "onTertiaryFixed"
  | "onTertiaryFixedVariant"
  | "background"
  | "onBackground"
  | "surface"
  | "surfaceVariant"
  | "surfaceDim"
  | "surfaceBright"
  | "surfaceContainerLowest"
  | "surfaceContainerLow"
  | "surfaceContainer"
  | "surfaceContainerHigh"
  | "surfaceContainerHighest"
  | "surfaceTint"
  | "onSurface"
  | "onSurfaceVariant"
  | "outline"
  | "outlineVariant"
  | "inverseSurface"
  | "inverseOnSurface"
  | "inversePrimary"
  | "error"
  | "onError"
  | "errorContainer"
  | "onErrorContainer"
  | "scrim"
  | "shadow",
  string
>>;

export type DynamicColorPalette = {
  supported: true;
  api?: number;
  seed?: string;
  accent1: TonalPalette;
  accent2: TonalPalette;
  accent3: TonalPalette;
  neutral1: TonalPalette;
  neutral2: TonalPalette;
  schemeDark?: SemanticScheme;
  schemeLight?: SemanticScheme;
};

export type DynamicColorSnapshot = {
  uiStyleSupported: boolean;
  uiStyle: AndroidUiStyle;
  supported: boolean;
  enabled: boolean;
  style: DynamicColorStyle;
  spec: DynamicColorSpec;
};

type McuModule = typeof import("@material/material-color-utilities");
type CachedMcuSchemes = {
  dark: SemanticScheme;
  light: SemanticScheme;
};

const MAX_MEMORY_MCU_SCHEMES = 24;
const mcuSchemeCache = new Map<string, CachedMcuSchemes>();
let mcuModule: McuModule | null = null;
let mcuLoadPromise: Promise<McuModule | null> | null = null;
let lastPersistedMcuKey = "";

const SPEC_TO_MCU_VERSION: Record<DynamicColorSpec, "2021" | "2025"> = {
  SPEC_2021: "2021",
  SPEC_2025: "2025",
};

function resolveMcuVariant(mcu: McuModule, style: DynamicColorStyle) {
  switch (style) {
    case "Neutral": return mcu.Variant.NEUTRAL;
    case "Vibrant": return mcu.Variant.VIBRANT;
    case "Expressive": return mcu.Variant.EXPRESSIVE;
    case "Rainbow": return mcu.Variant.RAINBOW;
    case "FruitSalad": return mcu.Variant.FRUIT_SALAD;
    case "Monochrome": return mcu.Variant.MONOCHROME;
    case "Fidelity": return mcu.Variant.FIDELITY;
    case "Content": return mcu.Variant.CONTENT;
    case "TonalSpot":
    default:
      return mcu.Variant.TONAL_SPOT;
  }
}

type Rgb = readonly [number, number, number];
type Oklab = readonly [number, number, number];

type AndroidDynamicColorBridge = {
  getDynamicColorPalette?: () => string;
};

type DynamicColorWindow = Window & {
  __HG_DYNAMIC_COLOR__?: unknown;
  __HG_ANDROID__?: AndroidDynamicColorBridge;
};

const DEFAULT_DARK_META_COLOR = "#07080b";
const DEFAULT_LIGHT_META_COLOR = "#f3f5f8";
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const POSTER_FLAG_DARK_BG: Rgb = [10, 12, 18];
const M3_DARK_ERROR: Rgb = [255, 180, 171];
const M3_DARK_ON_ERROR: Rgb = [105, 0, 5];
const M3_DARK_ERROR_CONTAINER: Rgb = [147, 0, 10];
const M3_DARK_ON_ERROR_CONTAINER: Rgb = [255, 218, 214];
const M3_LIGHT_ERROR: Rgb = [186, 26, 26];
const M3_LIGHT_ON_ERROR: Rgb = [255, 255, 255];
const M3_LIGHT_ERROR_CONTAINER: Rgb = [255, 218, 214];
const M3_LIGHT_ON_ERROR_CONTAINER: Rgb = [65, 0, 2];
const ROSE_LIKE_DARK_SEED: Rgb = [255, 118, 138];
const ROSE_LIKE_LIGHT_SEED: Rgb = [204, 36, 72];
const MD3_BASELINE_SEED_HEX = "#6750a4";
const MCU_CACHE_VERSION = 2;
const MD3_BASELINE_CACHE_KEY = `${MD3_BASELINE_SEED_HEX}:${DEFAULT_DYNAMIC_COLOR_STYLE}:${DEFAULT_DYNAMIC_COLOR_SPEC}:0:0`;

// Precomputed @material/material-color-utilities DynamicScheme output for the official MD3 baseline
// (#6750a4, TONAL_SPOT, SPEC_2025, contrastLevel: 0, platform: "phone") so Android baseline mode
// renders synchronously on frame 0 with zero flash and never loads the lazy `mcu` chunk.
const MD3_BASELINE_SCHEMES: CachedMcuSchemes = {
  dark: {
    primary: "#cdc0ec",
    onPrimary: "#443a5f",
    primaryContainer: "#574d72",
    onPrimaryContainer: "#e9deff",
    primaryFixed: "#ded0fe",
    primaryFixedDim: "#d0c3ef",
    onPrimaryFixed: "#3c3256",
    onPrimaryFixedVariant: "#594e74",
    secondary: "#cbc2db",
    onSecondary: "#433d51",
    secondaryContainer: "#3e384c",
    onSecondaryContainer: "#c4bbd4",
    secondaryFixed: "#e8def8",
    secondaryFixedDim: "#dad0ea",
    onSecondaryFixed: "#423c50",
    onSecondaryFixedVariant: "#5f586e",
    tertiary: "#ffcfef",
    onTertiary: "#69415f",
    tertiaryContainer: "#f4bfe3",
    onTertiaryContainer: "#5f3956",
    tertiaryFixed: "#f4bfe3",
    tertiaryFixedDim: "#e5b2d5",
    onTertiaryFixed: "#4a2642",
    onTertiaryFixedVariant: "#694260",
    background: "#0f0d12",
    onBackground: "#eae3ef",
    surface: "#0f0d12",
    surfaceVariant: "#27242d",
    surfaceDim: "#0f0d12",
    surfaceBright: "#2e2b34",
    surfaceContainerLowest: "#000000",
    surfaceContainerLow: "#141218",
    surfaceContainer: "#1b181f",
    surfaceContainerHigh: "#211e26",
    surfaceContainerHighest: "#27242d",
    surfaceTint: "#cdc0ec",
    onSurface: "#eae3ef",
    onSurfaceVariant: "#aea9b4",
    outline: "#78737e",
    outlineVariant: "#4a4650",
    inverseSurface: "#fdf7fe",
    inverseOnSurface: "#575459",
    inversePrimary: "#645980",
    error: "#f97386",
    onError: "#490013",
    errorContainer: "#871c34",
    onErrorContainer: "#ff97a3",
    scrim: "#000000",
    shadow: "#000000",
  },
  light: {
    primary: "#655789",
    onPrimary: "#fdf7ff",
    primaryContainer: "#d4c3fd",
    onPrimaryContainer: "#493c6c",
    primaryFixed: "#d4c3fd",
    primaryFixedDim: "#c6b6ee",
    onPrimaryFixed: "#352857",
    onPrimaryFixedVariant: "#524576",
    secondary: "#625c71",
    onSecondary: "#fdf7ff",
    secondaryContainer: "#e8def8",
    onSecondaryContainer: "#554f63",
    secondaryFixed: "#e8def8",
    secondaryFixedDim: "#dad0ea",
    onSecondaryFixed: "#423c50",
    onSecondaryFixedVariant: "#5f586e",
    tertiary: "#7b5270",
    onTertiary: "#fff7f9",
    tertiaryContainer: "#f4bfe3",
    onTertiaryContainer: "#5f3956",
    tertiaryFixed: "#f4bfe3",
    tertiaryFixedDim: "#e5b2d5",
    onTertiaryFixed: "#4a2642",
    onTertiaryFixedVariant: "#694260",
    background: "#fdf7fe",
    onBackground: "#34313a",
    surface: "#fdf7fe",
    surfaceVariant: "#e7e0ec",
    surfaceDim: "#ded8e4",
    surfaceBright: "#fdf7fe",
    surfaceContainerLowest: "#ffffff",
    surfaceContainerLow: "#f8f1fa",
    surfaceContainer: "#f2ecf5",
    surfaceContainerHigh: "#ece6f0",
    surfaceContainerHighest: "#e7e0ec",
    surfaceTint: "#655789",
    onSurface: "#34313a",
    onSurfaceVariant: "#615d68",
    outline: "#7d7983",
    outlineVariant: "#b5b0bb",
    inverseSurface: "#0f0d12",
    inverseOnSurface: "#a09ba1",
    inversePrimary: "#d4c3fd",
    error: "#a8364b",
    onError: "#fff7f7",
    errorContainer: "#f97386",
    onErrorContainer: "#6e0523",
    scrim: "#000000",
    shadow: "#000000",
  },
};

const MD3_BASELINE_PALETTE: DynamicColorPalette = {
  supported: true,
  seed: MD3_BASELINE_SEED_HEX,
  accent1: {},
  accent2: {},
  accent3: {},
  neutral1: {},
  neutral2: {},
};

const MD3_MOTION_VARS = {
  "--md3-ease-emphasized": "cubic-bezier(0.3, 0, 0, 1)",
  "--md3-ease-emphasized-decel": "cubic-bezier(0.05, 0.7, 0.1, 1)",
  "--md3-ease-emphasized-accel": "cubic-bezier(0.3, 0, 0.8, 0.15)",
  "--md3-ease-standard": "cubic-bezier(0.2, 0, 0, 1)",
} as const;

const MD3_DARK_ELEVATION_VARS = {
  "--md3-elev-1": "0 1px 3px 1px rgba(0, 0, 0, 0.30), 0 1px 2px rgba(0, 0, 0, 0.42)",
  "--md3-elev-2": "0 2px 6px 2px rgba(0, 0, 0, 0.32), 0 1px 2px rgba(0, 0, 0, 0.48)",
  "--md3-elev-3": "0 4px 12px 3px rgba(0, 0, 0, 0.38), 0 2px 4px rgba(0, 0, 0, 0.52)",
} as const;

const MD3_LIGHT_ELEVATION_VARS = {
  "--md3-elev-1": "0 1px 2px rgba(0, 0, 0, 0.14), 0 1px 3px 1px rgba(0, 0, 0, 0.08)",
  "--md3-elev-2": "0 1px 2px rgba(0, 0, 0, 0.18), 0 2px 6px 2px rgba(0, 0, 0, 0.10)",
  "--md3-elev-3": "0 4px 8px 3px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.22)",
} as const;

const DYNAMIC_COLOR_PROPS = [
  "--md-sys-color-primary",
  "--md-sys-color-on-primary",
  "--md-sys-color-primary-container",
  "--md-sys-color-on-primary-container",
  "--md-sys-color-primary-fixed",
  "--md-sys-color-primary-fixed-dim",
  "--md-sys-color-on-primary-fixed",
  "--md-sys-color-on-primary-fixed-variant",
  "--md-sys-color-secondary",
  "--md-sys-color-on-secondary",
  "--md-sys-color-secondary-container",
  "--md-sys-color-on-secondary-container",
  "--md-sys-color-secondary-fixed",
  "--md-sys-color-secondary-fixed-dim",
  "--md-sys-color-on-secondary-fixed",
  "--md-sys-color-on-secondary-fixed-variant",
  "--md-sys-color-tertiary",
  "--md-sys-color-on-tertiary",
  "--md-sys-color-tertiary-container",
  "--md-sys-color-on-tertiary-container",
  "--md-sys-color-tertiary-fixed",
  "--md-sys-color-tertiary-fixed-dim",
  "--md-sys-color-on-tertiary-fixed",
  "--md-sys-color-on-tertiary-fixed-variant",
  "--md-sys-color-error",
  "--md-sys-color-on-error",
  "--md-sys-color-error-container",
  "--md-sys-color-on-error-container",
  "--md-sys-color-background",
  "--md-sys-color-on-background",
  "--md-sys-color-surface",
  "--md-sys-color-on-surface",
  "--md-sys-color-surface-variant",
  "--md-sys-color-on-surface-variant",
  "--md-sys-color-surface-dim",
  "--md-sys-color-surface-bright",
  "--md-sys-color-surface-container-lowest",
  "--md-sys-color-surface-container-low",
  "--md-sys-color-surface-container",
  "--md-sys-color-surface-container-high",
  "--md-sys-color-surface-container-highest",
  "--md-sys-color-surface-tint",
  "--md-sys-color-outline",
  "--md-sys-color-outline-variant",
  "--md-sys-color-inverse-surface",
  "--md-sys-color-inverse-on-surface",
  "--md-sys-color-inverse-primary",
  "--md-sys-color-scrim",
  "--md-sys-color-shadow",
  "--p-canvas",
  "--p-bg",
  "--p-s1",
  "--p-s2",
  "--p-s3",
  "--p-s4",
  "--p-surface-dim",
  "--p-surface-bright",
  "--p-on",
  "--p-mut",
  "--p-dim",
  "--p-outline",
  "--p-outline-variant",
  "--p-primary",
  "--p-on-primary",
  "--p-accent",
  "--p-pc",
  "--p-on-pc",
  "--p-secondary",
  "--p-on-secondary",
  "--p-sec",
  "--p-on-sec",
  "--p-tertiary",
  "--p-on-tertiary",
  "--p-tc",
  "--p-on-tc",
  "--p-danger",
  "--p-on-danger",
  "--p-danger-c",
  "--p-on-danger-c",
  "--p-inv-surface",
  "--p-inv-on-surface",
  "--p-inv-primary",
  "--p-like",
  "--p-glow",
  "--p-hover",
  "--p-tint",
  "--md3-state-hover",
  "--md3-state-pressed",
  "--md3-state-primary-hover",
  "--md3-state-primary-pressed",
  "--md3-state-on-primary-pressed",
  "--md3-state-error-hover",
  "--md3-state-on-error-hover",
  "--md3-state-disabled-container",
  "--md3-state-disabled-content",
  "--md3-ease-emphasized",
  "--md3-ease-emphasized-decel",
  "--md3-ease-emphasized-accel",
  "--md3-ease-standard",
  "--md3-elev-1",
  "--md3-elev-2",
  "--md3-elev-3",
  "--ios-edge",
  "--ios-highlight",
  "--glass-bg",
  "--glass-bg-strong",
  "--ios-glass",
  "--ios-glass-solid",
  "--ios-selected",
  "--motion-ink",
  "--motion-on-ink",
  "--motion-paper",
  "--motion-paper-2",
  "--motion-accent",
  "--dyn-nav-bg",
  "--dyn-nav-drop-bg",
  "--dyn-nav-drop-border",
  "--dyn-nav-item",
  "--dyn-nav-item-active",
  "--dyn-nav-glow",
  "--dyn-video-canvas",
  "--dyn-video-bg",
  "--dyn-video-s1",
  "--dyn-video-s2",
  "--dyn-video-s3",
  "--dyn-video-s4",
  "--dyn-video-on",
  "--dyn-video-mut",
  "--dyn-video-dim",
  "--dyn-video-on-accent",
  "--dyn-video-pc",
  "--dyn-video-on-pc",
  "--dyn-video-sec",
  "--dyn-video-on-sec",
  "--dyn-video-edge",
  "--dyn-video-hover",
  "--dyn-video-tint",
  "--dyn-video-nav-bg",
  "--dyn-video-nav-bg-solid",
  "--dyn-video-nav-border",
  "--dyn-video-nav-drop-bg",
  "--dyn-video-nav-drop-border",
  "--dyn-video-nav-item",
  "--dyn-video-nav-item-active",
  "--dyn-video-nav-on",
  "--dyn-video-nav-mut",
  "--dyn-video-nav-glow",
  "--dyn-video-accent",
  "--dyn-video-accent-container",
  "--dyn-video-on-accent-container",
  "--dyn-video-accent-soft",
  "--dyn-video-accent-glow",
  "--dyn-video-accent-ring",
  "--dyn-video-tertiary",
  "--dyn-video-tertiary-border",
] as const;

type DynamicColorProp = (typeof DYNAMIC_COLOR_PROPS)[number];

function isTvEdition(): boolean {
  return isTv || (typeof document !== "undefined" && document.documentElement.dataset.appEdition === "tv");
}

export function isAndroidMd3Supported(): boolean {
  return !isTvEdition() && isAndroid && !isHarmony;
}

let currentPalette: DynamicColorPalette | null = null;
let currentPaletteSignature = "";
let currentUiStyle: AndroidUiStyle = readAndroidUiStyle();
let currentEnabled: boolean = readDynamicColorEnabled();
let currentStyle: DynamicColorStyle = readDynamicColorStyle();
let currentSpec: DynamicColorSpec = readDynamicColorSpec();
let lastAppliedSignature = "";
let lastResolvedTheme: DynamicColorTheme | null = null;
let initialized = false;
let snapshot: DynamicColorSnapshot = {
  uiStyleSupported: isAndroidMd3Supported(),
  uiStyle: currentUiStyle,
  supported: false,
  enabled: currentEnabled,
  style: currentStyle,
  spec: currentSpec,
};
const listeners = new Set<() => void>();
const md3EnabledListeners = new Set<() => void>();
let cachedMd3Enabled = isAndroidMd3Supported() && currentUiStyle === "md3";
const NOOP_UNSUBSCRIBE = () => {};

export function isAndroidMd3Enabled(): boolean {
  return isAndroidMd3Supported() && currentUiStyle === "md3";
}

function notifyMd3EnabledChange(): void {
  const next = isAndroidMd3Enabled();
  if (next === cachedMd3Enabled) return;
  cachedMd3Enabled = next;
  md3EnabledListeners.forEach((fn) => fn());
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseHex(raw: unknown): Rgb | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = /^#(?:[0-9a-f]{2})?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(trimmed);
  if (!match) return null;
  return [
    parseInt(match[1], 16),
    parseInt(match[2], 16),
    parseInt(match[3], 16),
  ];
}

function toHex([r, g, b]: Rgb): string {
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function rgba([r, g, b]: Rgb, alpha: number): string {
  const roundedAlpha = Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000;
  return `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${roundedAlpha})`;
}

function mixRgb(a: Rgb, b: Rgb, ratio: number): Rgb {
  const t = Math.max(0, Math.min(1, ratio));
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function srgbChannelToLinear(value: number): number {
  const s = clampByte(value) / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linearChannelToSrgb(x: number): number {
  const c = Math.max(0, Math.min(1, x));
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return clampByte(v * 255);
}

function relativeLuminance([r, g, b]: Rgb): number {
  return (
    0.2126 * srgbChannelToLinear(r)
    + 0.7152 * srgbChannelToLinear(g)
    + 0.0722 * srgbChannelToLinear(b)
  );
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function rgbToOklab([r, g, b]: Rgb): Oklab {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function oklabToLinearRgb(L: number, a: number, b: number): readonly [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function inLinearGamut([lr, lg, lb]: readonly [number, number, number]): boolean {
  const eps = 1e-6;
  return (
    lr >= -eps && lr <= 1 + eps
    && lg >= -eps && lg <= 1 + eps
    && lb >= -eps && lb <= 1 + eps
  );
}

/** Convert OKLab back to sRGB while preserving lightness L and hue, clamping chroma cleanly to gamut. */
function oklabToGamutRgb(L: number, a: number, b: number): Rgb {
  if (L <= 0) return BLACK;
  if (L >= 1) return WHITE;
  const direct = oklabToLinearRgb(L, a, b);
  if (inLinearGamut(direct)) {
    return [
      linearChannelToSrgb(direct[0]),
      linearChannelToSrgb(direct[1]),
      linearChannelToSrgb(direct[2]),
    ];
  }
  let low = 0;
  let high = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (low + high) / 2;
    if (inLinearGamut(oklabToLinearRgb(L, a * mid, b * mid))) {
      low = mid;
    } else {
      high = mid;
    }
  }
  const clipped = oklabToLinearRgb(L, a * low, b * low);
  return [
    linearChannelToSrgb(clipped[0]),
    linearChannelToSrgb(clipped[1]),
    linearChannelToSrgb(clipped[2]),
  ];
}

function minContrastAgainst(fg: Rgb, bgs: readonly Rgb[]): number {
  let min = Infinity;
  for (const bg of bgs) {
    const ratio = contrastRatio(fg, bg);
    if (ratio < min) min = ratio;
  }
  return min;
}

/**
 * Adjust foreground contrast against one or more backgrounds by shifting perceptual OKLab
 * lightness while retaining hue and maximum in-gamut chroma (avoids sRGB desaturation).
 * Leaves inputs untouched when they already satisfy `minRatio`.
 */
function ensureContrastMultiple(
  fg: Rgb,
  bgs: readonly Rgb[],
  minRatio: number,
  towardLight: boolean,
): Rgb {
  if (minContrastAgainst(fg, bgs) >= minRatio) return fg;
  const preferredTarget = towardLight ? WHITE : BLACK;
  const altTarget = towardLight ? BLACK : WHITE;
  const preferredMin = minContrastAgainst(preferredTarget, bgs);
  const altMin = minContrastAgainst(altTarget, bgs);
  const useLightTarget = preferredMin >= minRatio ? towardLight : (altMin > preferredMin ? !towardLight : towardLight);
  const target = useLightTarget ? WHITE : BLACK;
  if (minContrastAgainst(target, bgs) < minRatio) {
    return preferredMin >= altMin ? preferredTarget : altTarget;
  }

  const [L0, a0, b0] = rgbToOklab(fg);
  const targetL = useLightTarget ? 1 : 0;
  let low = 0;
  let high = 1;
  let best: Rgb = target;
  for (let i = 0; i < 16; i++) {
    const mid = (low + high) / 2;
    const candidate = oklabToGamutRgb(L0 + (targetL - L0) * mid, a0, b0);
    if (minContrastAgainst(candidate, bgs) >= minRatio) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return minContrastAgainst(best, bgs) >= minRatio ? best : target;
}

function ensureContrast(fg: Rgb, bg: Rgb, minRatio: number, towardLight: boolean): Rgb {
  return ensureContrastMultiple(fg, [bg], minRatio, towardLight);
}

/**
 * Harmonize the semantic rose-red like color slightly toward the wallpaper primary hue in OKLab
 * (capped at 8 deg and weighted by primary chroma so monochrome stays neutral rose-red),
 * preserving unmistakable rose-red identity across dark and light modes with WCAG >= 4.8:1.
 */
function harmonizeRoseLike(
  seed: Rgb,
  primary: Rgb,
  surfaces: readonly Rgb[],
  towardLight: boolean,
): Rgb {
  const [sL, sA, sB] = rgbToOklab(seed);
  const sC = Math.hypot(sA, sB);
  const sH = Math.atan2(sB, sA);
  const [, pA, pB] = rgbToOklab(primary);
  const pC = Math.hypot(pA, pB);
  const chromaWeight = Math.min(1, pC / 0.05);
  let diff = Math.atan2(pB, pA) - sH;
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff < -Math.PI) diff += 2 * Math.PI;
  const maxShift = (8 * Math.PI) / 180;
  const shift = Math.max(-maxShift, Math.min(maxShift, diff * 0.2)) * chromaWeight;
  const nextH = sH + shift;
  const harmonized = oklabToGamutRgb(sL, sC * Math.cos(nextH), sC * Math.sin(nextH));
  return ensureContrastMultiple(harmonized, surfaces, 4.8, towardLight);
}

function sanitizeTonalPalette(raw: unknown): TonalPalette | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: TonalPalette = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseHex(value);
    if (parsed) {
      out[key] = toHex(parsed);
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

function sanitizeSemanticScheme(raw: unknown): SemanticScheme | undefined {
  const cleaned = sanitizeTonalPalette(raw);
  return cleaned ? (cleaned as SemanticScheme) : undefined;
}

function parsePalette(raw: unknown): DynamicColorPalette | null {
  let payload: unknown = raw;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  if (obj.supported !== true) return null;
  const accent1 = sanitizeTonalPalette(obj.accent1);
  const neutral1 = sanitizeTonalPalette(obj.neutral1);
  if (!accent1 || !neutral1) return null;
  if (!accent1["200"] || !accent1["600"] || !neutral1["50"] || !neutral1["900"]) return null;
  const accent2 = sanitizeTonalPalette(obj.accent2) ?? accent1;
  const accent3 = sanitizeTonalPalette(obj.accent3) ?? accent2;
  const neutral2 = sanitizeTonalPalette(obj.neutral2) ?? neutral1;
  const seed = parseHex(obj.seed);
  const schemeDark = sanitizeSemanticScheme(obj.schemeDark);
  const schemeLight = sanitizeSemanticScheme(obj.schemeLight);
  return {
    supported: true,
    api: typeof obj.api === "number" ? obj.api : undefined,
    ...(seed ? { seed: toHex(seed) } : {}),
    accent1,
    accent2,
    accent3,
    neutral1,
    neutral2,
    ...(schemeDark ? { schemeDark } : {}),
    ...(schemeLight ? { schemeLight } : {}),
  };
}

function extractSeedRgb(palette: DynamicColorPalette): Rgb | null {
  return (
    parseHex(palette.seed)
    ?? parseHex(palette.accent1["500"])
    ?? parseHex(palette.accent1["400"])
    ?? parseHex(palette.accent1["600"])
    ?? parseHex(palette.accent1["200"])
  );
}

function inferNativeContrastLevel(scheme: SemanticScheme | undefined): 0 | 0.5 | 1 {
  if (!scheme) return 0;
  const surface = parseHex(scheme.surface);
  const onSurface = parseHex(scheme.onSurface);
  const primary = parseHex(scheme.primary);
  const onPrimary = parseHex(scheme.onPrimary);
  const onSurfaceVariant = parseHex(scheme.onSurfaceVariant);
  const outline = parseHex(scheme.outline);

  const osRatio = surface && onSurface ? contrastRatio(onSurface, surface) : 0;
  const pRatio = primary && onPrimary ? contrastRatio(primary, onPrimary) : 0;
  const osvRatio = surface && onSurfaceVariant ? contrastRatio(onSurfaceVariant, surface) : 0;
  const outRatio = surface && outline ? contrastRatio(outline, surface) : 0;

  if (
    pRatio >= 13.0
    || osvRatio >= 14.2
    || outRatio >= 9.2
    || (osRatio >= 19.2 && pRatio >= 10.5)
  ) {
    return 1;
  }
  if (osRatio >= 17.2 || pRatio >= 8.8 || outRatio >= 6.0) {
    return 0.5;
  }
  return 0;
}

function mergeNativeSemanticScheme(
  base: SemanticScheme | undefined,
  native: SemanticScheme,
): SemanticScheme {
  const merged: SemanticScheme = { ...(base ?? {}), ...native };
  if (native.surface) merged.background = native.surface;
  if (native.onSurface) merged.onBackground = native.onSurface;
  if (native.primary) merged.surfaceTint = native.primary;
  return merged;
}

function buildMcuSemanticScheme(
  mcu: McuModule,
  seed: Rgb,
  isDark: boolean,
  style: DynamicColorStyle,
  spec: DynamicColorSpec,
  contrastLevel: number = 0,
): SemanticScheme {
  const sourceColorHct = mcu.Hct.fromInt(mcu.argbFromRgb(clampByte(seed[0]), clampByte(seed[1]), clampByte(seed[2])));
  const scheme = new mcu.DynamicScheme({
    sourceColorHct,
    variant: resolveMcuVariant(mcu, style),
    contrastLevel,
    isDark,
    specVersion: SPEC_TO_MCU_VERSION[spec],
    platform: "phone",
  });
  const hex = mcu.hexFromArgb;
  return {
    primary: hex(scheme.primary),
    onPrimary: hex(scheme.onPrimary),
    primaryContainer: hex(scheme.primaryContainer),
    onPrimaryContainer: hex(scheme.onPrimaryContainer),
    primaryFixed: hex(scheme.primaryFixed),
    primaryFixedDim: hex(scheme.primaryFixedDim),
    onPrimaryFixed: hex(scheme.onPrimaryFixed),
    onPrimaryFixedVariant: hex(scheme.onPrimaryFixedVariant),
    secondary: hex(scheme.secondary),
    onSecondary: hex(scheme.onSecondary),
    secondaryContainer: hex(scheme.secondaryContainer),
    onSecondaryContainer: hex(scheme.onSecondaryContainer),
    secondaryFixed: hex(scheme.secondaryFixed),
    secondaryFixedDim: hex(scheme.secondaryFixedDim),
    onSecondaryFixed: hex(scheme.onSecondaryFixed),
    onSecondaryFixedVariant: hex(scheme.onSecondaryFixedVariant),
    tertiary: hex(scheme.tertiary),
    onTertiary: hex(scheme.onTertiary),
    tertiaryContainer: hex(scheme.tertiaryContainer),
    onTertiaryContainer: hex(scheme.onTertiaryContainer),
    tertiaryFixed: hex(scheme.tertiaryFixed),
    tertiaryFixedDim: hex(scheme.tertiaryFixedDim),
    onTertiaryFixed: hex(scheme.onTertiaryFixed),
    onTertiaryFixedVariant: hex(scheme.onTertiaryFixedVariant),
    background: hex(scheme.background),
    onBackground: hex(scheme.onBackground),
    surface: hex(scheme.surface),
    surfaceVariant: hex(scheme.surfaceVariant),
    surfaceDim: hex(scheme.surfaceDim),
    surfaceBright: hex(scheme.surfaceBright),
    surfaceContainerLowest: hex(scheme.surfaceContainerLowest),
    surfaceContainerLow: hex(scheme.surfaceContainerLow),
    surfaceContainer: hex(scheme.surfaceContainer),
    surfaceContainerHigh: hex(scheme.surfaceContainerHigh),
    surfaceContainerHighest: hex(scheme.surfaceContainerHighest),
    surfaceTint: hex(scheme.surfaceTint),
    onSurface: hex(scheme.onSurface),
    onSurfaceVariant: hex(scheme.onSurfaceVariant),
    outline: hex(scheme.outline),
    outlineVariant: hex(scheme.outlineVariant),
    inverseSurface: hex(scheme.inverseSurface),
    inverseOnSurface: hex(scheme.inverseOnSurface),
    inversePrimary: hex(scheme.inversePrimary),
    error: hex(scheme.error),
    onError: hex(scheme.onError),
    errorContainer: hex(scheme.errorContainer),
    onErrorContainer: hex(scheme.onErrorContainer),
    scrim: hex(scheme.scrim),
    shadow: hex(scheme.shadow),
  };
}

function mcuCacheKeyFor(
  seed: Rgb,
  style: DynamicColorStyle,
  spec: DynamicColorSpec,
  darkContrast: 0 | 0.5 | 1,
  lightContrast: 0 | 0.5 | 1,
): string {
  return `${toHex(seed)}:${style}:${spec}:${darkContrast}:${lightContrast}`;
}

function cacheMcuSchemesInMemory(cacheKey: string, schemes: CachedMcuSchemes): void {
  if (mcuSchemeCache.has(cacheKey)) mcuSchemeCache.delete(cacheKey);
  mcuSchemeCache.set(cacheKey, schemes);
  if (mcuSchemeCache.size > MAX_MEMORY_MCU_SCHEMES) {
    const oldest = mcuSchemeCache.keys().next().value;
    if (oldest !== undefined) mcuSchemeCache.delete(oldest);
  }
}

function readCachedMcuSchemes(cacheKey: string): CachedMcuSchemes | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(STORAGE_KEYS.dynamicColorCache);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { version?: unknown; key?: unknown; dark?: unknown; light?: unknown } | null;
    if (!parsed || parsed.version !== MCU_CACHE_VERSION || parsed.key !== cacheKey) return null;
    const dark = sanitizeSemanticScheme(parsed.dark);
    const light = sanitizeSemanticScheme(parsed.light);
    if (
      !dark?.primary || !dark?.surface || !dark?.primaryFixed
      || !light?.primary || !light?.surface || !light?.primaryFixed
    ) {
      return null;
    }
    lastPersistedMcuKey = cacheKey;
    return { dark, light };
  } catch {
    return null;
  }
}

function writeCachedMcuSchemes(cacheKey: string, schemes: CachedMcuSchemes): void {
  if (lastPersistedMcuKey === cacheKey) return;
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      STORAGE_KEYS.dynamicColorCache,
      JSON.stringify({ version: MCU_CACHE_VERSION, key: cacheKey, dark: schemes.dark, light: schemes.light }),
    );
    lastPersistedMcuKey = cacheKey;
  } catch { /* 存储受限时退回内存缓存 */ }
}

function resolveMcuSchemesSync(
  seed: Rgb,
  style: DynamicColorStyle,
  spec: DynamicColorSpec,
  darkContrast: 0 | 0.5 | 1,
  lightContrast: 0 | 0.5 | 1,
  persistCache = false,
): CachedMcuSchemes | null {
  const cacheKey = mcuCacheKeyFor(seed, style, spec, darkContrast, lightContrast);
  if (cacheKey === MD3_BASELINE_CACHE_KEY) {
    return MD3_BASELINE_SCHEMES;
  }
  const mem = mcuSchemeCache.get(cacheKey);
  if (mem) {
    if (persistCache) writeCachedMcuSchemes(cacheKey, mem);
    return mem;
  }
  const stored = readCachedMcuSchemes(cacheKey);
  if (stored) {
    cacheMcuSchemesInMemory(cacheKey, stored);
    return stored;
  }
  if (!mcuModule) return null;
  const computed: CachedMcuSchemes = {
    dark: buildMcuSemanticScheme(mcuModule, seed, true, style, spec, darkContrast),
    light: buildMcuSemanticScheme(mcuModule, seed, false, style, spec, lightContrast),
  };
  cacheMcuSchemesInMemory(cacheKey, computed);
  if (persistCache) writeCachedMcuSchemes(cacheKey, computed);
  return computed;
}

function loadMcuModule(): Promise<McuModule | null> {
  if (isTv || !isAndroidMd3Enabled()) return Promise.resolve(null);
  if (mcuModule) return Promise.resolve(mcuModule);
  if (!mcuLoadPromise) {
    mcuLoadPromise = import("@material/material-color-utilities")
      .then((mod) => {
        mcuModule = mod;
        return mod;
      })
      .catch(() => {
        mcuLoadPromise = null;
        return null;
      });
  }
  return mcuLoadPromise;
}

function scheduleMcuHydration(): void {
  if (isTv || !isAndroidMd3Enabled()) return;
  void loadMcuModule().then((mod) => {
    if (!mod || !isAndroidMd3Enabled() || !currentEnabled || !currentPalette) return;
    applyDynamicColor(currentDomTheme());
  });
}

function pickTone(group: TonalPalette, stop: string, fallback: Rgb): Rgb {
  return parseHex(group[stop]) ?? fallback;
}

function pickScheme(scheme: SemanticScheme | undefined, role: keyof SemanticScheme, fallback: Rgb): Rgb {
  return (scheme ? parseHex(scheme[role]) : null) ?? fallback;
}

export function computeDynamicColorTokens(
  palette: DynamicColorPalette,
  theme: DynamicColorTheme,
  options?: { style?: DynamicColorStyle; spec?: DynamicColorSpec },
): { vars: Record<DynamicColorProp, string>; themeColor: string } {
  const style = normalizeDynamicColorStyle(options?.style ?? DEFAULT_DYNAMIC_COLOR_STYLE);
  const spec = normalizeDynamicColorSpec(options?.spec ?? DEFAULT_DYNAMIC_COLOR_SPEC);
  const seed = extractSeedRgb(palette);
  const darkContrast = inferNativeContrastLevel(palette.schemeDark ?? palette.schemeLight);
  const lightContrast = inferNativeContrastLevel(palette.schemeLight ?? palette.schemeDark);
  const mcuSchemes = seed
    ? resolveMcuSchemesSync(seed, style, spec, darkContrast, lightContrast, false)
    : null;
  return computeDynamicColorTokensWithSchemes(palette, theme, style, spec, mcuSchemes);
}

function computeDynamicColorTokensWithSchemes(
  palette: DynamicColorPalette,
  theme: DynamicColorTheme,
  style: DynamicColorStyle,
  spec: DynamicColorSpec,
  mcuSchemes: CachedMcuSchemes | null,
): { vars: Record<DynamicColorProp, string>; themeColor: string } {
  const { accent1, accent2, accent3, neutral1, neutral2 } = palette;
  const useNativeScheme = style === DEFAULT_DYNAMIC_COLOR_STYLE && spec === DEFAULT_DYNAMIC_COLOR_SPEC;
  const mcuDark = mcuSchemes?.dark;
  const mcuLight = mcuSchemes?.light;
  const schemeDark = useNativeScheme && palette.schemeDark
    ? mergeNativeSemanticScheme(mcuDark, palette.schemeDark)
    : (mcuDark ?? palette.schemeDark);
  const schemeLight = useNativeScheme && palette.schemeLight
    ? mergeNativeSemanticScheme(mcuLight, palette.schemeLight)
    : (mcuLight ?? palette.schemeLight);

  const a1_10 = pickTone(accent1, "10", [247, 250, 255]);
  const a1_50 = pickTone(accent1, "50", [235, 243, 255]);
  const a1_100 = pickTone(accent1, "100", [211, 227, 253]);
  const a1_200 = pickTone(accent1, "200", [168, 199, 250]);
  const a1_600 = pickTone(accent1, "600", [11, 87, 208]);
  const a1_700 = pickTone(accent1, "700", [8, 66, 160]);
  const a1_800 = pickTone(accent1, "800", [6, 46, 111]);
  const a1_900 = pickTone(accent1, "900", [4, 30, 73]);

  const a2_100 = pickTone(accent2, "100", a1_100);
  const a2_200 = pickTone(accent2, "200", a1_200);
  const a2_600 = pickTone(accent2, "600", a1_600);
  const a2_700 = pickTone(accent2, "700", a1_700);
  const a2_800 = pickTone(accent2, "800", a1_800);
  const a2_900 = pickTone(accent2, "900", a1_900);

  const a3_100 = pickTone(accent3, "100", a1_100);
  const a3_200 = pickTone(accent3, "200", a1_200);
  const a3_600 = pickTone(accent3, "600", a1_600);
  const a3_700 = pickTone(accent3, "700", a1_700);
  const a3_800 = pickTone(accent3, "800", a1_800);
  const a3_900 = pickTone(accent3, "900", a1_900);

  const n1_0 = pickTone(neutral1, "0", WHITE);
  const n1_10 = pickTone(neutral1, "10", [251, 251, 251]);
  const n1_50 = pickTone(neutral1, "50", [242, 242, 242]);
  const n1_100 = pickTone(neutral1, "100", [227, 227, 227]);
  const n1_200 = pickTone(neutral1, "200", [199, 199, 199]);
  const n1_700 = pickTone(neutral1, "700", [71, 71, 71]);
  const n1_800 = pickTone(neutral1, "800", [48, 48, 48]);
  const n1_900 = pickTone(neutral1, "900", [27, 27, 27]);
  const n1_1000 = pickTone(neutral1, "1000", BLACK);

  const n2_50 = pickTone(neutral2, "50", n1_50);
  const n2_100 = pickTone(neutral2, "100", n1_100);
  const n2_200 = pickTone(neutral2, "200", n1_200);
  const n2_300 = pickTone(neutral2, "300", [168, 171, 171]);
  const n2_600 = pickTone(neutral2, "600", [94, 94, 94]);
  const n2_500 = pickTone(neutral2, "500", mixRgb(n2_300, n2_600, 0.45));
  const n2_700 = pickTone(neutral2, "700", n1_700);
  const n2_800 = pickTone(neutral2, "800", n1_800);

  // Always-dark M3 Monet tokens (prefer API 34+ schemeDark) shared by dark mode and dark video/camera/seated surfaces.
  const darkSurfaceLowest = pickScheme(
    schemeDark,
    "surfaceContainerLowest",
    mixRgb(mixRgb(n1_1000, n1_900, 0.56), a1_900, 0.08),
  );
  const darkBg = pickScheme(schemeDark, "surface", mixRgb(n1_900, a1_900, 0.10));
  const darkS1 = pickScheme(
    schemeDark,
    "surfaceContainerLow",
    mixRgb(mixRgb(n1_900, n1_800, 0.42), a1_800, 0.12),
  );
  const darkS2 = pickScheme(
    schemeDark,
    "surfaceContainer",
    mixRgb(mixRgb(n1_900, n1_800, 0.72), a1_700, 0.12),
  );
  const darkS3 = pickScheme(schemeDark, "surfaceContainerHigh", mixRgb(n1_800, a2_800, 0.16));
  const darkS4 = pickScheme(
    schemeDark,
    "surfaceContainerHighest",
    mixRgb(mixRgb(n1_800, n1_700, 0.58), a2_700, 0.12),
  );
  const darkSurfaceDim = pickScheme(schemeDark, "surfaceDim", mixRgb(darkSurfaceLowest, darkBg, 0.5));
  const darkSurfaceBright = pickScheme(schemeDark, "surfaceBright", mixRgb(darkS4, n1_700, 0.25));
  const darkSurfaceVariant = pickScheme(schemeDark, "surfaceVariant", darkS4);
  const darkSurfaces: readonly Rgb[] = [darkBg, darkS1, darkS2, darkS3, darkS4];
  const darkOn = ensureContrastMultiple(pickScheme(schemeDark, "onSurface", n1_50), darkSurfaces, 10.0, true);
  const darkMut = ensureContrastMultiple(pickScheme(schemeDark, "onSurfaceVariant", n2_200), darkSurfaces, 5.2, true);
  const darkOutline = ensureContrastMultiple(
    pickScheme(schemeDark, "outline", n2_500),
    darkSurfaces,
    3.1,
    true,
  );
  const darkOutlineVariant = pickScheme(schemeDark, "outlineVariant", n2_700);
  const darkDimSeed = schemeDark?.outline
    ? mixRgb(pickScheme(schemeDark, "onSurfaceVariant", n2_200), darkOutline, 0.35)
    : n2_300;
  const darkDim = ensureContrastMultiple(darkDimSeed, darkSurfaces, 4.6, true);
  const darkPrimary = ensureContrastMultiple(pickScheme(schemeDark, "primary", a1_200), [darkBg, darkS1], 6.0, true);
  const darkOnPrimary = ensureContrast(
    pickScheme(schemeDark, "onPrimary", a1_800),
    darkPrimary,
    7.0,
    relativeLuminance(darkPrimary) < 0.18,
  );
  const darkAccent = ensureContrastMultiple(pickScheme(schemeDark, "primary", a1_200), darkSurfaces, 4.8, true);
  const darkPc = pickScheme(schemeDark, "primaryContainer", mixRgb(a1_700, darkBg, 0.12));
  const darkOnPc = ensureContrast(
    pickScheme(schemeDark, "onPrimaryContainer", a1_100),
    darkPc,
    7.0,
    relativeLuminance(darkPc) < 0.18,
  );
  const darkSecondary = ensureContrastMultiple(
    pickScheme(schemeDark, "secondary", a2_200),
    darkSurfaces,
    4.8,
    true,
  );
  const darkOnSecondary = ensureContrast(
    pickScheme(schemeDark, "onSecondary", a2_800),
    darkSecondary,
    7.0,
    relativeLuminance(darkSecondary) < 0.18,
  );
  const darkSec = pickScheme(schemeDark, "secondaryContainer", mixRgb(a2_700, n2_800, 0.28));
  const darkOnSec = ensureContrast(
    pickScheme(schemeDark, "onSecondaryContainer", a2_100),
    darkSec,
    7.0,
    relativeLuminance(darkSec) < 0.18,
  );
  const darkTertiary = ensureContrastMultiple(
    pickScheme(schemeDark, "tertiary", a3_200),
    [darkBg, darkS1, darkS2, darkS3, POSTER_FLAG_DARK_BG],
    5.5,
    true,
  );
  const darkOnTertiary = ensureContrast(
    pickScheme(schemeDark, "onTertiary", a3_800),
    darkTertiary,
    7.0,
    relativeLuminance(darkTertiary) < 0.18,
  );
  const darkTc = pickScheme(schemeDark, "tertiaryContainer", a3_700);
  const darkOnTc = ensureContrast(
    pickScheme(schemeDark, "onTertiaryContainer", a3_100),
    darkTc,
    7.0,
    relativeLuminance(darkTc) < 0.18,
  );
  const darkDanger = ensureContrastMultiple(
    pickScheme(schemeDark, "error", M3_DARK_ERROR),
    darkSurfaces,
    4.8,
    true,
  );
  const darkOnDanger = ensureContrast(
    pickScheme(schemeDark, "onError", M3_DARK_ON_ERROR),
    darkDanger,
    7.0,
    relativeLuminance(darkDanger) < 0.18,
  );
  const darkDangerC = pickScheme(schemeDark, "errorContainer", M3_DARK_ERROR_CONTAINER);
  const darkOnDangerC = ensureContrast(
    pickScheme(schemeDark, "onErrorContainer", M3_DARK_ON_ERROR_CONTAINER),
    darkDangerC,
    7.0,
    relativeLuminance(darkDangerC) < 0.18,
  );
  const darkInvSurface = pickScheme(
    schemeDark,
    "inverseSurface",
    pickScheme(schemeLight, "surfaceContainerHighest", n1_100),
  );
  const darkInvOnSurface = ensureContrast(
    pickScheme(schemeDark, "inverseOnSurface", pickScheme(schemeDark, "surfaceContainerLow", n1_800)),
    darkInvSurface,
    7.0,
    relativeLuminance(darkInvSurface) < 0.18,
  );
  const darkInvPrimary = ensureContrast(
    pickScheme(schemeDark, "inversePrimary", pickScheme(schemeLight, "primary", a1_600)),
    darkInvSurface,
    4.8,
    relativeLuminance(darkInvSurface) < 0.18,
  );
  const darkLike = harmonizeRoseLike(ROSE_LIKE_DARK_SEED, darkPrimary, darkSurfaces, true);
  const darkEdge = rgba(darkOutlineVariant, 0.56);

  const primaryFixed = pickScheme(schemeDark, "primaryFixed", pickScheme(schemeLight, "primaryFixed", a1_100));
  const primaryFixedDim = pickScheme(schemeDark, "primaryFixedDim", pickScheme(schemeLight, "primaryFixedDim", a1_200));
  const onPrimaryFixed = ensureContrast(
    pickScheme(schemeDark, "onPrimaryFixed", pickScheme(schemeLight, "onPrimaryFixed", a1_900)),
    primaryFixed,
    7.0,
    relativeLuminance(primaryFixed) < 0.18,
  );
  const onPrimaryFixedVariant = ensureContrast(
    pickScheme(schemeDark, "onPrimaryFixedVariant", pickScheme(schemeLight, "onPrimaryFixedVariant", a1_700)),
    primaryFixed,
    4.5,
    relativeLuminance(primaryFixed) < 0.18,
  );
  const secondaryFixed = pickScheme(schemeDark, "secondaryFixed", pickScheme(schemeLight, "secondaryFixed", a2_100));
  const secondaryFixedDim = pickScheme(schemeDark, "secondaryFixedDim", pickScheme(schemeLight, "secondaryFixedDim", a2_200));
  const onSecondaryFixed = ensureContrast(
    pickScheme(schemeDark, "onSecondaryFixed", pickScheme(schemeLight, "onSecondaryFixed", a2_900)),
    secondaryFixed,
    7.0,
    relativeLuminance(secondaryFixed) < 0.18,
  );
  const onSecondaryFixedVariant = ensureContrast(
    pickScheme(schemeDark, "onSecondaryFixedVariant", pickScheme(schemeLight, "onSecondaryFixedVariant", a2_700)),
    secondaryFixed,
    4.5,
    relativeLuminance(secondaryFixed) < 0.18,
  );
  const tertiaryFixed = pickScheme(schemeDark, "tertiaryFixed", pickScheme(schemeLight, "tertiaryFixed", a3_100));
  const tertiaryFixedDim = pickScheme(schemeDark, "tertiaryFixedDim", pickScheme(schemeLight, "tertiaryFixedDim", a3_200));
  const onTertiaryFixed = ensureContrast(
    pickScheme(schemeDark, "onTertiaryFixed", pickScheme(schemeLight, "onTertiaryFixed", a3_900)),
    tertiaryFixed,
    7.0,
    relativeLuminance(tertiaryFixed) < 0.18,
  );
  const onTertiaryFixedVariant = ensureContrast(
    pickScheme(schemeDark, "onTertiaryFixedVariant", pickScheme(schemeLight, "onTertiaryFixedVariant", a3_700)),
    tertiaryFixed,
    4.5,
    relativeLuminance(tertiaryFixed) < 0.18,
  );
  const fixedSysColorVars = {
    "--md-sys-color-primary-fixed": toHex(primaryFixed),
    "--md-sys-color-primary-fixed-dim": toHex(primaryFixedDim),
    "--md-sys-color-on-primary-fixed": toHex(onPrimaryFixed),
    "--md-sys-color-on-primary-fixed-variant": toHex(onPrimaryFixedVariant),
    "--md-sys-color-secondary-fixed": toHex(secondaryFixed),
    "--md-sys-color-secondary-fixed-dim": toHex(secondaryFixedDim),
    "--md-sys-color-on-secondary-fixed": toHex(onSecondaryFixed),
    "--md-sys-color-on-secondary-fixed-variant": toHex(onSecondaryFixedVariant),
    "--md-sys-color-tertiary-fixed": toHex(tertiaryFixed),
    "--md-sys-color-tertiary-fixed-dim": toHex(tertiaryFixedDim),
    "--md-sys-color-on-tertiary-fixed": toHex(onTertiaryFixed),
    "--md-sys-color-on-tertiary-fixed-variant": toHex(onTertiaryFixedVariant),
    "--md-sys-color-scrim": toHex(pickScheme(schemeDark, "scrim", BLACK)),
    "--md-sys-color-shadow": toHex(pickScheme(schemeDark, "shadow", BLACK)),
  };

  const videoVars = {
    "--dyn-video-canvas": toHex(darkSurfaceLowest),
    "--dyn-video-bg": toHex(darkBg),
    "--dyn-video-s1": toHex(darkS1),
    "--dyn-video-s2": toHex(darkS2),
    "--dyn-video-s3": toHex(darkS3),
    "--dyn-video-s4": toHex(darkS4),
    "--dyn-video-on": toHex(darkOn),
    "--dyn-video-mut": toHex(darkMut),
    "--dyn-video-dim": toHex(darkDim),
    "--dyn-video-on-accent": toHex(darkOnPrimary),
    "--dyn-video-pc": toHex(darkPc),
    "--dyn-video-on-pc": toHex(darkOnPc),
    "--dyn-video-sec": toHex(darkSec),
    "--dyn-video-on-sec": toHex(darkOnSec),
    "--dyn-video-edge": darkEdge,
    "--dyn-video-hover": rgba(darkOn, 0.08),
    "--dyn-video-tint": rgba(darkAccent, 0.18),
    "--dyn-video-nav-bg": rgba(darkS1, 0.78),
    "--dyn-video-nav-bg-solid": rgba(darkS1, 0.90),
    "--dyn-video-nav-border": rgba(darkPrimary, 0.28),
    "--dyn-video-nav-drop-bg": rgba(darkPc, 0.90),
    "--dyn-video-nav-drop-border": rgba(darkPrimary, 0.38),
    "--dyn-video-nav-item": rgba(darkOn, 0.74),
    "--dyn-video-nav-item-active": toHex(darkOnPc),
    "--dyn-video-nav-on": toHex(darkOn),
    "--dyn-video-nav-mut": toHex(darkMut),
    "--dyn-video-nav-glow": rgba(darkPrimary, 0.26),
    "--dyn-video-accent": toHex(darkPrimary),
    "--dyn-video-accent-container": toHex(darkSec),
    "--dyn-video-on-accent-container": toHex(darkOnSec),
    "--dyn-video-accent-soft": rgba(darkPrimary, 0.86),
    "--dyn-video-accent-glow": rgba(darkPrimary, 0.50),
    "--dyn-video-accent-ring": rgba(darkPrimary, 0.28),
    "--dyn-video-tertiary": toHex(darkTertiary),
    "--dyn-video-tertiary-border": rgba(darkTertiary, 0.36),
  };

  if (theme === "dark") {
    const vars: Record<DynamicColorProp, string> = {
      "--md-sys-color-primary": toHex(darkPrimary),
      "--md-sys-color-on-primary": toHex(darkOnPrimary),
      "--md-sys-color-primary-container": toHex(darkPc),
      "--md-sys-color-on-primary-container": toHex(darkOnPc),
      "--md-sys-color-secondary": toHex(darkSecondary),
      "--md-sys-color-on-secondary": toHex(darkOnSecondary),
      "--md-sys-color-secondary-container": toHex(darkSec),
      "--md-sys-color-on-secondary-container": toHex(darkOnSec),
      "--md-sys-color-tertiary": toHex(darkTertiary),
      "--md-sys-color-on-tertiary": toHex(darkOnTertiary),
      "--md-sys-color-tertiary-container": toHex(darkTc),
      "--md-sys-color-on-tertiary-container": toHex(darkOnTc),
      "--md-sys-color-error": toHex(darkDanger),
      "--md-sys-color-on-error": toHex(darkOnDanger),
      "--md-sys-color-error-container": toHex(darkDangerC),
      "--md-sys-color-on-error-container": toHex(darkOnDangerC),
      "--md-sys-color-background": toHex(darkBg),
      "--md-sys-color-on-background": toHex(darkOn),
      "--md-sys-color-surface": toHex(darkBg),
      "--md-sys-color-on-surface": toHex(darkOn),
      "--md-sys-color-surface-variant": toHex(darkSurfaceVariant),
      "--md-sys-color-on-surface-variant": toHex(darkMut),
      "--md-sys-color-surface-dim": toHex(darkSurfaceDim),
      "--md-sys-color-surface-bright": toHex(darkSurfaceBright),
      "--md-sys-color-surface-container-lowest": toHex(darkSurfaceLowest),
      "--md-sys-color-surface-container-low": toHex(darkS1),
      "--md-sys-color-surface-container": toHex(darkS2),
      "--md-sys-color-surface-container-high": toHex(darkS3),
      "--md-sys-color-surface-container-highest": toHex(darkS4),
      "--md-sys-color-surface-tint": toHex(darkPrimary),
      "--md-sys-color-outline": toHex(darkOutline),
      "--md-sys-color-outline-variant": toHex(darkOutlineVariant),
      "--md-sys-color-inverse-surface": toHex(darkInvSurface),
      "--md-sys-color-inverse-on-surface": toHex(darkInvOnSurface),
      "--md-sys-color-inverse-primary": toHex(darkInvPrimary),
      ...fixedSysColorVars,
      "--p-canvas": toHex(darkBg),
      "--p-bg": toHex(darkBg),
      "--p-s1": toHex(darkS1),
      "--p-s2": toHex(darkS2),
      "--p-s3": toHex(darkS3),
      "--p-s4": toHex(darkS4),
      "--p-surface-dim": toHex(darkSurfaceDim),
      "--p-surface-bright": toHex(darkSurfaceBright),
      "--p-on": toHex(darkOn),
      "--p-mut": toHex(darkMut),
      "--p-dim": toHex(darkDim),
      "--p-outline": toHex(darkOutline),
      "--p-outline-variant": toHex(darkOutlineVariant),
      "--p-primary": toHex(darkPrimary),
      "--p-on-primary": toHex(darkOnPrimary),
      "--p-accent": toHex(darkAccent),
      "--p-pc": toHex(darkPc),
      "--p-on-pc": toHex(darkOnPc),
      "--p-secondary": toHex(darkSecondary),
      "--p-on-secondary": toHex(darkOnSecondary),
      "--p-sec": toHex(darkSec),
      "--p-on-sec": toHex(darkOnSec),
      "--p-tertiary": toHex(darkTertiary),
      "--p-on-tertiary": toHex(darkOnTertiary),
      "--p-tc": toHex(darkTc),
      "--p-on-tc": toHex(darkOnTc),
      "--p-danger": toHex(darkDanger),
      "--p-on-danger": toHex(darkOnDanger),
      "--p-danger-c": toHex(darkDangerC),
      "--p-on-danger-c": toHex(darkOnDangerC),
      "--p-inv-surface": toHex(darkInvSurface),
      "--p-inv-on-surface": toHex(darkInvOnSurface),
      "--p-inv-primary": toHex(darkInvPrimary),
      "--p-like": toHex(darkLike),
      "--p-glow": rgba(darkAccent, 0.24),
      "--p-hover": rgba(darkOn, 0.08),
      "--p-tint": rgba(darkAccent, 0.18),
      "--md3-state-hover": rgba(darkOn, 0.08),
      "--md3-state-pressed": rgba(darkOn, 0.10),
      "--md3-state-primary-hover": rgba(darkPrimary, 0.08),
      "--md3-state-primary-pressed": rgba(darkPrimary, 0.10),
      "--md3-state-on-primary-pressed": rgba(darkOnPrimary, 0.10),
      "--md3-state-error-hover": rgba(darkDanger, 0.08),
      "--md3-state-on-error-hover": rgba(darkOnDanger, 0.08),
      "--md3-state-disabled-container": rgba(darkOn, 0.12),
      "--md3-state-disabled-content": rgba(darkOn, 0.38),
      ...MD3_MOTION_VARS,
      ...MD3_DARK_ELEVATION_VARS,
      "--ios-edge": darkEdge,
      "--ios-highlight": rgba(darkOn, 0.14),
      "--glass-bg": rgba(darkS1, 0.80),
      "--glass-bg-strong": rgba(darkS1, 0.94),
      "--ios-glass": toHex(darkS1),
      "--ios-glass-solid": toHex(darkBg),
      "--ios-selected": toHex(darkPrimary),
      "--motion-ink": toHex(darkPrimary),
      "--motion-on-ink": toHex(darkOnPrimary),
      "--motion-paper": toHex(darkBg),
      "--motion-paper-2": toHex(darkS3),
      "--motion-accent": toHex(darkAccent),
      "--dyn-nav-bg": rgba(darkS1, 0.82),
      "--dyn-nav-drop-bg": rgba(darkPc, 0.88),
      "--dyn-nav-drop-border": rgba(darkPrimary, 0.34),
      "--dyn-nav-item": rgba(darkOn, 0.72),
      "--dyn-nav-item-active": toHex(darkOnPc),
      "--dyn-nav-glow": rgba(darkPrimary, 0.22),
      ...videoVars,
    };
    return { vars, themeColor: toHex(darkBg) };
  }

  // Light MD3 tonal surface hierarchy: page canvas/bg = surface, s1..s4 = surfaceContainerLow..Highest.
  const lightSurfaceLowest = pickScheme(schemeLight, "surfaceContainerLowest", WHITE);
  const lightBg = pickScheme(
    schemeLight,
    "surface",
    mixRgb(mixRgb(n1_10, n1_50, 0.24), a1_10, 0.06),
  );
  const lightS1 = pickScheme(
    schemeLight,
    "surfaceContainerLow",
    mixRgb(mixRgb(n1_50, n2_50, 0.42), a1_50, 0.06),
  );
  const lightS2 = pickScheme(
    schemeLight,
    "surfaceContainer",
    mixRgb(mixRgb(n1_50, n1_100, 0.48), a1_50, 0.08),
  );
  const lightS3 = pickScheme(
    schemeLight,
    "surfaceContainerHigh",
    mixRgb(mixRgb(n1_100, n2_100, 0.50), a1_100, 0.10),
  );
  const lightS4 = pickScheme(schemeLight, "surfaceContainerHighest", mixRgb(n2_200, n1_200, 0.50));
  const lightSurfaceDim = pickScheme(schemeLight, "surfaceDim", mixRgb(lightS4, n1_200, 0.25));
  const lightSurfaceBright = pickScheme(schemeLight, "surfaceBright", mixRgb(n1_10, WHITE, 0.4));
  const lightSurfaceVariant = pickScheme(schemeLight, "surfaceVariant", lightS4);

  const lightSurfaces: readonly Rgb[] = [lightBg, lightS1, lightS2, lightS3, lightS4];
  const lightOn = ensureContrastMultiple(pickScheme(schemeLight, "onSurface", n1_900), lightSurfaces, 10.0, false);
  const lightMut = ensureContrastMultiple(pickScheme(schemeLight, "onSurfaceVariant", n2_700), lightSurfaces, 5.2, false);
  const lightOutline = ensureContrastMultiple(
    pickScheme(schemeLight, "outline", n2_600),
    lightSurfaces,
    3.1,
    false,
  );
  const lightOutlineVariant = pickScheme(schemeLight, "outlineVariant", n2_200);
  const lightDimSeed = schemeLight?.outline
    ? mixRgb(pickScheme(schemeLight, "onSurfaceVariant", n2_700), lightOutline, 0.35)
    : n2_600;
  const lightDim = ensureContrastMultiple(lightDimSeed, lightSurfaces, 4.6, false);

  const lightPrimary = ensureContrastMultiple(
    pickScheme(schemeLight, "primary", a1_600),
    [...lightSurfaces, WHITE],
    4.8,
    false,
  );
  const lightOnPrimary = ensureContrast(
    pickScheme(schemeLight, "onPrimary", n1_0),
    lightPrimary,
    4.8,
    relativeLuminance(lightPrimary) < 0.18,
  );
  const lightAccent = ensureContrastMultiple(
    pickScheme(schemeLight, "primary", a1_600),
    [...lightSurfaces, WHITE],
    4.8,
    false,
  );
  const lightSecondary = ensureContrastMultiple(
    pickScheme(schemeLight, "secondary", a2_600),
    [...lightSurfaces, WHITE],
    4.8,
    false,
  );
  const lightOnSecondary = ensureContrast(
    pickScheme(schemeLight, "onSecondary", n1_0),
    lightSecondary,
    4.8,
    relativeLuminance(lightSecondary) < 0.18,
  );
  const lightTertiary = ensureContrastMultiple(
    pickScheme(schemeLight, "tertiary", a3_600),
    [...lightSurfaces, WHITE],
    4.8,
    false,
  );
  const lightOnTertiary = ensureContrast(
    pickScheme(schemeLight, "onTertiary", n1_0),
    lightTertiary,
    4.8,
    relativeLuminance(lightTertiary) < 0.18,
  );

  const lightPc = pickScheme(schemeLight, "primaryContainer", mixRgb(a1_100, WHITE, 0.06));
  const lightOnPc = ensureContrast(
    pickScheme(schemeLight, "onPrimaryContainer", a1_900),
    lightPc,
    7.0,
    relativeLuminance(lightPc) < 0.18,
  );
  const lightSec = pickScheme(schemeLight, "secondaryContainer", mixRgb(a2_100, n2_50, 0.18));
  const lightOnSec = ensureContrast(
    pickScheme(schemeLight, "onSecondaryContainer", a2_900),
    lightSec,
    7.0,
    relativeLuminance(lightSec) < 0.18,
  );
  const lightTc = pickScheme(schemeLight, "tertiaryContainer", a3_100);
  const lightOnTc = ensureContrast(
    pickScheme(schemeLight, "onTertiaryContainer", a3_900),
    lightTc,
    7.0,
    relativeLuminance(lightTc) < 0.18,
  );
  const lightDanger = ensureContrastMultiple(
    pickScheme(schemeLight, "error", M3_LIGHT_ERROR),
    [...lightSurfaces, WHITE],
    4.8,
    false,
  );
  const lightOnDanger = ensureContrast(
    pickScheme(schemeLight, "onError", M3_LIGHT_ON_ERROR),
    lightDanger,
    4.8,
    relativeLuminance(lightDanger) < 0.18,
  );
  const lightDangerC = pickScheme(schemeLight, "errorContainer", M3_LIGHT_ERROR_CONTAINER);
  const lightOnDangerC = ensureContrast(
    pickScheme(schemeLight, "onErrorContainer", M3_LIGHT_ON_ERROR_CONTAINER),
    lightDangerC,
    4.5,
    relativeLuminance(lightDangerC) < 0.18,
  );
  const lightInvSurface = pickScheme(
    schemeLight,
    "inverseSurface",
    pickScheme(schemeDark, "surfaceContainerHigh", n1_800),
  );
  const lightInvOnSurface = ensureContrast(
    pickScheme(schemeLight, "inverseOnSurface", pickScheme(schemeLight, "surfaceContainerLow", n1_10)),
    lightInvSurface,
    7.0,
    relativeLuminance(lightInvSurface) < 0.18,
  );
  const lightInvPrimary = ensureContrast(
    pickScheme(schemeLight, "inversePrimary", darkPrimary),
    lightInvSurface,
    4.8,
    relativeLuminance(lightInvSurface) < 0.18,
  );
  const lightLike = harmonizeRoseLike(ROSE_LIKE_LIGHT_SEED, lightPrimary, lightSurfaces, false);
  const lightEdge = rgba(lightOutlineVariant, 0.72);

  const vars: Record<DynamicColorProp, string> = {
    "--md-sys-color-primary": toHex(lightPrimary),
    "--md-sys-color-on-primary": toHex(lightOnPrimary),
    "--md-sys-color-primary-container": toHex(lightPc),
    "--md-sys-color-on-primary-container": toHex(lightOnPc),
    "--md-sys-color-secondary": toHex(lightSecondary),
    "--md-sys-color-on-secondary": toHex(lightOnSecondary),
    "--md-sys-color-secondary-container": toHex(lightSec),
    "--md-sys-color-on-secondary-container": toHex(lightOnSec),
    "--md-sys-color-tertiary": toHex(lightTertiary),
    "--md-sys-color-on-tertiary": toHex(lightOnTertiary),
    "--md-sys-color-tertiary-container": toHex(lightTc),
    "--md-sys-color-on-tertiary-container": toHex(lightOnTc),
    "--md-sys-color-error": toHex(lightDanger),
    "--md-sys-color-on-error": toHex(lightOnDanger),
    "--md-sys-color-error-container": toHex(lightDangerC),
    "--md-sys-color-on-error-container": toHex(lightOnDangerC),
    "--md-sys-color-background": toHex(lightBg),
    "--md-sys-color-on-background": toHex(lightOn),
    "--md-sys-color-surface": toHex(lightBg),
    "--md-sys-color-on-surface": toHex(lightOn),
    "--md-sys-color-surface-variant": toHex(lightSurfaceVariant),
    "--md-sys-color-on-surface-variant": toHex(lightMut),
    "--md-sys-color-surface-dim": toHex(lightSurfaceDim),
    "--md-sys-color-surface-bright": toHex(lightSurfaceBright),
    "--md-sys-color-surface-container-lowest": toHex(lightSurfaceLowest),
    "--md-sys-color-surface-container-low": toHex(lightS1),
    "--md-sys-color-surface-container": toHex(lightS2),
    "--md-sys-color-surface-container-high": toHex(lightS3),
    "--md-sys-color-surface-container-highest": toHex(lightS4),
    "--md-sys-color-surface-tint": toHex(lightPrimary),
    "--md-sys-color-outline": toHex(lightOutline),
    "--md-sys-color-outline-variant": toHex(lightOutlineVariant),
    "--md-sys-color-inverse-surface": toHex(lightInvSurface),
    "--md-sys-color-inverse-on-surface": toHex(lightInvOnSurface),
    "--md-sys-color-inverse-primary": toHex(lightInvPrimary),
    ...fixedSysColorVars,
    "--p-canvas": toHex(lightBg),
    "--p-bg": toHex(lightBg),
    "--p-s1": toHex(lightS1),
    "--p-s2": toHex(lightS2),
    "--p-s3": toHex(lightS3),
    "--p-s4": toHex(lightS4),
    "--p-surface-dim": toHex(lightSurfaceDim),
    "--p-surface-bright": toHex(lightSurfaceBright),
    "--p-on": toHex(lightOn),
    "--p-mut": toHex(lightMut),
    "--p-dim": toHex(lightDim),
    "--p-outline": toHex(lightOutline),
    "--p-outline-variant": toHex(lightOutlineVariant),
    "--p-primary": toHex(lightPrimary),
    "--p-on-primary": toHex(lightOnPrimary),
    "--p-accent": toHex(lightAccent),
    "--p-pc": toHex(lightPc),
    "--p-on-pc": toHex(lightOnPc),
    "--p-secondary": toHex(lightSecondary),
    "--p-on-secondary": toHex(lightOnSecondary),
    "--p-sec": toHex(lightSec),
    "--p-on-sec": toHex(lightOnSec),
    "--p-tertiary": toHex(lightTertiary),
    "--p-on-tertiary": toHex(lightOnTertiary),
    "--p-tc": toHex(lightTc),
    "--p-on-tc": toHex(lightOnTc),
    "--p-danger": toHex(lightDanger),
    "--p-on-danger": toHex(lightOnDanger),
    "--p-danger-c": toHex(lightDangerC),
    "--p-on-danger-c": toHex(lightOnDangerC),
    "--p-inv-surface": toHex(lightInvSurface),
    "--p-inv-on-surface": toHex(lightInvOnSurface),
    "--p-inv-primary": toHex(lightInvPrimary),
    "--p-like": toHex(lightLike),
    "--p-glow": rgba(lightAccent, 0.20),
    "--p-hover": rgba(lightOn, 0.06),
    "--p-tint": rgba(lightAccent, 0.15),
    "--md3-state-hover": rgba(lightOn, 0.08),
    "--md3-state-pressed": rgba(lightOn, 0.10),
    "--md3-state-primary-hover": rgba(lightPrimary, 0.08),
    "--md3-state-primary-pressed": rgba(lightPrimary, 0.10),
    "--md3-state-on-primary-pressed": rgba(lightOnPrimary, 0.10),
    "--md3-state-error-hover": rgba(lightDanger, 0.08),
    "--md3-state-on-error-hover": rgba(lightOnDanger, 0.08),
    "--md3-state-disabled-container": rgba(lightOn, 0.12),
    "--md3-state-disabled-content": rgba(lightOn, 0.38),
    ...MD3_MOTION_VARS,
    ...MD3_LIGHT_ELEVATION_VARS,
    "--ios-edge": lightEdge,
    "--ios-highlight": rgba(n1_0, 0.92),
    "--glass-bg": rgba(lightS1, 0.84),
    "--glass-bg-strong": rgba(lightS1, 0.95),
    "--ios-glass": rgba(lightS1, 0.80),
    "--ios-glass-solid": toHex(lightBg),
    "--ios-selected": rgba(lightS1, 0.82),
    "--motion-ink": toHex(lightPrimary),
    "--motion-on-ink": toHex(lightOnPrimary),
    "--motion-paper": toHex(lightBg),
    "--motion-paper-2": toHex(lightS3),
    "--motion-accent": toHex(lightAccent),
    "--dyn-nav-bg": rgba(lightS1, 0.84),
    "--dyn-nav-drop-bg": rgba(lightPc, 0.92),
    "--dyn-nav-drop-border": rgba(lightPrimary, 0.22),
    "--dyn-nav-item": rgba(lightOn, 0.68),
    "--dyn-nav-item-active": toHex(lightOnPc),
    "--dyn-nav-glow": rgba(lightPrimary, 0.16),
    ...videoVars,
  };
  return { vars, themeColor: toHex(lightBg) };
}

function updateSnapshotAndNotify(): void {
  const nextUiStyleSupported = isAndroidMd3Supported();
  const nextSupported = isAndroidMd3Enabled() && Boolean(currentPalette?.supported);
  if (
    snapshot.uiStyleSupported === nextUiStyleSupported
    && snapshot.uiStyle === currentUiStyle
    && snapshot.supported === nextSupported
    && snapshot.enabled === currentEnabled
    && snapshot.style === currentStyle
    && snapshot.spec === currentSpec
  ) {
    return;
  }
  snapshot = {
    uiStyleSupported: nextUiStyleSupported,
    uiStyle: currentUiStyle,
    supported: nextSupported,
    enabled: currentEnabled,
    style: currentStyle,
    spec: currentSpec,
  };
  listeners.forEach((fn) => fn());
}

function currentDomTheme(): DynamicColorTheme {
  if (lastResolvedTheme) return lastResolvedTheme;
  if (typeof document !== "undefined" && document.documentElement.classList.contains("theme-light")) {
    return "light";
  }
  return "dark";
}

function acceptPalettePayload(raw: unknown): boolean {
  if (!isAndroidMd3Enabled()) return false;
  const parsed = parsePalette(raw);
  const sig = parsed ? JSON.stringify(parsed) : "";
  if (sig === currentPaletteSignature) return false;
  currentPalette = parsed;
  currentPaletteSignature = sig;
  updateSnapshotAndNotify();
  applyDynamicColor(currentDomTheme());
  return true;
}

const appliedDynamicVars = new Map<string, string>();
let nativePushActive = false;
let lastNativePushAt = 0;
let visibilityPullTimer = 0;

function cancelVisibilityPullTimer(): void {
  if (visibilityPullTimer && typeof window !== "undefined") {
    window.clearTimeout(visibilityPullTimer);
    visibilityPullTimer = 0;
  }
}

function pullPaletteFromNative(): void {
  if (typeof window === "undefined" || !isAndroidMd3Enabled()) return;
  const win = window as DynamicColorWindow;
  if (win.__HG_DYNAMIC_COLOR__ !== undefined) {
    nativePushActive = true;
    lastNativePushAt = Date.now();
    acceptPalettePayload(win.__HG_DYNAMIC_COLOR__);
    if (currentPalette) return;
  }
  const bridge = win.__HG_ANDROID__;
  if (typeof bridge?.getDynamicColorPalette === "function") {
    try {
      const raw = bridge.getDynamicColorPalette();
      acceptPalettePayload(raw);
    } catch { /* ignore */ }
  }
}

export function resolveThemeColorMeta(theme: DynamicColorTheme): string {
  if (isTv) return theme === "light" ? DEFAULT_LIGHT_META_COLOR : DEFAULT_DARK_META_COLOR;
  if (isAndroidMd3Enabled()) {
    if (currentEnabled && currentPalette) {
      return computeDynamicColorTokens(currentPalette, theme, {
        style: currentStyle,
        spec: currentSpec,
      }).themeColor;
    }
    return computeDynamicColorTokens(MD3_BASELINE_PALETTE, theme, {
      style: DEFAULT_DYNAMIC_COLOR_STYLE,
      spec: DEFAULT_DYNAMIC_COLOR_SPEC,
    }).themeColor;
  }
  return theme === "light" ? DEFAULT_LIGHT_META_COLOR : DEFAULT_DARK_META_COLOR;
}

let md3RippleRequested = false;

function ensureAndroidMd3Runtime(): void {
  if (isTv || !isAndroidMd3Enabled()) return;
  ensureAndroidMd3Styles();
  if (!md3RippleRequested) {
    md3RippleRequested = true;
    void import("../ui/md3/MdRipple")
      .then((mod) => mod.installMd3RippleDelegation())
      .catch(() => {
        md3RippleRequested = false;
      });
  }
}

export function applyDynamicColor(theme: DynamicColorTheme): void {
  lastResolvedTheme = theme;
  if (typeof document === "undefined" || isTv) return;
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

  if (isAndroidMd3Enabled()) {
    ensureAndroidMd3Runtime();
    const useWallpaper = currentEnabled && currentPalette !== null;
    const activePalette = useWallpaper && currentPalette ? currentPalette : MD3_BASELINE_PALETTE;
    const activeStyle = useWallpaper ? currentStyle : DEFAULT_DYNAMIC_COLOR_STYLE;
    const activeSpec = useWallpaper ? currentSpec : DEFAULT_DYNAMIC_COLOR_SPEC;
    const mode: "wallpaper" | "baseline" = useWallpaper ? "wallpaper" : "baseline";
    const seed = extractSeedRgb(activePalette);
    const darkContrast = inferNativeContrastLevel(activePalette.schemeDark ?? activePalette.schemeLight);
    const lightContrast = inferNativeContrastLevel(activePalette.schemeLight ?? activePalette.schemeDark);
    const mcuSchemes = seed
      ? resolveMcuSchemesSync(seed, activeStyle, activeSpec, darkContrast, lightContrast, useWallpaper)
      : null;
    const modeTag = mcuSchemes ? "mcu" : "fallback";
    const sig = useWallpaper
      ? `wallpaper:${theme}:${activeStyle}:${activeSpec}:${modeTag}:${currentPaletteSignature}`
      : `baseline:${theme}:${activeStyle}:${activeSpec}:${modeTag}:${MD3_BASELINE_SEED_HEX}`;
    const needUpdate =
      !root.classList.contains("theme-md3")
      || !root.classList.contains("theme-dynamic")
      || root.dataset.md3Color !== mode
      || lastAppliedSignature !== sig;
    if (needUpdate) {
      const { vars, themeColor } = computeDynamicColorTokensWithSchemes(
        activePalette,
        theme,
        activeStyle,
        activeSpec,
        mcuSchemes,
      );
      if (!root.classList.contains("theme-md3")) root.classList.add("theme-md3");
      if (!root.classList.contains("theme-dynamic")) root.classList.add("theme-dynamic");
      if (root.dataset.md3Color !== mode) root.dataset.md3Color = mode;
      if (appliedDynamicVars.size > 0 && root.style.getPropertyValue("--p-bg") === "") {
        appliedDynamicVars.clear();
      }
      for (const prop of DYNAMIC_COLOR_PROPS) {
        const nextVal = vars[prop];
        if (appliedDynamicVars.get(prop) === nextVal) continue;
        root.style.setProperty(prop, nextVal);
        appliedDynamicVars.set(prop, nextVal);
      }
      lastAppliedSignature = sig;
      if (meta && !root.hasAttribute("data-hg-launching") && meta.content !== themeColor) {
        meta.content = themeColor;
      }
    } else if (meta && !root.hasAttribute("data-hg-launching")) {
      const nextMeta = appliedDynamicVars.get("--p-bg") || root.style.getPropertyValue("--p-bg") || resolveThemeColorMeta(theme);
      if (meta.content !== nextMeta) meta.content = nextMeta;
    }
    if (useWallpaper && seed && !mcuSchemes) {
      scheduleMcuHydration();
    }
    return;
  }

  if (
    root.classList.contains("theme-md3")
    || root.classList.contains("theme-dynamic")
    || root.dataset.md3Color !== undefined
    || lastAppliedSignature !== ""
    || appliedDynamicVars.size > 0
  ) {
    if (root.classList.contains("theme-md3")) root.classList.remove("theme-md3");
    if (root.classList.contains("theme-dynamic")) root.classList.remove("theme-dynamic");
    if (root.dataset.md3Color !== undefined) delete root.dataset.md3Color;
    const propsToClear = appliedDynamicVars.size > 0 ? appliedDynamicVars.keys() : DYNAMIC_COLOR_PROPS;
    for (const prop of propsToClear) {
      root.style.removeProperty(prop);
    }
    appliedDynamicVars.clear();
    lastAppliedSignature = "";
  }
  if (meta && !root.hasAttribute("data-hg-launching")) {
    const nextMeta = theme === "light" ? DEFAULT_LIGHT_META_COLOR : DEFAULT_DARK_META_COLOR;
    if (meta.content !== nextMeta) meta.content = nextMeta;
  }
}

export function initDynamicColor(): void {
  if (initialized || typeof window === "undefined" || !isAndroidMd3Supported()) return;
  initialized = true;
  if (isAndroidMd3Enabled()) {
    ensureAndroidMd3Runtime();
    pullPaletteFromNative();
  }
  applyDynamicColor(currentDomTheme());

  window.addEventListener("hg:dynamic-color", (event) => {
    nativePushActive = true;
    lastNativePushAt = Date.now();
    cancelVisibilityPullTimer();
    if (!isAndroidMd3Enabled()) return;
    const detail = (event as CustomEvent).detail;
    const win = window as DynamicColorWindow;
    acceptPalettePayload(detail !== undefined ? detail : win.__HG_DYNAMIC_COLOR__);
  });

  window.addEventListener("storage", (event) => {
    if (
      event.key !== null
      && event.key !== STORAGE_KEYS.androidUiStyle
      && event.key !== STORAGE_KEYS.dynamicColor
      && event.key !== STORAGE_KEYS.dynamicColorStyle
      && event.key !== STORAGE_KEYS.dynamicColorSpec
    ) {
      return;
    }
    const nextUiStyle = readAndroidUiStyle();
    const nextEnabled = readDynamicColorEnabled();
    const nextStyle = readDynamicColorStyle();
    const nextSpec = readDynamicColorSpec();
    if (
      nextUiStyle === currentUiStyle
      && nextEnabled === currentEnabled
      && nextStyle === currentStyle
      && nextSpec === currentSpec
    ) {
      return;
    }
    const uiStyleChanged = nextUiStyle !== currentUiStyle;
    currentUiStyle = nextUiStyle;
    currentEnabled = nextEnabled;
    currentStyle = nextStyle;
    currentSpec = nextSpec;
    if (isAndroidMd3Enabled() && !currentPalette) pullPaletteFromNative();
    updateSnapshotAndNotify();
    if (uiStyleChanged) notifyMd3EnabledChange();
    applyDynamicColor(currentDomTheme());
  });

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        cancelVisibilityPullTimer();
        return;
      }
      if (!isAndroidMd3Enabled()) return;
      // Native Android MainActivity.onResume() pushes `hg:dynamic-color` asynchronously;
      // avoid blocking the JS main thread with a redundant synchronous @JavascriptInterface pull.
      if (nativePushActive && currentPalette !== null) return;
      if (Date.now() - lastNativePushAt < 1500) return;
      cancelVisibilityPullTimer();
      visibilityPullTimer = window.setTimeout(() => {
        visibilityPullTimer = 0;
        if (document.hidden || !isAndroidMd3Enabled()) return;
        if (nativePushActive && currentPalette !== null) return;
        if (Date.now() - lastNativePushAt < 1500) return;
        const win = window as DynamicColorWindow;
        const bridge = win.__HG_ANDROID__;
        if (typeof bridge?.getDynamicColorPalette === "function") {
          try {
            acceptPalettePayload(bridge.getDynamicColorPalette());
          } catch { /* ignore */ }
        }
      }, 450);
    });
  }
}

export function getAndroidUiStyle(): AndroidUiStyle {
  return currentUiStyle;
}

export function setAndroidUiStyle(style: AndroidUiStyle): void {
  if (!isAndroidMd3Supported()) return;
  initDynamicColor();
  const next = normalizeAndroidUiStyle(style);
  writeAndroidUiStyle(next);
  const changed = currentUiStyle !== next;
  currentUiStyle = next;
  if (next === "md3" && !currentPalette) {
    pullPaletteFromNative();
  }
  if (changed) {
    updateSnapshotAndNotify();
    notifyMd3EnabledChange();
  }
  applyDynamicColor(currentDomTheme());
}

export function isDynamicColorSupported(): boolean {
  initDynamicColor();
  if (isAndroidMd3Enabled() && !currentPalette) pullPaletteFromNative();
  return snapshot.supported;
}

export function getDynamicColorEnabled(): boolean {
  return currentEnabled;
}

export function setDynamicColorEnabled(enabled: boolean): void {
  initDynamicColor();
  if (!currentPalette) pullPaletteFromNative();
  const next = Boolean(enabled);
  writeDynamicColorEnabled(next);
  if (currentEnabled !== next) {
    currentEnabled = next;
    updateSnapshotAndNotify();
  }
  applyDynamicColor(currentDomTheme());
}

export function getDynamicColorStyle(): DynamicColorStyle {
  return currentStyle;
}

export function setDynamicColorStyle(style: DynamicColorStyle): void {
  initDynamicColor();
  if (!currentPalette) pullPaletteFromNative();
  const next = normalizeDynamicColorStyle(style);
  writeDynamicColorStyle(next);
  if (currentStyle !== next) {
    currentStyle = next;
    updateSnapshotAndNotify();
  }
  applyDynamicColor(currentDomTheme());
}

export function getDynamicColorSpec(): DynamicColorSpec {
  return currentSpec;
}

export function setDynamicColorSpec(spec: DynamicColorSpec): void {
  initDynamicColor();
  if (!currentPalette) pullPaletteFromNative();
  const next = normalizeDynamicColorSpec(spec);
  writeDynamicColorSpec(next);
  if (currentSpec !== next) {
    currentSpec = next;
    updateSnapshotAndNotify();
  }
  applyDynamicColor(currentDomTheme());
}

export function subscribeDynamicColor(listener: () => void): () => void {
  initDynamicColor();
  if (isAndroidMd3Enabled() && !currentPalette) pullPaletteFromNative();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDynamicColorState(): DynamicColorSnapshot {
  return useSyncExternalStore(
    subscribeDynamicColor,
    () => snapshot,
    () => snapshot,
  );
}

function subscribeMd3Enabled(listener: () => void): () => void {
  if (!isAndroidMd3Supported()) return NOOP_UNSUBSCRIBE;
  initDynamicColor();
  md3EnabledListeners.add(listener);
  return () => {
    md3EnabledListeners.delete(listener);
  };
}

export function useAndroidMd3Enabled(): boolean {
  return useSyncExternalStore(
    subscribeMd3Enabled,
    isAndroidMd3Enabled,
    isAndroidMd3Enabled,
  );
}
